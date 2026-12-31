// W11 E1 synthetic tests. Fixed clock, temporary W01 SQLite, scripted host /
// model / source adapter, and a synthetic channel queue. No real WeChat,
// phone, network, provider or personal data is touched. E2 (locked host queue
// and real channel ordering) remains pending for W13.

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, OpeningBook,
  type OpeningCandidateRecord, type OpeningCompareResult, type OpeningRules, type OpeningTimingInput,
} from "../core/index.ts";
import { configureBudget, ensureBudget, reserve, usage } from "../core/budget/index.ts";
import { fixedClock, newStore } from "../core/test/store-support.ts";
import {
  LocalSourceAdapter, SourcePolicy, SourceRuntime, budgetSourceMeter, controlBookGrant, normalizeSourceArticle,
  type LocalPageFixture, type SourceRecord, type SourceRecheckResult,
} from "../src/sources/index.ts";
import { prePublicationRecheck } from "../src/research.ts";
import {
  PublicationBook, SyntheticHost,
  type HostPostReceipt, type PublicationRecheckRequest, type PublicationResult,
} from "../src/publication/index.ts";
import { parsePublicationVerdict, publicationReviewPrompt, verifyPublication, type Model } from "../src/model.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FI = Date.parse("2027-01-04T02:00:00Z"); // 2027-01-04 10:00 Asia/Shanghai
const ORIGIN = "https://alpha.example.org";
const URL_B = ORIGIN + "/articles/b";
const SOURCE_ID = "source-b";
const QUOTE = "the sensor was recalibrated on Monday";
const ROUTE = "route-weixin-1";

const B_V1_PARAS = [
  "Alpha report says the Titan observatory confirmed a new signal in the lab.",
  "The middle section explains the calibration run and the public data release.",
  "The final paragraph notes the tail result: the sensor was recalibrated on Monday. Additional tail detail: the public log lists three sites.",
] as const;
const B_V2_PARAS = [
  B_V1_PARAS[0],
  B_V1_PARAS[1],
  "The final paragraph notes the tail result: the sensor was recalibrated on Monday. Additional tail detail: the public log lists four sites.",
] as const;

function html(paragraphs: readonly string[]): string {
  return '<!doctype html><html><head><title>Titan fixture</title></head><body><article>'
    + paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join("")
    + "</article></body></html>";
}

function page(paragraphs: readonly string[] = B_V1_PARAS, overrides: Partial<LocalPageFixture> = {}): LocalPageFixture {
  return {
    canonicalUrl: URL_B, sourceId: SOURCE_ID, publisher: "Alpha News", role: "publisher",
    roleScope: [], lineage: "original", originFamily: "fam-alpha", originalUrl: null, sourceType: "page",
    publishedAt: FI - HOUR, applicableAt: FI - HOUR, parserVersion: "parser-v1",
    html: html(paragraphs), claims: [{ id: "claim-b", text: "The sensor was recalibrated on Monday.", quote: QUOTE }],
    ...overrides,
  };
}

function recordFrom(source: LocalPageFixture, fetchedAt: number): SourceRecord {
  return normalizeSourceArticle({
    canonicalUrl: source.canonicalUrl!, sourceId: source.sourceId, publisher: source.publisher, role: source.role,
    roleScope: source.roleScope, originFamily: source.originFamily, lineage: source.lineage,
    originalUrl: source.originalUrl, sourceType: source.sourceType, publishedAt: source.publishedAt,
    applicableAt: source.applicableAt, parserVersion: source.parserVersion, html: source.html,
    claims: source.claims, laterResults: source.laterResults,
  }, { fetchedAt, parserVersion: source.parserVersion ?? "parser-v1", sourceType: source.sourceType ?? "page" });
}

function idleTiming(at: number): OpeningTimingInput {
  return { attention: "idle", lastOwnerActivityAt: at - HOUR };
}

interface CandidateOptions {
  readonly id: string;
  readonly target?: string;
  readonly contentEventId?: string;
  readonly contentKey?: string;
  readonly version?: string;
  readonly title?: string;
  readonly body?: string;
  readonly validUntil?: number;
  readonly granted?: boolean;
  readonly sourceVersion?: string;
  readonly routeRef?: string;
}

interface PubRigOptions {
  readonly at?: number;
  readonly rules?: Partial<OpeningRules>;
  readonly externalDelivery?: "closed" | "enabled";
  readonly probe?: "available" | "unknown" | "off";
  readonly messageIds?: boolean;
  readonly deliveredOverride?: boolean | null;
  readonly hostOnCurrent?: (call: number) => void;
}

