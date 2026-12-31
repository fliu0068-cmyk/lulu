// W11/W10 E1: decisions 08/09 external sync, safe delivery evidence and
// recovery last-look. Fixed clock, temporary W01 SQLite, synthetic source,
// scripted model, SyntheticHost fake channel and an explicit policy port.
// No real WeChat, phone, network, provider or personal data is involved.

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, OpeningBook,
  type OpeningCandidateRecord, type OpeningCompareResult, type OpeningExternalPolicySnapshot,
  type OpeningRules, type OpeningTimingInput,
} from "../core/index.ts";
import { ensureBudget, usage } from "../core/budget/index.ts";
import { fixedClock, newStore } from "../core/test/store-support.ts";
import {
  LocalSourceAdapter, SourcePolicy, SourceRuntime, budgetSourceMeter, controlBookGrant, normalizeSourceArticle,
  type LocalPageFixture, type SourceRecord, type SourceRecheckResult,
} from "../src/sources/index.ts";
import { prePublicationRecheck } from "../src/research.ts";
import {
  PublicationBook, SyntheticHost, publicationChannelBindingRef,
  type PublicationRecheckRequest,
} from "../src/publication/index.ts";
import type { Model } from "../src/model.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FI = Date.parse("2027-01-04T02:00:00Z");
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

function html(paragraphs: readonly string[]): string {
  return '<!doctype html><html><head><title>Titan fixture</title></head><body><article>'
    + paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join("")
    + "</article></body></html>";
}

function page(paragraphs: readonly string[] = B_V1_PARAS): LocalPageFixture {
  return {
    canonicalUrl: URL_B, sourceId: SOURCE_ID, publisher: "Alpha News", role: "publisher",
    roleScope: [], lineage: "original", originFamily: "fam-alpha", originalUrl: null, sourceType: "page",
    publishedAt: FI - HOUR, applicableAt: FI - HOUR, parserVersion: "parser-v1",
    html: html(paragraphs), claims: [{ id: "claim-b", text: "The sensor was recalibrated on Monday.", quote: QUOTE }],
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
}

interface PubRigOptions {
  readonly at?: number;
  readonly rules?: Partial<OpeningRules>;
  readonly externalDelivery?: "closed" | "enabled";
  readonly probe?: "available" | "unknown" | "off";
  readonly messageIds?: boolean;
  readonly deliveredOverride?: boolean | null;
  readonly segmentEvidence?: "single" | "partial" | null;
  readonly suppressed?: boolean;
  readonly deliveryApproved?: boolean;
  readonly routeRevision?: string | null;
  readonly policyPort?: boolean;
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
    segmentEvidence: options.segmentEvidence ?? null,
    suppressed: options.suppressed ?? false,
    ...(options.deliveryApproved !== undefined ? { deliveryApproved: options.deliveryApproved } : {}),
    ...(options.routeRevision !== undefined ? { routeRevision: options.routeRevision } : {}),
    ...(options.hostOnCurrent ? { onCurrent: options.hostOnCurrent } : {}),
  });
  const model: Model = async (prompt, signal) => {
    signal.throwIfAborted();
    if (!prompt.startsWith("LULU_PUBLISH_VERIFY")) throw Error("unexpected model prompt");
    return { grounded: true };
  };
  const channelBindingRef = () => publicationChannelBindingRef(host.state.channel, host.state.accountId);
  const policySnapshot = (overrides: Partial<OpeningExternalPolicySnapshot> = {}): OpeningExternalPolicySnapshot => ({
    observedAt: env.clock.at,
    permission: "granted", capability: "ready", eligibility: "eligible",
    listener: "unique", inbound: "healthy", outbound: "healthy", availability: "available",
    binding: {
      bindingEpoch: env.store.bindingEpoch, routeRef: ROUTE,
      routeRevision: host.state.routeRevision ?? "rev-1", channelBindingRef: channelBindingRef(),
    },
    pet: { state: "online", observedAt: env.clock.at },
    muted: false,
    ...overrides,
  });
  let policyValue: OpeningExternalPolicySnapshot | null = null;
  let policyCalls = 0;
  const buildPublisher = (
    store: typeof env.store, openBook: OpeningBook, useControls: ControlBook,
    useHost: SyntheticHost, useRecheck: typeof recheck,
  ) => new PublicationBook({
    store, now: env.now, openings: openBook, controls: useControls, host: useHost, model,
    recheck: useRecheck, resolveSource: (read) => knownById.get(read.sourceId),
    requiredQuotes: () => ({ [SOURCE_ID]: [QUOTE] }),
    timing: () => idleTiming(env.clock.at),
    externalDelivery: options.externalDelivery ?? "enabled",
    ...(options.policyPort === false ? {} : {
      externalPolicy: async () => {
        policyCalls += 1;
        return policyValue ?? policySnapshot();
      },
    }),
    budget: { timeZone: "Asia/Shanghai" },
    owner: { senderId: "owner-dm", channel: "openclaw-weixin", accountId: "bot" },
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
    grant(target, "opening");
    grant(target, "research");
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
      validUntil: at + 5 * DAY,
      sourceVersions: { [SOURCE_ID]: known.version },
      supportGroups: [[{ kind: "evidence", id: evidence.id, revision: evidence.revision }]],
      requiredGrants: [{ target, purpose: "opening" }],
      requiredReads: [{ sourceId: SOURCE_ID, version: known.version }],
      routeRef: ROUTE,
      recipientRef: "owner-dm",
      title: "标题 " + input.id,
      body: "内容 " + input.id,
    });
    assert.equal(registered.outcome, "applied", JSON.stringify(registered));
    return { candidate: registered.candidate!, evidenceId: evidence.id };
  };
  const propose = async (
    text: string, candidateId?: string, at = env.clock.at,
  ): Promise<OpeningCompareResult> => book.compare({
    now: at, timing: idleTiming(at), route: { routeRef: ROUTE, recipientRef: "owner-dm" },
    model: (view) => {
      const chosen = candidateId ?? view.candidates[0]?.candidateId;
      return chosen ? { action: "say", candidateId: chosen, text } : { action: "skip" };
    },
  });
  return {
    env, controls, book, rules, host, known, publisher, budget, grant, register, propose,
    policy: policySnapshot, channelBindingRef,
    setPolicy: (value: OpeningExternalPolicySnapshot | null) => { policyValue = value; },
    policyCalls: () => policyCalls,
  };
}

