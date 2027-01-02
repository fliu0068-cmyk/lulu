import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, Initiative, InterestBook, LayerStore, ResearchBook,
  type Host, type Interest, type Original, type ResearchBookOptions, type ResearchComputeAdvice,
  type ResearchComputePort, type ResearchModelAdvice, type ResearchModelPort, type ResearchModelRequest,
  type ResearchRules, type ResearchSourceContext, type ResearchSourceProvider, type ResearchSourceRecord, type View,
} from "../index.ts";
import { ensureBudget, reserve, usage } from "../budget/index.ts";
import { fallbackCompute } from "../../src/compute/fallback.ts";
import {
  LocalSourceAdapter, SourcePolicy, SourceRuntime, budgetSourceMeter, controlBookGrant,
  type LocalPageFixture, type SourceAdapterReadRequest, type SourceCheckPlan,
} from "../../src/sources/index.ts";
import { example, first, hour, privateFile, start, watch } from "./support.ts";
import { fixedClock, newStore } from "./store-support.ts";

test("an update reopens the original and publishes only the latest verified edition", async (t) => {
  const { engine, host, reads, sent, clock, control } = example(t, { cooldownMs: 0 });
  engine.observe(first, [watch]);
  const wrongEdition = { ...host, recheck: (source: Original) => ({ ...source, version: "v3" }) };
  assert.equal(await engine.cycle(wrongEdition), "changed");
  assert.equal(sent.length, 0);
  clock.at += hour;
  assert.equal(await engine.cycle(host), "accepted");
  assert.deepEqual(reads, [watch.topic, watch.topic, sent[0]!.original!.url]);
  assert.equal(sent[0]!.kind, "update");
  assert.equal(sent[0]!.original!.version, "v2");
  assert.equal(engine.lastOpening()?.id, sent[0]!.id);
  assert.equal(engine.lastOpening()?.text, sent[0]!.text);
  clock.at += hour;
  assert.equal(await engine.cycle(host), "skipped");
  assert.equal(sent.length, 1);
  control("forget");
  assert.equal(engine.lastOpening(), undefined);
  assert.equal(engine.receipts()[0]!.receipt, "accepted");
});

test("stale, unsupported, changed or unverified originals never publish", async (t) => {
  const { engine, host, source, sent, clock } = example(t, { quietStart: 0, quietEnd: 0 });
  engine.observe(first, [watch]);
  const failures: Partial<Host>[] = [
    { research: () => null },
    { research: () => ({ ...source(), fetchedAt: clock.at - hour }) },
    { research: () => ({ ...source(), url: "http://example.org/a" }) },
    { research: () => ({ ...source(), url: "https://127.0.0.1/a" }) },
    { research: () => ({ ...source(), url: "https://publisher.example/a?q=private" }) },
    { research: () => ({ ...source(), excerpt: "" }) },
    { recheck: () => null },
    { recheck: () => ({ ...source(), excerpt: "网页已变更" }) },
    { recheck: () => ({ ...source(), url: "https://publisher.example/other" }) },
    { recheck: () => ({ ...source(), fetchedAt: clock.at - 1 }) },
    { verify: () => false },
    { decide: () => ({ action: "say", text: "" }) },
  ];
  for (const failure of failures) {
    assert.ok(["changed", "skipped"].includes(await engine.cycle({ ...host, ...failure })));
    clock.at += hour;
  }
  assert.equal(sent.length, 0);
  assert.deepEqual(engine.receipts(), []);
});

test("the host can postpone one review without starving an unrelated topic", async (t) => {
  const { engine, host, clock, sent } = example(t);
  engine.observe({ ...first, text: first.text + "下次讲样本" }, [
    watch, { action: "followup", topic: "样本", excerpt: "下次讲样本", dueAt: start + 1 },
  ]);
  const until = clock.at + 5 * hour;
  assert.equal(await engine.cycle({ ...host, decide: () => ({ action: "defer", until }) }), "deferred");
  assert.equal(engine.list().find((i) => i.topic === watch.topic)?.dueAt, until);
  assert.equal(await engine.cycle(host), "accepted");
  assert.equal(sent[0]!.kind, "followup");
  assert.equal(engine.list().find((i) => i.topic === "样本")?.state, "resolved");
  clock.at = until;
  assert.equal(await engine.cycle(host), "accepted");
  assert.deepEqual(sent.map((m) => m.kind), ["followup", "update"]);
});

test("two unfinished matters in one owner turn have different publication identities", async (t) => {
  const { engine, host, sent, reads } = example(t, { cooldownMs: 0 });
  engine.observe({ ...first, text: first.text + "之后聊预算" }, [
    { ...watch, action: "followup" }, { action: "followup", topic: "预算", excerpt: "之后聊预算" },
  ]);
  assert.equal(await engine.cycle(host), "accepted");
  assert.equal(await engine.cycle(host), "accepted");
  assert.notEqual(sent[0]!.id, sent[1]!.id);
  assert.deepEqual(reads, []);
});

test("social openings use a separate opt-in and persona, never creating an owner interest", async (t) => {
  const { engine, host, open, clock, reads, sent } = example(t, { social: true }, privateFile(t));
  const persona = { interests: ["声学", "音乐"], mood: "好奇", reflection: "什么时候声音会形成和弦？" };
  engine.setPersona(persona);
  persona.interests.push("later");
  assert.equal(await engine.cycle(host), "deferred"); // No authentic owner contact.
  engine.observe(first, []);
  engine.close();
  const next = open();
  assert.deepEqual(next.persona().interests, ["声学", "音乐"]);
  assert.equal(next.persona().mood, "好奇");
  const views: View[] = [];
  const social: Host = { ...host, decide(view) {
    views.push(view);
    return { action: "say", text: view.persona.reflection };
  } };
  assert.equal(await next.cycle(social), "accepted");
  assert.equal(sent[0]!.kind, "social");
  assert.equal(sent[0]!.text, persona.reflection);
  assert.equal(views[0]!.interest, undefined);
  assert.equal(views[0]!.original, undefined);
  assert.deepEqual(next.list(), []);
  assert.deepEqual(reads, []);
  clock.at += 4 * hour;
  assert.equal(await next.cycle(social), "idle");
  clock.at += 20 * hour;
  assert.equal(await next.cycle(social), "accepted");
  assert.notEqual(sent[0]!.id, sent[1]!.id);
});

test("the optional allowance never consumes a host reminder", async (t) => {
  const { engine, host, clock, sent } = example(t, { dailyLimit: 1, social: true, cooldownMs: 0 });
  const reminder = { due: clock.at, ticks: 0 };
  const wakeHost = async () => {
    if (reminder.due <= clock.at && reminder.ticks === 0) reminder.ticks++;
    return engine.cycle(host);
  };
  engine.observe(first, [{ ...watch, action: "followup" }]);
  assert.equal(await wakeHost(), "accepted");
  assert.equal(await wakeHost(), "deferred");
  assert.equal(reminder.ticks, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.kind, "followup");
  clock.at += 24 * hour;
  assert.equal(await wakeHost(), "accepted");
  assert.equal(sent[1]!.kind, "social");
  assert.equal(reminder.ticks, 1);
});

test("disabled kinds, unknown attention, quiet periods and cooldown reject unwanted openings", async (t) => {
  const off = example(t, { updates: false, followups: false });
  off.engine.observe(first, [watch]);
  assert.equal(await off.engine.cycle(off.host), "idle");
  const { engine, host, clock, sent, reads } = example(t, { social: true });
  engine.observe(first, [watch]);
  clock.at = start + 1;
  assert.equal(await engine.cycle(host), "deferred");
  clock.at = start + hour;
  assert.equal(await engine.cycle({ ...host, attention: () => "unknown" }), "deferred");
  assert.equal(await engine.cycle({ ...host, attention: () => "busy" }), "deferred");
  clock.at = start + 10 * hour; // 22:00 in the selected time zone.
  assert.equal(await engine.cycle(host), "deferred");
  assert.deepEqual(reads, []);
  clock.at = start + 20 * hour; // 08:00 on the next day.
  assert.equal(await engine.cycle(host), "accepted");
  clock.at += hour;
  assert.equal(await engine.cycle(host), "deferred");
  assert.equal(sent.length, 1);
});

test("activity that starts during the model call or an expired interest vetoes a draft", async (t) => {
  const { engine, host, sent, clock } = example(t);
  engine.observe(first, [{ ...watch, until: clock.at + 2 * hour }]);
  let idle = true;
  const race: Host = {
    ...host,
    attention: () => idle ? "idle" : "busy",
    decide: () => { idle = false; return { action: "say", text: "更新" }; },
  };
  assert.equal(await engine.cycle(race), "deferred");
  clock.at += hour;
  const delayed: Host = {
    ...host, verify: () => { clock.at += hour; return true; },
  };
  assert.equal(await engine.cycle(delayed), "changed");
  assert.equal(engine.list()[0]!.state, "expired");
  assert.deepEqual(sent, []);
});

test("a provider cannot mutate the evidence or the stored decision by changing an input object", async (t) => {
  const { engine, host, source } = example(t);
  engine.observe(first, [watch]);
  const result = await engine.cycle({
    ...host,
    research: (item: Interest) => { item.topic = "wrong"; return source(); },
    decide: (view) => {
      view.persona.mood = "wrong";
      view.interest!.topic = "wrong";
      view.original!.title = "wrong";
      return { action: "say", text: "新版本" };
    },
    publish: (message) => { message.text = "wrong"; return "accepted"; },
  });
  assert.equal(result, "accepted");
  assert.equal(engine.list()[0]!.topic, watch.topic);
  assert.equal(engine.lastOpening()?.text, "新版本");
  assert.equal(engine.persona().mood, "curious");
});