function pubRig(t: TestContext, options: PubRigOptions = {}) {
  const env = newStore(t, { clock: fixedClock(options.at ?? FI) });
  env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const controls = new ControlBook(env.store, { now: env.now });
  const rules: Partial<OpeningRules> = {
    timeZone: "Asia/Shanghai", quietStart: 0, quietEnd: 0, idleMs: 0, intervalMs: 0,
    proposalTtlMs: 5 * 60_000, ...(options.rules ?? {}),
  };
  const book = new OpeningBook({ store: env.store, now: env.now, controls, rules, experienceMode: "disabled" });
  const sourceV1 = page();
  const known = recordFrom(sourceV1, FI - 1000);
  const adapter = new LocalSourceAdapter({ pages: [sourceV1] });
  const knownById = new Map<string, SourceRecord>([[SOURCE_ID, known]]);
  let recheckSeq = 0;
  const makeRecheck = (
    useStore: typeof env.store, useControls: ControlBook,
  ): ((request: PublicationRecheckRequest, signal: AbortSignal) => Promise<SourceRecheckResult>) =>
    async (request, signal) => {
      recheckSeq += 1;
      const jobId = "pub-reread-" + recheckSeq;
      const policy = new SourcePolicy({
        subject: "Q", grantRevision: "g1", allowedTerms: ["Titan"], allowedSourceTypes: ["page"],
        allowedOrigins: [ORIGIN], allowedSourceIds: [SOURCE_ID], allowedTargets: [URL_B],
        grantTarget: request.target, evaluateGrant: controlBookGrant(useControls), now: env.now,
      });
      const runtime = new SourceRuntime({
        adapter, policy, meter: budgetSourceMeter(useStore, { jobId }), now: env.now, jobId,
      });
      return prePublicationRecheck(runtime)(request.known, signal, {
        roundId: request.roundId, requiredQuotes: request.requiredQuotes,
      });
    };
  const recheck = makeRecheck(env.store, controls);
  const host = new SyntheticHost({
    now: env.now, probe: options.probe ?? "unknown", messageIds: options.messageIds ?? false,
    deliveredOverride: options.deliveredOverride ?? null,
    ...(options.hostOnCurrent ? { onCurrent: options.hostOnCurrent } : {}),
  });
  const modelCalls: string[] = [];
  let grounded = true;
  const model: Model = async (prompt, signal) => {
    signal.throwIfAborted();
    modelCalls.push(prompt.split("\n")[0] ?? "");
    if (!prompt.startsWith("LULU_PUBLISH_VERIFY")) throw Error("unexpected model prompt");
    return { grounded };
  };
  const buildPublisher = (
    store: typeof env.store, openBook: OpeningBook, useControls: ControlBook,
    useHost: SyntheticHost, useRecheck: typeof recheck,
  ) => new PublicationBook({
    store, now: env.now, openings: openBook, controls: useControls, host: useHost, model,
    recheck: useRecheck, resolveSource: (read) => knownById.get(read.sourceId),
    requiredQuotes: () => ({ [SOURCE_ID]: [QUOTE] }),
    timing: () => idleTiming(env.clock.at),
    externalDelivery: options.externalDelivery ?? "closed",
    budget: { timeZone: "Asia/Shanghai" },
    owner: { senderId: "owner-dm", channel: "openclaw-weixin", accountId: "bot" },
    // These tests pin the explicit c11@1.0 compatibility table. New c11@2.0
    // semantics are covered in publication-c.test.ts.
    ruleVersion: "c11@1.0",
  });
  const publisher = buildPublisher(env.store, book, controls, host, recheck);
  const budget = () => env.store.transaction((tx) => usage(tx, {}, { timeZone: "Asia/Shanghai" }));
  const grant = (target: string, purpose: "opening" | "research", expiresAt = env.clock.at + 30 * DAY) => {
    const result = controls.grant({
      target, purpose, evidence: { eventId: "grant:" + target + ":" + purpose, quote: "授权 " + target },
      expiresAt,
    });
    assert.equal(result.result, "applied", JSON.stringify(result));
  };
  const register = (input: CandidateOptions): { candidate: OpeningCandidateRecord; evidenceId: string } => {
    const at = env.clock.at;
    const target = input.target ?? "T:" + input.id;
    if (input.granted !== false) {
      grant(target, "opening");
      grant(target, "research");
    }
    const evidence = env.store.transaction((tx) => {
      const result = tx.recordContribution({
        rootType: "synthetic_source", rootId: "ev:" + input.id, rootVersion: "v1", purpose: "opening",
        subjectId: "owner", factId: "fact:" + input.id, occurredAt: at, expiresAt: at + 30 * DAY,
      });
      assert.equal(result.outcome, "applied", JSON.stringify(result));
      return result.evidence!;
    });
    const registered = book.registerCandidate({
      contentEventId: input.contentEventId ?? "ce:" + input.id,
      version: input.version ?? "v1",
      origin: "owner_update",
      target,
      contentKey: input.contentKey ?? "ck:" + input.id,
      classId: "owner_update",
      factual: true,
      validUntil: input.validUntil ?? at + 5 * DAY,
      sourceVersions: { [SOURCE_ID]: input.sourceVersion ?? known.version },
      supportGroups: [[{ kind: "evidence", id: evidence.id, revision: evidence.revision }]],
      requiredGrants: [{ target, purpose: "opening" }],
      requiredReads: [{ sourceId: SOURCE_ID, version: input.sourceVersion ?? known.version }],
      ...(input.routeRef !== undefined ? { routeRef: input.routeRef } : {}),
      title: input.title ?? ("标题 " + input.id),
      body: input.body ?? ("内容 " + input.id),
    });
    assert.equal(registered.outcome, "applied", JSON.stringify(registered));
    return { candidate: registered.candidate!, evidenceId: evidence.id };
  };
  const propose = async (
    text: string, candidateId?: string, at = env.clock.at,
  ): Promise<OpeningCompareResult> => book.compare({
    now: at, timing: idleTiming(at), route: { routeRef: ROUTE },
    model: (view) => {
      const chosen = candidateId ?? view.candidates[0]?.candidateId;
      return chosen ? { action: "say", candidateId: chosen, text } : { action: "skip" };
    },
  });
  const restart = (hostState = host.state) => {
    hostState.restarts += 1;
    env.store.close();
    const store = env.open();
    t.after(() => { try { store.close(); } catch { /* closed */ } });
    const restartedControls = new ControlBook(store, { now: env.now });
    const restartedBook = new OpeningBook({
      store, now: env.now, controls: restartedControls, rules, experienceMode: "disabled",
    });
    const hostAfter = new SyntheticHost({
      state: hostState, now: env.now,
      ...(options.hostOnCurrent ? { onCurrent: options.hostOnCurrent } : {}),
    });
    const restartedRecheck = makeRecheck(store, restartedControls);
    return {
      env, store, book: restartedBook, controls: restartedControls, host: hostAfter,
      publisher: buildPublisher(store, restartedBook, restartedControls, hostAfter, restartedRecheck),
    };
  };
  return {
    env, controls, book, rules, adapter, host, known, sourceV1, publisher, budget,
    grant, register, propose, restart, modelCalls,
    setGrounded: (value: boolean) => { grounded = value; },
  };
}

type PubRig = ReturnType<typeof pubRig>;

function inbound(rig: Pick<PubRig, "env">, id: string, text = "新的本人输入"): void {
  const registered = rig.env.store.registerInbound({
    sourceNamespace: "weixin.test", sourceMessageId: id,
    contentFingerprint: "fp:" + id, receivedAt: rig.env.clock.at,
  });
  assert.equal(registered.outcome, "applied", JSON.stringify(registered));
  void text;
}