type PubRig = ReturnType<typeof pubRig>;

function inbound(rig: Pick<PubRig, "env">, id: string): void {
  const registered = rig.env.store.registerInbound({
    sourceNamespace: "weixin.test", sourceMessageId: id,
    contentFingerprint: "fp:" + id, receivedAt: rig.env.clock.at,
  });
  assert.equal(registered.outcome, "applied", JSON.stringify(registered));
}

/** Create a handed-off-but-not-yet-called attempt (host queue pre-channel state). */
function seedQueuedAttempt(
  rig: PubRig, proposal: NonNullable<OpeningCompareResult["proposal"]>, id: string,
): string {
  const attemptId = "att:recover:" + id;
  const state = rig.env.store.state();
  const dayId = rig.budget().activeDayId;
  assert.ok(dayId);
  const claimed = rig.env.store.claimAttempt({
    attemptId, contentEventId: proposal.contentEventId, effectiveVersion: proposal.version,
    substanceKey: "sub:recover:" + id, routeRef: ROUTE, dayId: dayId!, idempotencyKey: "idem:recover:" + id,
    deliveryRequested: true,
  });
  assert.equal(claimed.outcome, "applied", JSON.stringify(claimed));
  const linked = rig.book.recordAttempt({
    attemptId, proposalId: proposal.proposalId, at: rig.env.clock.at, state: "claimed",
    routeRevision: rig.host.state.routeRevision ?? "rev-1", channelBindingRef: rig.channelBindingRef(),
  });
  assert.equal(linked.outcome, "applied", JSON.stringify(linked));
  const handed = rig.env.store.recordAttemptReceipt({ attemptId, state: "handed_off" });
  assert.equal(handed.outcome, "applied", JSON.stringify(handed));
  const candidate = proposal.snapshot.candidate;
  rig.env.store.transaction((tx) => {
    tx.db.prepare(`INSERT INTO publication_attempt_meta
      (attempt_id, proposal_id, delivery_requested, external_requested, verify_budget_ref, created_at, updated_at,
       scope_ref, binding_epoch, route_revision, policy_revision, session_epoch, input_seq, day_id,
       content_event_id, effective_version, visibility, route_signal)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      attemptId, proposal.proposalId, 1, 1, null, rig.env.clock.at, rig.env.clock.at,
      state.scopeRef, state.bindingEpoch, rig.host.state.routeRevision ?? "rev-1", state.policyRevision,
      state.sessionEpoch, state.inputSeq, dayId, proposal.contentEventId, proposal.version, "unknown", "pending",
    );
    tx.db.prepare(`INSERT INTO publication_attempt_context
      (attempt_id, proposal_id, scope_ref, binding_epoch, route_revision, policy_revision, session_epoch,
       session_id, generation_ref, route_ref, input_seq, day_id, content_event_id, effective_version,
       target, content_key, recipient_ref, required_grants_json, route_signal, visibility, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      attemptId, proposal.proposalId, state.scopeRef, state.bindingEpoch,
      rig.host.state.routeRevision ?? "rev-1", state.policyRevision,
      state.sessionEpoch, "g1", "gen-1", ROUTE, state.inputSeq, dayId, proposal.contentEventId,
      proposal.version, candidate.target, proposal.contentKey, "owner-dm",
      JSON.stringify(candidate.requiredGrants), "pending", "unknown", rig.env.clock.at, rig.env.clock.at,
    );
  });
  return attemptId;
}

test("D08 sync: one selection, one attempt, one opening count and one host call deliver the same opening to main and WeChat", async (t) => {
  const rig = pubRig(t);
  rig.register({ id: "a" });
  const proposal = (await rig.propose("同步开场。")).proposal!;
  const result = await rig.publisher.publish(proposal.proposalId);
  assert.equal(result.outcome, "published");
  assert.equal(result.externalDecision, "sync");
  assert.equal(result.externalReason, null);
  assert.equal(result.external?.decision, "sync");
  assert.equal(result.external?.snapshot?.permission, "granted");
  assert.equal(result.external?.checks.decision, "sync");
  assert.equal(result.layers?.hostCall, "posted");
  assert.equal(result.layers?.transcript, "written");
  assert.equal(rig.host.state.calls.length, 1, "one host handoff");
  assert.equal(rig.host.state.calls[0]!.deliver, true, "the same handoff requested WeChat delivery");
  assert.equal(rig.host.state.channelCalls.length, 1);
  assert.equal(rig.host.state.channelAccepted.length, 1);
  assert.equal(rig.host.state.transcripts.length, 1);
  assert.equal(rig.env.store.attempts().length, 1, "one W01 attempt");
  assert.equal(rig.book.attempts().length, 1, "one W10 attempt link");
  assert.equal(rig.book.proposals().filter((item) => item.proposalId === proposal.proposalId && item.state === "consumed").length, 1);
  assert.equal(rig.book.candidates({ state: "current" }).length, 0, "the selected candidate is processed once");
  assert.equal(rig.book.candidates({ state: "processed" }).length, 1);
  assert.equal(rig.budget().byMeter.opening_attempt.used, 1, "one opening count");
  assert.notEqual(result.attemptId, rig.env.store.attempts()[0]!.idempotencyKey, "attempt id and idempotency key are independent");

  // A repeat attempt never creates a second channel send, placeholder or count.
  const again = await rig.publisher.publish(proposal.proposalId);
  assert.equal(again.outcome, "blocked");
  assert.equal(rig.host.state.calls.length, 1);
  assert.equal(rig.host.state.channelCalls.length, 1);
  assert.equal(rig.env.store.attempts().length, 1);
  assert.equal(rig.budget().byMeter.opening_attempt.used, 1);

  const record = rig.publisher.deliveryRecord(result.attemptId!);
  assert.ok(record);
  assert.equal(record!.idempotencyKey, rig.env.store.attempts()[0]!.idempotencyKey);
  assert.equal(record!.external?.decision, "sync");
  assert.equal(record!.identity.recipientRef, "owner-dm");
  assert.equal(record!.identity.routeRef, ROUTE);
  assert.equal(record!.identity.routeRevision, "rev-1");
  assert.equal(record!.identity.bindingEpoch, rig.env.store.bindingEpoch);
  assert.equal(record!.identity.sessionEpoch, rig.env.store.state().sessionEpoch);
  assert.equal(record!.identity.policyRevision, rig.env.store.state().policyRevision);
  assert.equal(record!.identity.inputSeq, rig.env.store.state().inputSeq);
  assert.equal(record!.identity.dayId, rig.budget().activeDayId);
  assert.equal(record!.provenance.hostQueueId, "q-1");
  assert.equal(record!.provenance.routeRef, ROUTE);
  assert.equal(record!.suppression.suppressed, null, "no suppression means unknown, not false");
  assert.equal(record!.normalPath, "reconcile_only",
    "delivered=true without direct channel evidence leaves the channel unknown and reconcile-only");
  assert.equal(record!.reconcileOnly, true);
});

test("D08 sync: every eligible opening under the same conditions syncs once; there is no WeChat-only filtering", async (t) => {
  const rig = pubRig(t);
  rig.register({ id: "a" });
  rig.register({ id: "b" });
  const first = (await rig.propose("第一句开场。")).proposal!;
  const r1 = await rig.publisher.publish(first.proposalId);
  assert.equal(r1.outcome, "published");
  assert.equal(r1.externalDecision, "sync");
  rig.env.clock.at += 60_000;
  const second = (await rig.propose("第二句开场。")).proposal!;
  const r2 = await rig.publisher.publish(second.proposalId);
  assert.equal(r2.outcome, "published");
  assert.equal(r2.externalDecision, "sync");
  assert.equal(rig.host.state.calls.length, 2);
  assert.equal(rig.host.state.calls.every((call) => call.deliver), true);
  assert.equal(rig.host.state.channelCalls.length, 2);
  assert.equal(rig.host.state.transcripts.length, 2);
  assert.equal(rig.env.store.attempts().length, 2);
  assert.equal(rig.budget().byMeter.opening_attempt.used, 2);
});

test("D08: no independent permission publishes main only and never backfills later", async (t) => {
  const rig = pubRig(t);
  rig.register({ id: "a" });
  const proposal = (await rig.propose("无权限主会话。")).proposal!;
  rig.setPolicy(rig.policy({ permission: "not_requested" }));
  const result = await rig.publisher.publish(proposal.proposalId);
  assert.equal(result.outcome, "published");
  assert.equal(result.externalDecision, "not_requested");
  assert.equal(result.externalReason, "permission_not_requested");
  assert.equal(rig.host.state.calls.length, 1);
  assert.equal(rig.host.state.calls[0]!.deliver, false);
  assert.equal(rig.host.state.channelCalls.length, 0);
  assert.equal(rig.host.state.transcripts.length, 1, "the main-session opening is written");
  const record = rig.publisher.deliveryRecord(result.attemptId!);
  assert.equal(record?.external?.decision, "not_requested");
  assert.equal(record?.external?.reason, "permission_not_requested");

  // Permission granted later must not reopen the completed record or resend.
  rig.setPolicy(rig.policy({ permission: "granted" }));
  const review = await rig.publisher.reviewBeforeDelivery(result.attemptId!);
  assert.equal(review.outcome, "denied");
  assert.equal(review.reason, "already_completed");
  const claim = await rig.publisher.claimPreDelivery(result.attemptId!);
  assert.equal(claim.outcome, "denied");
  const again = await rig.publisher.publish(proposal.proposalId);
  assert.equal(again.outcome, "blocked");
  assert.equal(rig.host.state.calls.length, 1);
  assert.equal(rig.host.state.channelCalls.length, 0);
});

test("D09: confirmed WeChat unavailable + online pet is main-only and never backfills after recovery", async (t) => {
  const rig = pubRig(t);
  rig.register({ id: "a" });
  const proposal = (await rig.propose("微信不可用在线降级。")).proposal!;
  rig.setPolicy(rig.policy({
    availability: "unavailable", outbound: "degraded", pet: { state: "online", observedAt: rig.env.clock.at },
  }));
  const result = await rig.publisher.publish(proposal.proposalId);
  assert.equal(result.outcome, "published");
  assert.equal(result.externalDecision, "main_only_fallback");
  assert.equal(result.externalReason, "wechat_unavailable:availability_unavailable");
  assert.equal(rig.host.state.calls.length, 1);
  assert.equal(rig.host.state.calls[0]!.deliver, false, "only the main session is requested");
  assert.equal(rig.host.state.channelCalls.length, 0);
  assert.equal(rig.host.state.transcripts.length, 1);
  assert.equal(rig.budget().byMeter.opening_attempt.used, 1, "one placeholder/count for the main-only fallback");
  assert.equal(rig.publisher.deliveryRecord(result.attemptId!)?.external?.decision, "main_only_fallback");

  rig.setPolicy(rig.policy()); // WeChat available again
  assert.equal((await rig.publisher.reviewBeforeDelivery(result.attemptId!)).outcome, "denied");
  assert.equal((await rig.publisher.claimPreDelivery(result.attemptId!)).outcome, "denied");
  assert.equal((await rig.publisher.publish(proposal.proposalId)).outcome, "blocked");
  assert.equal(rig.host.state.calls.length, 1);
  assert.equal(rig.host.state.channelCalls.length, 0, "the old content is never backfilled to WeChat");
});

test("D09: unavailable + offline pet defers without placeholder/count and re-evaluates to one sync later", async (t) => {
  const rig = pubRig(t);
  rig.register({ id: "a" });
  const proposal = (await rig.propose("离线暂缓。")).proposal!;
  rig.setPolicy(rig.policy({
    availability: "unavailable", pet: { state: "offline", observedAt: rig.env.clock.at },
  }));
  const deferred = await rig.publisher.publish(proposal.proposalId);
  assert.equal(deferred.outcome, "blocked");
  assert.equal(deferred.reason, "wechat_unavailable:availability_unavailable:pet_offline");
  assert.equal(deferred.externalDecision, "deferred_pending_recheck");
  assert.equal(rig.host.state.calls.length, 0);
  assert.equal(rig.env.store.attempts().length, 0);
  assert.equal(rig.book.attempts().length, 0);
  assert.equal(rig.budget().byMeter.opening_attempt.used, 0);
  assert.equal(rig.book.proposals().find((item) => item.proposalId === proposal.proposalId)?.state, "proposed");
  assert.equal(rig.book.candidates({ state: "current" }).length, 1);
  assert.equal(rig.book.externalSyncState({ proposalId: proposal.proposalId })?.decision, "deferred_pending_recheck");

  rig.setPolicy(rig.policy());
  const result = await rig.publisher.publish(proposal.proposalId);
  assert.equal(result.outcome, "published");
  assert.equal(result.externalDecision, "sync");
  assert.equal(rig.host.state.calls.length, 1);
  assert.equal(rig.host.state.channelCalls.length, 1);
  assert.equal(rig.env.store.attempts().length, 1);
  assert.equal(rig.budget().byMeter.opening_attempt.used, 1);
});

test("D09: unknown availability, pet and stale policy defer without guessing", async (t) => {
  {
    const rig = pubRig(t);
    rig.register({ id: "a" });
    const proposal = (await rig.propose("未知可用性。")).proposal!;
    rig.setPolicy(rig.policy({ availability: "unknown" }));
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "blocked");
    assert.equal(result.reason, "availability_unknown");
    assert.equal(result.externalDecision, "deferred_pending_recheck");
    assert.equal(rig.host.state.calls.length, 0);
    assert.equal(rig.budget().byMeter.opening_attempt.used, 0);
  }
  {
    const rig = pubRig(t);
    rig.register({ id: "a" });
    const proposal = (await rig.propose("未知桌宠。")).proposal!;
    rig.setPolicy(rig.policy({
      availability: "unavailable", pet: { state: "unknown", observedAt: rig.env.clock.at },
    }));
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "blocked");
    assert.equal(result.reason, "wechat_unavailable:availability_unavailable:pet_unknown");
    assert.equal(rig.host.state.calls.length, 0);
  }
  {
    const rig = pubRig(t);
    rig.register({ id: "a" });
    const proposal = (await rig.propose("过期策略快照。")).proposal!;
    rig.setPolicy(rig.policy({ observedAt: rig.env.clock.at - 61_000 }));
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "blocked");
    assert.equal(result.reason, "policy_stale");
    assert.equal(rig.host.state.calls.length, 0);
    assert.equal(rig.budget().byMeter.opening_attempt.used, 0);
  }
});

