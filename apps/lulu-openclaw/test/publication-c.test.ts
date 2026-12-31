// W11 C11@2.0 E1 synthetic tests (X11 matrix, withdrawal/recovery safety,
// provenance/quarantine, no phone inference). Fixed clock, temporary W01
// SQLite, scripted host/model/source, synthetic channel. No real WeChat,
// phone, network, provider or personal data is touched.

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, OpeningBook,
  type OpeningCandidateRecord, type OpeningCompareResult, type OpeningRules, type OpeningTimingInput,
} from "../core/index.ts";
import { configureBudget, ensureBudget, usage } from "../core/budget/index.ts";
import { fixedClock, newStore } from "../core/test/store-support.ts";
import {
  LocalSourceAdapter, SourcePolicy, SourceRuntime, budgetSourceMeter, controlBookGrant, normalizeSourceArticle,
  type LocalPageFixture, type SourceRecord, type SourceRecheckResult,
} from "../src/sources/index.ts";
import { prePublicationRecheck } from "../src/research.ts";
import {
  PublicationBook, SyntheticHost,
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
    ...(options.hostOnCurrent ? { onCurrent: options.hostOnCurrent } : {}),
  });
  const model: Model = async (prompt, signal) => {
    signal.throwIfAborted();
    if (!prompt.startsWith("LULU_PUBLISH_VERIFY")) throw Error("unexpected model prompt");
    return { grounded: true };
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
      title: "标题 " + input.id,
      body: "内容 " + input.id,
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
  return { env, controls, book, rules, host, known, publisher, budget, grant, register, propose };
}

type PubRig = ReturnType<typeof pubRig>;

function inbound(rig: Pick<PubRig, "env">, id: string): void {
  const registered = rig.env.store.registerInbound({
    sourceNamespace: "weixin.test", sourceMessageId: id,
    contentFingerprint: "fp:" + id, receivedAt: rig.env.clock.at,
  });
  assert.equal(registered.outcome, "applied", JSON.stringify(registered));
}