test("W11 wording review is strict and reuses the host model port", async () => {
  const prompt = publicationReviewPrompt({
    candidate: { contentEventId: "ce", version: "v1", title: null, body: null, target: "T", origin: "owner_update" },
    text: "开场", evidence: [],
  });
  assert.ok(prompt.startsWith("LULU_PUBLISH_VERIFY"));
  assert.deepEqual(parsePublicationVerdict({ grounded: true }), { grounded: true });
  assert.throws(() => parsePublicationVerdict({ grounded: "yes" }), /Malformed/);
  assert.throws(() => parsePublicationVerdict({ grounded: true, extra: 1 }), /Malformed/);
  const signal = new AbortController().signal;
  const answer = await verifyPublication(async () => ({ grounded: false }), {
    candidate: { contentEventId: "ce", version: "v1", title: null, body: null, target: "T", origin: "owner_update" },
    text: "开场", evidence: [],
  }, signal);
  assert.equal(answer.grounded, false);
});

test("IR-03.b: changed tail discards B v1 after one re-read; unchanged control publishes once with the cited version", async (t) => {
  const changed = pubRig(t);
  const { candidate: b1 } = changed.register({ id: "b" });
  const proposal = (await changed.propose("器材周报的末段说，传感器在周一重新校准过。")).proposal!;
  assert.ok(proposal);
  assert.equal(proposal.version, "v1");
  assert.equal(proposal.snapshot.candidate.sourceVersions[SOURCE_ID], changed.known.version);

  // Only the substantive tail changes before the pre-publication re-read.
  changed.adapter.setPage(URL_B, page(B_V2_PARAS));
  const discarded = await changed.publisher.publish(proposal.proposalId);
  assert.equal(discarded.outcome, "discarded");
  assert.match(discarded.reason ?? "", /^recheck:/);
  assert.equal(discarded.reads, 1, "exactly one authoritative re-read");
  assert.equal(discarded.hostCalls, 0);
  assert.equal(discarded.verifyModelCalls, 0, "no wording review is spent on a changed original");
  assert.equal(changed.env.store.attempts().length, 0, "no placeholder");
  assert.equal(changed.host.state.calls.length, 0, "no host publication call");
  assert.equal(changed.host.state.transcripts.length, 0, "no native opening");
  assert.equal(changed.budget().byMeter.opening_attempt.used, 0);
  assert.equal(changed.budget().byMeter.external_read.used, 1);
  assert.equal(changed.budget().byMeter.opening_model.used, 1, "only the W10 comparison was spent");
  assert.equal(changed.book.proposals().find((item) => item.proposalId === proposal.proposalId)?.state, "withdrawn");
  assert.equal(b1.version, "v1");

  // Control: unchanged source publishes once and references the verified version.
  const control = pubRig(t);
  control.register({ id: "b" });
  const good = (await control.propose("器材周报的末段说，传感器在周一重新校准过。")).proposal!;
  const published = await control.publisher.publish(good.proposalId);
  assert.equal(published.outcome, "published", JSON.stringify(published));
  assert.equal(published.hostCalls, 1);
  assert.equal(published.reads, 1);
  assert.equal(published.verifyModelCalls, 1);
  assert.equal(published.layers?.hostCall, "posted");
  assert.equal(published.layers?.transcript, "written");
  assert.equal(published.layers?.channel, "not_requested", "external delivery is closed by default");
  assert.equal(published.layers?.phone, "unknown");
  assert.equal(control.env.store.attempts().length, 1);
  assert.equal(control.env.store.attempts()[0]!.effectiveVersion, "v1");
  assert.equal(control.host.state.calls.length, 1);
  assert.equal(control.host.state.transcripts.length, 1);
  assert.equal(control.host.state.transcripts[0]!.text, good.text);
  assert.equal(control.budget().byMeter.opening_attempt.used, 1);
  assert.equal(control.budget().byMeter.opening_model.used, 2, "comparison + one independent review");
  assert.equal(control.budget().byMeter.external_read.used, 1);
  assert.equal(control.modelCalls.filter((line) => line === "LULU_PUBLISH_VERIFY").length, 1);

  // Proposal expiry invalidates before any re-read, placeholder or call.
  const expired = pubRig(t);
  expired.register({ id: "b" });
  const late = (await expired.propose("器材周报的末段说，传感器在周一重新校准过。")).proposal!;
  expired.env.clock.at = late.expiresAt + 1;
  const expiredResult = await expired.publisher.publish(late.proposalId);
  assert.equal(expiredResult.outcome, "blocked");
  assert.equal(expiredResult.reason, "proposal_expired");
  assert.equal(expired.env.store.attempts().length, 0);
  assert.equal(expired.host.state.calls.length, 0);
  assert.equal(expired.budget().byMeter.external_read.used, 0);
  assert.equal(expired.budget().byMeter.opening_model.used, 1);
});

test("IR-03.b: insufficient re-read budget and failed independent review discard without a placeholder", async (t) => {
  const tight = pubRig(t);
  tight.register({ id: "b" });
  const proposal = (await tight.propose("器材周报的末段说，传感器在周一重新校准过。")).proposal!;
  tight.env.store.transaction((tx) => configureBudget(tx, { limits: { externalRead: 1 } }));
  // Occupy the only remaining external_read so the publication re-read is refused.
  tight.env.store.transaction((tx) => {
    const held = reserve(tx, {
      jobId: "held-read", stepId: "read", meter: "external_read", kind: "source:read",
    }, { timeZone: "Asia/Shanghai" });
    assert.equal(held.outcome, "applied");
  });
  const denied = await tight.publisher.publish(proposal.proposalId);
  assert.equal(denied.outcome, "discarded", "insufficient re-read budget discards the draft");
  assert.equal(denied.reason, "limit_external_read");
  assert.equal(denied.hostCalls, 0);
  assert.equal(tight.env.store.attempts().length, 0);
  assert.equal(tight.host.state.calls.length, 0);
  assert.equal(tight.book.proposals().find((item) => item.proposalId === proposal.proposalId)?.state, "withdrawn");

  const ungrounded = pubRig(t);
  ungrounded.register({ id: "b" });
  const other = (await ungrounded.propose("器材周报的末段说，传感器在周一重新校准过。")).proposal!;
  ungrounded.setGrounded(false);
  const rejected = await ungrounded.publisher.publish(other.proposalId);
  assert.equal(rejected.outcome, "discarded");
  assert.equal(rejected.reason, "not_grounded");
  assert.equal(rejected.reads, 1);
  assert.equal(rejected.verifyModelCalls, 1);
  assert.equal(rejected.hostCalls, 0);
  assert.equal(ungrounded.env.store.attempts().length, 0);
  assert.equal(ungrounded.host.state.calls.length, 0);
  assert.equal(ungrounded.book.proposals().find((item) => item.proposalId === other.proposalId)?.state, "withdrawn");
});