test("D08/09 production default: external delivery stays closed and unproven host routes fall back to main only", async (t) => {
  {
    const rig = pubRig(t, { externalDelivery: "closed" });
    rig.register({ id: "a" });
    const proposal = (await rig.propose("生产默认关闭。")).proposal!;
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "published");
    assert.equal(result.externalDecision, "main_only_fallback");
    assert.equal(result.externalReason, "external_delivery_closed");
    assert.equal(rig.host.state.calls.length, 1);
    assert.equal(rig.host.state.calls[0]!.deliver, false);
    assert.equal(rig.host.state.channelCalls.length, 0);
    assert.equal(result.external?.snapshot?.availability, "available",
      "W10 policy evidence is retained even when W11's production switch is closed");
  }
  {
    const rig = pubRig(t, { deliveryApproved: false });
    rig.register({ id: "a" });
    const proposal = (await rig.propose("宿主未证明路由。")).proposal!;
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "published");
    assert.equal(result.externalDecision, "main_only_fallback");
    assert.equal(result.externalReason, "host_delivery_unproven");
    assert.equal(rig.host.state.calls[0]!.deliver, false);
    assert.equal(rig.host.state.channelCalls.length, 0);
  }
});

test("D09 recovery: a valid queued record has one revalidated normal path and an atomic channel claim", async (t) => {
  const rig = pubRig(t);
  rig.register({ id: "a" });
  const proposal = (await rig.propose("恢复有效路径。")).proposal!;
  const attemptId = seedQueuedAttempt(rig, proposal, "valid");
  assert.equal(rig.publisher.deliveryRecord(attemptId)?.normalPath, "revalidated_recovery");
  assert.equal(rig.host.state.calls.length, 0);
  const review = await rig.publisher.reviewBeforeDelivery(attemptId);
  assert.equal(review.outcome, "allowed");
  assert.equal(review.externalDecision, "sync");
  assert.equal(review.checks.external, "sync");
  const claim = await rig.publisher.claimPreDelivery(attemptId);
  assert.equal(claim.outcome, "allowed");
  assert.ok(claim.claimId);
  assert.match(claim.requiredCall!, /^host_channel_call_once:claim:/);
  assert.equal(claim.externalDecision, "sync");
  assert.equal(rig.host.state.calls.length, 0, "the claim itself never calls the channel");
  assert.equal(rig.host.state.channelCalls.length, 0);
  const second = await rig.publisher.claimPreDelivery(attemptId);
  assert.equal(second.outcome, "denied");
  assert.equal(second.reason, "already_claimed");
  assert.equal(rig.host.state.channelCalls.length, 0);
  const finished = rig.publisher.finishDeliveryClaim(attemptId, claim.claimId!);
  assert.equal(finished.outcome, "allowed");
  assert.equal(rig.publisher.deliveryRecord(attemptId)?.deliveryGate?.state, "used");
});

