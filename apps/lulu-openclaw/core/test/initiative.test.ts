import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, Initiative, InterestBook, LayerStore, OpeningBook, ReflectionBook,
  type Host, type Opening, type OpeningCandidateInput, type OpeningCandidateRecord,
  type OpeningCandidateValue, type OpeningCompareInput, type OpeningCompareResult,
  type OpeningComparisonView, type OpeningModelPort, type OpeningModelReply, type OpeningOrigin,
  type OpeningReadRef, type OpeningRules, type OpeningSupportRef, type OpeningTimingInput,
} from "../index.ts";
import { configureBudget, ensureBudget, usage } from "../budget/index.ts";

import { first, scope, start, watch } from "./support.ts";
import { fixedClock, newStore } from "./store-support.ts";

test("an actual owner turn may be classified asynchronously, once", (t) => {
  const engine = new Initiative({ ...scope, file: ":memory:", now: () => start });
  t.after(() => engine.close());
  assert.equal(engine.observe({ ...first, source: "assistant" }, [watch]), "ignored");
  assert.equal(engine.observe({ ...first, owner: "someone-else" }, [watch]), "ignored");
  assert.equal(engine.observe(first), "pending");
  assert.equal(engine.pending(), 1);
  assert.equal(engine.apply(first, [watch]), "applied");
  assert.equal(engine.apply(first, [watch]), "duplicate");
  assert.equal(engine.pending(), 0);
  assert.deepEqual(engine.list().map((i) => i.topic), ["可解释性"]);
});

test("no opening is possible while an owner correction is outstanding", async (t) => {
  const now = start + 3_600_000;
  const engine = new Initiative({ ...scope, file: ":memory:", now: () => now });
  t.after(() => engine.close());
  const sent: Opening[] = [];
  const host: Host = {
    attention: () => "idle",
    decide: () => ({ action: "say", text: "继续聊上次的问题吗？" }),
    publish: (opening) => { sent.push(opening); return "accepted"; },
  };
  engine.observe(first, [{ ...watch, action: "followup" }]);
  const pending = { ...first, id: "two", at: start + 1, text: "停止关注可解释性" };
  engine.observe(pending);
  engine.observe({ ...first, id: "three", at: start + 2, text: "好的" }, []);
  assert.equal(engine.pending(), 1);
  assert.equal(await engine.cycle(host), "deferred");
  engine.apply(pending, [{ action: "stop", topic: watch.topic, excerpt: pending.text }]);
  assert.equal(await engine.cycle(host), "idle");
  assert.deepEqual(sent, []);
});


// ============================================================================
// W10: qualified candidate competition and timing (C10, E1).
// Fixtures are synthetic: fixed clock, temporary W01 SQLite, scripted model
// decisions/attention/activity and synthetic candidates. No real model,
// provider, network, WeChat or personal data is touched.
// ============================================================================

const W10_HOUR = 3_600_000;
const W10_MINUTE = 60_000;
const W10_DAY = 24 * W10_HOUR;
const FI = Date.parse("2027-01-04T02:00:00Z"); // 2027-01-04 10:00 Asia/Shanghai
const T0 = Date.parse("2027-01-05T00:00:00Z"); // 2027-01-05 08:00 Asia/Shanghai

interface OpeningRigOptions {
  at?: number;
  rules?: Partial<OpeningRules>;
  socialEnabled?: boolean;
  experienceMode?: "enabled" | "disabled";
  reflectionMode?: "enabled" | "disabled";
  withReflection?: boolean;
  withInterests?: boolean;
}

function openingRig(t: TestContext, options: OpeningRigOptions = {}) {
  const env = newStore(t, { clock: fixedClock(options.at ?? FI) });
  env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const controls = new ControlBook(env.store, { now: env.now });
  const interests = new InterestBook(env.store, { now: env.now });
  const reflection = new ReflectionBook(env.store, {
    now: env.now, experienceMode: options.reflectionMode ?? "enabled",
  });
  const build = (store: LayerStore) => new OpeningBook({
    store,
    now: env.now,
    controls: new ControlBook(store, { now: env.now }),
    ...(options.withInterests === false ? {} : { interests }),
    ...(options.withReflection === false ? {} : { reflection }),
    rules: options.rules,
    socialEnabled: options.socialEnabled,
    experienceMode: options.experienceMode,
  });
  const book = build(env.store);
  const restart = () => {
    env.store.close();
    const store = env.open();
    t.after(() => { try { store.close(); } catch { /* already closed */ } });
    return { store, controls: new ControlBook(store, { now: env.now }), book: build(store) };
  };
  return { ...env, controls, interests, reflection, book, restart };
}

type OpeningRig = ReturnType<typeof openingRig>;

function grantOpening(controls: ControlBook, at: number, target: string, expiresAt = at + 30 * W10_DAY): void {
  const result = controls.grant({
    target, purpose: "opening", evidence: { eventId: "grant:" + target, quote: "授权 " + target },
    expiresAt,
  });
  assert.equal(result.result, "applied", JSON.stringify(result));
}

function evidenceRoot(
  rig: { store: LayerStore; clock: { at: number } },
  options: { rootId: string; at?: number; expiresAt?: number; purpose?: string },
): { id: string; revision: number } {
  const at = options.at ?? rig.clock.at;
  const evidence = rig.store.transaction((tx) => {
    const result = tx.recordContribution({
      rootType: "synthetic_source", rootId: options.rootId, rootVersion: "v1",
      purpose: options.purpose ?? "opening", subjectId: "synthetic", factId: options.rootId,
      occurredAt: at, expiresAt: options.expiresAt ?? at + 30 * W10_DAY,
    });
    assert.equal(result.outcome, "applied", JSON.stringify(result));
    return result.evidence!;
  });
  return { id: evidence.id, revision: evidence.revision };
}

interface CandidateOptions {
  id: string;
  origin?: OpeningOrigin;
  target?: string;
  classId?: string;
  contentKey?: string;
  contentEventId?: string;
  version?: string;
  validUntil?: number;
  title?: string;
  body?: string;
  value?: Partial<OpeningCandidateValue>;
  factual?: boolean;
  social?: boolean;
  granted?: boolean;
  support?: readonly { id: string; revision: number }[];
  reads?: readonly OpeningReadRef[];
  evidenceExpiresAt?: number;
}

function addCandidate(rig: OpeningRig, options: CandidateOptions): OpeningCandidateRecord {
  const at = rig.clock.at;
  const target = options.target ?? ("T:" + options.id);
  if (options.granted !== false) grantOpening(rig.controls, at, target);
  const factual = options.factual ?? true;
  let supportGroups: OpeningSupportRef[][] = [];
  let requiredReads: OpeningReadRef[] = [];
  const sourceVersions: Record<string, string> = {};
  if (factual || options.support || options.reads) {
    if (options.support) {
      supportGroups = [options.support.map((member) => ({
        kind: "evidence" as const, id: member.id, revision: member.revision,
      }))];
    } else if (factual) {
      const evidence = evidenceRoot(rig, {
        rootId: "ev:" + options.id + ":" + at, at,
        expiresAt: options.evidenceExpiresAt ?? at + 30 * W10_DAY,
      });
      supportGroups = [[{ kind: "evidence", id: evidence.id, revision: evidence.revision }]];
    }
    requiredReads = [...(options.reads ?? (factual ? [{ sourceId: "src:" + options.id, version: "v1" }] : []))];
    for (const read of requiredReads) sourceVersions[read.sourceId] = read.version;
  }
  const origin: OpeningOrigin = options.origin ?? "owner_update";
  const classId = options.classId ?? (origin === "social" ? "social" : origin);
  const input: OpeningCandidateInput = {
    contentEventId: options.contentEventId ?? ("ce:" + options.id),
    version: options.version ?? "v1",
    origin,
    target,
    contentKey: options.contentKey ?? ("ck:" + options.id),
    classId,
    ...(options.social !== undefined ? { social: options.social } : {}),
    factual,
    validUntil: options.validUntil ?? (at + 5 * W10_DAY),
    sourceVersions,
    supportGroups,
    requiredGrants: [{ target, purpose: "opening" }],
    requiredReads,
    title: options.title ?? ("标题 " + options.id),
    body: options.body ?? ("内容 " + options.id),
    value: options.value,
  };
  const result = rig.book.registerCandidate(input);
  assert.equal(result.outcome, "applied", JSON.stringify(result));
  return result.candidate!;
}

function idleTiming(at: number, overrides: Partial<OpeningTimingInput> = {}): OpeningTimingInput {
  return { attention: "idle", lastOwnerActivityAt: at - W10_HOUR, ...overrides };
}

function scriptedModel(replies: readonly OpeningModelReply[] | ((view: OpeningComparisonView, call: number) => OpeningModelReply)) {
  const calls: OpeningComparisonView[] = [];
  const model: OpeningModelPort = (view) => {
    const call = calls.length;
    calls.push(view);
    return typeof replies === "function"
      ? replies(view, call)
      : replies[Math.min(call, replies.length - 1)] ?? { action: "skip" };
  };
  return { model, calls };
}

async function compareAt(
  rig: OpeningRig,
  at: number,
  model: OpeningModelPort,
  timing?: OpeningTimingInput,
): Promise<OpeningCompareResult> {
  rig.clock.at = at;
  const input: OpeningCompareInput = { now: at, timing: timing ?? idleTiming(at), model };
  return rig.book.compare(input);
}

function budgetOf(store: LayerStore) {
  return store.transaction((tx) => usage(tx));
}