test("IR-06.b: cut receipt after submit; restart and edited text never resubmit", async (t) => {
  const rig = pubRig(t, { externalDelivery: "enabled", probe: "unknown" });
  const { candidate } = rig.register({ id: "b" });
  const proposal = (await rig.propose("今天有一个关于校准的更新。")).proposal!;
  assert.equal(proposal.candidateId, candidate.candidateId);

  // Receipt is cut AFTER the channel call and transcript append completed.
  rig.host.fault("receipt_return", "cut");
  const first = await rig.publisher.publish(proposal.proposalId, { external: true });
  assert.equal(first.outcome, "unknown");
  assert.equal(first.hostCalls, 1);
  assert.equal(first.layers?.hostCall, "unknown");
  assert.equal(first.layers?.transcript, "unknown");
  assert.equal(first.layers?.channel, "unknown");
  assert.equal(first.layers?.phone, "unknown");
  const attemptId = first.attemptId!;
  // Actual synthetic host/channel facts are inspected outside Lulu's receipt.
  assert.equal(rig.host.state.calls.length, 1);
  assert.equal(rig.host.state.channelCalls.length, 1);
  assert.equal(rig.host.state.channelAccepted.length, 1);
  assert.equal(rig.host.state.transcripts.length, 1);
  assert.equal(rig.host.state.receipts.length, 1, "host produced a receipt that never reached Lulu");
  assert.equal(rig.env.store.attempts().length, 1);
  assert.equal(rig.budget().byMeter.opening_attempt.used, 1, "unknown result stays charged");

  // Restart Lulu and reconnect from another synthetic client.
  const restarted = rig.restart();
  assert.equal(restarted.host.state.restarts, 1);
  restarted.host.setSession("g2", "gen-2");
  assert.equal(restarted.store.attempts().length, 1);
  const reconciled = await restarted.publisher.reconcile(attemptId);
  assert.equal(reconciled.unknown, 1, "lost receipt stays unknown; no text/heuristic guessing");
  assert.equal(restarted.host.state.calls.length, 1, "reconcile never calls the host");
  assert.equal(restarted.store.attempts()[0]!.hostCall, "unknown");
  assert.equal(restarted.store.attempts()[0]!.channel, "unknown");
  assert.equal(restarted.store.attempts()[0]!.phone, "unknown");

  // Rerunning the original proposal does nothing: it was consumed by the claim.
  const rerun = await restarted.publisher.publish(proposal.proposalId);
  assert.equal(rerun.outcome, "blocked");
  assert.equal(restarted.host.state.calls.length, 1);
  assert.equal(restarted.store.attempts().length, 1);

  // Edited text is a new proposal for the same substance; the E claim finds
  // the original attempt and refuses a second host call.
  restarted.controls.grant({
    target: "T:b", purpose: "opening", evidence: { eventId: "grant:retry", quote: "授权" },
    expiresAt: FI + 30 * DAY,
  });
  const evidence = restarted.store.transaction((tx) => {
    const result = tx.recordContribution({
      rootType: "synthetic_source", rootId: "ev:b-v2", rootVersion: "v1", purpose: "opening",
      subjectId: "owner", factId: "fact:b-v2", occurredAt: FI, expiresAt: FI + 30 * DAY,
    });
    assert.equal(result.outcome, "applied");
    return result.evidence!;
  });
  restarted.env.clock.at = FI + 3 * HOUR;
  const v2 = restarted.book.registerCandidate({
    contentEventId: "ce:b", version: "v2", origin: "owner_update", target: "T:b", contentKey: "ck:b",
    factual: true, validUntil: restarted.env.clock.at + 5 * DAY,
    sourceVersions: { [SOURCE_ID]: rig.known.version },
    supportGroups: [[{ kind: "evidence", id: evidence.id, revision: evidence.revision }]],
    requiredGrants: [{ target: "T:b", purpose: "opening" }],
    requiredReads: [{ sourceId: SOURCE_ID, version: rig.known.version }],
    title: "改写的标题", body: "改写的内容",
  });
  assert.equal(v2.outcome, "applied", JSON.stringify(v2));
  // W10 itself excludes a candidate whose contentKey was already attempted.
  // To prove W11's independent substance guard, craft a proposed opening with
  // edited text, a new contentEventId/version, and the SAME substance key as a
  // wrapped/rogue scheduler could emit. The E claim must find the original
  // attempt and refuse a second host call.
  const editedId = "proposal-edit";
  const editedCandidate = restarted.book.candidates({ state: "current" })
    .find((item) => item.version === "v2")!;
  restarted.store.transaction((tx) => {
    const original = tx.db.prepare("SELECT * FROM opening_proposal WHERE proposal_id = ?").get(proposal.proposalId) as Record<string, unknown>;
    const snapshot = JSON.parse(String(original.snapshot_json)) as Record<string, unknown>;
    snapshot.candidate = editedCandidate;
    tx.db.prepare(`INSERT INTO opening_proposal
      (proposal_id, decision_id, candidate_id, content_event_id, version, content_key, origin, class_id, text,
       created_at, expires_at, state, revision, snapshot_json, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?, 'proposed', 1, ?, ?)`).run(
      editedId, String(original.decision_id), editedCandidate.candidateId, "ce:b", "v2", "ck:b",
      "owner_update", editedCandidate.classId, "改写后仍然说校准这件事。",
      restarted.env.clock.at, restarted.env.clock.at + 5 * 60_000, JSON.stringify(snapshot), restarted.env.clock.at,
    );
  });
  const duplicate = await restarted.publisher.publish(editedId);
  assert.equal(duplicate.outcome, "duplicate", JSON.stringify(duplicate));
  assert.equal(duplicate.reason, "attempt_exists");
  assert.equal(duplicate.hostCalls, 0, "edited text under a new version/id never calls the host again");
  assert.equal(restarted.host.state.calls.length, 1, "Lulu host calls stay at one");
  assert.equal(restarted.host.state.transcripts.length, 1, "native opening stays at one");
  assert.equal(restarted.host.state.channelCalls.length, 1);
  assert.equal(restarted.store.attempts().length, 1, "one original attempt");
  assert.equal(restarted.book.proposals().find((item) => item.proposalId === editedId)?.state, "withdrawn");
});