test("D09 recovery last-look: changed permission/pet/binding/route/input/withdrawal/expiry/mute/unknown all block the channel call", async (t) => {
  const build = async (id: string) => {
    const rig = pubRig(t);
    rig.register({ id: "a" });
    const proposal = (await rig.propose("恢复阻断 " + id + "。")).proposal!;
    const attemptId = seedQueuedAttempt(rig, proposal, id);
    return { rig, proposal, attemptId };
  };

  {
    const { rig, attemptId } = await build("offline-pet");
    rig.setPolicy(rig.policy({
      availability: "unavailable", pet: { state: "online", observedAt: rig.env.clock.at },
    }));
    const review = await rig.publisher.reviewBeforeDelivery(attemptId);
    assert.equal(review.outcome, "denied");
    assert.equal(review.externalDecision, "main_only_fallback");
    assert.match(review.reason!, /^external_main_only_fallback/);
    const claim = await rig.publisher.claimPreDelivery(attemptId);
    assert.equal(claim.outcome, "denied");
    assert.match(claim.reason!, /^external_main_only_fallback/);
    assert.equal(rig.host.state.calls.length, 0);
    assert.equal(rig.host.state.channelCalls.length, 0);
    assert.equal(rig.book.externalSyncState({ attemptId })?.decision, "main_only_fallback");
  }
  {
    const { rig, attemptId } = await build("revoked");
    rig.setPolicy(rig.policy({ permission: "revoked" }));
    const claim = await rig.publisher.claimPreDelivery(attemptId);
    assert.equal(claim.outcome, "denied");
    assert.equal(claim.reason, "external_not_requested:permission_revoked");
    assert.equal(rig.host.state.channelCalls.length, 0);
  }
  {
    const { rig, attemptId } = await build("pending-input");
    inbound(rig, "late-input");
    const claim = await rig.publisher.claimPreDelivery(attemptId);
    assert.equal(claim.outcome, "denied");
    assert.ok(["new_input", "pending_input"].includes(claim.reason ?? ""), claim.reason ?? "");
    assert.equal(rig.host.state.channelCalls.length, 0);
  }
  {
    const { rig, attemptId } = await build("withdrawn");
    const withdrawn = rig.publisher.withdraw({ attemptId, reason: "withdrawn" });
    assert.equal(withdrawn.outcome, "applied");
    const claim = await rig.publisher.claimPreDelivery(attemptId);
    assert.equal(claim.outcome, "denied");
    assert.equal(claim.reason, "withdrawn");
    assert.equal(rig.host.state.channelCalls.length, 0);
  }
  {
    const { rig, attemptId } = await build("route-changed");
    // Both host and fresh policy point at the new route: the old attempt must
    // still be blocked rather than redirected to the new account.
    rig.host.state.routeRef = "route-new";
    rig.setPolicy(rig.policy({
      binding: {
        bindingEpoch: rig.env.store.bindingEpoch, routeRef: "route-new", routeRevision: "rev-1",
        channelBindingRef: rig.channelBindingRef(),
      },
    }));
    const claim = await rig.publisher.claimPreDelivery(attemptId);
    assert.equal(claim.outcome, "denied");
    assert.equal(claim.reason, "route_changed");
    assert.equal(rig.host.state.channelCalls.length, 0);
    assert.equal(rig.env.store.attempts().length, 1, "no automatic second attempt on the new route");
  }
  {
    const { rig, attemptId } = await build("route-revision");
    rig.host.state.routeRevision = "rev-2";
    rig.setPolicy(rig.policy({
      binding: {
        bindingEpoch: rig.env.store.bindingEpoch, routeRef: ROUTE, routeRevision: "rev-2",
        channelBindingRef: rig.channelBindingRef(),
      },
    }));
    const claim = await rig.publisher.claimPreDelivery(attemptId);
    assert.equal(claim.outcome, "denied");
    assert.equal(claim.reason, "route_changed");
    assert.equal(rig.host.state.channelCalls.length, 0);
  }
  {
    const { rig, attemptId } = await build("rebind");
    rig.setPolicy(rig.policy({
      binding: {
        bindingEpoch: "old-binding", routeRef: ROUTE, routeRevision: "rev-1",
        channelBindingRef: rig.channelBindingRef(),
      },
    }));
    const claim = await rig.publisher.claimPreDelivery(attemptId);
    assert.equal(claim.outcome, "denied");
    assert.match(claim.reason!, /^external_blocked:rebind$/);
    assert.equal(rig.host.state.channelCalls.length, 0);
  }
  {
    const { rig, attemptId } = await build("expired");
    rig.env.clock.at += 6 * 60_000;
    rig.setPolicy(null);
    const claim = await rig.publisher.claimPreDelivery(attemptId);
    assert.equal(claim.outcome, "denied");
    assert.ok(["proposal_expired", "content_unavailable"].includes(claim.reason ?? ""), claim.reason ?? "");
    assert.equal(rig.host.state.channelCalls.length, 0);
  }
  {
    const { rig, attemptId } = await build("muted");
    rig.setPolicy(rig.policy({ muted: true }));
    const claim = await rig.publisher.claimPreDelivery(attemptId);
    assert.equal(claim.outcome, "denied");
    assert.equal(claim.reason, "external_blocked:muted");
    assert.equal(rig.host.state.channelCalls.length, 0);
  }
  {
    const { rig, attemptId } = await build("unknown-outcome");
    const evidence = rig.publisher.recordEvidence({
      attemptId, trusted: true, source: "late_receipt", hostCall: "unknown",
      routeSignal: "unknown", evidenceRef: "test:unknown",
    });
    assert.equal(evidence.outcome, "applied");
    const claim = await rig.publisher.claimPreDelivery(attemptId);
    assert.equal(claim.outcome, "denied");
    assert.equal(claim.reason, "outcome_unknown_reconcile_only");
    assert.equal(rig.host.state.channelCalls.length, 0);
    assert.equal(rig.publisher.deliveryRecord(attemptId)?.normalPath, "reconcile_only");
  }
});