// ============================================================================
// W08: independent research and fair multi-question scheduling (C08, E1).
// Fixtures are synthetic: fixed clock, temporary W01 SQLite, local scripted
// W07 adapter, W03 grants/watches, W04 budget and W06 interests. No real
// network, provider, channel, model or personal data is touched.
// ============================================================================

const DAY_MS = 86_400_000;
const HALF_HOUR = 30 * 60_000;
const FI = Date.parse("2027-01-04T02:00:00Z"); // F0: 2027-01-04 10:00 Asia/Shanghai
const ALPHA = "https://alpha.example.org";
const BETA = "https://beta.example.org";
const GAMMA = "https://gamma.example.org";
const EXTRA = "https://extra.example.org";

function fixtureHtml(paragraphs: readonly string[]): string {
  return '<!doctype html><html><head><title>Titan fixture</title></head><body><article>'
    + paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join("") + "</article></body></html>";
}

function sourcePage(url: string, options: {
  sourceId: string; family: string | null; paragraphs: readonly string[];
  claims?: readonly { id: string; text: string; quote: string }[];
  lineage?: "original" | "repost" | "unknown";
  role?: "publisher" | "official" | "repost" | "unknown";
  roleScope?: readonly string[];
  onRead?: (request: SourceAdapterReadRequest, readNumber: number) => void;
}): LocalPageFixture {
  return {
    canonicalUrl: url, sourceId: options.sourceId, publisher: options.sourceId, role: options.role ?? "publisher",
    roleScope: options.roleScope ?? [], lineage: options.lineage ?? "original", originFamily: options.family,
    originalUrl: null, sourceType: "page", publishedAt: FI - hour, applicableAt: FI - hour,
    parserVersion: "parser-v1", html: fixtureHtml(options.paragraphs), claims: options.claims ?? [],
    onRead: options.onRead,
  };
}

function sourceCandidate(url: string, options: {
  sourceId: string; family: string | null; terms: readonly string[];
  lineage?: "original" | "repost" | "unknown";
  role?: "publisher" | "official" | "repost" | "unknown";
}): {
  canonicalUrl: string; sourceId: string; publisher: string; role: "publisher" | "official" | "repost" | "unknown";
  lineage: "original" | "repost" | "unknown"; originFamily: string | null; sourceType: "page";
  publishedAt: number; applicableAt: number; matchTerms: readonly string[];
} {
  return {
    canonicalUrl: url, sourceId: options.sourceId, publisher: options.sourceId, role: options.role ?? "publisher",
    lineage: options.lineage ?? "original", originFamily: options.family, sourceType: "page",
    publishedAt: FI - hour, applicableAt: FI - hour, matchTerms: options.terms,
  };
}

function addGrant(controls: ControlBook, now: () => number, target: string, purpose: "research" | "opening" = "research", expiresAt?: number) {
  const result = controls.grant({
    target, purpose, evidence: { eventId: "grant:" + target + ":" + purpose, quote: "授权 " + target + " " + purpose },
    expiresAt: expiresAt ?? now() + 45 * DAY_MS,
  });
  assert.equal(result.result, "applied", JSON.stringify(result));
  return result;
}

function addWatch(controls: ControlBook, now: () => number, target: string, purpose: "research" | "all" = "research") {
  const text = "关注 " + target + " 的" + purpose + "用途";
  const result = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "watch:" + target + ":" + purpose,
    contentFingerprint: "fp:" + target + ":" + purpose, receivedAt: now(), text,
    incidentId: "inc:watch:" + target + ":" + purpose,
    controls: [{ kind: "watch", target, purpose, quote: text }],
    catalog: { targets: [{ id: target, label: target }], globalTargets: [], newSlots: [] },
  });
  assert.equal(result.results[0]?.result, "applied", JSON.stringify(result));
}

function addOwnerInterest(store: LayerStore, interests: InterestBook, now: () => number, label: string, text: string): string {
  const id = "interest:" + label + ":" + now();
  const registered = store.registerInbound({
    sourceNamespace: "pet", sourceMessageId: id, contentFingerprint: "fp:" + id, receivedAt: now(),
  });
  assert.equal(registered.outcome, "applied", JSON.stringify(registered));
  let event = registered.event!;
  const ready = store.setInboundStatus(event.id, event.revision, "ready");
  event = ready.event!;
  const committed = store.commitObservation({
    incidentId: "inc:" + id, inboundIds: [event.id],
    apply: (tx) => {
      interests.ingest(tx, {
        incidentId: "inc:" + id, eventId: event.id, text,
        interests: [{ label, signal: "explicit", quote: text }], feedback: [],
      });
    },
  });
  assert.equal(committed.outcome, "applied", JSON.stringify(committed));
  const topic = interests.topics({ subject: "owner" }).find((item) => item.label === label);
  assert.ok(topic, "owner interest topic " + label);
  return topic.topicId;
}

function addOwnIdea(interests: InterestBook, now: () => number, label: string): string {
  const ideaId = "idea:" + label;
  const result = interests.recordOwnIdea({
    ideaId, label, origin: "curiosity", novelty: 0.7, support: [], expiresAt: now() + 5 * DAY_MS,
  });
  assert.equal(result.outcome, "applied", JSON.stringify(result));
  return ideaId;
}

function sourceProvider(store: LayerStore, controls: ControlBook, adapter: LocalSourceAdapter, now: () => number): ResearchSourceProvider {
  return (context: ResearchSourceContext) => ({
    async check(plan, signal) {
      const policy = new SourcePolicy({
        subject: plan.subject, grantRevision: plan.grantRevision, grantTarget: context.grantTarget,
        allowedTerms: context.plan.terms, allowedSourceTypes: context.plan.sourceTypes,
        allowedOrigins: context.plan.origins, allowedSourceIds: context.plan.sourceIds,
        allowedTargets: context.plan.targets.map((target) => target.canonicalUrl),
        readWindow: context.plan.readWindow, applicableWindow: context.plan.applicableWindow,
        evaluateGrant: controlBookGrant(controls), now,
      });
      const runtime = new SourceRuntime({
        adapter, policy, meter: budgetSourceMeter(store, {}), now, jobId: context.invocationId,
      });
      return runtime.check(plan as unknown as SourceCheckPlan, signal);
    },
  });
}

function researchRig(t: TestContext, options: {
  at?: number; adapter?: LocalSourceAdapter; rules?: Partial<ResearchRules>;
  compute?: ResearchComputePort; model?: ResearchModelPort;
} = {}) {
  const env = newStore(t, { clock: fixedClock(options.at ?? FI) });
  const controls = new ControlBook(env.store, { now: env.now });
  const interests = new InterestBook(env.store, { now: env.now });
  env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const adapter = options.adapter ?? new LocalSourceAdapter();
  const build = (store: LayerStore, controlBook: ControlBook, interestBook: InterestBook) => new ResearchBook(store, {
    now: env.now, controls: controlBook, interests: interestBook,
    sources: sourceProvider(store, controlBook, adapter, env.now),
    rules: options.rules, compute: options.compute, model: options.model,
  } satisfies ResearchBookOptions);
  const book = build(env.store, controls, interests);
  const grant = (target: string, purpose: "research" | "opening" = "research", expiresAt?: number) =>
    addGrant(controls, env.now, target, purpose, expiresAt);
  const watch = (target: string, purpose: "research" | "all" = "research") => addWatch(controls, env.now, target, purpose);
  const ownerInterest = (label: string, text?: string) =>
    addOwnerInterest(env.store, interests, env.now, label, text ?? ("我一直对 " + label + " 很感兴趣"));
  const ownIdea = (label: string) => addOwnIdea(interests, env.now, label);
  const restart = () => {
    env.store.close();
    const store = env.open();
    const nextControls = new ControlBook(store, { now: env.now });
    const nextInterests = new InterestBook(store, { now: env.now });
    const nextBook = build(store, nextControls, nextInterests);
    t.after(() => { try { store.close(); } catch { /* already closed */ } });
    return { store, controls: nextControls, interests: nextInterests, book: nextBook };
  };
  return { ...env, adapter, controls, interests, book, grant, watch, ownerInterest, ownIdea, restart };
}

function budgetOf(store: LayerStore) {
  return store.transaction((tx) => usage(tx));
}

function fillBudget(store: LayerStore, meter: "external_read" | "opening_model" | "research_model", count: number, prefix: string): void {
  store.transaction((tx) => {
    for (let index = 0; index < count; index += 1) {
      const result = reserve(tx, { jobId: prefix, stepId: "step-" + index, meter, kind: "seed" });
      assert.equal(result.outcome, "applied", JSON.stringify(result));
    }
  });
}