test("IR-06.c: trusted cross-client reference maps the original opening; unmapped short sentence only allows natural reply", async (t) => {
  const rig = pubRig(t, { messageIds: true });
  rig.register({ id: "a" });
  const proposal = (await rig.propose("这条开场已经写进主会话。")).proposal!;
  const published = await rig.publisher.publish(proposal.proposalId);
  assert.equal(published.outcome, "published");
  const attemptId = published.attemptId!;
  const receipt = rig.host.state.receipts.find((item) => item.attemptId === attemptId)!.receipt as Extract<HostPostReceipt, { status: "posted" }>;
  assert.equal(typeof receipt.messageId, "string");
  assert.equal(published.layers?.attribution, "exact", "a trusted host notice id maps the original attempt");
  const mapping = rig.publisher.referencesList().find((item) => item.attemptId === attemptId);
  assert.ok(mapping);
  assert.equal(mapping!.platformMessageId, receipt.messageId);

  // Another authenticated client explicitly quotes that opening.
  const resolved = rig.publisher.resolveReference({
    quotedMessageId: receipt.messageId, source: "weixin", senderId: "owner-dm",
    channel: "openclaw-weixin", accountId: "bot",
  });
  assert.equal(resolved.tier, "exact");
  assert.equal(resolved.attributable, true);
  assert.equal(resolved.attemptId, attemptId);
  assert.equal(resolved.contentEventId, "ce:a");
  assert.equal(resolved.matchedBy, "message-id");
  assert.equal(resolved.naturalReply, true);

  // A short sentence with no mapping can be answered naturally, but it must
  // not be turned into a contested long-term attribution.
  const short = rig.publisher.resolveReference({
    quotedMessageId: "unknown-platform-id", source: "weixin", senderId: "owner-dm",
    channel: "openclaw-weixin", accountId: "bot",
  });
  assert.equal(short.tier, "unmapped");
  assert.equal(short.attributable, false);
  assert.equal(short.naturalReply, true);
  assert.equal(short.attemptId, null);
  const bare = rig.publisher.resolveReference({
    source: "weixin", senderId: "owner-dm", channel: "openclaw-weixin", accountId: "bot",
  });
  assert.equal(bare.tier, "none");
  assert.equal(bare.naturalReply, true);
  assert.equal(bare.attributable, false);

  // Forged owner turns are never created by reference resolution.
  const before = rig.env.store.inboundEvents().length;
  rig.publisher.resolveReference({ quotedMessageId: receipt.messageId, senderId: "owner-dm" });
  assert.equal(rig.env.store.inboundEvents().length, before);
  assert.equal(rig.env.store.attempts().length, 1, "resolution never creates a new attempt");
  assert.equal(rig.host.state.calls.length, 1, "resolution never calls the host");
});

test("P04.c: same text on two objects stays distinct; only trusted mapping or an explicit pointer changes attribution", async (t) => {
  const rig = pubRig(t, { messageIds: true });
  rig.register({ id: "first", target: "T:first" });
  rig.register({ id: "second", target: "T:second" });
  const text = "同一句开场文字。";
  const firstProposal = (await rig.propose(text)).proposal!;
  const first = await rig.publisher.publish(firstProposal.proposalId);
  assert.equal(first.outcome, "published");
  rig.env.clock.at += 60_000;
  const secondProposal = (await rig.propose(text)).proposal!;
  const second = await rig.publisher.publish(secondProposal.proposalId);
  assert.equal(second.outcome, "published");
  assert.notEqual(first.attemptId, second.attemptId);
  assert.notEqual(first.attemptId, null);
  assert.equal(rig.env.store.attempts().length, 2);
  assert.equal(rig.host.state.transcripts.filter((entry) => entry.text === text).length, 2);

  const firstReceipt = rig.host.state.receipts.find((item) => item.attemptId === first.attemptId)!.receipt as Extract<HostPostReceipt, { status: "posted" }>;
  const secondReceipt = rig.host.state.receipts.find((item) => item.attemptId === second.attemptId)!.receipt as Extract<HostPostReceipt, { status: "posted" }>;
  assert.notEqual(firstReceipt.messageId, secondReceipt.messageId);

  // Reliable quote of the EARLIER opening maps the earlier attempt, not the latest one.
  const earlier = rig.publisher.resolveReference({
    quotedMessageId: firstReceipt.messageId, source: "weixin", senderId: "owner-dm",
    channel: "openclaw-weixin", accountId: "bot",
  });
  assert.equal(earlier.tier, "exact");
  assert.equal(earlier.attemptId, first.attemptId);
  const later = rig.publisher.resolveReference({ quotedMessageId: secondReceipt.messageId });
  assert.equal(later.attemptId, second.attemptId);

  // No id: no attribution and no guessing by text or recency.
  assert.equal(rig.publisher.resolveReference({}).tier, "none");
  // Numbers are refused instead of converted; malformed metadata is untrusted.
  assert.equal(rig.publisher.resolveReference({ quotedMessageId: 42 }).tier, "unmapped");
  assert.equal(rig.publisher.resolveReference({ quotedMessageId: 42 }).reason, "untrusted_metadata");
  assert.equal(rig.publisher.resolveReference({ quotedMessageId: { id: "x" } }).attributable, false);

  // An untrusted/rejected mapping never becomes a reference.
  const untrusted = rig.publisher.recordReference({
    attemptId: first.attemptId!, platformMessageId: "forged-id", trusted: false,
    provenance: "host_notice", channel: "openclaw-weixin", accountId: "bot",
  });
  assert.equal(untrusted.outcome, "denied");
  const conflict = rig.publisher.recordReference({
    attemptId: second.attemptId!, platformMessageId: firstReceipt.messageId!, trusted: true,
    provenance: "host_notice", channel: "openclaw-weixin", accountId: "bot",
  });
  // Same platform-id scope mapping to a different attempt is denied, not reassigned.
  assert.equal(conflict.outcome, "denied");
  assert.equal(conflict.reason, "reference_conflict");

  // Revoked mappings stop attributing.
  const revoked = rig.publisher.revokeReference({ platformMessageId: secondReceipt.messageId });
  assert.equal(revoked.outcome, "applied");
  const afterRevoke = rig.publisher.resolveReference({ quotedMessageId: secondReceipt.messageId });
  assert.equal(afterRevoke.tier, "unmapped");
  assert.equal(afterRevoke.reason, "mapping_revoked");
  assert.equal(afterRevoke.attributable, false);

  // Explicit independent pointer (an opaque attempt id from a trusted client)
  // also works, including after the platform mapping was revoked.
  const explicit = rig.publisher.resolveReference({ explicitAttemptId: second.attemptId });
  assert.equal(explicit.tier, "exact");
  assert.equal(explicit.matchedBy, "explicit-attempt");
  assert.equal(explicit.attemptId, second.attemptId);

  // Late next-day correction updates the ORIGINAL attempt once, via the W10
  // feedback hook; repeat or unattributed input cannot add a second score.
  const rootId = rig.env.store.evidence().find((item) => item.rootId === "ev:first")!.id;
  rig.env.clock.at += DAY;
  const corrected = await rig.publisher.recordCorrection({
    rootId, kind: "content", value: "useful",
    reference: { quotedMessageId: firstReceipt.messageId, senderId: "owner-dm", channel: "openclaw-weixin", accountId: "bot" },
  });
  assert.equal(corrected.outcome, "applied", JSON.stringify(corrected));
  assert.equal(corrected.correction?.attemptId, first.attemptId);
  assert.equal(rig.book.feedback().length, 1);
  assert.equal(rig.book.feedback()[0]!.invitationId, "inv:" + first.attemptId);
  const replay = await rig.publisher.recordCorrection({
    rootId, kind: "content", value: "not_useful",
    reference: { quotedMessageId: firstReceipt.messageId },
  });
  assert.equal(replay.outcome, "duplicate");
  assert.equal(rig.book.feedback().length, 1, "the original contribution is updated once, not stacked");
  const forged = await rig.publisher.recordCorrection({
    rootId, kind: "content", value: "useful", reference: { quotedMessageId: 999 },
  });
  assert.equal(forged.outcome, "denied");
  assert.equal(rig.book.feedback().length, 1);
  const unattributed = await rig.publisher.recordCorrection({ rootId, kind: "content", value: "useful" });
  assert.equal(unattributed.outcome, "denied");
  assert.equal(rig.book.feedback().length, 1);
  // The same explicit pointer updates the second original once as well.
  const explicitCorrection = await rig.publisher.recordCorrection({
    rootId, kind: "timing", value: "avoid", timingWindow: "morning",
    attemptId: second.attemptId!, explicitPointer: true,
  });
  assert.equal(explicitCorrection.outcome, "applied");
  assert.equal(explicitCorrection.correction?.attemptId, second.attemptId);
  assert.equal(rig.book.feedback().length, 2);
  // Cross-end does not forge owner turns.
  assert.equal(rig.env.store.inboundEvents().length, 0);
});