test("D08/09 supply evidence: suppression, delivered, client id and text/time never imply acceptance, receipt or visibility", async (t) => {
  const rig = pubRig(t, {
    suppressed: true, deliveredOverride: true, messageIds: true, probe: "off",
  });
  rig.register({ id: "a" });
  const proposal = (await rig.propose("被抑制仍 delivered 为真。")).proposal!;
  const result = await rig.publisher.publish(proposal.proposalId);
  assert.equal(result.outcome, "published");
  assert.equal(result.externalDecision, "sync");
  assert.equal(rig.host.state.calls.length, 1);
  assert.equal(rig.host.state.channelCalls.length, 1);
  assert.equal(rig.host.state.channelAccepted.length, 1);
  const receipt = rig.host.state.receipts[0]!.receipt;
  assert.equal(receipt.status, "posted");
  if (receipt.status === "posted") {
    assert.equal(receipt.delivered, true, "the host reports delivered=true even when suppressed");
    assert.equal(receipt.suppressed, true);
  }
  assert.equal(result.layers?.hostCall, "posted");
  assert.equal(result.layers?.transcript, "written");
  assert.equal(result.layers?.channel, "unknown", "no direct channel evidence: never promoted from delivered");
  assert.equal(result.layers?.phone, "unknown");
  assert.equal(result.layers?.visibility, "unknown");
  const record = rig.publisher.deliveryRecord(result.attemptId!)!;
  assert.equal(record.suppression.suppressed, true);
  assert.equal(record.suppression.reason, "synthetic_suppressed");
  assert.equal(record.layers.channel, "unknown");
  assert.equal(record.layers.phone, "unknown");
  assert.equal(record.layers.visibility, "unknown");
  assert.equal(record.provenance.hostQueueId, "q-1");
  assert.equal(record.provenance.serverMessageId, "wxmsg-q-1", "explicit host server id stays an opaque string");
  assert.equal(record.provenance.clientId, null);
  assert.ok(record.provenance.unknown.includes("client_id"));
  const invitationRecord = rig.book.invitation(result.attemptId!);
  assert.notEqual(invitationRecord?.responseState, "unanswered", "no display evidence never counts as unanswered");
  assert.equal(rig.book.invitationDiagnostics(result.attemptId!)?.countableUnanswered, false);

  // A client id is linkage only; it never advances acceptance/receipt/visibility.
  const provenance = rig.publisher.recordProvenance({
    attemptId: result.attemptId!, kind: "client_id", value: "client-long-opaque-1", trusted: true, source: "test",
  });
  assert.equal(provenance.outcome, "applied");
  const afterClient = rig.publisher.deliveryRecord(result.attemptId!)!;
  assert.equal(afterClient.provenance.clientId, "client-long-opaque-1");
  assert.equal(afterClient.layers.channel, "unknown");
  assert.equal(afterClient.layers.phone, "unknown");
  assert.equal(afterClient.layers.visibility, "unknown");

  // Direct channel acceptance advances only the channel layer.
  const accepted = rig.publisher.recordEvidence({
    attemptId: result.attemptId!, trusted: true, source: "channel_evidence", channel: "accepted",
    evidenceRef: "channel:accepted",
  });
  assert.equal(accepted.outcome, "applied");
  assert.equal(accepted.attempt?.channel, "accepted");
  assert.equal(accepted.attempt?.phone, "unknown");
  assert.equal(rig.publisher.deliveryRecord(result.attemptId!)?.layers.visibility, "unknown");

  // Reconciliation without a probe never fabricates evidence and never calls
  // the host again.
  const reconciled = await rig.publisher.reconcile(result.attemptId!);
  assert.equal(reconciled.inspected, 0);
  assert.equal(rig.host.state.calls.length, 1);
  assert.equal(rig.host.state.channelCalls.length, 1);
});