test("IR-01.a: an authorized night research round finds and reads a new source without opening, and survives restart", async (t) => {
  const night = FI + 13 * hour; // 23:00 Asia/Shanghai: preview quiet hours.
  const beta = BETA + "/articles/b";
  const claimText = "Beta published an independent Titan update.";
  const adapter = new LocalSourceAdapter({
    candidates: [sourceCandidate(beta, { sourceId: "source-beta", family: "fam-beta", terms: ["Titan"] })],
    pages: [sourcePage(beta, {
      sourceId: "source-beta", family: "fam-beta", paragraphs: [claimText],
      claims: [{ id: "b1", text: claimText, quote: claimText }],
    })],
  });
  const rig = researchRig(t, { at: night, adapter });
  rig.grant("Q");
  rig.watch("Q");
  const registered = rig.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Titan has independent material",
    claims: [{ claimRef: "c1", text: claimText }],
    sourcePlan: {
      terms: ["Titan"], origins: [ALPHA, BETA], sourceIds: ["source-alpha", "source-beta"],
      readWindow: { from: night - hour, to: night + hour },
    },
  });
  assert.equal(registered.outcome, "applied", JSON.stringify(registered));
  const cycle = await rig.book.cycle();
  assert.equal(cycle.wake, "processed");
  assert.equal(cycle.steps.length, 1);
  assert.equal(cycle.steps[0]!.action, "source");
  assert.equal(cycle.steps[0]!.outcome, "found");
  assert.equal(adapter.searchLog.length, 1);
  assert.deepEqual(adapter.searchLog[0]!.terms, ["Titan"]);
  assert.equal(adapter.readLog.length, 1);
  assert.equal(adapter.readLog[0]!.canonicalUrl, beta);
  assert.equal(rig.book.claims("Q")[0]!.status, "partial");
  const findings = rig.book.findings("Q", { currentOnly: true });
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.version, 1);
  assert.match(findings[0]!.summary, /Beta published an independent Titan update/);
  const used = budgetOf(rig.store);
  assert.equal(used.byMeter.external_read.used, 2);
  assert.equal(used.byMeter.opening_model.used, 0);
  assert.equal(used.byMeter.opening_attempt.used, 0);
  assert.equal(used.byMeter.research_model.used, 0);
  // Restart at the same 23:00 instant: the completed round is not replayed.
  const restarted = rig.restart();
  const immediate = await restarted.book.cycle();
  assert.equal(immediate.wake, "idle");
  assert.equal(adapter.searchLog.length, 1);
  assert.equal(adapter.readLog.length, 1);
  const persisted = restarted.book.findings("Q", { currentOnly: true });
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0]!.version, 1);
  assert.equal(restarted.book.claims("Q")[0]!.status, "partial");
  assert.equal(restarted.book.question("Q")!.status, "waiting");
  // Next day the same public query may refresh; a repost in the same family still adds no independent support.
  rig.clock.at += DAY_MS;
  const next = await restarted.book.cycle();
  assert.equal(next.wake, "processed");
  assert.equal(restarted.book.claims("Q")[0]!.independentFamilies.length, 1);
  assert.equal(restarted.book.claims("Q")[0]!.status, "partial");
  assert.equal(restarted.book.findings("Q", { currentOnly: true }).length, 1);
});

test("IR-01.b: exhausted opening allowance does not block research; a closed night window or missing research grant makes zero external calls", async (t) => {
  const afternoon = FI + 4 * hour; // 14:00, opening allowance exhausted
  const beta = BETA + "/articles/b";
  const claimText = "Beta published an independent Titan update.";
  const adapter = new LocalSourceAdapter({
    candidates: [sourceCandidate(beta, { sourceId: "source-beta", family: "fam-beta", terms: ["Titan"] })],
    pages: [sourcePage(beta, {
      sourceId: "source-beta", family: "fam-beta", paragraphs: [claimText],
      claims: [{ id: "b1", text: claimText, quote: claimText }],
    })],
  });
  const rig = researchRig(t, { at: afternoon, adapter });
  rig.grant("Q");
  rig.watch("Q");
  fillBudget(rig.store, "opening_model", 40, "seed-opening");
  const exhausted = budgetOf(rig.store);
  assert.equal(exhausted.byMeter.opening_model.remaining, 0);
  assert.equal(exhausted.byMeter.research_model.remaining, 60);
  assert.equal(exhausted.byMeter.external_read.remaining, 12);
  rig.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Titan has independent material",
    claims: [{ claimRef: "c1", text: claimText }],
    sourcePlan: { terms: ["Titan"], origins: [ALPHA, BETA], sourceIds: ["source-alpha", "source-beta"] },
  });
  const cycle = await rig.book.cycle();
  assert.equal(cycle.steps[0]!.outcome, "found");
  assert.equal(adapter.searchLog.length, 1);
  assert.equal(adapter.readLog.length, 1);
  assert.equal(rig.book.claims("Q")[0]!.status, "partial");
  const after = budgetOf(rig.store);
  assert.equal(after.byMeter.opening_model.used, 40);
  assert.equal(after.byMeter.external_read.used, 2);
  assert.equal(after.byMeter.opening_attempt.used, 0);

  // Variant: 23:00 with no night read permission. Zero adapter I/O and a stable reason.
  const night = FI + 13 * hour;
  const nightAdapter = new LocalSourceAdapter({
    candidates: [sourceCandidate(beta, { sourceId: "source-beta", family: "fam-beta", terms: ["Titan"] })],
    pages: [sourcePage(beta, {
      sourceId: "source-beta", family: "fam-beta", paragraphs: [claimText],
      claims: [{ id: "b1", text: claimText, quote: claimText }],
    })],
  });
  const noNight = researchRig(t, { at: night, adapter: nightAdapter });
  noNight.grant("Q");
  noNight.watch("Q");
  noNight.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Titan has independent material",
    claims: [{ claimRef: "c1", text: claimText }],
    sourcePlan: {
      terms: ["Titan"], origins: [ALPHA, BETA], sourceIds: ["source-alpha", "source-beta"],
      readWindow: { from: night - 10 * hour, to: night - 2 * hour },
    },
  });
  const blocked = await noNight.book.cycle();
  assert.equal(blocked.steps.length, 1);
  assert.equal(blocked.steps[0]!.action, "wait");
  assert.equal(blocked.steps[0]!.outcome, "not_authorized");
  assert.equal(blocked.steps[0]!.reason, "outside_read_window");
  assert.equal(nightAdapter.searchLog.length, 0);
  assert.equal(nightAdapter.readLog.length, 0);
  assert.equal(budgetOf(noNight.store).byMeter.external_read.used, 0);
  assert.equal(noNight.book.question("Q")!.nextReason, "outside_read_window");
  assert.equal(noNight.book.question("Q")!.grantState, "valid");

  // Variant: no research grant at all. Zero adapter I/O and the grant reason.
  const noGrant = researchRig(t, { at: night, adapter: nightAdapter });
  noGrant.watch("Q");
  noGrant.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Titan has independent material",
    claims: [{ claimRef: "c1", text: claimText }],
    sourcePlan: {
      terms: ["Titan"], origins: [ALPHA, BETA], sourceIds: ["source-alpha", "source-beta"],
      readWindow: { from: night - hour, to: night + hour },
    },
  });
  const denied = await noGrant.book.cycle();
  assert.equal(denied.steps.length, 1);
  assert.equal(denied.steps[0]!.action, "denied");
  assert.equal(denied.steps[0]!.outcome, "not_authorized");
  assert.equal(denied.steps[0]!.reason, "grant_missing");
  assert.equal(nightAdapter.searchLog.length, 0);
  assert.equal(nightAdapter.readLog.length, 0);
  assert.equal(budgetOf(noGrant.store).byMeter.external_read.used, 0);
  assert.equal(noGrant.book.question("Q")!.grantState, "denied");
});

test("IR-02.c: a same-name Lulu topic never borrows the owner's research grant; out-of-scope sources stay candidates", async (t) => {
  const ownerUrl = ALPHA + "/articles/owner";
  const luluUrl = BETA + "/articles/lulu";
  const outUrl = EXTRA + "/articles/outside";
  const claimText = "Titan owner article confirms the finding.";
  const luluClaim = "Titan lulu article confirms the finding.";
  const adapter = new LocalSourceAdapter({
    candidates: [
      sourceCandidate(ownerUrl, { sourceId: "source-alpha", family: "fam-alpha", terms: ["Titan"] }),
      sourceCandidate(luluUrl, { sourceId: "source-beta", family: "fam-beta", terms: ["Titan"] }),
      sourceCandidate(outUrl, { sourceId: "source-extra", family: "fam-extra", terms: ["Titan"] }),
    ],
    pages: [
      sourcePage(ownerUrl, {
        sourceId: "source-alpha", family: "fam-alpha", paragraphs: [claimText],
        claims: [{ id: "o1", text: claimText, quote: claimText }],
      }),
      sourcePage(luluUrl, {
        sourceId: "source-beta", family: "fam-beta", paragraphs: [luluClaim],
        claims: [{ id: "l1", text: luluClaim, quote: luluClaim }],
      }),
      sourcePage(outUrl, {
        sourceId: "source-extra", family: "fam-extra", paragraphs: ["Extra source should stay a candidate."],
      }),
    ],
  });
  const rig = researchRig(t, { at: FI, adapter });
  const ownerTopic = rig.ownerInterest("Titan");
  const ideaId = rig.ownIdea("Titan");
  rig.book.registerQuestion({
    questionId: "owner-question", subjectKind: "owner_interest", subjectRef: ownerTopic, label: "Titan",
    hypothesis: "Titan has independent material", importance: 0.9,
    claims: [{ claimRef: "c1", text: claimText }],
    sourcePlan: { terms: ["Titan"], origins: [ALPHA], sourceIds: ["source-alpha"], domain: "science" },
  });
  rig.book.registerQuestion({
    questionId: "lulu-question", subjectKind: "lulu_own", subjectRef: ideaId, label: "Titan",
    hypothesis: "Lulu wonders about Titan", importance: 0.95,
    claims: [{ claimRef: "c1", text: luluClaim }],
    sourcePlan: { terms: ["Titan"], origins: [BETA], sourceIds: ["source-beta"], domain: "science" },
  });
  const noGrants = await rig.book.cycle();
  assert.equal(noGrants.steps.length, 2);
  for (const step of noGrants.steps) {
    assert.equal(step.action, "denied");
    assert.equal(step.outcome, "not_authorized");
    assert.equal(step.reason, "grant_missing");
  }
  assert.equal(adapter.searchLog.length, 0);
  assert.equal(adapter.readLog.length, 0);
  assert.equal(budgetOf(rig.store).byMeter.external_read.used, 0);
  // Grant only the owner topic; the same-name Lulu topic is still unauthorized.
  rig.grant(ownerTopic);
  rig.clock.at += hour;
  const scoped = await rig.book.cycle();
  const ownerStep = scoped.steps.find((step) => step.questionId === "owner-question");
  const luluStep = scoped.steps.find((step) => step.questionId === "lulu-question");
  assert.ok(ownerStep);
  assert.equal(ownerStep.outcome, "found");
  assert.ok(luluStep);
  assert.equal(luluStep.outcome, "not_authorized");
  assert.equal(luluStep.reason, "grant_missing");
  assert.equal(adapter.searchLog.length, 1);
  assert.equal(adapter.readLog.length, 1);
  assert.equal(adapter.readLog[0]!.canonicalUrl, ownerUrl);
  assert.equal(rig.book.claims("owner-question")[0]!.status, "partial");
  assert.equal(rig.book.claims("lulu-question")[0]!.status, "unknown");
  const round = rig.book.rounds("owner-question")[0]!;
  const outside = round.candidates.find((candidate) => candidate.canonicalUrl === outUrl);
  assert.ok(outside, "out-of-scope candidate is preserved on the round");
  assert.equal(outside!.verified, false);
  assert.equal(outside!.read, false);
  assert.equal(outside!.reason, "out_of_scope_source");
  const luluCandidate = round.candidates.find((candidate) => candidate.canonicalUrl === luluUrl);
  assert.ok(luluCandidate);
  assert.equal(luluCandidate!.read, false);
  assert.equal(budgetOf(rig.store).byMeter.external_read.used, 2);
  assert.equal(budgetOf(rig.store).byMeter.opening_model.used, 0);
});