test("P11.a: new input or stop before claim/call and after handoff", async (t) => {
  // (1) New pending input before the E claim: no placeholder, no host call.
  const before = pubRig(t);
  before.register({ id: "b" });
  const p1 = (await before.propose("开场一。")).proposal!;
  inbound(before, "m-new");
  const held = await before.publisher.publish(p1.proposalId);
  assert.equal(held.outcome, "discarded", "pending input invalidates the old draft");
  assert.equal(held.reason, "pending_input");
  assert.equal(before.env.store.attempts().length, 0, "no placeholder before a validated claim");
  assert.equal(before.budget().byMeter.opening_attempt.used, 0);
  assert.equal(before.host.state.calls.length, 0);
  assert.equal(before.budget().byMeter.external_read.used, 0, "pending input is caught before any re-read");
  assert.equal(before.budget().byMeter.opening_model.used, 1, "only the W10 comparison was spent");

  // (2) Stop before claim: aborted signal means no placeholder and no call.
  const stopped = pubRig(t);
  stopped.register({ id: "b" });
  const p2 = (await stopped.propose("开场二。")).proposal!;
  const abort = new AbortController();
  abort.abort();
  const stoppedResult = await stopped.publisher.publish(p2.proposalId, { signal: abort.signal });
  assert.equal(stoppedResult.outcome, "cancelled_before_call");
  assert.equal(stopped.env.store.attempts().length, 0);
  assert.equal(stopped.host.state.calls.length, 0);

  // (3) Stop after placeholder but before the host call: cancel, charge stays 1.
  const abortAfterClaim = new AbortController();
  const hookRef: { current: ((call: number) => void) | undefined } = { current: undefined };
  const afterClaim = pubRig(t, { hostOnCurrent: (call) => hookRef.current?.(call) });
  hookRef.current = (call) => {
    if (call === 2) {
      abortAfterClaim.abort();
      inbound(afterClaim, "m-during-gap");
    }
  };
  afterClaim.register({ id: "b" });
  const p3 = (await afterClaim.propose("开场三。")).proposal!;
  const afterClaimResult = await afterClaim.publisher.publish(p3.proposalId, { signal: abortAfterClaim.signal });
  assert.equal(afterClaimResult.outcome, "cancelled_before_call");
  assert.equal(afterClaim.env.store.attempts().length, 1, "claimed attempt is counted conservatively");
  assert.equal(afterClaim.budget().byMeter.opening_attempt.used, 1);
  assert.equal(afterClaim.host.state.calls.length, 0, "no host call after the pre-call stop was seen");
  const cancelledAttempt = afterClaim.env.store.attempts()[0]!;
  assert.equal(cancelledAttempt.state, "cancelled_before_call");
  assert.equal(cancelledAttempt.hostCall, "skipped");
  assert.equal(cancelledAttempt.transcript, "skipped");
  assert.equal(cancelledAttempt.channel, "not_requested");

  // (4) New input between placeholder and call also cancels before the call.
  const gapHook: { current: ((call: number) => void) | undefined } = { current: undefined };
  const gapInput = pubRig(t, { hostOnCurrent: (call) => gapHook.current?.(call) });
  gapHook.current = (call) => { if (call === 2) inbound(gapInput, "m-gap"); };
  gapInput.register({ id: "b" });
  const p4 = (await gapInput.propose("开场四。")).proposal!;
  const gapResult = await gapInput.publisher.publish(p4.proposalId);
  assert.equal(gapResult.outcome, "cancelled_before_call");
  assert.equal(gapResult.reason, "new_input");
  assert.equal(gapInput.env.store.attempts().length, 1);
  assert.equal(gapInput.host.state.calls.length, 0);
  assert.equal(gapInput.env.store.attempts()[0]!.state, "cancelled_before_call");

  // (5) After handoff: receipts only; local cancel is refused and never retracts.
  const handed = pubRig(t);
  handed.register({ id: "b" });
  const p5 = (await handed.propose("开场五。")).proposal!;
  handed.host.fault("receipt_return", "cut");
  const unknown = await handed.publisher.publish(p5.proposalId);
  assert.equal(unknown.outcome, "unknown");
  assert.equal(handed.host.state.calls.length, 1);
  const cancelAfter = handed.env.store.cancelAttemptBeforeCall(unknown.attemptId!, "late_stop");
  assert.equal(cancelAfter.outcome, "denied");
  assert.equal(cancelAfter.reason, "already_handed_off");
  inbound(handed, "m-after-handoff");
  const reconciled = await handed.publisher.reconcile(unknown.attemptId!);
  assert.equal(reconciled.inspected, 0, "unknown probe proves nothing");
  assert.equal(handed.env.store.attempts()[0]!.state, "handed_off");
  assert.equal(handed.env.store.attempts()[0]!.hostCall, "unknown");
  assert.equal(handed.host.state.calls.length, 1, "post-handoff reconcile does not resend");
  const replay = await handed.publisher.publish(p5.proposalId);
  assert.equal(replay.outcome, "blocked");
  assert.equal(handed.host.state.calls.length, 1);
});