test("D08/09 same text/time is distinct; only trusted ids map; a short bare reply stays natural", async (t) => {
  const rig = pubRig(t, { messageIds: true });
  rig.register({ id: "first" });
  rig.register({ id: "second" });
  const text = "同一句开场文字。";
  const firstProposal = (await rig.propose(text)).proposal!;
  const first = await rig.publisher.publish(firstProposal.proposalId, { external: true });
  assert.equal(first.outcome, "published");
  rig.env.clock.at += 60_000;
  const secondProposal = (await rig.propose(text)).proposal!;
  const second = await rig.publisher.publish(secondProposal.proposalId, { external: true });
  assert.equal(second.outcome, "published");
  assert.notEqual(first.attemptId, second.attemptId);
  assert.equal(rig.host.state.calls.length, 2);
  const receipts = rig.host.state.receipts;
  const firstId = (receipts.find((item) => item.attemptId === first.attemptId)!.receipt as { messageId?: string }).messageId;
  const secondId = (receipts.find((item) => item.attemptId === second.attemptId)!.receipt as { messageId?: string }).messageId;
  assert.ok(firstId && secondId && firstId !== secondId);
  // The earlier exact message id maps only the earlier attempt, even though
  // both openings have identical text and close timestamps.
  const earlier = rig.publisher.resolveReference({ quotedMessageId: firstId, senderId: "owner-dm" });
  assert.equal(earlier.tier, "exact");
  assert.equal(earlier.attemptId, first.attemptId);
  const later = rig.publisher.resolveReference({ quotedMessageId: secondId, senderId: "owner-dm" });
  assert.equal(later.tier, "exact");
  assert.equal(later.attemptId, second.attemptId);
  const unknown = rig.publisher.resolveReference({ quotedMessageId: "unknown-id", senderId: "owner-dm" });
  assert.equal(unknown.tier, "unmapped");
  const none = rig.publisher.resolveReference({ senderId: "owner-dm" });
  assert.equal(none.tier, "none");
  assert.equal(none.naturalReply, true);
});