/** Create a handed-off-but-not-yet-called attempt directly through W01/W10
 * (the host queue's pre-channel state) so the recovery gate can be exercised
 * without ever calling the channel a second time. */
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
  const linked = rig.book.recordAttempt({ attemptId, proposalId: proposal.proposalId, at: rig.env.clock.at, state: "claimed" });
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
      state.scopeRef, state.bindingEpoch, "unknown", state.policyRevision, state.sessionEpoch, state.inputSeq,
      dayId, proposal.contentEventId, proposal.version, "unknown", "pending",
    );
    tx.db.prepare(`INSERT INTO publication_attempt_context
      (attempt_id, proposal_id, scope_ref, binding_epoch, route_revision, policy_revision, session_epoch,
       session_id, generation_ref, route_ref, input_seq, day_id, content_event_id, effective_version,
       target, content_key, required_grants_json, route_signal, visibility, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      attemptId, proposal.proposalId, state.scopeRef, state.bindingEpoch, "unknown", state.policyRevision,
      state.sessionEpoch, "g1", "gen-1", ROUTE, state.inputSeq, dayId, proposal.contentEventId, proposal.version,
      candidate.target, proposal.contentKey, JSON.stringify(candidate.requiredGrants), "pending", "unknown",
      rig.env.clock.at, rig.env.clock.at,
    );
  });
  return attemptId;
}

test("X11 E1: posted delivered=true is only a host route signal; channel stays unknown without direct evidence", async (t) => {
  // Suppressed/route-reported receipt: delivered=true even though the bool is
  // not channel acceptance. c11@2.0 keeps the channel unknown.
  const suppressed = pubRig(t, { externalDelivery: "enabled", deliveredOverride: true });
  suppressed.register({ id: "b" });
  const p1 = (await suppressed.propose("开场。")).proposal!;
  const r1 = await suppressed.publisher.publish(p1.proposalId, { external: true });
  assert.equal(r1.outcome, "published");
  assert.equal(r1.layers?.hostCall, "posted");
  assert.equal(r1.layers?.transcript, "written");
  assert.equal(r1.layers?.channel, "unknown", "delivered=true alone never proves the channel");
  assert.equal(r1.layers?.phone, "unknown");
  assert.equal(r1.layers?.visibility, "unknown");
  assert.equal(r1.layers?.routeSignal, "delivered_true");
  assert.equal(r1.delivered, false, "no channel acceptance/submission was proven");
  assert.equal(r1.externalSubmitted, false);
  assert.equal(r1.attempt?.state, "recorded");
  assert.equal(suppressed.host.state.calls.length, 1);
  // Queue id is linked; server message id is missing => explicit unknown.
  const view1 = suppressed.publisher.provenanceView(r1.attemptId!);
  assert.equal(view1.hostQueueId, "q-1");
  assert.equal(view1.serverMessageId, null);
  assert.ok(view1.unknown.includes("server_message_id"));
  assert.ok(view1.unknown.includes("client_id"));
  assert.equal(view1.accountRef !== null, true);
  assert.equal(view1.routeRef, ROUTE);
  // No second handoff under the same or a fresh proposal.
  const again = await suppressed.publisher.publish(p1.proposalId);
  assert.equal(again.outcome, "blocked");
  assert.equal(suppressed.host.state.calls.length, 1, "no second handoff");

  // delivered=false with delivery requested also leaves channel unknown.
  const notDelivered = pubRig(t, { externalDelivery: "enabled", deliveredOverride: false });
  notDelivered.register({ id: "b" });
  const p2 = (await notDelivered.propose("开场。")).proposal!;
  const r2 = await notDelivered.publisher.publish(p2.proposalId, { external: true });
  assert.equal(r2.outcome, "published");
  assert.equal(r2.layers?.channel, "unknown");
  assert.equal(r2.layers?.routeSignal, "delivered_false");
  assert.equal(r2.delivered, false);

  // skipped with delivery requested is not "not requested": channel unknown.
  const skipped = pubRig(t, { externalDelivery: "enabled" });
  skipped.register({ id: "b" });
  const p3 = (await skipped.propose("开场。")).proposal!;
  skipped.host.fault("enqueue", "skip");
  const r3 = await skipped.publisher.publish(p3.proposalId, { external: true });
  assert.equal(r3.outcome, "skipped");
  assert.equal(r3.layers?.hostCall, "skipped");
  assert.equal(r3.layers?.channel, "unknown", "skipped is not proof the external channel was not requested");
  assert.equal(r3.layers?.phone, "unknown");
  assert.equal(r3.attempt?.state, "recorded");
});

test("X11 E1: direct trusted channel/segment evidence advances only that attempt and keeps unknown segments", async (t) => {
  // Partial segment acceptance: segment 0 accepted, segment 1 unknown.
  const partial = pubRig(t, { externalDelivery: "enabled", messageIds: true, segmentEvidence: "partial" });
  partial.register({ id: "b" });
  const p = (await partial.propose("开场。")).proposal!;
  const r = await partial.publisher.publish(p.proposalId, { external: true });
  assert.equal(r.outcome, "published");
  assert.equal(r.layers?.channel, "accepted", "only direct segment evidence upgrades the channel");
  assert.equal(r.layers?.phone, "unknown", "channel acceptance is not a phone receipt");
  assert.equal(r.layers?.visibility, "unknown");
  assert.equal(r.delivered, true);
  const view = partial.publisher.provenanceView(r.attemptId!);
  assert.equal(view.hostQueueId, "q-1");
  assert.equal(view.serverMessageId, "wxmsg-q-1");
  assert.equal(view.segments.length, 2);
  assert.deepEqual(view.segments.map((segment) => [segment.seq, segment.state]), [[0, "accepted"], [1, "unknown"]]);
  assert.ok(partial.publisher.provenance(r.attemptId!).some((item) => item.kind === "server_message_id" && item.segmentSeq === 0));
  assert.equal(partial.publisher.provenance(r.attemptId!).some((item) => item.kind === "server_message_id" && item.segmentSeq === 1), false);

  // Late trusted evidence for the unknown segment fills it; a conflicting
  // rejection for the already-accepted segment is quarantined, not applied.
  const filled = partial.publisher.recordSegmentEvidence({
    attemptId: r.attemptId!, segmentSeq: 1, state: "accepted", trusted: true, source: "channel_evidence", evidenceRef: "seg-1",
  });
  assert.equal(filled.outcome, "applied");
  assert.equal(filled.segment?.state, "accepted");
  const conflict = partial.publisher.recordSegmentEvidence({
    attemptId: r.attemptId!, segmentSeq: 0, state: "rejected", trusted: true, source: "channel_evidence", evidenceRef: "seg-0",
  });
  assert.equal(conflict.outcome, "quarantined");
  assert.equal(conflict.reason, "segment_conflict");
  assert.equal(partial.publisher.provenanceView(r.attemptId!).segments[0]?.state, "accepted", "known accepted segment is kept");
  assert.equal(partial.publisher.quarantinedMappings(r.attemptId!).some((item) => item.reason === "segment_conflict"), true);
  // Untrusted evidence and unknown attempts are refused.
  assert.equal(partial.publisher.recordSegmentEvidence({
    attemptId: r.attemptId!, segmentSeq: 1, state: "rejected", trusted: false, source: "channel_evidence",
  }).outcome, "denied");
  assert.equal(partial.publisher.recordSegmentEvidence({
    attemptId: "att:missing", segmentSeq: 0, state: "accepted", trusted: true, source: "channel_evidence",
  }).outcome, "invalid");
  assert.equal(partial.host.state.calls.length, 1, "segment evidence never resends");
});

test("X11 E1: two-stage failure keeps transcript failure and channel acceptance as separate facts; unknown stays unknown", async (t) => {
  // Channel accepted, then transcript append fails: both facts recorded.
  const twoStage = pubRig(t, { externalDelivery: "enabled", segmentEvidence: "single" });
  twoStage.register({ id: "b" });
  const p = (await twoStage.propose("开场。")).proposal!;
  twoStage.host.fault("transcript_append", "reject");
  const r = await twoStage.publisher.publish(p.proposalId, { external: true });
  assert.equal(r.outcome, "failed");
  assert.equal(r.layers?.hostCall, "failed");
  assert.equal(r.layers?.transcript, "failed");
  assert.equal(r.layers?.channel, "accepted", "channel accepted fact is preserved despite transcript failure");
  assert.equal(r.layers?.phone, "unknown");
  assert.equal(twoStage.host.state.channelAccepted.length, 1);
  assert.equal(twoStage.host.state.transcripts.length, 0);
  assert.equal(twoStage.host.state.calls.length, 1, "no automatic retry");
  assert.equal(twoStage.host.state.calls.length, 1);

  // Connection cut after the channel accepted (receipt lost): both layers
  // unknown until a trusted probe proves the channel only.
  const cut = pubRig(t, { externalDelivery: "enabled", probe: "available", segmentEvidence: "single" });
  cut.register({ id: "b" });
  const p2 = (await cut.propose("开场。")).proposal!;
  cut.host.fault("receipt_return", "cut");
  const r2 = await cut.publisher.publish(p2.proposalId, { external: true });
  assert.equal(r2.outcome, "unknown");
  assert.equal(r2.layers?.hostCall, "unknown");
  assert.equal(r2.layers?.transcript, "unknown");
  assert.equal(r2.layers?.channel, "unknown");
  assert.equal(r2.layers?.phone, "unknown");
  const before = cut.host.state.calls.length;
  const reconciled = await cut.publisher.reconcile(r2.attemptId!);
  assert.equal(reconciled.inspected, 1);
  const after = cut.env.store.attempts()[0]!;
  assert.equal(after.channel, "accepted", "trusted probe proves the channel layer of the original attempt");
  assert.equal(after.phone, "unknown", "not a phone receipt");
  assert.equal(cut.host.state.calls.length, before, "reconcile never calls the host again");
  const view = cut.publisher.provenanceView(r2.attemptId!);
  assert.equal(view.hostQueueId, "q-1", "queue link survives the lost receipt");
});

test("X11 E1: long/opaque provenance ids stay strings; conflicting mappings are quarantined, never overwritten", async (t) => {
  const rig = pubRig(t, { externalDelivery: "enabled", messageIds: true, segmentEvidence: "single" });
  rig.register({ id: "one" });
  const p1 = (await rig.propose("开场一。")).proposal!;
  const r1 = await rig.publisher.publish(p1.proposalId, { external: true });
  const longId = "wx-server-" + "x".repeat(300) + "-end";
  const applied = rig.publisher.recordProvenance({
    attemptId: r1.attemptId!, kind: "client_id", value: longId, trusted: true, source: "host_probe",
  });
  assert.equal(applied.outcome, "applied");
  assert.equal(applied.provenance?.value, longId);
  // Same mapping is idempotent.
  const dup = rig.publisher.recordProvenance({
    attemptId: r1.attemptId!, kind: "client_id", value: longId, trusted: true, source: "host_probe",
  });
  assert.equal(dup.outcome, "duplicate");
  // One attempt cannot silently get a second queue id.
  const attemptConflict = rig.publisher.recordProvenance({
    attemptId: r1.attemptId!, kind: "host_queue_id", value: "q-different", trusted: true, source: "host_probe",
  });
  assert.equal(attemptConflict.outcome, "quarantined");
  assert.equal(attemptConflict.reason, "attempt_conflict");
  assert.equal(rig.publisher.provenanceView(r1.attemptId!).hostQueueId, "q-1", "original mapping is not overwritten");
  // Numeric/object platform ids are refused, never converted.
  assert.equal(rig.publisher.recordProvenance({
    attemptId: r1.attemptId!, kind: "server_message_id", value: 12345, trusted: true, source: "host_probe",
  }).reason, "untrusted_metadata");

  // Second attempt reusing the same queue id is a conflicting mapping and is
  // quarantined; the first attempt keeps it.
  rig.env.clock.at += 60_000;
  const second = rig.register({ id: "two" });
  const p2 = (await rig.propose("开场二。", second.candidate.candidateId)).proposal!;
  const r2 = await rig.publisher.publish(p2.proposalId, { external: true });
  const conflict = rig.publisher.recordProvenance({
    attemptId: r2.attemptId!, kind: "host_queue_id", value: "q-1", trusted: true, source: "host_probe",
  });
  assert.equal(conflict.outcome, "quarantined");
  assert.equal(conflict.reason, "conflicting_mapping");
  assert.equal(rig.publisher.provenanceView(r1.attemptId!).hostQueueId, "q-1");
  assert.equal(rig.publisher.provenanceView(r2.attemptId!).hostQueueId, "q-2");
  assert.ok(rig.publisher.quarantinedMappings().some((item) => item.attemptId === r2.attemptId && item.reason === "conflicting_mapping"));
  assert.equal(rig.publisher.recordProvenance({
    attemptId: r1.attemptId!, kind: "peer_ref", value: "peer-ref:" + "p".repeat(400), trusted: false, source: "host_probe",
  }).outcome, "denied");
  assert.ok(rig.publisher.status().quarantined >= 1);
});

test("X11 E1: phone, visibility, attribution and route are separate layers with explicit evidence only", async (t) => {
  const rig = pubRig(t, { externalDelivery: "enabled", segmentEvidence: "single" });
  rig.register({ id: "b" });
  const p = (await rig.propose("开场。")).proposal!;
  const r = await rig.publisher.publish(p.proposalId, { external: true });
  assert.equal(r.layers?.channel, "accepted");
  assert.equal(r.layers?.phone, "unknown");
  assert.equal(r.layers?.visibility, "unknown");
  // Channel acceptance/route signal/attribution never infer a phone receipt.
  const phoneFromProbe = rig.publisher.recordEvidence({
    attemptId: r.attemptId!, trusted: true, source: "host_probe", phone: "confirmed",
  });
  assert.equal(phoneFromProbe.outcome, "denied");
  assert.equal(phoneFromProbe.reason, "phone_needs_explicit_evidence");
  assert.equal(rig.publisher.recordEvidence({
    attemptId: r.attemptId!, trusted: true, source: "visibility_evidence", visibility: "confirmed",
  }).outcome, "applied");
  const layers = rig.publisher.attempt(r.attemptId!)!;
  assert.equal(layers.phone, "unknown", "visibility confirmed is not a phone receipt");
  assert.equal(rig.publisher.provenanceView(r.attemptId!).attemptId, r.attemptId);
  // Visibility evidence needs its own explicit source; phone needs phone evidence.
  assert.equal(rig.publisher.recordEvidence({
    attemptId: r.attemptId!, trusted: true, source: "late_receipt", visibility: "confirmed",
  }).outcome, "denied");
  const phone = rig.publisher.recordEvidence({
    attemptId: r.attemptId!, trusted: true, source: "phone_evidence", phone: "confirmed", evidenceRef: "device-receipt-1",
  });
  assert.equal(phone.outcome, "applied");
  assert.equal(rig.publisher.attempt(r.attemptId!)!.phone, "confirmed");
  // A route signal without channel evidence never changes the channel layer.
  assert.equal(rig.publisher.recordEvidence({
    attemptId: r.attemptId!, trusted: true, source: "late_receipt", hostCall: "posted", routeSignal: "delivered_true",
  }).outcome, "duplicate");
  const attempt = rig.env.store.attempts()[0]!;
  assert.equal(attempt.channel, "accepted");
  assert.equal(attempt.phone, "confirmed");
});

test("C11 withdrawal/recovery: pre-call cancel withdraws W10 invitation; handed-off attempts keep reconciling evidence", async (t) => {
  // Pre-call cancellation after placeholder: host call 0, invitation withdrawn.
  const abortAfterClaim = new AbortController();
  const hook: { current: ((call: number) => void) | undefined } = { current: undefined };
  const cancelRig = pubRig(t, { externalDelivery: "enabled", hostOnCurrent: (call) => hook.current?.(call) });
  hook.current = (call) => { if (call === 2) abortAfterClaim.abort(); };
  cancelRig.register({ id: "b" });
  const pCancel = (await cancelRig.propose("开场三。")).proposal!;
  const cancelled = await cancelRig.publisher.publish(pCancel.proposalId, { signal: abortAfterClaim.signal, external: true });
  assert.equal(cancelled.outcome, "cancelled_before_call");
  assert.equal(cancelRig.host.state.calls.length, 0);
  assert.equal(cancelled.attempt?.state, "cancelled_before_call");
  assert.equal(cancelRig.book.invitation(cancelled.attemptId!)?.responseState, "withdrawn");

  // Handed-off unknown attempt: withdraw never cancels/retries the call, but
  // withdraws the invitation and revokes reference mappings.
  const handed = pubRig(t, { externalDelivery: "enabled", messageIds: true, segmentEvidence: "single" });
  handed.register({ id: "b" });
  const pH = (await handed.propose("开场五。")).proposal!;
  handed.host.fault("receipt_return", "cut");
  const unknown = await handed.publisher.publish(pH.proposalId, { external: true });
  assert.equal(unknown.outcome, "unknown");
  assert.equal(unknown.attempt?.state, "handed_off");
  const callsBefore = handed.host.state.calls.length;
  const withdrawn = handed.publisher.withdraw({ attemptId: unknown.attemptId! });
  assert.equal(withdrawn.outcome, "applied");
  assert.equal(withdrawn.cancelled, 0, "a handed-off attempt is not cancelled or retracted");
  assert.equal(handed.env.store.attempts()[0]!.state, "handed_off", "attempt remains for reconciliation");
  assert.equal(handed.env.store.attempts()[0]!.hostCall, "unknown");
  assert.equal(handed.book.invitation(unknown.attemptId!)?.responseState, "withdrawn");
  assert.equal(handed.host.state.calls.length, callsBefore, "withdraw never calls the host again");
  const again = handed.publisher.withdraw({ attemptId: unknown.attemptId! });
  assert.equal(again.outcome, "duplicate");

  // Withdraw by content event also cancels a still-claimed attempt through the
  // public API and withdraws the proposal.
  const byContent = pubRig(t);
  byContent.register({ id: "b", contentEventId: "ce:withdraw" });
  const pW = (await byContent.propose("开场六。")).proposal!;
  const w = byContent.publisher.withdraw({ contentEventId: "ce:withdraw" });
  assert.equal(w.outcome, "applied");
  assert.equal(byContent.book.proposals().find((item) => item.proposalId === pW.proposalId)?.state, "withdrawn");
  assert.equal(byContent.host.state.calls.length, 0);
});

test("C11 recovery safety: queued attempt is re-checked against latest binding/session/route/input/grants/withdraw/quiet/expiry/version; atomic claim", async (t) => {
  const make = async (id: string) => {
    const rig = pubRig(t, { externalDelivery: "enabled", hostOnCurrent: () => {} });
    rig.register({ id, contentEventId: "ce:" + id });
    const proposal = (await rig.propose("开场恢复。")).proposal!;
    // Need a fresh proposal for each attempt; use a new rig per scenario.
    return { rig, proposal };
  };

  // Allowed -> claim -> second claim denied -> release -> future claim denied.
  {
    const { rig, proposal } = await make("ok");
    const attemptId = seedQueuedAttempt(rig, proposal, "ok");
    const review = await rig.publisher.reviewBeforeDelivery(attemptId);
    assert.equal(review.outcome, "allowed", JSON.stringify(review));
    assert.equal(review.checks.route, "ok");
    const claim = await rig.publisher.claimPreDelivery(attemptId);
    assert.equal(claim.outcome, "allowed", JSON.stringify(claim));
    assert.ok(claim.claimId);
    assert.equal(claim.requiredCall?.startsWith("host_channel_call_once:"), true);
    const second = await rig.publisher.claimPreDelivery(attemptId);
    assert.equal(second.outcome, "denied");
    assert.equal(second.reason, "already_claimed");
    const released = rig.publisher.releaseDeliveryClaim(attemptId, claim.claimId!, "queue_abandoned");
    assert.equal(released.outcome, "allowed");
    const afterRelease = await rig.publisher.claimPreDelivery(attemptId);
    assert.equal(afterRelease.outcome, "denied");
    assert.equal(afterRelease.reason, "delivery_aborted");
    assert.equal(rig.host.state.calls.length, 0, "recovery gates never call the channel themselves");
  }

  // Withdrawn invitation blocks.
  {
    const { rig, proposal } = await make("withdrawn");
    const attemptId = seedQueuedAttempt(rig, proposal, "withdrawn");
    assert.equal(rig.book.withdrawInvitation({ attemptId }).outcome, "applied");
    const review = await rig.publisher.reviewBeforeDelivery(attemptId);
    assert.equal(review.outcome, "denied");
    assert.equal(review.reason, "withdrawn");
    const claim = await rig.publisher.claimPreDelivery(attemptId);
    assert.equal(claim.outcome, "denied");
  }

  // New pending input blocks.
  {
    const { rig, proposal } = await make("input");
    const attemptId = seedQueuedAttempt(rig, proposal, "input");
    inbound(rig, "m-new");
    const review = await rig.publisher.reviewBeforeDelivery(attemptId);
    assert.equal(review.outcome, "denied");
    assert.ok(["new_input", "pending_input"].includes(review.reason ?? ""));
  }

  // Route change and session change block.
  {
    const { rig, proposal } = await make("route");
    const attemptId = seedQueuedAttempt(rig, proposal, "route");
    rig.host.setRoute("route-other");
    const route = await rig.publisher.reviewBeforeDelivery(attemptId);
    assert.equal(route.outcome, "denied");
    assert.equal(route.reason, "route_changed");
    rig.host.setRoute(ROUTE);
    rig.host.setSession("g2");
    const session = await rig.publisher.reviewBeforeDelivery(attemptId);
    assert.equal(session.outcome, "denied");
    assert.equal(session.reason, "session_changed");
  }

  // Revoked grant blocks.
  {
    const { rig, proposal } = await make("grant");
    const attemptId = seedQueuedAttempt(rig, proposal, "grant");
    rig.controls.applyControls({
      incidentId: "stop:recover", eventId: "stop-event:grant", inputSeq: rig.env.store.state().inputSeq + 1,
      receivedAt: rig.env.clock.at, text: "停止 T:grant", controls: [{ kind: "stop", target: "T:grant", purpose: "opening", quote: "停止 T:grant" }],
    });
    const review = await rig.publisher.reviewBeforeDelivery(attemptId);
    assert.equal(review.outcome, "denied");
    assert.match(review.reason ?? "", /stop|denied|restricted|skipped|requested|review/);
  }

  // Quiet/busy timing blocks; expired proposal blocks.
  {
    const { rig, proposal } = await make("timing");
    const attemptId = seedQueuedAttempt(rig, proposal, "timing");
    const busy = await rig.publisher.reviewBeforeDelivery(attemptId, {
      timing: { attention: "busy", lastOwnerActivityAt: rig.env.clock.at - 1000 },
    });
    assert.equal(busy.outcome, "denied");
    assert.ok(["owner_active", "attention_busy", "busy"].some((reason) => (busy.reason ?? "").includes(reason)));
    rig.env.clock.at = proposal.expiresAt + 1;
    const expired = await rig.publisher.reviewBeforeDelivery(attemptId, { timing: idleTiming(rig.env.clock.at) });
    assert.equal(expired.outcome, "denied");
    assert.equal(expired.reason, "proposal_expired");
  }

  // Unknown handed-off outcome is reconcile-only and never claimable.
  {
    const rig = pubRig(t, { externalDelivery: "enabled" });
    rig.register({ id: "unknown", contentEventId: "ce:unknown" });
    const proposal = (await rig.propose("开场。")).proposal!;
    rig.host.fault("receipt_return", "cut");
    const unknown = await rig.publisher.publish(proposal.proposalId, { external: true });
    assert.equal(unknown.outcome, "unknown");
    const review = await rig.publisher.reviewBeforeDelivery(unknown.attemptId!);
    assert.equal(review.outcome, "denied");
    assert.equal(review.reason, "outcome_unknown_reconcile_only");
    const claim = await rig.publisher.claimPreDelivery(unknown.attemptId!);
    assert.equal(claim.outcome, "denied");
    assert.equal(rig.host.state.calls.length, 1, "no resubmit for an unknown handoff");
  }
});