test("P11.b: layered receipts for skipped/posted/failed/timeout outcomes; any receipt never proves phone delivery", async (t) => {
  // skipped / session-changed: known non-publication, no channel request.
  {
    const rig = pubRig(t);
    rig.register({ id: "b" });
    const proposal = (await rig.propose("开场。")).proposal!;
    rig.host.fault("enqueue", "skip");
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "skipped");
    assert.equal(result.layers?.hostCall, "skipped");
    assert.equal(result.layers?.transcript, "skipped");
    assert.equal(result.layers?.channel, "not_requested");
    assert.equal(result.layers?.phone, "unknown");
    assert.equal(result.attempt?.state, "recorded");
    assert.equal(rig.book.invitations().find((item) => item.attemptId === result.attemptId)?.responseState, "invisible");
    const again = await rig.publisher.publish(proposal.proposalId);
    assert.equal(again.outcome, "blocked");
    assert.equal(rig.host.state.calls.length, 1);
  }

  // posted delivered=true: channel submitted, phone still unknown.
  {
    const rig = pubRig(t, { externalDelivery: "enabled" });
    rig.register({ id: "b" });
    const proposal = (await rig.propose("开场。")).proposal!;
    const result = await rig.publisher.publish(proposal.proposalId, { external: true });
    assert.equal(result.outcome, "published");
    assert.equal(result.delivered, true);
    assert.equal(result.externalSubmitted, true);
    assert.equal(result.layers?.hostCall, "posted");
    assert.equal(result.layers?.transcript, "written");
    assert.equal(result.layers?.channel, "submitted");
    assert.equal(result.layers?.phone, "unknown", "delivered=true is not a phone receipt");
    assert.equal(result.attempt?.state, "recorded");
    assert.equal(rig.host.state.channelCalls.length, 1);
    assert.equal(rig.host.state.channelAccepted.length, 1);
    assert.equal(rig.host.state.transcripts.length, 1);
  }

  // posted delivered=false with delivery NOT requested: channel not requested.
  {
    const rig = pubRig(t);
    rig.register({ id: "b" });
    const proposal = (await rig.propose("开场。")).proposal!;
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "published");
    assert.equal(result.delivered, false);
    assert.equal(result.layers?.hostCall, "posted");
    assert.equal(result.layers?.transcript, "written");
    assert.equal(result.layers?.channel, "not_requested");
    assert.equal(result.layers?.phone, "unknown");
  }

  // posted delivered=false with delivery requested: channel stays unknown.
  {
    const rig = pubRig(t, { externalDelivery: "enabled", deliveredOverride: false });
    rig.register({ id: "b" });
    const proposal = (await rig.propose("开场。")).proposal!;
    const result = await rig.publisher.publish(proposal.proposalId, { external: true });
    assert.equal(result.outcome, "published");
    assert.equal(result.layers?.hostCall, "posted");
    assert.equal(result.layers?.transcript, "written");
    assert.equal(result.layers?.channel, "unknown", "delivered=false with delivery requested proves no channel submission");
    assert.equal(result.layers?.phone, "unknown");
  }

  // failed/transcript after the channel was called: session failure does not
  // prove the channel was not used.
  {
    const rig = pubRig(t, { externalDelivery: "enabled" });
    rig.register({ id: "b" });
    const proposal = (await rig.propose("开场。")).proposal!;
    rig.host.fault("transcript_append", "reject");
    const result = await rig.publisher.publish(proposal.proposalId, { external: true });
    assert.equal(result.outcome, "failed");
    assert.equal(result.layers?.hostCall, "failed");
    assert.equal(result.layers?.transcript, "failed");
    assert.equal(result.layers?.channel, "unknown");
    assert.equal(result.layers?.phone, "unknown");
    assert.equal(result.attempt?.state, "recorded");
    assert.equal(rig.host.state.channelCalls.length, 1, "actual channel call happened before transcript failure");
    assert.equal(rig.host.state.transcripts.length, 0);
    const again = await rig.publisher.publish(proposal.proposalId);
    assert.equal(again.outcome, "blocked");
    assert.equal(rig.host.state.calls.length, 1, "no automatic retry");
  }

  // failed/delivery: channel result stays unknown, no retry.
  {
    const rig = pubRig(t, { externalDelivery: "enabled" });
    rig.register({ id: "b" });
    const proposal = (await rig.propose("开场。")).proposal!;
    rig.host.fault("channel_accept", "reject");
    const result = await rig.publisher.publish(proposal.proposalId, { external: true });
    assert.equal(result.outcome, "failed");
    assert.equal(result.layers?.hostCall, "failed");
    assert.equal(result.layers?.transcript, "unknown");
    assert.equal(result.layers?.channel, "unknown");
    assert.equal(result.layers?.phone, "unknown");
    const probe = await rig.publisher.reconcile(result.attemptId!);
    assert.equal(probe.inspected, 0, "unknown probe cannot invent a result");
    assert.equal(rig.host.state.calls.length, 1);
  }

  // connection timeout at enqueue and cut receipt after submit.
  for (const fault of ["timeout", "cut"] as const) {
    const rig = pubRig(t, { externalDelivery: "enabled" });
    rig.register({ id: "b" });
    const proposal = (await rig.propose("开场。")).proposal!;
    rig.host.fault(fault === "timeout" ? "enqueue" : "receipt_return", fault === "timeout" ? "timeout" : "cut");
    const result = await rig.publisher.publish(proposal.proposalId, { external: true });
    assert.equal(result.outcome, "unknown");
    assert.equal(result.layers?.hostCall, "unknown");
    assert.equal(result.layers?.transcript, "unknown");
    assert.equal(result.layers?.channel, "unknown", "delivery requested; timeout proves nothing");
    assert.equal(result.layers?.phone, "unknown");
    assert.equal(result.attempt?.state, "handed_off");
    const before = rig.host.state.calls.length;
    await rig.publisher.reconcile(result.attemptId!);
    await rig.publisher.publish(proposal.proposalId);
    assert.equal(rig.host.state.calls.length, before, "unknown never retried under the same or a new attempt");
  }

  // A trusted late probe advances only the proven layers of the original
  // attempt; it never resubmits and never moves phone from delivered.
  {
    const rig = pubRig(t, { externalDelivery: "enabled", probe: "available" });
    rig.register({ id: "b" });
    const proposal = (await rig.propose("开场。")).proposal!;
    rig.host.fault("transcript_append", "reject");
    const first = await rig.publisher.publish(proposal.proposalId, { external: true });
    assert.equal(first.layers?.channel, "unknown");
    const reconciled = await rig.publisher.reconcile(first.attemptId!);
    assert.equal(reconciled.attempts.length, 1);
    const attempt = rig.env.store.attempts()[0]!;
    assert.equal(reconciled.inspected, 1);
    assert.equal(attempt.channel, "accepted", "the probe proves only the channel layer");
    assert.equal(attempt.phone, "unknown", "even proven channel acceptance is not phone receipt");
    assert.equal(rig.host.state.calls.length, 1, "reconcile never calls the host again");
  }
});