test("IR-04.a: Q's source error does not block U; the gap survives restart and the old failure is not progress", async (t) => {
  const qBad = ALPHA + "/q/bad";
  const qGood = ALPHA + "/q/good";
  const uGood = ALPHA + "/u/good";
  const qClaim = "Q result is confirmed by an independent source.";
  const uClaim = "U result is new material.";
  const adapter = new LocalSourceAdapter({
    pages: [
      // qBad has no page: the adapter reports not_found.
      sourcePage(qGood, {
        sourceId: "source-alpha", family: "fam-alpha", paragraphs: [qClaim],
        claims: [{ id: "q1", text: qClaim, quote: qClaim }],
      }),
      sourcePage(uGood, {
        sourceId: "source-gamma", family: "fam-gamma", paragraphs: [uClaim],
        claims: [{ id: "u1", text: uClaim, quote: uClaim }],
      }),
    ],
  });
  const rig = researchRig(t, { at: FI, adapter });
  rig.grant("Q");
  rig.watch("Q");
  rig.grant("U");
  rig.watch("U");
  rig.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Q needs independent evidence",
    importance: 0.9, singleSourceOk: true, claims: [{ claimRef: "c1", text: qClaim }],
    sourcePlan: { origins: [ALPHA], sourceIds: ["source-alpha", "source-gamma"], targets: [{ canonicalUrl: qBad }, { canonicalUrl: qGood }] },
  });
  rig.book.registerQuestion({
    questionId: "U", subjectKind: "owner_watch", subjectRef: "U", hypothesis: "U has new material",
    importance: 0.8, singleSourceOk: true, claims: [{ claimRef: "c1", text: uClaim }],
    sourcePlan: { origins: [ALPHA], sourceIds: ["source-alpha", "source-gamma"], targets: [{ canonicalUrl: uGood }] },
  });
  const cycle = await rig.book.cycle();
  assert.equal(cycle.steps.length, 2);
  const qStep = cycle.steps.find((step) => step.questionId === "Q")!;
  const uStep = cycle.steps.find((step) => step.questionId === "U")!;
  assert.equal(qStep.action, "source");
  assert.equal(qStep.outcome, "incomplete");
  assert.equal(qStep.progress, false);
  assert.equal(uStep.outcome, "found");
  assert.equal(uStep.progress, true);
  assert.deepEqual(adapter.readLog.map((entry) => entry.canonicalUrl), [qBad, uGood]);
  const qBefore = rig.book.question("Q")!;
  assert.ok(qBefore.openRoundId);
  assert.ok(qBefore.cursor);
  assert.ok(qBefore.gapCount > 0);
  assert.equal(qBefore.lastProgressAt, null);
  assert.equal(qBefore.stallCount, 0);
  assert.equal(qBefore.lastReason, "not_found");
  assert.equal(qBefore.nextReason, "not_found");
  assert.equal(qBefore.nextTrigger, "source");
  const qRoundId = qBefore.openRoundId!;
  const qRounds = rig.book.rounds("Q");
  assert.equal(qRounds.length, 1);
  assert.equal(qRounds[0]!.status, "incomplete");
  assert.equal(qRounds[0]!.progress, false);
  assert.ok(qRounds[0]!.items.some((item) => item.state === "source_error"));
  assert.equal(rig.book.question("U")!.status, "closed");
  assert.equal(rig.book.findings("U", { currentOnly: true }).length, 1);
  // Restart: the cursor, gap and last reason are still there, and U's finding persists.
  const restarted = rig.restart();
  const qAfterRestart = restarted.book.question("Q")!;
  assert.equal(qAfterRestart.openRoundId, qRoundId);
  assert.equal(qAfterRestart.cursor, qBefore.cursor);
  assert.equal(qAfterRestart.lastReason, "not_found");
  assert.equal(qAfterRestart.nextTrigger, "source");
  assert.equal(restarted.book.findings("U", { currentOnly: true }).length, 1);
  assert.equal(adapter.readLog.length, 2);
  // Restart resumes the same round from the gap; the earlier failure is not counted as progress.
  rig.clock.at += HALF_HOUR;
  const resumed = await restarted.book.cycle();
  const resumedQ = resumed.steps.find((step) => step.questionId === "Q")!;
  assert.equal(resumedQ.roundId, qRoundId);
  assert.equal(resumedQ.outcome, "found");
  assert.equal(resumedQ.progress, true);
  assert.equal(adapter.readLog.length, 3);
  assert.equal(adapter.readLog[2]!.canonicalUrl, qGood);
  const qRoundsAfter = restarted.book.rounds("Q");
  assert.equal(qRoundsAfter.length, 1, "the same round resumed, no duplicate round");
  assert.equal(qRoundsAfter[0]!.roundId, qRoundId);
  assert.equal(qRoundsAfter[0]!.status, "completed");
  assert.equal(qRoundsAfter[0]!.progress, true);
  assert.ok(qRoundsAfter[0]!.items.some((item) => item.state === "source_error"));
  assert.equal(restarted.book.claims("Q")[0]!.status, "support");
  assert.equal(restarted.book.question("Q")!.status, "closed");
});

test("IR-04.c: with one external step left the highest-priority question runs, the other keeps its saved priority and is re-authorized next day", async (t) => {
  const urlA = ALPHA + "/a";
  const urlB = BETA + "/b";
  const urlC = GAMMA + "/c";
  const claimText = "Titan shared claim is confirmed.";
  const adapter = new LocalSourceAdapter({
    pages: [
      sourcePage(urlA, { sourceId: "source-alpha", family: "fam-alpha", paragraphs: [claimText], claims: [{ id: "a1", text: claimText, quote: claimText }] }),
      sourcePage(urlB, { sourceId: "source-beta", family: "fam-beta", paragraphs: [claimText], claims: [{ id: "b1", text: claimText, quote: claimText }] }),
      sourcePage(urlC, { sourceId: "source-gamma", family: "fam-gamma", paragraphs: [claimText], claims: [{ id: "c1", text: claimText, quote: claimText }] }),
    ],
  });
  const rig = researchRig(t, { at: FI, adapter });
  rig.grant("Q1");
  rig.watch("Q1");
  rig.grant("Q2");
  rig.watch("Q2");
  fillBudget(rig.store, "external_read", 11, "seed-ext");
  assert.equal(budgetOf(rig.store).byMeter.external_read.remaining, 1);
  rig.book.registerQuestion({
    questionId: "Q1", subjectKind: "owner_watch", subjectRef: "Q1", hypothesis: "Q1 needs two sources",
    importance: 0.9, claims: [{ claimRef: "c1", text: claimText }],
    sourcePlan: { origins: [ALPHA, GAMMA], sourceIds: ["source-alpha", "source-gamma"], targets: [{ canonicalUrl: urlA }, { canonicalUrl: urlC }] },
  });
  rig.book.registerQuestion({
    questionId: "Q2", subjectKind: "owner_watch", subjectRef: "Q2", hypothesis: "Q2 has one good source",
    importance: 0.5, singleSourceOk: true, claims: [{ claimRef: "c1", text: claimText }],
    sourcePlan: { origins: [BETA], sourceIds: ["source-beta"], targets: [{ canonicalUrl: urlB }] },
  });
  const dayOne = await rig.book.cycle();
  assert.equal(dayOne.steps.length, 2);
  assert.equal(dayOne.steps.filter((step) => step.action === "source").length, 1);
  assert.deepEqual(adapter.readLog.map((entry) => entry.canonicalUrl), [urlA]);
  assert.equal(budgetOf(rig.store).byMeter.external_read.used, 12);
  const q1 = rig.book.question("Q1")!;
  const q2 = rig.book.question("Q2")!;
  assert.equal(q1.opportunities, 1);
  assert.ok(q1.cursor);
  assert.equal(q2.opportunities, 0);
  assert.equal(q2.savedReason, "external_read_exhausted");
  assert.equal(q2.savedPriority, q2.priorityValue);
  const dayOneEnd = budgetOf(rig.store).day!.endsAt;
  assert.equal(q2.nextDue, dayOneEnd);
  // Next day: budget resets, the never-opportuned question is re-authorized and goes first.
  rig.clock.at = dayOneEnd;
  const dayTwo = await rig.book.cycle();
  const dayTwoQ2 = dayTwo.steps.find((step) => step.questionId === "Q2")!;
  assert.equal(dayTwoQ2.outcome, "found");
  assert.deepEqual(adapter.readLog.map((entry) => entry.canonicalUrl), [urlA, urlB, urlC]);
  assert.equal(rig.book.claims("Q2")[0]!.status, "support");
  assert.equal(rig.book.question("Q2")!.status, "closed");
  assert.equal(rig.book.claims("Q1")[0]!.status, "support");
  assert.equal(rig.book.question("Q1")!.status, "closed");
  assert.equal(budgetOf(rig.store).byMeter.external_read.used, 2);
});