test("D09 unknown/handed-off is reconcile-only, advances from a trusted probe and never re-posts", async (t) => {
  const rig = pubRig(t, { probe: "off" });
  rig.register({ id: "a" });
  const proposal = (await rig.propose("回执丢失只对账。")).proposal!;
  rig.host.fault("receipt_return", "cut");
  const result = await rig.publisher.publish(proposal.proposalId);
  assert.equal(result.outcome, "unknown");
  assert.equal(rig.host.state.calls.length, 1);
  assert.equal(rig.host.state.channelCalls.length, 1);
  assert.equal(rig.host.state.channelAccepted.length, 1);
  assert.equal(rig.publisher.deliveryRecord(result.attemptId!)?.normalPath, "reconcile_only");

  const noProbe = await rig.publisher.reconcile(result.attemptId!);
  assert.equal(noProbe.inspected, 0);
  assert.equal(rig.host.state.calls.length, 1);
  const denied = await rig.publisher.claimPreDelivery(result.attemptId!);
  assert.equal(denied.outcome, "denied");
  assert.equal(denied.reason, "outcome_unknown_reconcile_only");
  assert.equal(rig.host.state.channelCalls.length, 1);

  rig.host.state.probe = "available";
  const reconciled = await rig.publisher.reconcile(result.attemptId!);
  assert.equal(reconciled.inspected, 1);
  assert.equal(reconciled.advanced, 1);
  assert.equal(rig.host.state.calls.length, 1, "reconciliation never calls host.post");
  assert.equal(rig.host.state.channelCalls.length, 1, "reconciliation never calls the channel again");
  const record = rig.publisher.deliveryRecord(result.attemptId!)!;
  assert.equal(record.layers.hostCall, "posted");
  assert.equal(record.layers.transcript, "written");
  assert.equal(record.layers.channel, "accepted");
  assert.equal(record.layers.phone, "unknown", "server acceptance is not a phone receipt");
  assert.equal(record.layers.visibility, "unknown");
  const again = await rig.publisher.publish(proposal.proposalId);
  assert.equal(again.outcome, "blocked");
  assert.equal(rig.host.state.calls.length, 1);
});

test("D08/09 unknown transcript is not backfilled by a second notification", async (t) => {
  const rig = pubRig(t);
  rig.register({ id: "a" });
  const proposal = (await rig.propose("转录失败不补发。")).proposal!;
  rig.host.fault("transcript_append", "reject");
  const result = await rig.publisher.publish(proposal.proposalId);
  assert.equal(result.outcome, "failed");
  assert.match(result.reason!, /^transcript:/);
  assert.equal(rig.host.state.calls.length, 1);
  assert.equal(rig.host.state.channelCalls.length, 1);
  assert.equal(rig.host.state.transcripts.length, 0);
  const record = rig.publisher.deliveryRecord(result.attemptId!)!;
  assert.equal(record.layers.transcript, "failed");
  assert.equal(record.layers.channel, "accepted", "channel acceptance is preserved separately from the failed transcript");

  const reconciled = await rig.publisher.reconcile(result.attemptId!);
  assert.equal(reconciled.inspected, 0, "a terminal failed record is not a resend candidate");
  const again = await rig.publisher.publish(proposal.proposalId);
  assert.equal(again.outcome, "blocked");
  assert.equal(rig.host.state.calls.length, 1, "never re-notify to backfill the transcript");
  assert.equal(rig.host.state.transcripts.length, 0);
});

test("D08/09 suppression API and missing values stay explicit and never trigger a resend", async (t) => {
  const rig = pubRig(t, { probe: "off" });
  rig.register({ id: "a" });
  const proposal = (await rig.propose("显式抑制记录。")).proposal!;
  const result = await rig.publisher.publish(proposal.proposalId);
  assert.equal(result.outcome, "published");
  assert.equal(rig.publisher.deliveryRecord(result.attemptId!)?.suppression.suppressed, null);
  const untrusted = rig.publisher.recordSuppression({ attemptId: result.attemptId!, trusted: false, reason: "x" });
  assert.equal(untrusted.outcome, "denied");
  const applied = rig.publisher.recordSuppression({
    attemptId: result.attemptId!, trusted: true, reason: "transport_suppressed", evidenceRef: "test:suppress",
  });
  assert.equal(applied.outcome, "applied");
  const duplicate = rig.publisher.recordSuppression({
    attemptId: result.attemptId!, trusted: true, reason: "transport_suppressed", evidenceRef: "test:suppress",
  });
  assert.equal(duplicate.outcome, "duplicate");
  const record = rig.publisher.deliveryRecord(result.attemptId!)!;
  assert.equal(record.suppression.suppressed, true);
  assert.equal(record.suppression.reason, "transport_suppressed");
  assert.equal(record.layers.channel, "unknown");
  assert.equal(record.layers.phone, "unknown");
  assert.equal(record.layers.visibility, "unknown");
  assert.equal(rig.host.state.calls.length, 1);
  assert.equal(rig.host.state.channelCalls.length, 1);
});

test("D08 fix: conservative no-permission policy with missing WeChat binding/route still publishes the main session", async (t) => {
  {
    const rig = pubRig(t);
    rig.register({ id: "a" });
    const proposal = (await rig.propose("无许可仍写主会话。")).proposal!;
    rig.host.state.routeRef = null;
    rig.setPolicy(rig.policy({
      permission: "not_requested", binding: null,
      listener: "unknown", inbound: "unknown", outbound: "unknown", availability: "unknown",
      pet: { state: "unknown", observedAt: null },
    }));
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "published");
    assert.equal(result.externalDecision, "not_requested");
    assert.equal(result.externalReason, "permission_not_requested");
    assert.equal(result.external?.checks.permission, "not_requested");
    assert.equal("rebind" in (result.external?.checks ?? {}), false);
    assert.equal("route" in (result.external?.checks ?? {}), false);
    assert.equal(rig.host.state.calls.length, 1);
    assert.equal(rig.host.state.calls[0]!.deliver, false);
    assert.equal(rig.host.state.channelCalls.length, 0, "no external send is requested");
    assert.equal(rig.host.state.transcripts.length, 1);
    assert.equal(rig.budget().byMeter.opening_attempt.used, 1);
    const record = rig.publisher.deliveryRecord(result.attemptId!)!;
    assert.equal(record.external?.decision, "not_requested");
    assert.equal(record.layers.channel, "not_requested");
    const meta = rig.env.store.db.prepare(
      "SELECT external_requested, delivery_requested FROM publication_attempt_meta WHERE attempt_id = ?",
    ).get(result.attemptId!) as { external_requested: number; delivery_requested: number };
    assert.equal(meta.external_requested, 0, "the attempt did not request an external channel send");
    assert.equal(meta.delivery_requested, 0);
  }
  {
    const rig = pubRig(t);
    rig.register({ id: "a" });
    const proposal = (await rig.propose("未验收仍写主会话。")).proposal!;
    rig.host.state.routeRef = null;
    rig.setPolicy(rig.policy({ capability: "not_ready", binding: null }));
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "published");
    assert.equal(result.externalDecision, "not_requested");
    assert.equal(result.externalReason, "capability_not_ready");
    assert.equal(rig.host.state.calls.length, 1);
    assert.equal(rig.host.state.calls[0]!.deliver, false);
    assert.equal(rig.host.state.channelCalls.length, 0);
    assert.equal(rig.host.state.transcripts.length, 1);
  }
});