test("P11.b: route change before the E claim and after the placeholder blocks the call", async (t) => {
  // Route changes before claim: publication is refused with no placeholder.
  const before = pubRig(t);
  before.register({ id: "b", target: "T:b" });
  const proposal = (await before.propose("开场。")).proposal!;
  before.host.setRoute("route-other");
  const result = await before.publisher.publish(proposal.proposalId);
  assert.equal(result.outcome, "blocked");
  assert.equal(result.reason, "route_changed");
  assert.equal(before.env.store.attempts().length, 0);
  assert.equal(before.host.state.calls.length, 0);
  assert.equal(before.book.proposals().find((item) => item.proposalId === proposal.proposalId)?.state, "withdrawn");

  // Route changes between the claim and the host call: cancel before the call.
  const hookRef: { current: ((call: number) => void) | undefined } = { current: undefined };
  const gap = pubRig(t, { hostOnCurrent: (call) => hookRef.current?.(call) });
  hookRef.current = (call) => { if (call === 2) gap.host.setRoute("route-other"); };
  gap.register({ id: "b", target: "T:b" });
  const p = (await gap.propose("开场。")).proposal!;
  const cancelled = await gap.publisher.publish(p.proposalId);
  assert.equal(cancelled.outcome, "cancelled_before_call");
  assert.equal(cancelled.reason, "route_changed");
  assert.equal(gap.env.store.attempts().length, 1);
  assert.equal(gap.host.state.calls.length, 0);
});

test("P11.b: revoked grant and W10 timing refusals block or discard without a placeholder", async (t) => {
  // Grant revoked after the proposal: the old draft is discarded, no placeholder/call.
  const revoked = pubRig(t);
  revoked.register({ id: "b", target: "T:b" });
  const proposal = (await revoked.propose("开场。")).proposal!;
  const stop = revoked.controls.applyControls({
    incidentId: "inc-stop", eventId: "ev-stop", inputSeq: 1, receivedAt: revoked.env.clock.at,
    text: "停止 T:b", controls: [{ kind: "stop", target: "T:b", purpose: "opening", quote: "停止 T:b" }],
    catalog: { targets: [{ id: "T:b", label: "T:b" }], globalTargets: [], newSlots: [] },
  });
  assert.ok(stop.length >= 0);
  const result = await revoked.publisher.publish(proposal.proposalId);
  assert.equal(result.outcome, "discarded");
  assert.equal(result.hostCalls, 0);
  assert.equal(revoked.env.store.attempts().length, 0);
  assert.equal(revoked.host.state.calls.length, 0);
  assert.equal(revoked.book.proposals().find((item) => item.proposalId === proposal.proposalId)?.state, "withdrawn");

  // Host attention busy: no model, no re-read, no placeholder, no call, draft kept.
  const busy = pubRig(t);
  busy.register({ id: "b", target: "T:b" });
  const p = (await busy.propose("开场。")).proposal!;
  const before = busy.budget();
  const busyResult = await busy.publisher.publish(p.proposalId, { timing: { attention: "busy" } });
  assert.equal(busyResult.outcome, "blocked");
  assert.match(busyResult.reason ?? "", /attention|busy/);
  assert.equal(busyResult.hostCalls, 0);
  assert.equal(busy.env.store.attempts().length, 0);
  assert.equal(busy.budget().byMeter.opening_model.used, before.byMeter.opening_model.used, "no review model spent");
  assert.equal(busy.budget().byMeter.external_read.used, before.byMeter.external_read.used, "no re-read spent");
  assert.equal(busy.book.proposals().find((item) => item.proposalId === p.proposalId)?.state, "proposed");
});