test("IR-04.c revoked variant: next day the saved question is re-verified and a revoked question is never accessed", async (t) => {
  const urlA = ALPHA + "/a";
  const urlB = BETA + "/b";
  const urlC = GAMMA + "/c";
  const claimText = "Titan shared claim is confirmed.";
  const adapter = new LocalSourceAdapter({
    pages: [
      sourcePage(urlA, { sourceId: "source-alpha", family: "fam-alpha", paragraphs: [claimText], claims: [{ id: "a1", text: claimText, quote: claimText }] }),
      sourcePage(urlB, { sourceId: "source-beta", family: "fam-beta", paragraphs: [claimText], claims: [{ id: "b1", text: claimText, quote: claimText }] }),
      sourcePage(urlC, { sourceId: "source-gamma", family: "fam-gamma", paragraphs: [claimText], claims: [{ id: "c1", text: claimText, quote: claimText }] }),
    ],
  });
  const rig = researchRig(t, { at: FI, adapter });
  rig.grant("Q1");
  rig.watch("Q1");
  rig.grant("Q2");
  rig.watch("Q2");
  fillBudget(rig.store, "external_read", 11, "seed-ext");
  rig.book.registerQuestion({
    questionId: "Q1", subjectKind: "owner_watch", subjectRef: "Q1", hypothesis: "Q1 needs two sources",
    importance: 0.9, claims: [{ claimRef: "c1", text: claimText }],
    sourcePlan: { origins: [ALPHA, GAMMA], sourceIds: ["source-alpha", "source-gamma"], targets: [{ canonicalUrl: urlA }, { canonicalUrl: urlC }] },
  });
  rig.book.registerQuestion({
    questionId: "Q2", subjectKind: "owner_watch", subjectRef: "Q2", hypothesis: "Q2 has one good source",
    importance: 0.5, singleSourceOk: true, claims: [{ claimRef: "c1", text: claimText }],
    sourcePlan: { origins: [BETA], sourceIds: ["source-beta"], targets: [{ canonicalUrl: urlB }] },
  });
  await rig.book.cycle();
  assert.deepEqual(adapter.readLog.map((entry) => entry.canonicalUrl), [urlA]);
  const dayOneEnd = budgetOf(rig.store).day!.endsAt;
  // Revoke Q2's research permission before the next day.
  const revoked = rig.controls.observe({
    sourceNamespace: "pet", sourceMessageId: "owner-stop-q2", contentFingerprint: "fp-stop-q2", receivedAt: rig.clock.at,
    text: "停止 Q2 的研究", incidentId: "inc-stop-q2",
    controls: [{ kind: "stop", target: "Q2", purpose: "research", quote: "停止 Q2 的研究" }],
    catalog: { targets: [{ id: "Q2", label: "Q2" }], globalTargets: [], newSlots: [] },
  });
  assert.equal(revoked.results[0]?.result, "applied");
  rig.clock.at = dayOneEnd;
  const dayTwo = await rig.book.cycle();
  const dayTwoQ1 = dayTwo.steps.find((step) => step.questionId === "Q1")!;
  assert.equal(dayTwoQ1.action, "source");
  assert.equal(dayTwoQ1.outcome, "found");
  assert.deepEqual(adapter.readLog.map((entry) => entry.canonicalUrl), [urlA, urlC]);
  assert.equal(adapter.readLog.some((entry) => entry.canonicalUrl === urlB), false);
  // Q2 was re-verified before any access: it never got an opportunity and is denied.
  const dayTwoQ2 = rig.book.question("Q2")!;
  assert.equal(dayTwoQ2.grantState, "revoked");
  assert.match(dayTwoQ2.nextReason ?? "", /stop|revoked/);
  assert.equal(dayTwoQ2.opportunities, 0);
  assert.equal(rig.book.claims("Q2")[0]!.status, "unknown");
  assert.equal(rig.book.claims("Q1")[0]!.status, "support");
});

function recordStub(
  sourceId: string, family: string | null,
  laterResults: readonly { id: string; kind: string; observedAt: number; verified: boolean }[] = [],
): ResearchSourceRecord {
  return {
    sourceId, publisher: sourceId, role: "publisher", roleScope: [], canonicalUrl: ALPHA + "/stub/" + sourceId,
    origin: ALPHA, originFamily: family, lineage: "original", originalUrl: null, sourceType: "page",
    applicableAt: null, publishedAt: null, fetchedAt: FI, parserVersion: "parser-v1", version: "parser-v1:stub",
    contentFingerprint: "stub", normalizedText: "", excerpt: "", quotes: [], claims: [], laterResults,
  };
}

async function revocationScenario(t: TestContext, action: "stop" | "correct" | "forget") {
  const urlA = ALPHA + "/a";
  const urlB = GAMMA + "/b";
  const claimText = "Titan revocation claim is confirmed.";
  let controlResult: { results?: readonly { result: string }[] } | undefined;
  let fired = false;
  let rig: ReturnType<typeof researchRig>;
  const adapter = new LocalSourceAdapter({
    pages: [
      sourcePage(urlA, {
        sourceId: "source-alpha", family: "fam-alpha", paragraphs: [claimText],
        claims: [{ id: "a1", text: claimText, quote: claimText }],
      }),
      sourcePage(urlB, {
        sourceId: "source-gamma", family: "fam-gamma", paragraphs: [claimText],
        claims: [{ id: "b1", text: claimText, quote: claimText }],
        onRead: () => {
          if (fired) return;
          fired = true;
          const now = rig.clock.at;
          if (action === "stop") {
            controlResult = rig.controls.observe({
              sourceNamespace: "pet", sourceMessageId: "owner-stop", contentFingerprint: "fp-stop-q",
              receivedAt: now, text: "停止 Q 的研究", incidentId: "inc-stop-q",
              controls: [{ kind: "stop", target: "Q", purpose: "research", quote: "停止 Q 的研究" }],
              catalog: { targets: [{ id: "Q", label: "Q" }], globalTargets: [], newSlots: [] },
            });
          } else if (action === "correct") {
            controlResult = rig.controls.observe({
              sourceNamespace: "pet", sourceMessageId: "owner-correct", contentFingerprint: "fp-correct-q",
              receivedAt: now, text: "更正为 Q2 的研究", incidentId: "inc-correct-q",
              controls: [{ kind: "correct", target: "Q2", previous: "Q", purpose: "research", quote: "更正为 Q2 的研究" }],
              catalog: { targets: [{ id: "Q", label: "Q" }, { id: "Q2", label: "Q2" }], globalTargets: [], newSlots: [] },
            });
          } else {
            controlResult = rig.controls.observe({
              sourceNamespace: "pet", sourceMessageId: "owner-forget", contentFingerprint: "fp-forget-q",
              receivedAt: now, text: "忘掉 Q 的研究", incidentId: "inc-forget-q",
              controls: [{ kind: "forget", target: "Q", purpose: "research", quote: "忘掉 Q 的研究" }],
              catalog: { targets: [{ id: "Q", label: "Q" }], globalTargets: [], newSlots: [] },
            });
          }
        },
      }),
    ],
  });
  rig = researchRig(t, { at: FI, adapter });
  rig.grant("Q");
  rig.watch("Q");
  rig.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Q claim needs two sources",
    importance: 0.9, claims: [{ claimRef: "c1", text: claimText }],
    sourcePlan: {
      origins: [ALPHA, GAMMA], sourceIds: ["source-alpha", "source-gamma"],
      targets: [{ canonicalUrl: urlA }, { canonicalUrl: urlB }],
    },
  });
  return { rig, adapter, controlResult: () => controlResult, urlA, urlB, claimText };
}