test("D09 fix: unavailable + online pet needs no WeChat binding/route and publishes main only; offline defers", async (t) => {
  {
    const rig = pubRig(t);
    rig.register({ id: "a" });
    const proposal = (await rig.propose("不可用在线写主会话。")).proposal!;
    rig.host.state.routeRef = null;
    rig.setPolicy(rig.policy({
      availability: "unavailable", binding: null,
      pet: { state: "online", observedAt: rig.env.clock.at },
    }));
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "published");
    assert.equal(result.externalDecision, "main_only_fallback");
    assert.equal(result.externalReason, "wechat_unavailable:availability_unavailable");
    assert.equal(result.external?.checks.pet, "online");
    assert.equal(rig.host.state.calls.length, 1);
    assert.equal(rig.host.state.calls[0]!.deliver, false);
    assert.equal(rig.host.state.channelCalls.length, 0);
    assert.equal(rig.host.state.transcripts.length, 1);
    assert.equal(rig.budget().byMeter.opening_attempt.used, 1);
    const record = rig.publisher.deliveryRecord(result.attemptId!)!;
    assert.equal(record.external?.decision, "main_only_fallback");
    assert.equal(record.layers.channel, "not_requested");
    const meta = rig.env.store.db.prepare(
      "SELECT external_requested, delivery_requested FROM publication_attempt_meta WHERE attempt_id = ?",
    ).get(result.attemptId!) as { external_requested: number; delivery_requested: number };
    assert.equal(meta.external_requested, 0);
    assert.equal(meta.delivery_requested, 0);

    // Recovery later never upgrades this completed main-only attempt.
    rig.setPolicy(rig.policy());
    assert.equal((await rig.publisher.reviewBeforeDelivery(result.attemptId!)).outcome, "denied");
    assert.equal((await rig.publisher.claimPreDelivery(result.attemptId!)).outcome, "denied");
    assert.equal(rig.host.state.channelCalls.length, 0);
  }
  {
    const rig = pubRig(t);
    rig.register({ id: "a" });
    const proposal = (await rig.propose("不可用离线暂缓。")).proposal!;
    rig.host.state.routeRef = null;
    rig.setPolicy(rig.policy({
      availability: "unavailable", binding: null,
      pet: { state: "offline", observedAt: rig.env.clock.at },
    }));
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "blocked");
    assert.equal(result.reason, "wechat_unavailable:availability_unavailable:pet_offline");
    assert.equal(result.externalDecision, "deferred_pending_recheck");
    assert.equal(rig.host.state.calls.length, 0);
    assert.equal(rig.env.store.attempts().length, 0);
    assert.equal(rig.budget().byMeter.opening_attempt.used, 0);
    assert.equal(rig.book.proposals().find((item) => item.proposalId === proposal.proposalId)?.state, "proposed");
  }
});

test("D08/09 fix: unknown capability/eligibility/availability still defers; sync requires proven binding/route", async (t) => {
  {
    const rig = pubRig(t);
    rig.register({ id: "a" });
    const proposal = (await rig.propose("未知能力暂缓。")).proposal!;
    rig.host.state.routeRef = null;
    rig.setPolicy(rig.policy({ capability: "unknown", binding: null }));
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "blocked");
    assert.equal(result.reason, "capability_unknown");
    assert.equal(result.externalDecision, "deferred_pending_recheck");
    assert.equal(rig.host.state.calls.length, 0);
    assert.equal(rig.budget().byMeter.opening_attempt.used, 0);
  }
  {
    const rig = pubRig(t);
    rig.register({ id: "a" });
    const proposal = (await rig.propose("未知当天资格暂缓。")).proposal!;
    rig.host.state.routeRef = null;
    rig.setPolicy(rig.policy({ eligibility: "unknown", binding: null }));
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "blocked");
    assert.equal(result.reason, "eligibility_unknown");
    assert.equal(result.externalDecision, "deferred_pending_recheck");
    assert.equal(rig.host.state.calls.length, 0);
  }
  {
    // Granted + ready + eligible + available, but no binding/route: cannot
    // sync and must not publish solely because external policy wanted sync.
    const rig = pubRig(t);
    rig.register({ id: "a" });
    const proposal = (await rig.propose("缺少路由不猜同步。")).proposal!;
    rig.host.state.routeRef = null;
    rig.setPolicy(rig.policy({ binding: null }));
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "blocked");
    assert.equal(result.reason, "binding_unknown");
    assert.equal(result.externalDecision, "deferred_pending_recheck");
    assert.equal(rig.host.state.calls.length, 0);
    assert.equal(rig.budget().byMeter.opening_attempt.used, 0);
  }
  {
    // A proven but different route is a safety block, not a redirect.
    const rig = pubRig(t);
    rig.register({ id: "a" });
    const proposal = (await rig.propose("旧路由不改道。")).proposal!;
    rig.host.state.routeRef = "route-other";
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "blocked");
    assert.equal(result.reason, "route_changed");
    assert.equal(result.externalDecision, "sync");
    assert.equal(rig.host.state.calls.length, 0);
    assert.equal(rig.env.store.attempts().length, 0);
  }
  {
    // Sync with an unproven host route (null) degrades to main-only; it never
    // queues or sends the old content to WeChat.
    const rig = pubRig(t);
    rig.register({ id: "a" });
    const proposal = (await rig.propose("路由未证降级主会话。")).proposal!;
    rig.host.state.routeRef = null;
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "published");
    assert.equal(result.externalDecision, "main_only_fallback");
    assert.equal(result.externalReason, "host_delivery_unproven");
    assert.equal(rig.host.state.calls.length, 1);
    assert.equal(rig.host.state.calls[0]!.deliver, false);
    assert.equal(rig.host.state.channelCalls.length, 0);
    assert.equal(rig.host.state.transcripts.length, 1);
  }
});