function addOwnerInterest(store: LayerStore, interests: InterestBook, now: number, label: string, text: string): string {
  const id = "interest:" + label + ":" + now;
  const registered = store.registerInbound({
    sourceNamespace: "pet", sourceMessageId: id, contentFingerprint: "fp:" + id, receivedAt: now,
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

function countRows(store: LayerStore, table: string): number {
  return store.transaction((tx) => Number((tx.db.prepare("SELECT count(*) AS n FROM " + table).get() as { n: number }).n));
}

test("IR-01.c: next-morning findings re-compare once and read/withdrawn copies never resend old items", async (t) => {
  const night = Date.parse("2027-01-04T15:00:00Z"); // 23:00 Asia/Shanghai
  const morning = night + 9 * W10_HOUR; // 08:00 next morning

  // Copy 1: preserved finding; the night draft is not used and the morning
  // fixed choice is skip.
  const rig = openingRig(t, { at: night });
  const candidate = addCandidate(rig, { id: "night", validUntil: morning + 2 * W10_DAY });
  const model = scriptedModel([{ action: "skip" }]);
  const quiet = await compareAt(rig, night, model.model);
  assert.equal(quiet.outcome, "blocked");
  assert.equal(quiet.reason, "quiet_hours");
  assert.equal(model.calls.length, 0);
  assert.equal(rig.book.proposals().length, 0);
  assert.equal(rig.store.attempts().length, 0);

  const morningResult = await compareAt(rig, morning, model.model);
  assert.equal(morningResult.outcome, "skip");
  assert.equal(morningResult.modelCalls, 1);
  assert.equal(model.calls.length, 1);
  assert.equal(morningResult.proposal, null);
  assert.equal(rig.book.proposals().length, 0);
  assert.equal(rig.store.attempts().length, 0);
  assert.equal(rig.book.candidates().find((item) => item.candidateId === candidate.candidateId)?.state, "current");
  assert.equal(budgetOf(rig.store).byMeter.opening_model.used, 1);

  const repeated = await compareAt(rig, morning, model.model);
  assert.equal(repeated.outcome, "duplicate");
  assert.equal(repeated.duplicate, true);
  assert.equal(model.calls.length, 1);
  assert.equal(rig.book.proposals().length, 0);

  // Copy 2: owner marked the old item read; no comparison, no model call.
  const rigRead = openingRig(t, { at: night });
  const readCandidate = addCandidate(rigRead, { id: "read", validUntil: morning + 2 * W10_DAY });
  assert.equal(rigRead.book.markProcessed({ candidateId: readCandidate.candidateId }).outcome, "applied");
  const readModel = scriptedModel([{ action: "say", candidateId: readCandidate.candidateId, text: "旧发现" }]);
  const readResult = await compareAt(rigRead, morning, readModel.model);
  assert.equal(readResult.outcome, "silent");
  assert.equal(readResult.reason, "no_eligible_candidates");
  assert.equal(readResult.modelCalls, 0);
  assert.equal(readModel.calls.length, 0);
  assert.ok(readResult.excluded.some((item) => item.candidateId === readCandidate.candidateId && item.reason === "processed"));
  assert.equal(rigRead.book.proposals().length, 0);

  // Copy 3: the opening/watch permission was withdrawn; old item is ineligible.
  const rigStop = openingRig(t, { at: night });
  const stopCandidate = addCandidate(rigStop, { id: "withdrawn", validUntil: morning + 2 * W10_DAY });
  const stopText = "以后别推这个话题";
  const stopResult = rigStop.controls.observe({
    sourceNamespace: "pet", sourceMessageId: "stop-1", contentFingerprint: "fp-stop-1",
    receivedAt: rigStop.clock.at, text: stopText, incidentId: "incident-stop-1",
    controls: [{ kind: "stop", target: stopCandidate.target, purpose: "opening", quote: stopText }],
  });
  assert.equal(stopResult.results[0]?.result, "applied", JSON.stringify(stopResult));
  const stopModel = scriptedModel([{ action: "say", candidateId: stopCandidate.candidateId, text: "旧发现" }]);
  const stopCompare = await compareAt(rigStop, morning, stopModel.model);
  assert.equal(stopCompare.outcome, "silent");
  assert.equal(stopCompare.modelCalls, 0);
  assert.equal(stopModel.calls.length, 0);
  assert.ok(stopCompare.excluded.some((item) => item.candidateId === stopCandidate.candidateId &&
    (item.reason === "restricted:stop" || item.reason.includes("stop"))));
  assert.equal(rigStop.book.proposals().length, 0);

  // No batch catch-up: none of the copies created a host attempt.
  assert.equal(rig.store.attempts().length + rigRead.store.attempts().length + rigStop.store.attempts().length, 0);
});

test("IR-06.a: quiet ends with multiple eligible candidates, yielding at most one proposal with defer/skip preserved", async (t) => {
  const at = T0; // 08:00
  const before = at - W10_MINUTE; // 07:59

  // Say variant.
  const rig = openingRig(t, { at: before });
  const a = addCandidate(rig, { id: "a", validUntil: at + W10_DAY, value: { concreteValue: 0.9 } });
  addCandidate(rig, { id: "b", validUntil: at + W10_DAY, value: { concreteValue: 0.8 } });
  addCandidate(rig, { id: "c", validUntil: at + W10_DAY, value: { concreteValue: 0.7 } });
  const quietModel = scriptedModel([{ action: "say", candidateId: a.candidateId, text: "不该发" }]);
  const quiet = await compareAt(rig, before, quietModel.model);
  assert.equal(quiet.outcome, "blocked");
  assert.equal(quiet.reason, "quiet_hours");
  assert.equal(quietModel.calls.length, 0);
  const justBefore = await compareAt(rig, at - 1, quietModel.model);
  assert.equal(justBefore.outcome, "blocked");
  assert.equal(justBefore.reason, "quiet_hours");
  assert.equal(quietModel.calls.length, 0);

  const sayModel = scriptedModel([{ action: "say", candidateId: a.candidateId, text: "有一个具体发现想告诉你" }]);
  const say = await compareAt(rig, at, sayModel.model);
  assert.equal(say.outcome, "say");
  assert.ok(say.proposal);
  assert.equal(say.proposal!.candidateId, a.candidateId);
  assert.equal(rig.book.proposals().filter((item) => item.state === "proposed").length, 1);
  assert.equal(rig.store.attempts().length, 0, "W10 creates no W01 placeholder");
  assert.equal(sayModel.calls.length, 1);
  const sayRepeat = await compareAt(rig, at, sayModel.model);
  assert.equal(sayRepeat.outcome, "duplicate");
  assert.equal(sayRepeat.duplicate, true);
  assert.equal(sayRepeat.proposal?.proposalId, say.proposal!.proposalId);
  assert.equal(rig.book.proposals().length, 1);
  assert.equal(sayModel.calls.length, 1);

  // Defer variant: in-range deferral survives a repeated scan and does not
  // erase the remaining backlog.
  const rigDefer = openingRig(t, { at });
  const d1 = addCandidate(rigDefer, { id: "d1", validUntil: at + 2 * W10_DAY, value: { concreteValue: 0.9 } });
  addCandidate(rigDefer, { id: "d2", validUntil: at + 2 * W10_DAY, value: { concreteValue: 0.8 } });
  const until = at + 30 * W10_MINUTE;
  const deferModel = scriptedModel([{ action: "defer", candidateId: d1.candidateId, until }]);
  const defer = await compareAt(rigDefer, at, deferModel.model);
  assert.equal(defer.outcome, "defer");
  assert.equal(defer.proposal, null);
  assert.deepEqual(defer.defer, { candidateId: d1.candidateId, until });
  assert.equal(rigDefer.book.proposals().length, 0);
  assert.equal(rigDefer.store.attempts().length, 0);
  assert.ok(rigDefer.book.cooldowns().some((row) => row.kind === "defer" && row.key === d1.contentKey && row.until === until));
  const deferRepeat = await compareAt(rigDefer, at, deferModel.model);
  assert.equal(deferRepeat.duplicate, true);
  assert.equal(deferModel.calls.length, 1);
  assert.ok(rigDefer.book.cooldowns().some((row) => row.kind === "defer" && row.key === d1.contentKey && row.until === until));
  // At the deferred point the backlog is still there and can be compared.
  const afterDefer = await compareAt(rigDefer, until, scriptedModel([
    { action: "say", candidateId: d1.candidateId, text: "延后之后再说" },
  ]).model);
  assert.equal(afterDefer.outcome, "say");
  assert.equal(afterDefer.proposal?.candidateId, d1.candidateId);

  // Skip variant: no placeholder, no cooldown is erased and the backlog stays.
  const rigSkip = openingRig(t, { at });
  const s1 = addCandidate(rigSkip, { id: "s1", validUntil: at + 2 * W10_DAY });
  addCandidate(rigSkip, { id: "s2", validUntil: at + 2 * W10_DAY });
  const skipModel = scriptedModel([
    { action: "skip" },
    { action: "say", candidateId: s1.candidateId, text: "下次再说" },
  ]);
  const skip = await compareAt(rigSkip, at, skipModel.model);
  assert.equal(skip.outcome, "skip");
  assert.equal(skip.proposal, null);
  assert.equal(rigSkip.book.proposals().length, 0);
  assert.equal(rigSkip.store.attempts().length, 0);
  assert.equal(skipModel.calls.length, 1);
  const skipRepeat = await compareAt(rigSkip, at, skipModel.model);
  assert.equal(skipRepeat.duplicate, true);
  assert.equal(skipModel.calls.length, 1);
  assert.equal(rigSkip.book.candidates({ state: "current" }).length, 2);
  assert.equal(rigSkip.book.cooldowns().length, 0);
  const later = at + 5 * W10_MINUTE;
  const next = await compareAt(rigSkip, later, skipModel.model);
  assert.equal(next.outcome, "say");
  assert.equal(next.proposal?.candidateId, s1.candidateId);
  assert.equal(skipModel.calls.length, 2);

  // Idle boundary: one millisecond before ten minutes is still owner-active;
  // exactly ten minutes is idle enough.
  const rigIdle = openingRig(t, { at });
  addCandidate(rigIdle, { id: "idle", factual: false });
  const tooSoonModel = scriptedModel([{ action: "skip" }]);
  const tooSoon = await compareAt(rigIdle, at, tooSoonModel.model, {
    attention: "idle", lastOwnerActivityAt: at - 10 * W10_MINUTE + 1,
  });
  assert.equal(tooSoon.outcome, "blocked");
  assert.equal(tooSoon.reason, "owner_active");
  assert.equal(tooSoonModel.calls.length, 0);
  const exactlyIdle = await compareAt(rigIdle, at, tooSoonModel.model, {
    attention: "idle", lastOwnerActivityAt: at - 10 * W10_MINUTE,
  });
  assert.equal(exactlyIdle.outcome, "skip");
});

test("P05.e: one opening model or too few re-reads refuses before comparison, placeholder or submission", async (t) => {
  const at = FI;
  const twoReads: OpeningReadRef[] = [
    { sourceId: "src:one", version: "v1" },
    { sourceId: "src:two", version: "v1" },
  ];

  // Only one opening_model unit remains: a comparison plus independent verify
  // cannot both happen, so refusal precedes the model call.
  const rig = openingRig(t, { at });
  const candidate = addCandidate(rig, { id: "no-model", validUntil: at + W10_DAY, reads: twoReads });
  rig.store.transaction((tx) => configureBudget(tx, { limits: { openingModel: 1 } }));
  const model = scriptedModel([{ action: "say", candidateId: candidate.candidateId, text: "说点事" }]);
  const refused = await compareAt(rig, at, model.model);
  assert.equal(refused.outcome, "blocked");
  assert.equal(refused.reason, "insufficient_opening_model");
  assert.equal(model.calls.length, 0);
  assert.equal(rig.book.proposals().length, 0);
  assert.equal(rig.store.attempts().length, 0);
  assert.equal(budgetOf(rig.store).byMeter.opening_model.used, 0);

  // Two re-reads required but only one external_read remains: the candidate is
  // ineligible before the comparison and no model is called.
  const rigReads = openingRig(t, { at });
  const readCandidate = addCandidate(rigReads, { id: "no-reads", validUntil: at + W10_DAY, reads: twoReads });
  rigReads.store.transaction((tx) => configureBudget(tx, { limits: { externalRead: 1 } }));
  const readModel = scriptedModel([{ action: "say", candidateId: readCandidate.candidateId, text: "说点事" }]);
  const noReads = await compareAt(rigReads, at, readModel.model);
  assert.equal(noReads.outcome, "silent");
  assert.equal(noReads.reason, "no_eligible_candidates");
  assert.equal(readModel.calls.length, 0);
  assert.ok(noReads.excluded.some((item) => item.candidateId === readCandidate.candidateId &&
    item.reason === "insufficient_external_read"));
  assert.equal(budgetOf(rigReads.store).byMeter.opening_model.used, 0);
  assert.equal(rigReads.book.proposals().length, 0);

  // Comparison spends one unit; verification still needs one model and two
  // network re-reads. A temporary reduction before verification refuses
  // without skipping the re-read, and the spent comparison stays spent.
  const rigSpent = openingRig(t, { at });
  const spentCandidate = addCandidate(rigSpent, { id: "two-reads", validUntil: at + W10_DAY, reads: twoReads });
  rigSpent.store.transaction((tx) => configureBudget(tx, { limits: { openingModel: 2, externalRead: 2 } }));
  const sayModel = scriptedModel([{ action: "say", candidateId: spentCandidate.candidateId, text: "内容" }]);
  const say = await compareAt(rigSpent, at, sayModel.model);
  assert.equal(say.outcome, "say");
  assert.ok(say.proposal);
  assert.equal(say.proposal!.snapshot.verification.externalReadUnits, 2);
  assert.equal(say.proposal!.snapshot.verification.openingModelUnits, 1);
  assert.equal(budgetOf(rigSpent.store).byMeter.opening_model.used, 1);
  const allowed = rigSpent.book.checkVerification(say.proposal!.proposalId, at);
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.reason, null);

  rigSpent.store.transaction((tx) => configureBudget(tx, { limits: { externalRead: 1 } }));
  const badReads = rigSpent.book.checkVerification(say.proposal!.proposalId, at);
  assert.equal(badReads.allowed, false);
  assert.equal(badReads.reason, "limit_external_read");

  rigSpent.store.transaction((tx) => configureBudget(tx, { limits: { externalRead: 2, openingModel: 1 } }));
  const badModel = rigSpent.book.checkVerification(say.proposal!.proposalId, at);
  assert.equal(badModel.allowed, false);
  assert.equal(badModel.reason, "limit_opening_model");
  assert.equal(rigSpent.store.attempts().length, 0, "no placeholder without verification budget");
  assert.equal(rigSpent.book.attempts().length, 0);
  assert.equal(budgetOf(rigSpent.store).byMeter.opening_model.used, 1);
});

test("P05.f: daily 10/2/0 limits, quiet 22-8, 3h interval, five theoretical opportunities and 60m 11th blocked", async (t) => {
  const midnight = Date.parse("2027-01-04T16:00:00Z"); // 2027-01-05 00:00 Asia/Shanghai
  const makePool = (rig: OpeningRig, count: number) => {
    for (let index = 0; index < count; index++) {
      addCandidate(rig, {
        id: "p-" + index, origin: "unfinished_topic", factual: false,
        validUntil: midnight + 4 * W10_DAY, value: { concreteValue: 0.6 },
      });
    }
  };
  const pickFirst = (view: OpeningComparisonView): OpeningModelReply => ({
    action: "say", candidateId: view.candidates[0]!.candidateId, text: "有更新",
  });
  const driveDay = async (rig: OpeningRig, stepMs: number, startAt: number) => {
    const attempts: number[] = [];
    const model = scriptedModel(pickFirst);
    let index = 0;
    for (let offset = 0; offset < W10_DAY; offset += stepMs) {
      const at = startAt + offset;
      const result = await compareAt(rig, at, model.model);
      if (result.outcome === "say" && result.proposal) {
        attempts.push(at);
        const recorded = rig.book.recordAttempt({
          attemptId: "att-" + index, proposalId: result.proposal.proposalId, at,
        });
        assert.equal(recorded.outcome, "applied", JSON.stringify(recorded));
        index++;
      }
    }
    return attempts;
  };
  const hhmm = (at: number) => new Date(at + 8 * W10_HOUR).toISOString().slice(11, 16);

  // Default trial limit 10 with the 3h interval: 08, 11, 14, 17, 20 only.
  const rig = openingRig(t, { at: midnight });
  makePool(rig, 10);
  // An explicit reminder is independent: recording it never consumes an
  // opening attempt and never blocks the optional opening path.
  const reminder = rig.book.recordActivity({
    at: midnight + 7 * W10_HOUR, eventId: "reminder:1", kind: "explicit_reminder",
  });
  assert.equal(reminder.outcome, "applied");
  const firstDay = await driveDay(rig, 30 * W10_MINUTE, midnight);
  assert.deepEqual(firstDay.map(hhmm), ["08:00", "11:00", "14:00", "17:00", "20:00"]);
  assert.equal(firstDay.length, 5);
  assert.equal(rig.book.attempts().length, 5);
  assert.equal(rig.store.attempts().length, 0);
  rig.clock.at = midnight + W10_DAY;
  assert.equal(rig.book.timing().attemptsToday, 0);
  // No cross-day cooldown: the next morning after 3h since 20:00 is allowed.
  const nextMorning = midnight + W10_DAY + 8 * W10_HOUR;
  const crossDayModel = scriptedModel(pickFirst);
  const crossDay = await compareAt(rig, nextMorning, crossDayModel.model);
  assert.equal(crossDay.outcome, "say");
  assert.equal(crossDayModel.calls.length, 1);

  // Stricter limit 2.
  const rigTwo = openingRig(t, { at: midnight, rules: { dailyAttempts: 2 } });
  makePool(rigTwo, 6);
  const twoAttempts = await driveDay(rigTwo, 30 * W10_MINUTE, midnight);
  assert.deepEqual(twoAttempts.map(hhmm), ["08:00", "11:00"]);
  assert.equal(twoAttempts.length, 2);

  // Disabled: W04 opening-attempt limit 0 yields zero comparisons.
  const rigZero = openingRig(t, { at: midnight });
  makePool(rigZero, 2);
  rigZero.store.transaction((tx) => configureBudget(tx, { limits: { openingAttempt: 0 } }));
  const zeroModel = scriptedModel(pickFirst);
  const zero = await compareAt(rigZero, midnight + 8 * W10_HOUR, zeroModel.model);
  assert.equal(zero.outcome, "blocked");
  assert.equal(zero.reason, "openings_disabled");
  assert.equal(zeroModel.calls.length, 0);
  assert.equal(rigZero.book.attempts().length, 0);

  // 60-minute interval variant: 10 attempts 08:00-17:00; the 11th request at
  // 18:00 is still inside non-quiet hours and must be blocked by the day cap.
  const rig60 = openingRig(t, { at: midnight, rules: { intervalMs: 60 * W10_MINUTE, dailyAttempts: 10 } });
  makePool(rig60, 14);
  const sixtyAttempts = await driveDay(rig60, 60 * W10_MINUTE, midnight);
  assert.deepEqual(sixtyAttempts.map(hhmm), [
    "08:00", "09:00", "10:00", "11:00", "12:00", "13:00", "14:00", "15:00", "16:00", "17:00",
  ]);
  assert.equal(sixtyAttempts.length, 10);
  const eighteenth = midnight + 18 * W10_HOUR;
  const eleventh = await compareAt(rig60, eighteenth, scriptedModel(pickFirst).model);
  assert.equal(eleventh.outcome, "blocked");
  assert.equal(eleventh.reason, "daily_attempts");
  assert.equal(eleventh.duplicate, false);
  assert.equal(rig60.book.attempts().length, 10);

  // Quiet starts exactly at 22:00: 21:59:59.999 is still available and
  // 22:00:00.000 is quiet.
  const beforeQuietAt = midnight + 22 * W10_HOUR - 1;
  const beforeQuiet = openingRig(t, { at: beforeQuietAt });
  addCandidate(beforeQuiet, { id: "q-before", origin: "unfinished_topic", factual: false });
  const late = await compareAt(beforeQuiet, beforeQuietAt, scriptedModel([{ action: "skip" }]).model);
  assert.equal(late.outcome, "skip");
  const quietAt = midnight + 22 * W10_HOUR;
  const quietRig = openingRig(t, { at: quietAt });
  addCandidate(quietRig, { id: "q-at", origin: "unfinished_topic", factual: false });
  const quietModel = scriptedModel([{ action: "skip" }]);
  const at22 = await compareAt(quietRig, quietAt, quietModel.model);
  assert.equal(at22.outcome, "blocked");
  assert.equal(at22.reason, "quiet_hours");
  assert.equal(quietModel.calls.length, 0);
});

test("P08.a: busy owner activity raises active but busy blocks; content and morning preference stay separate", async (t) => {
  const at = FI; // 10:00 morning
  const rig = openingRig(t, { at });
  const candidate = addCandidate(rig, { id: "a", validUntil: at + 2 * W10_DAY });

  const activity = rig.book.recordActivity({
    at, eventId: "owner-ask-1", kind: "owner_message", ownerInitiated: true, busy: true,
  });
  assert.equal(activity.outcome, "applied");
  const snapshot = rig.book.timing(at);
  assert.equal(snapshot.activeHours.find((item) => item.hour === 10)?.count, 1);
  assert.equal(snapshot.busyHours.find((item) => item.hour === 10)?.count, 1);
  assert.equal(snapshot.acceptance.length, 0, "an owner question never raises acceptance");

  const busyModel = scriptedModel([{ action: "say", candidateId: candidate.candidateId, text: "不该发" }]);
  const busy = await compareAt(rig, at, busyModel.model, { attention: "busy", lastOwnerActivityAt: at - W10_HOUR });
  assert.equal(busy.outcome, "blocked");
  assert.equal(busy.reason, "attention_busy");
  assert.equal(busyModel.calls.length, 0);
  assert.equal(rig.book.timing(at).acceptance.length, 0);

  const unknownModel = scriptedModel([{ action: "say", candidateId: candidate.candidateId, text: "不该发" }]);
  const unknown = await compareAt(rig, at, unknownModel.model, {
    attention: "unknown", lastOwnerActivityAt: at - W10_HOUR,
  });
  assert.equal(unknown.outcome, "blocked");
  assert.equal(unknown.reason, "attention_unknown");
  assert.equal(unknownModel.calls.length, 0);

  // Create one active invitation so feedback can be attributed to it.
  const sayAt = at + W10_MINUTE;
  const sayModel = scriptedModel([{ action: "say", candidateId: candidate.candidateId, text: "内容有用" }]);
  const say = await compareAt(rig, sayAt, sayModel.model);
  assert.equal(say.outcome, "say");
  assert.ok(say.proposal);
  const recorded = rig.book.recordAttempt({ attemptId: "att-a", proposalId: say.proposal!.proposalId, at: sayAt });
  assert.equal(recorded.outcome, "applied");
  const feedbackAt = at + 5 * W10_MINUTE;
  const feedbackRoot = evidenceRoot(rig, { rootId: "feedback:a", at: feedbackAt, purpose: "feedback" });
  const invalidRoot = rig.book.recordFeedback({
    attemptId: "att-a", rootId: "missing-root", attributed: true, at: feedbackAt, content: "useful",
  });
  assert.equal(invalidRoot.outcome, "denied");
  assert.equal(invalidRoot.reason, "root_invalid");
  const unattributed = rig.book.recordFeedback({
    attemptId: "att-a", rootId: feedbackRoot.id, attributed: false, at: feedbackAt, content: "useful",
  });
  assert.equal(unattributed.outcome, "denied");
  assert.equal(unattributed.reason, "unattributed_feedback");
  const feedback = rig.book.recordFeedback({
    attemptId: "att-a", rootId: feedbackRoot.id, attributed: true, at: feedbackAt,
    content: "useful", timing: { window: "morning", value: "avoid" },
  });
  assert.equal(feedback.outcome, "applied");
  assert.deepEqual([...feedback.applied].sort(), ["content", "timing"]);
  const rows = rig.book.feedback();
  assert.equal(rows.filter((item) => item.axis === "content").length, 1);
  assert.equal(rows.filter((item) => item.axis === "timing").length, 1);
  assert.equal(rows.filter((item) => item.axis === "acceptance").length, 0);
  const afterFeedback = rig.book.timing(feedbackAt);
  assert.ok(afterFeedback.avoidWindows.includes("morning"));
  assert.equal(afterFeedback.acceptance.length, 0, "content/timing feedback is not acceptance");

  const replay = rig.book.recordFeedback({
    attemptId: "att-a", rootId: feedbackRoot.id, attributed: true, at: feedbackAt,
    content: "useful", timing: { window: "morning", value: "avoid" },
  });
  assert.equal(replay.outcome, "duplicate");
  assert.equal(rig.book.feedback().length, 2, "same invitation/axis/root counts once");

  // Morning is avoided, the afternoon remains available.
  const candidate2 = addCandidate(rig, { id: "b", validUntil: at + 3 * W10_DAY, factual: false });
  const morningAt = at + 6 * W10_MINUTE;
  const morningModel = scriptedModel([{ action: "say", candidateId: candidate2.candidateId, text: "上午别发" }]);
  const morning = await compareAt(rig, morningAt, morningModel.model);
  assert.equal(morning.outcome, "blocked");
  assert.equal(morning.reason, "timing_avoid:morning");
  assert.equal(morningModel.calls.length, 0);

  const afternoon = at + 4 * W10_HOUR; // 14:00
  const afternoonModel = scriptedModel([{ action: "say", candidateId: candidate2.candidateId, text: "下午可以" }]);
  const allowed = await compareAt(rig, afternoon, afternoonModel.model);
  assert.equal(allowed.outcome, "say");
  assert.equal(allowed.proposal?.candidateId, candidate2.candidateId);
  assert.equal(rig.book.timing(afternoon).acceptance.length, 0);

  // Two busy observations in the same local hour become an avoidance pattern
  // even when the host currently reports idle.
  const learnedRig = openingRig(t, { at });
  addCandidate(learnedRig, { id: "learned-busy", factual: false, validUntil: at + 2 * W10_DAY });
  learnedRig.book.recordActivity({ at: at - 24 * W10_HOUR, eventId: "busy-1", kind: "owner_message", busy: true });
  learnedRig.book.recordActivity({ at, eventId: "busy-2", kind: "owner_message", busy: true });
  const learnedModel = scriptedModel([{ action: "say", candidateId: "anything", text: "不该发" }]);
  const learned = await compareAt(learnedRig, at, learnedModel.model, idleTiming(at));
  assert.equal(learned.outcome, "blocked");
  assert.equal(learned.reason, "busy_pattern");
  assert.equal(learnedModel.calls.length, 0);
});

test("P08.b: two valid unseen misses trigger 6h global and 24h same-class cooldown without changing interest", async (t) => {
  const rig = openingRig(t, { at: T0 });
  const interestId = addOwnerInterest(rig.store, rig.interests, T0, "潮汐", "我一直对潮汐很感兴趣");
  const interestBefore = JSON.stringify(rig.interests.currentInterests({ subject: "owner", now: T0 }));
  const c1 = addCandidate(rig, { id: "c1", origin: "owner_update", classId: "owner_update", factual: false, validUntil: T0 + 3 * W10_DAY });
  const c2 = addCandidate(rig, { id: "c2", origin: "owner_update", classId: "owner_update", factual: false, validUntil: T0 + 3 * W10_DAY });
  const c3 = addCandidate(rig, { id: "c3", origin: "lulu_finding", classId: "lulu_finding", factual: false, validUntil: T0 + 3 * W10_DAY });
  const c4 = addCandidate(rig, { id: "c4", origin: "owner_update", classId: "owner_update", factual: false, validUntil: T0 + 3 * W10_DAY });

  const first = await compareAt(rig, T0, scriptedModel([{ action: "say", candidateId: c1.candidateId, text: "第一次" }]).model);
  assert.equal(first.outcome, "say");
  assert.equal(rig.book.recordAttempt({ attemptId: "a1", proposalId: first.proposal!.proposalId, at: T0 }).outcome, "applied");
  const obs1 = rig.book.observeInvitation({ attemptId: "a1", at: T0 + 5 * W10_MINUTE, observation: "visible", windowEnded: true });
  assert.equal(obs1.outcome, "applied");
  assert.equal(obs1.invitation?.responseState, "unanswered");
  assert.equal(rig.book.cooldowns().filter((row) => row.reason === "unanswered_streak").length, 0);

  const eleven = T0 + 3 * W10_HOUR; // interval elapsed
  const second = await compareAt(rig, eleven, scriptedModel([{ action: "say", candidateId: c2.candidateId, text: "第二次" }]).model);
  assert.equal(second.outcome, "say");
  assert.equal(rig.book.recordAttempt({ attemptId: "a2", proposalId: second.proposal!.proposalId, at: eleven }).outcome, "applied");
  const obs2 = rig.book.observeInvitation({ attemptId: "a2", at: eleven + 5 * W10_MINUTE, observation: "visible", windowEnded: true });
  assert.equal(obs2.outcome, "applied");
  assert.equal(obs2.invitation?.responseState, "unanswered");

  const cooldowns = rig.book.cooldowns();
  const global = cooldowns.find((row) => row.kind === "global" && row.reason === "unanswered_streak");
  const cls = cooldowns.find((row) => row.kind === "class" && row.key === "owner_update" && row.reason === "unanswered_streak");
  assert.equal(global?.until, eleven + 5 * W10_MINUTE + 6 * W10_HOUR);
  assert.equal(cls?.until, eleven + 5 * W10_MINUTE + 24 * W10_HOUR);
  const snap = rig.book.timing(eleven + 5 * W10_MINUTE);
  assert.equal(snap.cooldowns.globalUntil, eleven + 5 * W10_MINUTE + 6 * W10_HOUR);
  assert.equal(snap.cooldowns.classUntil.owner_update, eleven + 5 * W10_MINUTE + 24 * W10_HOUR);
  assert.equal(snap.unanswered.find((item) => item.classId === "owner_update")?.count, 2);
  // No interest scoring change: W10 never writes W06.
  assert.equal(JSON.stringify(rig.interests.currentInterests({ subject: "owner", now: T0 })), interestBefore);
  assert.ok(interestId.length > 0);

  // Global cooldown blocks every class.
  const noon = T0 + 4 * W10_HOUR; // 12:00, still inside 6h
  const globalModel = scriptedModel([{ action: "say", candidateId: c3.candidateId, text: "全局冷却" }]);
  const globalBlocked = await compareAt(rig, noon, globalModel.model);
  assert.equal(globalBlocked.outcome, "blocked");
  assert.equal(globalBlocked.reason, "cooldown_global");
  assert.equal(globalModel.calls.length, 0);

  const globalUntil = eleven + 5 * W10_MINUTE + 6 * W10_HOUR;
  const beforeGlobalModel = scriptedModel([{ action: "say", candidateId: c3.candidateId, text: "边界前" }]);
  const beforeGlobal = await compareAt(rig, globalUntil - 1, beforeGlobalModel.model);
  assert.equal(beforeGlobal.outcome, "blocked");
  assert.equal(beforeGlobal.reason, "cooldown_global");
  assert.equal(beforeGlobalModel.calls.length, 0);
  const atGlobal = await compareAt(rig, globalUntil, scriptedModel([{ action: "skip" }]).model);
  assert.equal(atGlobal.outcome, "skip");

  // After 6h the global cooldown is gone; only the same class is downgraded.
  const afterGlobal = globalUntil + W10_MINUTE;
  const classModel = scriptedModel([{ action: "say", candidateId: c3.candidateId, text: "别的类可以" }]);
  const afterGlobalResult = await compareAt(rig, afterGlobal, classModel.model);
  assert.equal(afterGlobalResult.outcome, "say");
  assert.equal(afterGlobalResult.proposal?.candidateId, c3.candidateId);
  assert.ok(afterGlobalResult.excluded.some((item) => item.candidateId === c4.candidateId && item.reason === "cooldown_class"));

  // Same-class cooldown boundary: one millisecond before 24h still excludes
  // the class; at the boundary it is available again.
  const classUntil = eleven + 5 * W10_MINUTE + 24 * W10_HOUR;
  const beforeClass = await compareAt(rig, classUntil - 1, scriptedModel([{ action: "skip" }]).model);
  assert.equal(beforeClass.outcome, "skip");
  assert.ok(beforeClass.excluded.some((item) => item.candidateId === c4.candidateId && item.reason === "cooldown_class"));
  const atClass = await compareAt(rig, classUntil, scriptedModel([{ action: "skip" }]).model);
  assert.equal(atClass.outcome, "skip");
  assert.ok(!atClass.excluded.some((item) => item.candidateId === c4.candidateId));

  // After 24h the same class is available again.
  const nextDay = classUntil + W10_MINUTE;
  const classModel2 = scriptedModel([{ action: "say", candidateId: c4.candidateId, text: "第二天可以" }]);
  const nextDayResult = await compareAt(rig, nextDay, classModel2.model);
  assert.equal(nextDayResult.outcome, "say");
  assert.equal(nextDayResult.proposal?.candidateId, c4.candidateId);

  // Unknown receipts never count as unanswered.
  const rigUnknown = openingRig(t, { at: T0 });
  const u1 = addCandidate(rigUnknown, { id: "u1", classId: "owner_update", factual: false, validUntil: T0 + 3 * W10_DAY });
  const u2 = addCandidate(rigUnknown, { id: "u2", classId: "owner_update", factual: false, validUntil: T0 + 3 * W10_DAY });
  const u3 = addCandidate(rigUnknown, { id: "u3", classId: "owner_update", factual: false, validUntil: T0 + 3 * W10_DAY });
  const uSay1 = await compareAt(rigUnknown, T0, scriptedModel([{ action: "say", candidateId: u1.candidateId, text: "一" }]).model);
  rigUnknown.book.recordAttempt({ attemptId: "u-a1", proposalId: uSay1.proposal!.proposalId, at: T0 });
  rigUnknown.book.observeInvitation({ attemptId: "u-a1", at: T0 + 5 * W10_MINUTE, observation: "unknown" });
  const uSay2 = await compareAt(rigUnknown, T0 + 3 * W10_HOUR, scriptedModel([{ action: "say", candidateId: u2.candidateId, text: "二" }]).model);
  rigUnknown.book.recordAttempt({ attemptId: "u-a2", proposalId: uSay2.proposal!.proposalId, at: T0 + 3 * W10_HOUR });
  rigUnknown.book.observeInvitation({ attemptId: "u-a2", at: T0 + 3 * W10_HOUR + 5 * W10_MINUTE, observation: "unknown" });
  assert.equal(rigUnknown.book.cooldowns().filter((row) => row.reason === "unanswered_streak").length, 0);
  const uCompare = await compareAt(rigUnknown, T0 + 6 * W10_HOUR, scriptedModel([{ action: "say", candidateId: u3.candidateId, text: "三" }]).model);
  assert.equal(uCompare.outcome, "say");
  assert.equal(rigUnknown.book.invitations().filter((item) => item.responseState === "unanswered").length, 0);

  // Busy / no reliable visibility also do not count as unanswered.
  const rigBusy = openingRig(t, { at: T0 });
  const b1 = addCandidate(rigBusy, { id: "b1", classId: "owner_update", factual: false, validUntil: T0 + 3 * W10_DAY });
  const b2 = addCandidate(rigBusy, { id: "b2", classId: "owner_update", factual: false, validUntil: T0 + 3 * W10_DAY });
  const b3 = addCandidate(rigBusy, { id: "b3", classId: "owner_update", factual: false, validUntil: T0 + 3 * W10_DAY });
  const bSay1 = await compareAt(rigBusy, T0, scriptedModel([{ action: "say", candidateId: b1.candidateId, text: "一" }]).model);
  rigBusy.book.recordAttempt({ attemptId: "b-a1", proposalId: bSay1.proposal!.proposalId, at: T0 });
  rigBusy.book.observeInvitation({ attemptId: "b-a1", at: T0 + 5 * W10_MINUTE, observation: "busy" });
  const bSay2 = await compareAt(rigBusy, T0 + 3 * W10_HOUR, scriptedModel([{ action: "say", candidateId: b2.candidateId, text: "二" }]).model);
  rigBusy.book.recordAttempt({ attemptId: "b-a2", proposalId: bSay2.proposal!.proposalId, at: T0 + 3 * W10_HOUR });
  rigBusy.book.observeInvitation({ attemptId: "b-a2", at: T0 + 3 * W10_HOUR + 5 * W10_MINUTE, observation: "not_visible" });
  assert.equal(rigBusy.book.cooldowns().filter((row) => row.reason === "unanswered_streak").length, 0);
  const bCompare = await compareAt(rigBusy, T0 + 6 * W10_HOUR, scriptedModel([{ action: "say", candidateId: b3.candidateId, text: "三" }]).model);
  assert.equal(bCompare.outcome, "say");

  // Explicit refusal also does not count as unanswered.
  const rigRefused = openingRig(t, { at: T0 });
  const r1 = addCandidate(rigRefused, { id: "r1", classId: "owner_update", factual: false, validUntil: T0 + 3 * W10_DAY });
  const r2 = addCandidate(rigRefused, { id: "r2", classId: "owner_update", factual: false, validUntil: T0 + 3 * W10_DAY });
  const r3 = addCandidate(rigRefused, { id: "r3", classId: "owner_update", factual: false, validUntil: T0 + 3 * W10_DAY });
  const refusalRoot1 = evidenceRoot(rigRefused, { rootId: "refusal-1", at: T0, purpose: "feedback" });
  const refusalRoot2 = evidenceRoot(rigRefused, { rootId: "refusal-2", at: T0, purpose: "feedback" });
  const rSay1 = await compareAt(rigRefused, T0, scriptedModel([{ action: "say", candidateId: r1.candidateId, text: "一" }]).model);
  rigRefused.book.recordAttempt({ attemptId: "r-a1", proposalId: rSay1.proposal!.proposalId, at: T0 });
  const refused1 = rigRefused.book.recordInvitationResponse({ attemptId: "r-a1", status: "refused", rootId: refusalRoot1.id, attributed: true, at: T0 + 5 * W10_MINUTE });
  assert.equal(refused1.invitation?.responseState, "refused");
  const rSay2 = await compareAt(rigRefused, T0 + 3 * W10_HOUR, scriptedModel([{ action: "say", candidateId: r2.candidateId, text: "二" }]).model);
  rigRefused.book.recordAttempt({ attemptId: "r-a2", proposalId: rSay2.proposal!.proposalId, at: T0 + 3 * W10_HOUR });
  rigRefused.book.recordInvitationResponse({ attemptId: "r-a2", status: "refused", rootId: refusalRoot2.id, attributed: true, at: T0 + 3 * W10_HOUR + 5 * W10_MINUTE });
  assert.equal(rigRefused.book.cooldowns().filter((row) => row.reason === "unanswered_streak").length, 0);
  const rCompare = await compareAt(rigRefused, T0 + 6 * W10_HOUR, scriptedModel([{ action: "say", candidateId: r3.candidateId, text: "三" }]).model);
  assert.equal(rCompare.outcome, "say");

  // A late valid reply replaces the original unanswered state and recomputes
  // frequency once; past opportunities are not flushed.
  const rigLate = openingRig(t, { at: T0 });
  const l1 = addCandidate(rigLate, { id: "l1", classId: "owner_update", factual: false, validUntil: T0 + 3 * W10_DAY });
  const l2 = addCandidate(rigLate, { id: "l2", classId: "owner_update", factual: false, validUntil: T0 + 3 * W10_DAY });
  const l3 = addCandidate(rigLate, { id: "l3", classId: "owner_update", factual: false, validUntil: T0 + 3 * W10_DAY });
  const lateSay1 = await compareAt(rigLate, T0, scriptedModel([{ action: "say", candidateId: l1.candidateId, text: "一" }]).model);
  rigLate.book.recordAttempt({ attemptId: "l-a1", proposalId: lateSay1.proposal!.proposalId, at: T0 });
  rigLate.book.observeInvitation({ attemptId: "l-a1", at: T0 + 5 * W10_MINUTE, observation: "visible", windowEnded: true });
  const lateSay2 = await compareAt(rigLate, T0 + 3 * W10_HOUR, scriptedModel([{ action: "say", candidateId: l2.candidateId, text: "二" }]).model);
  rigLate.book.recordAttempt({ attemptId: "l-a2", proposalId: lateSay2.proposal!.proposalId, at: T0 + 3 * W10_HOUR });
  rigLate.book.observeInvitation({ attemptId: "l-a2", at: T0 + 3 * W10_HOUR + 5 * W10_MINUTE, observation: "visible", windowEnded: true });
  assert.equal(rigLate.book.cooldowns().filter((row) => row.reason === "unanswered_streak").length, 2);
  const lateRoot = evidenceRoot(rigLate, { rootId: "late-reply", at: T0 + 4 * W10_HOUR, purpose: "feedback" });
  const lateReply = rigLate.book.recordInvitationResponse({
    attemptId: "l-a2", status: "replied", rootId: lateRoot.id, attributed: true, at: T0 + 4 * W10_HOUR,
  });
  assert.equal(lateReply.outcome, "applied");
  assert.equal(lateReply.invitation?.responseState, "replied");
  assert.equal(rigLate.book.cooldowns().filter((row) => row.reason === "unanswered_streak").length, 0);
  const lateSnap = rigLate.book.timing(T0 + 4 * W10_HOUR);
  assert.equal(lateSnap.cooldowns.globalUntil, null);
  assert.equal(lateSnap.cooldowns.classUntil.owner_update, undefined);
  assert.equal(lateSnap.unanswered.find((item) => item.classId === "owner_update")?.count, 1);
  assert.equal(lateSnap.acceptance.length, 0, "a reply alone does not raise acceptance");
  const replayReply = rigLate.book.recordInvitationResponse({
    attemptId: "l-a2", status: "replied", rootId: lateRoot.id, attributed: true, at: T0 + 4 * W10_HOUR,
  });
  assert.equal(replayReply.outcome, "duplicate");
  assert.equal(rigLate.book.cooldowns().filter((row) => row.reason === "unanswered_streak").length, 0);
  const lateCompare = await compareAt(rigLate, T0 + 6 * W10_HOUR, scriptedModel([{ action: "say", candidateId: l3.candidateId, text: "三" }]).model);
  assert.equal(lateCompare.outcome, "say");
  assert.equal(lateCompare.proposal?.candidateId, l3.candidateId);
});

test("P08.c: every origin can win, input order and categories never decide ties, and all-unsuitable stays silent", async (t) => {
  const at = FI;
  const origins: OpeningOrigin[] = ["owner_update", "unfinished_topic", "lulu_finding"];
  const orders: OpeningOrigin[][] = [
    ["owner_update", "unfinished_topic", "lulu_finding"],
    ["lulu_finding", "owner_update", "unfinished_topic"],
    ["unfinished_topic", "lulu_finding", "owner_update"],
  ];
  const winnerFor = async (best: OpeningOrigin, order: readonly OpeningOrigin[]) => {
    const rig = openingRig(t, { at });
    const values: Record<OpeningOrigin, number> = { owner_update: 0.5, unfinished_topic: 0.5, lulu_finding: 0.5, social: 0.5 };
    values[best] = 0.95;
    for (const origin of order) {
      addCandidate(rig, {
        id: origin, origin, factual: false, classId: origin,
        validUntil: at + 5 * W10_DAY, value: { concreteValue: values[origin] },
      });
    }
    const model = scriptedModel((view) => ({
      action: "say", candidateId: view.candidates[0]!.candidateId, text: "分享一个发现",
    }));
    const result = await compareAt(rig, at, model.model);
    assert.equal(result.outcome, "say");
    assert.equal(result.proposal?.origin, best);
    return result;
  };
  // Each origin can win with the same rules and rotated registration order.
  for (let index = 0; index < origins.length; index++) {
    await winnerFor(origins[index]!, orders[index]!);
  }
  // The same value profile produces the same top candidate when the input
  // order is rotated.
  const rankings: string[][] = [];
  for (const order of orders) {
    const rig = openingRig(t, { at });
    for (const origin of order) {
      addCandidate(rig, { id: origin, origin, factual: false, classId: origin, value: { concreteValue: 0.6 } });
    }
    const model = scriptedModel([{ action: "skip" }]);
    const result = await compareAt(rig, at, model.model);
    rankings.push(result.ranking.map((item) => item.candidateId));
  }
  assert.deepEqual(rankings[0], rankings[1]);
  assert.deepEqual(rankings[1], rankings[2]);

  // Nearest expiry wins a value tie before the stable content id, and a
  // content-id tie is independent of insertion order.
  const tieRig = openingRig(t, { at });
  addCandidate(tieRig, { id: "zzz", factual: false, contentEventId: "ce:zzz", validUntil: at + 2 * W10_DAY, value: { concreteValue: 0.5 } });
  addCandidate(tieRig, { id: "aaa", factual: false, contentEventId: "ce:aaa", validUntil: at + W10_DAY, value: { concreteValue: 0.5 } });
  const tie = await compareAt(tieRig, at, scriptedModel([{ action: "skip" }]).model);
  assert.equal(tie.ranking[0]?.contentEventId, "ce:aaa", "nearest expiry breaks the tie");
  const tieRig2 = openingRig(t, { at });
  addCandidate(tieRig2, { id: "zen", factual: false, contentEventId: "ce:zen", validUntil: at + 2 * W10_DAY, value: { concreteValue: 0.5 } });
  addCandidate(tieRig2, { id: "ant", factual: false, contentEventId: "ce:ant", validUntil: at + 2 * W10_DAY, value: { concreteValue: 0.5 } });
  const tie2 = await compareAt(tieRig2, at, scriptedModel([{ action: "skip" }]).model);
  assert.equal(tie2.ranking[0]?.contentEventId, "ce:ant", "stable content id breaks the tie, not insertion order");

  // The model may choose any supplied finite candidate id, but never an
  // arbitrary new target.
  const choiceRig = openingRig(t, { at });
  const low = addCandidate(choiceRig, { id: "low", origin: "owner_update", factual: false, value: { concreteValue: 0.2 } });
  addCandidate(choiceRig, { id: "high", origin: "lulu_finding", factual: false, value: { concreteValue: 0.9 } });
  const chooseLow = await compareAt(choiceRig, at, scriptedModel([
    { action: "say", candidateId: low.candidateId, text: "选择较低分但仍是有效候选" },
  ]).model);
  assert.equal(chooseLow.outcome, "say");
  assert.equal(chooseLow.proposal?.candidateId, low.candidateId);
  const unknownChoice = await compareAt(choiceRig, at + 5 * W10_MINUTE, scriptedModel([
    { action: "say", candidateId: "invented-target", text: "模型不能自造目标" },
  ]).model);
  assert.equal(unknownChoice.outcome, "silent");
  assert.equal(unknownChoice.reason, "invalid_model_decision:unknown_candidate");
  assert.equal(unknownChoice.proposal, null);
  assert.equal(choiceRig.store.attempts().length, 0);

  // All candidates unsuitable: a skip outcome stays silent with no attempt.
  const silentRig = openingRig(t, { at });
  addCandidate(silentRig, { id: "x", origin: "owner_update", factual: false });
  addCandidate(silentRig, { id: "y", origin: "lulu_finding", factual: false });
  const allSkip = await compareAt(silentRig, at, scriptedModel([{ action: "skip" }]).model);
  assert.equal(allSkip.outcome, "skip");
  assert.equal(allSkip.proposal, null);
  assert.equal(allSkip.defer, null);
  assert.equal(silentRig.book.proposals().length, 0);
  assert.equal(silentRig.book.attempts().length, 0);

  // All ineligible: silence with zero model calls.
  const noneRig = openingRig(t, { at });
  addCandidate(noneRig, { id: "n1", factual: false, granted: false });
  addCandidate(noneRig, { id: "n2", origin: "lulu_finding", factual: false, granted: false });
  const noneModel = scriptedModel([{ action: "say", candidateId: "anything", text: "不该调用" }]);
  const none = await compareAt(noneRig, at, noneModel.model);
  assert.equal(none.outcome, "silent");
  assert.equal(none.reason, "no_eligible_candidates");
  assert.equal(noneModel.calls.length, 0);
  assert.equal(noneRig.book.proposals().length, 0);

  // A pure social candidate cannot bypass the social switch by relabeling.
  const bypassRig = openingRig(t, { at, socialEnabled: false });
  addCandidate(bypassRig, { id: "disguised", origin: "owner_update", social: true, factual: false });
  addCandidate(bypassRig, { id: "disguised2", origin: "lulu_finding", classId: "social", factual: false });
  const bypassModel = scriptedModel([{ action: "say", candidateId: "anything", text: "不该调用" }]);
  const bypass = await compareAt(bypassRig, at, bypassModel.model);
  assert.equal(bypass.outcome, "silent");
  assert.equal(bypass.modelCalls, 0);
  assert.ok(bypass.excluded.every((item) => item.reason === "social_disabled"));
});

test("P08.d: social is off by default, stricter when enabled, expired defer drops and renamed facts are not resent", async (t) => {
  const at = Date.parse("2027-01-05T01:00:00Z"); // 09:00 Asia/Shanghai
  const social = { id: "s1", origin: "social" as const, factual: false, classId: "social" };
  const normal = { id: "n1", origin: "owner_update" as const, factual: false, classId: "owner_update" };

  // Default off: social is excluded, but an unrelated candidate still competes.
  const offRig = openingRig(t, { at });
  const socialOff = addCandidate(offRig, { ...social, value: { concreteValue: 0.95 } });
  const normalOff = addCandidate(offRig, { ...normal, value: { concreteValue: 0.4 } });
  const offModel = scriptedModel((view) => ({
    action: "say", candidateId: view.candidates[0]!.candidateId, text: "普通候选可以",
  }));
  const off = await compareAt(offRig, at, offModel.model);
  assert.equal(off.outcome, "say");
  assert.equal(off.proposal?.candidateId, normalOff.candidateId);
  assert.ok(off.excluded.some((item) => item.candidateId === socialOff.candidateId && item.reason === "social_disabled"));

  // Social enabled: one attempt same day, then rolling 24h from that attempt.
  const onRig = openingRig(t, { at, socialEnabled: true });
  const firstSocial = addCandidate(onRig, { ...social, id: "s-first", value: { concreteValue: 0.95 } });
  const secondSocial = addCandidate(onRig, { ...social, id: "s-second", value: { concreteValue: 0.9 } });
  const normalOn = addCandidate(onRig, { ...normal, id: "n-on", value: { concreteValue: 0.3 } });
  const onModel = scriptedModel((view) => ({
    action: "say", candidateId: view.candidates[0]!.candidateId, text: "社交候选也能竞争",
  }));
  const first = await compareAt(onRig, at, onModel.model);
  assert.equal(first.outcome, "say");
  assert.equal(first.proposal?.candidateId, firstSocial.candidateId, "social competes equally, not only as filler");
  const attemptAt = at + 2 * W10_MINUTE;
  assert.equal(onRig.book.recordAttempt({ attemptId: "social-1", proposalId: first.proposal!.proposalId, at: attemptAt }).outcome, "applied");

  // Same day later (3h interval elapsed): same-day social limit blocks.
  const sameDay = at + 3 * W10_HOUR + 10 * W10_MINUTE;
  const sameDayModel = scriptedModel([{ action: "say", candidateId: normalOn.candidateId, text: "普通候选仍可" }]);
  const blockedSameDay = await compareAt(onRig, sameDay, sameDayModel.model);
  assert.equal(blockedSameDay.outcome, "say");
  assert.equal(blockedSameDay.proposal?.candidateId, normalOn.candidateId,
    "a blocked social category does not freeze unrelated candidates");
  assert.ok(blockedSameDay.excluded.some((item) => item.candidateId === secondSocial.candidateId &&
    item.reason === "social_daily_limit"));

  // Next day before 24h since the attempt: rolling cooldown blocks social,
  // but an unrelated normal candidate still competes.
  const nextMorning = at + 23 * W10_HOUR; // next day 08:00
  const nextModel = scriptedModel((view) => ({
    action: "say", candidateId: view.candidates[0]!.candidateId, text: "无关候选仍然可以",
  }));
  const next = await compareAt(onRig, nextMorning, nextModel.model);
  assert.equal(next.outcome, "say");
  assert.equal(next.proposal?.candidateId, normalOn.candidateId);
  assert.ok(next.excluded.some((item) => item.candidateId === secondSocial.candidateId && item.reason === "social_cooldown"));

  // After a full 24h the second social candidate is allowed again.
  const after24h = attemptAt + 24 * W10_HOUR + W10_MINUTE;
  const afterModel = scriptedModel([{ action: "say", candidateId: secondSocial.candidateId, text: "24小时后可以" }]);
  const after = await compareAt(onRig, after24h, afterModel.model);
  assert.equal(after.outcome, "say");
  assert.equal(after.proposal?.candidateId, secondSocial.candidateId);

  // Expired defer: until outside the content validity is dropped, no deferral
  // and no proposal; a stored deferral is swept when its content expires.
  const deferRig = openingRig(t, { at });
  const short = addCandidate(deferRig, { id: "short", factual: false, validUntil: at + 5 * W10_MINUTE });
  const invalidDefer = await compareAt(deferRig, at, scriptedModel([
    { action: "defer", candidateId: short.candidateId, until: at + 10 * W10_MINUTE },
  ]).model);
  assert.equal(invalidDefer.outcome, "skip");
  assert.ok((invalidDefer.reason ?? "").startsWith("defer_dropped"));
  assert.equal(deferRig.book.proposals().length, 0);
  assert.equal(deferRig.book.cooldowns().filter((row) => row.kind === "defer").length, 0);

  const deferRig2 = openingRig(t, { at });
  const valid = addCandidate(deferRig2, { id: "valid", factual: false, validUntil: at + 30 * W10_MINUTE });
  const defer = await compareAt(deferRig2, at, scriptedModel([
    { action: "defer", candidateId: valid.candidateId, until: at + 10 * W10_MINUTE },
  ]).model);
  assert.equal(defer.outcome, "defer");
  assert.equal(deferRig2.book.cooldowns().filter((row) => row.kind === "defer").length, 1);
  assert.equal(deferRig2.book.withdrawCandidate({ candidateId: valid.candidateId }).outcome, "applied");
  const swept = deferRig2.book.sweepExpired(at + 11 * W10_MINUTE);
  assert.equal(swept.defersRemoved, 1);
  assert.equal(deferRig2.book.cooldowns().filter((row) => row.kind === "defer").length, 0);

  // Same fact renamed: old/new versions merge to the latest valid candidate,
  // and after an attempt a renamed version with the same fact is not resent.
  const factRig = openingRig(t, { at });
  addCandidate(factRig, {
    id: "fact-v1", factual: false, contentKey: "fact:shared", contentEventId: "ce:fact-v1",
    version: "v1", title: "原标题", value: { concreteValue: 0.4 }, validUntil: at + 2 * W10_DAY,
  });
  const latest = addCandidate(factRig, {
    id: "fact-v2", factual: false, contentKey: "fact:shared", contentEventId: "ce:fact-v2",
    version: "v2", title: "新标题", value: { concreteValue: 0.8 }, validUntil: at + 2 * W10_DAY,
  });
  const mergedModel = scriptedModel((view) => ({
    action: "say", candidateId: view.candidates[0]!.candidateId, text: "最新版本的同一事实",
  }));
  const merged = await compareAt(factRig, at, mergedModel.model);
  assert.equal(merged.outcome, "say");
  assert.equal(merged.ranking.length, 1, "same fact keeps one representative");
  assert.equal(merged.ranking[0]?.version, "v2");
  assert.equal(merged.proposal?.version, latest.version);
  const factAttemptAt = at + W10_MINUTE;
  assert.equal(factRig.book.recordAttempt({ attemptId: "fact-attempt", proposalId: merged.proposal!.proposalId, at: factAttemptAt }).outcome, "applied");

  addCandidate(factRig, {
    id: "fact-renamed", factual: false, contentKey: "fact:shared", contentEventId: "ce:fact-renamed",
    version: "v3", title: "换个标题", value: { concreteValue: 0.9 }, validUntil: at + 2 * W10_DAY,
  });
  const unrelated = addCandidate(factRig, {
    id: "unrelated", factual: false, contentKey: "fact:other", contentEventId: "ce:other",
    version: "v1", title: "无关候选", value: { concreteValue: 0.3 }, validUntil: at + 2 * W10_DAY,
  });
  const afterFact = await compareAt(factRig, factAttemptAt + 3 * W10_HOUR + W10_MINUTE, scriptedModel([
    { action: "say", candidateId: unrelated.candidateId, text: "无关事实仍然可以" },
  ]).model);
  assert.equal(afterFact.outcome, "say");
  assert.equal(afterFact.proposal?.candidateId, unrelated.candidateId);
  assert.ok(afterFact.excluded.some((item) => item.contentKey === "fact:shared" && item.reason === "already_attempted"));
  assert.ok(afterFact.excluded.some((item) => item.contentKey === "fact:other" && item.reason === "already_attempted") === false);
});

test("W10 experience enabled/disabled produces equivalent behavior without applicable experience and bounded ranking influence with one", async (t) => {
  const at = FI;
  const setup = (mode: "enabled" | "disabled") => {
    const rig = openingRig(t, { at, experienceMode: mode });
    const owner = addCandidate(rig, {
      id: "a-owner", origin: "owner_update", factual: false, contentEventId: "ce:a-owner",
      value: { concreteValue: 0.5 }, validUntil: at + 2 * W10_DAY,
    });
    const lulu = addCandidate(rig, {
      id: "b-lulu", origin: "lulu_finding", factual: false, contentEventId: "ce:b-lulu",
      value: { concreteValue: 0.5 }, validUntil: at + 2 * W10_DAY,
    });
    return { rig, owner, lulu };
  };
  const enabled = setup("enabled");
  const disabled = setup("disabled");

  // Without applicable experience both paths rank and behave identically.
  const skipEnabled = scriptedModel([{ action: "skip" }]);
  const skipDisabled = scriptedModel([{ action: "skip" }]);
  const baseEnabled = await compareAt(enabled.rig, at, skipEnabled.model);
  const baseDisabled = await compareAt(disabled.rig, at, skipDisabled.model);
  assert.deepEqual(baseEnabled.ranking.map((item) => item.candidateId), baseDisabled.ranking.map((item) => item.candidateId));
  assert.deepEqual(baseEnabled.ranking.map((item) => item.score), baseDisabled.ranking.map((item) => item.score));
  assert.equal(baseEnabled.ranking[0]?.origin, "owner_update");

  // A trial experience with candidate_ranking influence prefers Lulu findings.
  const declare = (rig: OpeningRig) => {
    const root = evidenceRoot(rig, { rootId: "exp-root", at, purpose: "reflection" });
    const declared = rig.reflection.declareExperience({
      experienceId: "exp-openings", goal: "opening.competition", conditions: { domain: "openings" },
      baselineAction: "rank_by_content", chosenAction: "prefer_origin:lulu_finding",
      actualAction: "prefer_origin:lulu_finding",
      result: { outcome: "improved", verified: true },
      applicability: {
        goal: "opening.competition", domain: "openings", conditions: { domain: "openings" },
        influence: ["candidate_ranking"],
      },
      influence: ["candidate_ranking"], stage: "trial", supportGroups: [[root.id]],
    });
    assert.equal(declared.outcome, "applied", JSON.stringify(declared));
  };
  declare(enabled.rig);
  declare(disabled.rig);

  const later = at + 3 * W10_HOUR;
  const enabledModel = scriptedModel((view) => ({
    action: "say", candidateId: view.candidates[0]!.candidateId, text: "经验开启时更偏好自身发现",
  }));
  const disabledModel = scriptedModel((view) => ({
    action: "say", candidateId: view.candidates[0]!.candidateId, text: "经验关闭时按内容排序",
  }));
  const enabledResult = await compareAt(enabled.rig, later, enabledModel.model);
  const disabledResult = await compareAt(disabled.rig, later, disabledModel.model);
  assert.equal(enabledResult.outcome, "say");
  assert.equal(disabledResult.outcome, "say");
  assert.equal(enabledResult.ranking[0]?.origin, "lulu_finding");
  assert.equal(disabledResult.ranking[0]?.origin, "owner_update");
  assert.equal(enabledResult.ranking[0]?.experienceAdjustment, enabled.rig.book.rules.experienceBonus);
  assert.equal(disabledResult.ranking[0]?.experienceAdjustment, 0);
  assert.equal(enabledResult.proposal?.candidateId, enabled.lulu.candidateId);
  assert.equal(disabledResult.proposal?.candidateId, disabled.owner.candidateId);
  assert.equal(enabledResult.experienceMode, "enabled");
  assert.equal(disabledResult.experienceMode, "disabled");
  assert.equal(enabledResult.appliedExperiences.length, 1);
  assert.equal(disabledResult.appliedExperiences.length, 0);
  // The influence never grants authority: budgets and attempts stay clean.
  assert.equal(enabled.rig.store.attempts().length, 0);
  assert.equal(disabled.rig.store.attempts().length, 0);
  assert.equal(budgetOf(enabled.rig.store).byMeter.opening_attempt.used, 0);
  assert.equal(budgetOf(disabled.rig.store).byMeter.opening_attempt.used, 0);
});

test("W10 reads candidates from W06 own ideas, W03 controls and W08 research outputs", async (t) => {
  const at = FI;
  const rig = openingRig(t, { at });

  // W06: a current Lulu own idea becomes a lulu_finding candidate.
  const idea = rig.interests.recordOwnIdea({
    ideaId: "idea-tide", label: "为什么潮汐锁定在行星中这么常见", origin: "curiosity",
    novelty: 0.8, support: [], expiresAt: at + 5 * W10_DAY,
  });
  assert.equal(idea.outcome, "applied");
  const ideaTarget = idea.idea!.topicId ?? "idea:idea-tide";
  grantOpening(rig.controls, at, ideaTarget);
  const ideaImport = rig.book.importOwnIdeas();
  assert.equal(ideaImport.imported, 1);
  const ideaCandidates = rig.book.candidates().filter((item) => item.origin === "lulu_finding");
  assert.equal(ideaCandidates.length, 1);
  assert.equal(ideaCandidates[0]?.target, ideaTarget);
  assert.equal(ideaCandidates[0]?.body, "为什么潮汐锁定在行星中这么常见");

  // W03: an active followup subscription becomes an unfinished-topic candidate.
  const followText = "继续聊潮汐";
  const follow = rig.controls.observe({
    sourceNamespace: "pet", sourceMessageId: "follow-1", contentFingerprint: "fp-follow-1",
    receivedAt: at, text: followText, incidentId: "incident-follow-1",
    controls: [{ kind: "followup", target: "T:followup", purpose: "opening", quote: followText }],
    catalog: { targets: [{ id: "T:followup", label: "潮汐" }], globalTargets: [], newSlots: [] },
  });
  assert.equal(follow.results[0]?.result, "applied", JSON.stringify(follow));
  grantOpening(rig.controls, at, "T:followup");
  const followImport = rig.book.importSubscriptions();
  assert.equal(followImport.imported, 1);
  assert.ok(rig.book.candidates().some((item) => item.origin === "unfinished_topic" && item.target === "T:followup"));

  // W03 evaluation is live: after stop the imported candidate is excluded.
  const compareModel = scriptedModel((view) => ({
    action: "say", candidateId: view.candidates[0]!.candidateId, text: "有一个具体发现",
  }));
  const result = await compareAt(rig, at + W10_HOUR, compareModel.model);
  assert.equal(result.outcome, "say");
  assert.ok(result.ranking.some((item) => item.origin === "lulu_finding"));
  assert.ok(result.ranking.some((item) => item.origin === "unfinished_topic"));

  // W08: a real ResearchBook finding is read through its public results API.
  const researchRig = await (async () => {
    const { ResearchBook } = await import("../index.ts");
    const { LocalSourceAdapter, SourcePolicy, SourceRuntime, budgetSourceMeter, controlBookGrant } = await import("../../src/sources/index.ts");
    const env = newStore(t, { clock: fixedClock(at) });
    env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
    const controls = new ControlBook(env.store, { now: env.now });
    const interests = new InterestBook(env.store, { now: env.now });
    const target = "Q-research";
    const grant = controls.grant({
      target, purpose: "research", evidence: { eventId: "grant:" + target, quote: "授权 " + target },
      expiresAt: at + 30 * W10_DAY,
    });
    assert.equal(grant.result, "applied");
    grantOpening(controls, at, target);
    const watchText = "关注 Q-research 的研究用途";
    const watchResult = controls.observe({
      sourceNamespace: "pet", sourceMessageId: "watch-research", contentFingerprint: "fp-watch-research",
      receivedAt: at, text: watchText, incidentId: "incident-watch-research",
      controls: [{ kind: "watch", target, purpose: "research", quote: watchText }],
      catalog: { targets: [{ id: target, label: target }], globalTargets: [], newSlots: [] },
    });
    assert.equal(watchResult.results[0]?.result, "applied", JSON.stringify(watchResult));
    const url = "https://alpha.example.org/tide";
    const claimText = "Tide locking is common in close-in exoplanets.";
    const adapter = new LocalSourceAdapter({
      candidates: [{
        canonicalUrl: url, sourceId: "source-alpha", publisher: "source-alpha", role: "publisher",
        lineage: "original", originFamily: "fam-alpha", sourceType: "page", publishedAt: at - W10_HOUR,
        applicableAt: at - W10_HOUR, matchTerms: ["Tide"],
      }],
      pages: [{
        canonicalUrl: url, sourceId: "source-alpha", publisher: "source-alpha", role: "publisher",
        roleScope: [], lineage: "original", originFamily: "fam-alpha", originalUrl: null, sourceType: "page",
        publishedAt: at - W10_HOUR, applicableAt: at - W10_HOUR, parserVersion: "parser-v1",
        html: "<!doctype html><html><head><title>Tide</title></head><body><article><p>" + claimText + "</p></article></body></html>",
        claims: [{ id: "t1", text: claimText, quote: claimText }],
      }],
    });
    const book = new ResearchBook(env.store, {
      now: env.now, controls, interests,
      sources: (context) => ({
        async check(plan, signal) {
          const policy = new SourcePolicy({
            subject: plan.subject, grantRevision: plan.grantRevision, grantTarget: context.grantTarget,
            allowedTerms: context.plan.terms, allowedSourceTypes: context.plan.sourceTypes,
            allowedOrigins: context.plan.origins, allowedSourceIds: context.plan.sourceIds,
            allowedTargets: context.plan.targets.map((item) => item.canonicalUrl),
            readWindow: context.plan.readWindow, applicableWindow: context.plan.applicableWindow,
            evaluateGrant: controlBookGrant(controls), now: env.now,
          });
          const runtime = new SourceRuntime({
            adapter, policy, meter: budgetSourceMeter(env.store, {}), now: env.now, jobId: context.invocationId,
          });
          return runtime.check(plan as never, signal);
        },
      }),
    });
    const registered = book.registerQuestion({
      questionId: "Q-research", subjectKind: "owner_watch", subjectRef: target,
      hypothesis: "Tide locking is common", claims: [{ claimRef: "t1", text: claimText }],
      sourcePlan: {
        terms: ["Tide"], origins: ["https://alpha.example.org"], sourceIds: ["source-alpha"],
        targets: [{ canonicalUrl: url }], readWindow: { from: at - W10_DAY, to: at + W10_DAY },
      },
    });
    assert.equal(registered.outcome, "applied", JSON.stringify(registered));
    const cycle = await book.cycle();
    assert.ok(cycle.steps.length > 0);
    return { env, controls, book };
  })();
  const openingBook = new OpeningBook({
    store: researchRig.env.store, now: researchRig.env.now, controls: researchRig.controls,
    research: researchRig.book, rules: {},
  });
  const imported = openingBook.importResearchFindings();
  assert.equal(imported.imported, 1, JSON.stringify(imported));
  const researchCandidates = openingBook.candidates().filter((item) => item.origin === "owner_update");
  assert.equal(researchCandidates.length, 1);
  assert.ok(researchCandidates[0]!.body && researchCandidates[0]!.body.length > 0);
  const researchModel = scriptedModel((view) => ({
    action: "say", candidateId: view.candidates[0]!.candidateId, text: "有一个研究中的发现",
  }));
  researchRig.env.clock.at = at + W10_HOUR;
  const researchCompare = await openingBook.compare({
    now: at + W10_HOUR, timing: idleTiming(at + W10_HOUR), model: researchModel.model,
  });
  assert.equal(researchCompare.outcome, "say");
  assert.equal(researchCompare.proposal?.candidateId, researchCandidates[0]!.candidateId);
});


test("W10 host ports inject attention and model, and unknown attention stays closed", async (t) => {
  const rig = openingRig(t, { at: FI });
  addCandidate(rig, { id: "host", factual: false, validUntil: FI + 2 * W10_DAY });
  let timing: OpeningTimingInput = { attention: "unknown" };
  const model = scriptedModel((view) => ({
    action: "say", candidateId: view.candidates[0]!.candidateId, text: "宿主注入后可以",
  }));
  const book = new OpeningBook({
    store: rig.store, now: rig.now, controls: rig.controls,
    host: { timing: () => timing, model: model.model },
  });
  const unknown = await book.cycle();
  assert.equal(unknown.outcome, "blocked");
  assert.equal(unknown.reason, "attention_unknown");
  assert.equal(model.calls.length, 0);
  assert.equal(book.proposals().length, 0);

  timing = { attention: "idle", lastOwnerActivityAt: FI - W10_HOUR };
  const allowed = await book.cycle();
  assert.equal(allowed.outcome, "say");
  assert.equal(allowed.proposal?.target, "T:host");
  assert.equal(model.calls.length, 1);
  assert.equal(rig.store.attempts().length, 0);
  const checkIdle = book.checkVerification(allowed.proposal!.proposalId, FI, {
    attention: "idle", lastOwnerActivityAt: FI - W10_HOUR,
  });
  assert.equal(checkIdle.allowed, true);
  const checkBusy = book.checkVerification(allowed.proposal!.proposalId, FI, {
    attention: "busy", lastOwnerActivityAt: FI - W10_HOUR,
  });
  assert.equal(checkBusy.allowed, false);
  assert.equal(checkBusy.reason, "attention_busy");
});