test("IR-05.a: in-flight stop, correction and forgetting destroy late content, invalidate old evidence and settle cost once", async (t) => {
  for (const action of ["stop", "correct", "forget"] as const) {
    const scenario = await revocationScenario(t, action);
    const { rig, adapter } = scenario;
    const first = await rig.book.cycle();
    assert.equal(first.steps[0]!.outcome, "incomplete", action);
    assert.equal(rig.book.claims("Q")[0]!.status, "partial", action);
    assert.equal(rig.book.findings("Q", { currentOnly: true }).length, 1, action);
    assert.equal(rig.store.evidence().filter((entry) => entry.state === "current").length, 1, action);
    assert.equal(rig.store.derivedObjects().filter((entry) => entry.state === "current").length, 1, action);
    rig.clock.at += HALF_HOUR;
    const second = await rig.book.cycle();
    const control = scenario.controlResult();
    assert.ok(control, "the owner control was injected during the read: " + action);
    assert.equal(control!.results?.[0]?.result, "applied", action);
    assert.equal(second.steps[0]!.outcome, "revoked", action);
    assert.deepEqual(adapter.readLog.map((entry) => entry.canonicalUrl), [scenario.urlA, scenario.urlB], action);
    const used = budgetOf(rig.store);
    assert.equal(used.byMeter.external_read.used, 2, action);
    assert.equal(used.byMeter.external_read.settled, 2, action);
    assert.equal(used.byMeter.external_read.started, 0, action);
    assert.equal(used.byMeter.opening_model.used, 0, action);
    assert.equal(used.byMeter.research_model.used, 0, action);
    // The late B body was never written: no current finding, claim or evidence remains.
    assert.equal(rig.book.findings("Q", { currentOnly: true }).length, 0, action);
    for (const finding of rig.book.findings("Q")) {
      assert.equal(finding.state, "invalid", action);
      assert.equal(finding.summary, "", action);
    }
    assert.equal(rig.book.findings("Q").some((finding) => finding.summary.includes("revocation claim")), false, action);
    assert.equal(rig.book.evidence("Q", { currentOnly: true }).length, 0, action);
    const claim = rig.book.claims("Q")[0]!;
    assert.equal(claim.independentFamilies.length, 0, action);
    assert.equal(claim.status, "unknown", action);
    assert.equal(rig.book.question("Q")!.openRoundId, null, action);
    assert.notEqual(rig.book.question("Q")!.grantState, "valid", action);
    assert.equal(rig.store.evidence().filter((entry) => entry.factId === "c1").every((entry) => entry.state !== "current"), true, action);
    assert.equal(rig.store.derivedObjects().filter((entry) => entry.id.startsWith("research-claim")).every((entry) => entry.state !== "current"), true, action);
    // No replay of the completed/rejected read or round.
    rig.clock.at += 2 * hour;
    await rig.book.cycle();
    assert.equal(adapter.readLog.length, 2, action);
    assert.equal(adapter.searchLog.length, 0, action);
    assert.equal(budgetOf(rig.store).byMeter.external_read.used, 2, action);
  }
});

test("P06.c: two no-progress repost rounds trigger strategy review, strong counter-evidence triggers early, and no feasible step pauses", async (t) => {
  // Two consecutive no-progress rounds (after the first partial source) reach the review gate.
  const repostUrl = ALPHA + "/repost";
  const claimText = "Titan claim is true.";
  const repostAdapter = new LocalSourceAdapter({
    candidates: [sourceCandidate(repostUrl, { sourceId: "source-repost", family: "fam-repost", terms: ["Titan"] })],
    pages: [sourcePage(repostUrl, {
      sourceId: "source-repost", family: "fam-repost", paragraphs: [claimText],
      claims: [{ id: "r1", text: claimText, quote: claimText }],
    })],
  });
  const repostRig = researchRig(t, { at: FI, adapter: repostAdapter });
  repostRig.grant("Q");
  repostRig.watch("Q");
  repostRig.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Titan claim needs independent confirmation",
    claims: [{ claimRef: "c1", text: claimText }],
    sourcePlan: { terms: ["Titan"], origins: [ALPHA], sourceIds: ["source-repost"] },
  });
  const first = await repostRig.book.cycle();
  assert.equal(first.steps[0]!.progress, true);
  assert.equal(repostRig.book.claims("Q")[0]!.status, "partial");
  assert.equal(repostRig.book.strategyReviews("Q").length, 0);
  repostRig.clock.at += 25 * hour;
  const second = await repostRig.book.cycle();
  assert.equal(second.steps[0]!.progress, false);
  assert.equal(repostRig.book.claims("Q")[0]!.independentFamilies.length, 1);
  assert.equal(repostRig.book.question("Q")!.stallCount, 1);
  assert.equal(repostRig.book.strategyReviews("Q").length, 0);
  repostRig.clock.at += 24 * hour;
  const third = await repostRig.book.cycle();
  assert.equal(third.steps[0]!.progress, false);
  assert.equal(repostRig.book.question("Q")!.stallCount, 2);
  const reviews = repostRig.book.strategyReviews("Q");
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0]!.trigger, "two_stalled");
  assert.equal(reviews[0]!.decision, "wait");
  assert.equal(reviews[0]!.reason, "wait_for_source_refresh");
  assert.equal(reviewz(reviews[0]!.nextDue), true);
  assert.equal(repostRig.book.question("Q")!.status, "waiting");
  const searchesAfterReview = repostAdapter.searchLog.length;
  const immediate = await repostRig.book.cycle();
  assert.equal(immediate.wake, "idle");
  assert.equal(repostAdapter.searchLog.length, searchesAfterReview, "no automatic extra round before the review's next due");

  // Strong counter-evidence triggers the review after the first round.
  const counterUrl = ALPHA + "/counter";
  const counterAdapter = new LocalSourceAdapter({
    candidates: [sourceCandidate(counterUrl, { sourceId: "source-counter", family: "fam-counter", terms: ["Titan"] })],
    pages: [sourcePage(counterUrl, {
      sourceId: "source-counter", family: "fam-counter", paragraphs: ["Refutes: Titan claim is true."],
      claims: [{ id: "x1", text: "Refutes: Titan claim is true.", quote: "Refutes: Titan claim is true." }],
    })],
  });
  const counterRig = researchRig(t, { at: FI, adapter: counterAdapter });
  counterRig.grant("Q");
  counterRig.watch("Q");
  counterRig.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Titan claim needs independent confirmation",
    claims: [{ claimRef: "c1", text: claimText }, { claimRef: "c2", text: "Titan has independent confirmation." }],
    sourcePlan: { terms: ["Titan"], origins: [ALPHA], sourceIds: ["source-counter"] },
  });
  await counterRig.book.cycle();
  const early = counterRig.book.strategyReviews("Q");
  assert.equal(early.length, 1);
  assert.equal(early[0]!.trigger, "counter_evidence");
  assert.equal(early[0]!.decision, "change_hypothesis");
  assert.equal(counterRig.book.claims("Q").find((claim) => claim.claimRef === "c1")!.status, "refute");
  assert.equal(counterRig.book.claims("Q").find((claim) => claim.claimRef === "c2")!.status, "unknown");
  assert.equal(counterRig.book.question("Q")!.status, "paused");
  assert.equal(counterRig.book.rounds("Q").length, 1);

  // No feasible next step: after one partial repost source there is no alternative plan, so it pauses.
  const pauseAdapter = new LocalSourceAdapter({
    pages: [sourcePage(repostUrl, {
      sourceId: "source-repost", family: "fam-repost", paragraphs: [claimText],
      claims: [{ id: "r1", text: claimText, quote: claimText }],
    })],
  });
  const pauseRig = researchRig(t, { at: FI, adapter: pauseAdapter });
  pauseRig.grant("Q");
  pauseRig.watch("Q");
  pauseRig.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Titan claim needs independent confirmation",
    claims: [{ claimRef: "c1", text: claimText }],
    sourcePlan: { origins: [ALPHA], sourceIds: ["source-repost"], targets: [{ canonicalUrl: repostUrl }] },
  });
  await pauseRig.book.cycle();
  pauseRig.clock.at += hour;
  await pauseRig.book.cycle();
  const paused = pauseRig.book.strategyReviews("Q");
  assert.equal(paused.length, 1);
  assert.equal(paused[0]!.trigger, "no_feasible_plan");
  assert.equal(paused[0]!.decision, "pause");
  assert.equal(pauseRig.book.question("Q")!.status, "paused");
  const readsAtPause = pauseAdapter.readLog.length;
  for (let index = 0; index < 3; index += 1) {
    pauseRig.clock.at += hour;
    await pauseRig.book.cycle();
  }
  assert.equal(pauseAdapter.readLog.length, readsAtPause, "a paused question is not read again automatically");
});

function reviewz(nextDue: number | null): boolean {
  return nextDue !== null && Number.isFinite(nextDue);
}

test("P06.c closure: a closed topic reopens only for a current explicit watch and valid grant; a verified retraction reopens it", async (t) => {
  const goodUrl = ALPHA + "/good";
  const claimText = "Titan claim is true.";
  const makeAdapter = () => new LocalSourceAdapter({
    pages: [sourcePage(goodUrl, {
      sourceId: "source-good", family: "fam-good", paragraphs: [claimText],
      claims: [{ id: "g1", text: claimText, quote: claimText }],
    })],
  });
  const rig = researchRig(t, { at: FI, adapter: makeAdapter() });
  rig.grant("Q");
  rig.watch("Q");
  rig.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Titan claim can be verified",
    claims: [{ claimRef: "c1", text: claimText }], singleSourceOk: true,
    sourcePlan: { origins: [ALPHA], sourceIds: ["source-good"], targets: [{ canonicalUrl: goodUrl }] },
  });
  await rig.book.cycle();
  assert.equal(rig.book.question("Q")!.status, "closed");
  assert.equal(rig.book.reopenQuestion("Q", { trigger: "boredom" }).outcome, "denied");
  assert.equal(rig.book.reopenQuestion("Q", { trigger: "retraction" }).outcome, "applied");
  assert.equal(rig.book.question("Q")!.status, "open");
  assert.equal(rig.book.question("Q")!.reopenReason, "retraction");
  rig.clock.at += hour;
  await rig.book.cycle();
  assert.equal(rig.book.question("Q")!.status, "closed");
  // Expired grant: continuing watch does not reopen it.
  rig.clock.at = FI + 46 * DAY_MS;
  const expired = rig.book.reopenQuestion("Q", { trigger: "retraction" });
  assert.equal(expired.outcome, "denied");
  assert.equal(expired.reason, "grant_expired");

  // A Lulu own question never reopens, even with a valid grant.
  const luluRig = researchRig(t, { at: FI, adapter: makeAdapter() });
  const ideaId = luluRig.ownIdea("Titan");
  luluRig.grant(ideaId);
  luluRig.book.registerQuestion({
    questionId: "L", subjectKind: "lulu_own", subjectRef: ideaId, hypothesis: "Lulu question",
    claims: [{ claimRef: "c1", text: claimText }], singleSourceOk: true,
    sourcePlan: { origins: [ALPHA], sourceIds: ["source-good"], targets: [{ canonicalUrl: goodUrl }] },
  });
  await luluRig.book.cycle();
  assert.equal(luluRig.book.question("L")!.status, "closed");
  const luluReopen = luluRig.book.reopenQuestion("L", { trigger: "retraction" });
  assert.equal(luluReopen.outcome, "denied");
  assert.equal(luluReopen.reason, "only_owner_watch_reopens");

  // A verified retraction after closure reopens an owner watch topic; preferences and
  // unverified results do not.
  const autoRig = researchRig(t, { at: FI, adapter: makeAdapter() });
  autoRig.grant("Q");
  autoRig.watch("Q");
  autoRig.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Titan claim can be verified",
    claims: [{ claimRef: "c1", text: claimText }], singleSourceOk: true,
    sourcePlan: { origins: [ALPHA], sourceIds: ["source-good"], targets: [{ canonicalUrl: goodUrl }] },
  });
  await autoRig.book.cycle();
  assert.equal(autoRig.book.question("Q")!.status, "closed");
  autoRig.clock.at += hour;
  const preference = recordStub("source-good", "fam-good", [{ id: "pref", kind: "preference", observedAt: FI, verified: true }]);
  assert.deepEqual(autoRig.book.recordLaterResults([preference]).reopened, []);
  const unverified = recordStub("source-good", "fam-good", [{ id: "retract-unverified", kind: "retraction", observedAt: FI, verified: false }]);
  assert.deepEqual(autoRig.book.recordLaterResults([unverified]).reopened, []);
  assert.equal(autoRig.book.question("Q")!.status, "closed");
  const retraction = recordStub("source-good", "fam-good", [{ id: "retract-1", kind: "retraction", observedAt: FI + hour, verified: true }]);
  const result = autoRig.book.recordLaterResults([retraction]);
  assert.deepEqual(result.reopened, ["Q"]);
  assert.equal(autoRig.book.question("Q")!.status, "open");
  assert.equal(autoRig.book.question("Q")!.reopenReason, "retraction");
});

test("research source reputation changes only from verified, evidence-like later results", async (t) => {
  const rig = researchRig(t, { at: FI });
  assert.equal(rig.book.reputation("source-x"), undefined);
  const mixed = recordStub("source-x", "fam-x", [
    { id: "pref", kind: "preference", observedAt: FI, verified: true },
    { id: "noreply", kind: "no_reply", observedAt: FI, verified: true },
    { id: "silence", kind: "silence", observedAt: FI, verified: true },
    { id: "repost", kind: "repost", observedAt: FI, verified: true },
    { id: "confirm", kind: "confirmation", observedAt: FI, verified: true },
    { id: "correction", kind: "correction", observedAt: FI, verified: true },
    { id: "unverified", kind: "retraction", observedAt: FI, verified: false },
  ]);
  const recorded = rig.book.recordLaterResults([mixed]);
  assert.equal(recorded.events, 2);
  const reputation = rig.book.reputation("source-x")!;
  assert.equal(reputation.events, 2);
  assert.equal(reputation.positive, 1);
  assert.equal(reputation.negative, 1);
  assert.equal(reputation.score, 0.5);
  // Preferences alone leave the source unknown.
  rig.book.recordLaterResults([recordStub("source-y", "fam-y", [
    { id: "pref", kind: "preference", observedAt: FI, verified: true },
    { id: "unreply", kind: "no_response", observedAt: FI, verified: true },
  ])]);
  assert.equal(rig.book.reputation("source-y"), undefined);
  // A verified retraction lowers trust; a replay is idempotent and does not double count.
  rig.book.recordLaterResults([recordStub("source-z", "fam-z", [{ id: "retract", kind: "retraction", observedAt: FI, verified: true }])]);
  assert.equal(rig.book.reputation("source-z")!.score, 0.2);
  rig.book.recordLaterResults([recordStub("source-z", "fam-z", [{ id: "retract", kind: "retraction", observedAt: FI, verified: true }])]);
  assert.equal(rig.book.reputation("source-z")!.events, 1);
});

test("research evidence rules: unknown origins, out-of-scope official roles and same-family reposts add no independent support", async (t) => {
  const claimText = "Titan claim is true.";
  // Unknown origin: no evidence and no vote.
  const unknownUrl = ALPHA + "/unknown";
  const unknownRig = researchRig(t, { at: FI, adapter: new LocalSourceAdapter({
    pages: [sourcePage(unknownUrl, {
      sourceId: "source-unknown", family: null, lineage: "unknown", paragraphs: [claimText],
      claims: [{ id: "u1", text: claimText, quote: claimText }],
    })],
  }) });
  unknownRig.grant("Q"); unknownRig.watch("Q");
  unknownRig.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Titan claim",
    claims: [{ claimRef: "c1", text: claimText }], singleSourceOk: true,
    sourcePlan: { origins: [ALPHA], sourceIds: ["source-unknown"], targets: [{ canonicalUrl: unknownUrl }] },
  });
  await unknownRig.book.cycle();
  assert.equal(unknownRig.book.claims("Q")[0]!.status, "unknown");
  assert.equal(unknownRig.store.evidence().filter((entry) => entry.state === "current").length, 0);
  assert.equal(unknownRig.book.evidence("Q", { currentOnly: true }).length, 0);
  // Official role outside its declared scope: no vote.
  const officialUrl = ALPHA + "/official";
  const outOfScope = researchRig(t, { at: FI, adapter: new LocalSourceAdapter({
    pages: [sourcePage(officialUrl, {
      sourceId: "source-official", family: "fam-official", role: "official", roleScope: ["finance"],
      paragraphs: [claimText], claims: [{ id: "f1", text: claimText, quote: claimText }],
    })],
  }) });
  outOfScope.grant("Q"); outOfScope.watch("Q");
  outOfScope.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Titan health claim",
    claims: [{ claimRef: "c1", text: claimText }], singleSourceOk: true,
    sourcePlan: { origins: [ALPHA], sourceIds: ["source-official"], targets: [{ canonicalUrl: officialUrl }], domain: "health" },
  });
  await outOfScope.book.cycle();
  assert.equal(outOfScope.book.claims("Q")[0]!.status, "unknown");
  assert.equal(outOfScope.store.evidence().filter((entry) => entry.state === "current").length, 0);
  // Official role inside its scope applies; singleSourceOk allows one independent family.
  const inScope = researchRig(t, { at: FI, adapter: new LocalSourceAdapter({
    pages: [sourcePage(officialUrl, {
      sourceId: "source-official", family: "fam-official", role: "official", roleScope: ["health"],
      paragraphs: [claimText], claims: [{ id: "f1", text: claimText, quote: claimText }],
    })],
  }) });
  inScope.grant("Q"); inScope.watch("Q");
  inScope.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Titan health claim",
    claims: [{ claimRef: "c1", text: claimText }], singleSourceOk: true,
    sourcePlan: { origins: [ALPHA], sourceIds: ["source-official"], targets: [{ canonicalUrl: officialUrl }], domain: "health" },
  });
  await inScope.book.cycle();
  assert.equal(inScope.book.claims("Q")[0]!.status, "support");
  // Two reposts in one origin family count once: partial, not support, under the default two-family threshold.
  const repostA = ALPHA + "/repost-a";
  const repostB = ALPHA + "/repost-b";
  const familyRig = researchRig(t, {
    at: FI, rules: { maxReadsPerRound: 4 },
    adapter: new LocalSourceAdapter({ pages: [
      sourcePage(repostA, { sourceId: "source-a", family: "fam-shared", lineage: "repost", role: "repost", paragraphs: [claimText], claims: [{ id: "a1", text: claimText, quote: claimText }] }),
      sourcePage(repostB, { sourceId: "source-b", family: "fam-shared", lineage: "repost", role: "repost", paragraphs: [claimText], claims: [{ id: "b1", text: claimText, quote: claimText }] }),
    ] }),
  });
  familyRig.grant("Q"); familyRig.watch("Q");
  familyRig.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Titan claim",
    claims: [{ claimRef: "c1", text: claimText }],
    sourcePlan: { origins: [ALPHA], sourceIds: ["source-a", "source-b"], targets: [{ canonicalUrl: repostA }, { canonicalUrl: repostB }] },
  });
  await familyRig.book.cycle();
  const familyClaim = familyRig.book.claims("Q")[0]!;
  assert.equal(familyClaim.status, "partial");
  assert.deepEqual(familyClaim.independentFamilies, ["fam-shared"]);
  assert.equal(familyRig.store.evidence().filter((entry) => entry.state === "current").length, 2);
});

test("research model advice is budgeted before the call and discarded when permission is revoked in flight", async (t) => {
  let rig: ReturnType<typeof researchRig>;
  const requests: ResearchModelRequest[] = [];
  let startedDuringAdvice = -1;
  const model: ResearchModelPort = {
    async advise(request) {
      requests.push(request);
      startedDuringAdvice = budgetOf(rig.store).byMeter.research_model.started;
      const stop = rig.controls.observe({
        sourceNamespace: "pet", sourceMessageId: "owner-stop-model", contentFingerprint: "fp-stop-model",
        receivedAt: rig.clock.at, text: "停止 Q 的研究", incidentId: "inc-stop-model",
        controls: [{ kind: "stop", target: "Q", purpose: "research", quote: "停止 Q 的研究" }],
        catalog: { targets: [{ id: "Q", label: "Q" }], globalTargets: [], newSlots: [] },
      });
      assert.equal(stop.results[0]?.result, "applied");
      return { decision: "finish", reason: "model wants to finish", finding: "discard me" };
    },
  };
  const counterUrl = ALPHA + "/counter-model";
  const claimText = "Titan claim is true.";
  const adapter = new LocalSourceAdapter({
    candidates: [sourceCandidate(counterUrl, { sourceId: "source-counter", family: "fam-counter", terms: ["Titan"] })],
    pages: [sourcePage(counterUrl, {
      sourceId: "source-counter", family: "fam-counter", paragraphs: ["Refutes: Titan claim is true."],
      claims: [{ id: "x1", text: "Refutes: Titan claim is true.", quote: "Refutes: Titan claim is true." }],
    })],
  });
  rig = researchRig(t, { at: FI, adapter, model });
  rig.grant("Q");
  rig.watch("Q");
  rig.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Titan claim needs independent confirmation",
    claims: [{ claimRef: "c1", text: claimText }, { claimRef: "c2", text: "Titan has independent confirmation." }],
    sourcePlan: { terms: ["Titan"], origins: [ALPHA], sourceIds: ["source-counter"] },
  });
  const cycle = await rig.book.cycle();
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.kind, "strategy_review");
  assert.equal(requests[0]!.trigger, "counter_evidence");
  assert.equal(startedDuringAdvice, 1, "research_model was started before the model call");
  assert.equal(cycle.steps[0]!.modelCalls, 1);
  const used = budgetOf(rig.store);
  assert.equal(used.byMeter.research_model.used, 1);
  assert.equal(used.byMeter.research_model.settled, 1);
  assert.equal(used.byMeter.research_model.started, 0);
  assert.equal(used.byMeter.external_read.used, 2);
  assert.equal(used.byMeter.opening_model.used, 0);
  // The model's "finish" advice was not written: the stop invalidated the round and its evidence.
  assert.equal(rig.book.strategyReviews("Q").length, 0);
  assert.equal(rig.book.question("Q")!.status, "waiting");
  assert.notEqual(rig.book.question("Q")!.grantState, "valid");
  assert.equal(rig.book.findings("Q", { currentOnly: true }).length, 0);
  assert.equal(rig.book.claims("Q").every((claim) => claim.status === "unknown"), true);
  // No replay of the model call.
  rig.clock.at += 2 * hour;
  await rig.book.cycle();
  assert.equal(requests.length, 1);
  assert.equal(budgetOf(rig.store).byMeter.research_model.used, 1);
});

test("W05 compute research.plan is advice only; unavailable Python falls back to the deterministic TS path", async (t) => {
  const goodUrl = ALPHA + "/good";
  const claimText = "Titan claim is true.";
  const calls: string[] = [];
  const readingCompute: ResearchComputePort = {
    available: (operation) => operation === "research.plan",
    async submit(input) {
      calls.push(input.operation);
      const advice: ResearchComputeAdvice = {
        status: "ok",
        payload: {
          questionRef: "q", action: "read", gapRef: null, targetRef: null, expectedGain: "new_primary",
          exitCondition: "claim_supported", usedRoots: [],
        },
      };
      return advice;
    },
  };
  const rig = researchRig(t, {
    at: FI, compute: readingCompute,
    adapter: new LocalSourceAdapter({ pages: [sourcePage(goodUrl, {
      sourceId: "source-good", family: "fam-good", paragraphs: [claimText],
      claims: [{ id: "g1", text: claimText, quote: claimText }],
    })] }),
  });
  rig.grant("Q"); rig.watch("Q");
  // Both a public query and a known target are feasible; compute advice chooses the target read.
  rig.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Titan claim",
    claims: [{ claimRef: "c1", text: claimText }], singleSourceOk: true,
    sourcePlan: { terms: ["Titan"], origins: [ALPHA], sourceIds: ["source-good"], targets: [{ canonicalUrl: goodUrl }] },
  });
  const cycle = await rig.book.cycle();
  assert.equal(cycle.steps[0]!.outcome, "found");
  assert.deepEqual(calls, ["research.plan"]);
  assert.equal(rig.adapter.searchLog.length, 0, "the compute advice narrowed the step to the target read");
  assert.deepEqual(rig.adapter.readLog.map((entry) => entry.canonicalUrl), [goodUrl]);
  assert.equal(rig.book.claims("Q")[0]!.status, "support");

  // Python unavailable: the TS fallback still performs the authorized search.
  const beta = BETA + "/b";
  const fallbackCalls: string[] = [];
  const unavailableCompute: ResearchComputePort = {
    available: () => true,
    async submit(input) {
      fallbackCalls.push(input.operation);
      const result = fallbackCompute(input.operation, input.payload);
      if (!result.ok) return { status: "invalid", reason: result.reason };
      return { status: "ok", payload: result.payload };
    },
  };
  const fallbackRig = researchRig(t, {
    at: FI, compute: unavailableCompute,
    adapter: new LocalSourceAdapter({
      candidates: [sourceCandidate(beta, { sourceId: "source-beta", family: "fam-beta", terms: ["Titan"] })],
      pages: [sourcePage(beta, {
        sourceId: "source-beta", family: "fam-beta", paragraphs: [claimText],
        claims: [{ id: "b1", text: claimText, quote: claimText }],
      })],
    }),
  });
  fallbackRig.grant("Q"); fallbackRig.watch("Q");
  fallbackRig.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Titan claim",
    claims: [{ claimRef: "c1", text: claimText }],
    sourcePlan: { terms: ["Titan"], origins: [BETA], sourceIds: ["source-beta"] },
  });
  const fallback = await fallbackRig.book.cycle();
  assert.equal(fallback.steps[0]!.outcome, "found");
  assert.deepEqual(fallbackCalls, ["research.plan"]);
  assert.equal(fallbackRig.adapter.searchLog.length, 1);
  assert.equal(fallbackRig.adapter.readLog.length, 1);
});


test("layer-10 research is an explicit opt-in on Initiative and is not gated by preview opening state", async (t) => {
  const calls: { aborts: number; resets: number; cycles: number } = { aborts: 0, resets: 0, cycles: 0 };
  const research = {
    async cycle() {
      calls.cycles += 1;
      return { wake: "processed" as const, steps: [], reasons: [] };
    },
    abort() { calls.aborts += 1; },
    sessionReset() { calls.resets += 1; },
  };
  const engine = new Initiative({
    owner: "owner-A", sessionKey: "agent:lulu:main", file: privateFile(t), now: () => start, research,
  });
  t.after(() => engine.close());
  const result = await engine.researchCycle();
  assert.equal(result.wake, "processed");
  assert.equal(calls.cycles, 1);
  // No host attention callback is needed: research does not ask to open.
  const preview = new Initiative({
    owner: "owner-A", sessionKey: "agent:lulu:main", file: privateFile(t), now: () => start,
  });
  t.after(() => preview.close());
  const disabled = await preview.researchCycle();
  assert.equal(disabled.wake, "idle");
  assert.deepEqual(disabled.reasons, ["disabled"]);
  engine.close();
  assert.ok(calls.aborts >= 1, "closing an Initiative aborts its injected research scheduler");
});


test("an empty research queue makes zero external or model calls and does not touch opening budget", async (t) => {
  let modelCalls = 0;
  const model: ResearchModelPort = {
    async advise() { modelCalls += 1; return null; },
  };
  const rig = researchRig(t, { at: FI, model, adapter: new LocalSourceAdapter({}) });
  const result = await rig.book.cycle();
  assert.equal(result.wake, "idle");
  assert.equal(result.steps.length, 0);
  assert.equal(modelCalls, 0);
  const used = budgetOf(rig.store);
  assert.equal(used.byMeter.external_read.used, 0);
  assert.equal(used.byMeter.research_model.used, 0);
  assert.equal(used.byMeter.opening_model.used, 0);
  assert.equal(used.byMeter.opening_attempt.used, 0);
  assert.equal(rig.adapter.searchLog.length + rig.adapter.readLog.length, 0);
});


test("an explicit opening watch plus a separate research grant authorizes research without enabling openings", async (t) => {
  const goodUrl = ALPHA + "/good";
  const claimText = "Titan opening-watch claim is true.";
  const adapter = new LocalSourceAdapter({
    pages: [sourcePage(goodUrl, {
      sourceId: "source-good", family: "fam-good", paragraphs: [claimText],
      claims: [{ id: "g1", text: claimText, quote: claimText }],
    })],
  });
  const rig = researchRig(t, { at: FI, adapter });
  // An opening-purpose watch: the research grant is the only permission for network access.
  const openingWatch = rig.controls.observe({
    sourceNamespace: "pet", sourceMessageId: "watch-opening", contentFingerprint: "fp-watch-opening",
    receivedAt: rig.clock.at, text: "关注 Q 的开场推送", incidentId: "inc-watch-opening",
    controls: [{ kind: "watch", target: "Q", purpose: "opening", quote: "关注 Q 的开场推送" }],
    catalog: { targets: [{ id: "Q", label: "Q" }], globalTargets: [], newSlots: [] },
  });
  assert.equal(openingWatch.results[0]?.result, "applied");
  // Without a research grant, the opening watch alone cannot research.
  rig.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Titan claim",
    claims: [{ claimRef: "c1", text: claimText }], singleSourceOk: true,
    sourcePlan: { origins: [ALPHA], sourceIds: ["source-good"], targets: [{ canonicalUrl: goodUrl }] },
  });
  const denied = await rig.book.cycle();
  assert.equal(denied.steps[0]!.reason, "grant_missing");
  assert.equal(adapter.readLog.length, 0);
  // Granting research permission authorizes the research step; opening budgets stay zero.
  rig.grant("Q");
  rig.clock.at += hour;
  const cycle = await rig.book.cycle();
  assert.equal(cycle.steps[0]!.outcome, "found");
  assert.equal(adapter.readLog.length, 1);
  const used = budgetOf(rig.store);
  assert.equal(used.byMeter.opening_model.used, 0);
  assert.equal(used.byMeter.opening_attempt.used, 0);
  assert.equal(used.byMeter.external_read.used, 1);
});
