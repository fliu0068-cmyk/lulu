import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, InterestBook, LayerStore, OpeningBook, ReflectionBook,
  type OpeningCandidateInput, type OpeningCandidateRecord, type OpeningCandidateValue,
  type OpeningCompareResult, type OpeningModelPort, type OpeningModelReply, type OpeningOrigin,
  type OpeningRules, type OpeningTimingInput, type OpeningVisibilityEvidenceInput,
} from "../index.ts";
import { ensureBudget } from "../budget/index.ts";
import { fixedClock, newStore } from "./store-support.ts";

// ============================================================================
// W10 follow-up (S7 F4): reliable visibility evidence, window-ended misses,
// unanswered cooldowns, late replies/corrections and diagnostics.
//
// All fixtures are synthetic E1: fixed clock, temporary W01 SQLite, scripted
// model decisions and opaque host evidence. No real model, network, channel,
// WeChat, phone receipt or personal data is touched.
// ============================================================================

const HOUR = 3_600_000;
const MINUTE = 60_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2027-01-05T00:00:00Z"); // 2027-01-05 08:00 Asia/Shanghai

interface RigOptions {
  at?: number;
  rules?: Partial<OpeningRules>;
  experienceMode?: "enabled" | "disabled";
}

function rig(t: TestContext, options: RigOptions = {}) {
  const env = newStore(t, { clock: fixedClock(options.at ?? T0) });
  env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const controls = new ControlBook(env.store, { now: env.now });
  const interests = new InterestBook(env.store, { now: env.now });
  const reflection = new ReflectionBook(env.store, {
    now: env.now, experienceMode: options.experienceMode ?? "enabled",
  });
  const book = new OpeningBook({
    store: env.store, now: env.now, controls, interests, reflection,
    rules: options.rules, experienceMode: options.experienceMode,
  });
  return { ...env, controls, interests, reflection, book };
}

type Rig = ReturnType<typeof rig>;

function grantOpening(controls: ControlBook, at: number, target: string): void {
  const result = controls.grant({
    target, purpose: "opening", evidence: { eventId: "grant:" + target, quote: "授权 " + target },
    expiresAt: at + 30 * DAY,
  });
  assert.equal(result.result, "applied", JSON.stringify(result));
}

function evidenceRoot(
  rig: { store: LayerStore },
  options: { rootId: string; at: number; purpose?: string; expiresAt?: number },
): { id: string; revision: number } {
  const evidence = rig.store.transaction((tx) => {
    const result = tx.recordContribution({
      rootType: "synthetic_source", rootId: options.rootId, rootVersion: "v1",
      purpose: options.purpose ?? "opening", subjectId: "synthetic", factId: options.rootId,
      occurredAt: options.at, expiresAt: options.expiresAt ?? options.at + 30 * DAY,
    });
    assert.equal(result.outcome, "applied", JSON.stringify(result));
    return result.evidence!;
  });
  return { id: evidence.id, revision: evidence.revision };
}

function addOwnerInterest(
  rig: Rig, now: number, label: string, text: string,
): string {
  const id = "interest:" + label + ":" + now;
  const registered = rig.store.registerInbound({
    sourceNamespace: "pet", sourceMessageId: id, contentFingerprint: "fp:" + id, receivedAt: now,
  });
  assert.equal(registered.outcome, "applied", JSON.stringify(registered));
  let event = registered.event!;
  const ready = rig.store.setInboundStatus(event.id, event.revision, "ready");
  event = ready.event!;
  const committed = rig.store.commitObservation({
    incidentId: "inc:" + id, inboundIds: [event.id],
    apply: (tx) => {
      rig.interests.ingest(tx, {
        incidentId: "inc:" + id, eventId: event.id, text,
        interests: [{ label, signal: "explicit", quote: text }], feedback: [],
      });
    },
  });
  assert.equal(committed.outcome, "applied", JSON.stringify(committed));
  const topic = rig.interests.topics({ subject: "owner" }).find((item) => item.label === label);
  assert.ok(topic, "owner interest topic " + label);
  return topic.topicId;
}

interface CandidateOptions {
  id: string;
  origin?: OpeningOrigin;
  target?: string;
  classId?: string;
  contentKey?: string;
  validUntil?: number;
  value?: Partial<OpeningCandidateValue>;
  factual?: boolean;
}

function addCandidate(rig: Rig, options: CandidateOptions): OpeningCandidateRecord {
  const at = rig.clock.at;
  const target = options.target ?? ("T:" + options.id);
  grantOpening(rig.controls, at, target);
  const origin: OpeningOrigin = options.origin ?? "owner_update";
  const classId = options.classId ?? (origin === "social" ? "social" : origin);
  const input: OpeningCandidateInput = {
    contentEventId: "ce:" + options.id,
    version: "v1",
    origin,
    target,
    contentKey: options.contentKey ?? ("ck:" + options.id),
    classId,
    factual: options.factual ?? false,
    validUntil: options.validUntil ?? (at + 5 * DAY),
    sourceVersions: {},
    supportGroups: [],
    requiredGrants: [{ target, purpose: "opening" }],
    requiredReads: [],
    title: "标题 " + options.id,
    body: "内容 " + options.id,
    value: options.value,
  };
  const result = rig.book.registerCandidate(input);
  assert.equal(result.outcome, "applied", JSON.stringify(result));
  return result.candidate!;
}

function idleTiming(at: number): OpeningTimingInput {
  return { attention: "idle", lastOwnerActivityAt: at - HOUR };
}

function scriptedModel(
  replies: readonly OpeningModelReply[] | ((view: Parameters<OpeningModelPort>[0], call: number) => OpeningModelReply),
) {
  const calls: Parameters<OpeningModelPort>[0][] = [];
  const model: OpeningModelPort = (view) => {
    const call = calls.length;
    calls.push(view);
    return typeof replies === "function"
      ? replies(view, call)
      : replies[Math.min(call, replies.length - 1)] ?? { action: "skip" };
  };
  return { model, calls };
}

async function compareAt(rig: Rig, at: number, model: OpeningModelPort): Promise<OpeningCompareResult> {
  rig.clock.at = at;
  return rig.book.compare({ now: at, timing: idleTiming(at), model });
}

async function invite(
  rig: Rig,
  at: number,
  id: string,
  options: Omit<CandidateOptions, "id"> & {
    attemptState?: "claimed" | "handed_off" | "recorded" | "unknown";
    attemptId?: string;
  } = {},
): Promise<{ candidate: OpeningCandidateRecord; proposalId: string; attemptId: string }> {
  const candidate = addCandidate(rig, { ...options, id });
  const model = scriptedModel([{ action: "say", candidateId: candidate.candidateId, text: "开场 " + id }]);
  const result = await compareAt(rig, at, model.model);
  assert.equal(result.outcome, "say", JSON.stringify(result));
  const proposalId = result.proposal!.proposalId;
  const attemptId = options.attemptId ?? ("att:" + id);
  const recorded = rig.book.recordAttempt({
    attemptId, proposalId, at, ...(options.attemptState ? { state: options.attemptState } : {}),
  });
  assert.equal(recorded.outcome, "applied", JSON.stringify(recorded));
  return { candidate, proposalId, attemptId };
}

function ev(
  target: { attemptId: string }, proposalId: string,
  source: OpeningVisibilityEvidenceInput["source"], observedAt: number, recordAt: number,
  extra: Partial<OpeningVisibilityEvidenceInput> = {},
): OpeningVisibilityEvidenceInput {
  return {
    evidenceId: `${target.attemptId}:${source}:${observedAt}`,
    attemptId: target.attemptId,
    proposalId,
    source,
    trust: "reliable",
    observedAt,
    evidenceRef: `host:${source}:${observedAt}`,
    at: recordAt,
    ...extra,
  };
}

/** Reliable host evidence: visible during the window, then the window ended. */
function finishWindow(
  rig: Rig, target: { attemptId: string }, proposalId: string,
  windowStart: number, windowEnd: number,
): void {
  const visible = rig.book.recordInvitationEvidence(ev(target, proposalId, "host_confirmed_visible",
    windowStart + 2 * MINUTE, windowStart + 2 * MINUTE, { windowStart, windowEnd }));
  assert.equal(visible.outcome, "applied", JSON.stringify(visible));
  const ended = rig.book.recordInvitationEvidence(ev(target, proposalId, "host_confirmed_window_ended",
    windowEnd, windowEnd, { windowStart, windowEnd }));
  assert.equal(ended.outcome, "applied", JSON.stringify(ended));
}

test("W10 visibility: only reliable visible plus window-ended evidence yields unanswered", async (t) => {
  const firstRig = rig(t);
  const first = await invite(firstRig, T0, "first");
  const pending = firstRig.book.invitation(first.attemptId);
  assert.equal(pending?.responseState, "pending");
  assert.equal(pending?.visible, false);
  assert.equal(pending?.windowEnded, false);
  assert.equal(pending?.missedAt, null);
  assert.equal(firstRig.book.invitations().filter((item) => item.responseState === "unanswered").length, 0);
  assert.equal(firstRig.book.cooldownReport(T0 + 5 * MINUTE).unanswered.length, 0);

  const windowStart = T0;
  const windowEnd = T0 + 10 * MINUTE;
  // Visible evidence alone never ends the window, so it stays "visible".
  const visible = firstRig.book.recordInvitationEvidence(ev(first, first.proposalId, "host_confirmed_visible",
    T0 + 2 * MINUTE, T0 + 2 * MINUTE, { windowStart, windowEnd }));
  assert.equal(visible.outcome, "applied", JSON.stringify(visible));
  assert.equal(visible.stateChanged, true);
  assert.equal(visible.invitation?.responseState, "visible");
  assert.equal(visible.invitation?.visible, true);
  assert.equal(visible.invitation?.windowEnded, false);
  assert.equal(visible.invitation?.windowStart, windowStart);
  assert.equal(visible.invitation?.windowEnd, windowEnd);
  assert.equal(firstRig.book.invitationDiagnostics(first.attemptId, windowEnd)?.countableUnanswered, false);
  assert.equal(firstRig.book.cooldownReport(windowEnd).unanswered.length, 0);

  // Replaying the exact same evidence is idempotent and creates no second row.
  const replay = firstRig.book.recordInvitationEvidence(ev(first, first.proposalId, "host_confirmed_visible",
    T0 + 2 * MINUTE, T0 + 2 * MINUTE, { windowStart, windowEnd }));
  assert.equal(replay.outcome, "duplicate");
  assert.equal(replay.reason, "evidence_replay");
  assert.equal(replay.stateChanged, false);
  assert.equal(firstRig.book.invitationEvidence(first.attemptId).length, 1);

  // The explicit host-confirmed end of the same window completes the miss.
  const ended = firstRig.book.recordInvitationEvidence(ev(first, first.proposalId, "host_confirmed_window_ended",
    windowEnd, T0 + 15 * MINUTE, { windowStart, windowEnd }));
  assert.equal(ended.outcome, "applied", JSON.stringify(ended));
  assert.equal(ended.stateChanged, true);
  assert.equal(ended.invitation?.responseState, "unanswered");
  assert.equal(ended.invitation?.visible, true);
  assert.equal(ended.invitation?.windowEnded, true);
  assert.equal(ended.invitation?.windowEnd, windowEnd);
  assert.equal(ended.invitation?.missedAt, windowEnd, "miss time is the window end, not the report time");
  const diag = firstRig.book.invitationDiagnostics(first.attemptId, T0 + 20 * MINUTE);
  assert.equal(diag?.countableUnanswered, true);
  assert.equal(diag?.eligible, true);
  assert.deepEqual(diag?.evidence.map((item) => item.disposition), ["applied", "applied"]);
  // One valid miss is below the two-miss threshold: no cooldown yet.
  assert.equal(firstRig.book.cooldownReport(T0 + 20 * MINUTE).cooldowns
    .filter((item) => item.reason === "unanswered_streak").length, 0);

  // An invitation created from an unknown receipt stays unknown with no
  // evidence; window-ended alone never synthesizes visibility.
  const secondRig = rig(t);
  const second = await invite(secondRig, T0, "second", { attemptState: "unknown" });
  assert.equal(secondRig.book.invitation(second.attemptId)?.responseState, "unknown");
  const window2End = T0 + 10 * MINUTE;
  const ended2 = secondRig.book.recordInvitationEvidence(ev(second, second.proposalId, "host_confirmed_window_ended",
    window2End, window2End, { windowStart: T0, windowEnd: window2End }));
  assert.equal(ended2.outcome, "applied", JSON.stringify(ended2));
  assert.equal(ended2.invitation?.responseState, "unknown");
  assert.equal(ended2.invitation?.windowEnded, true);
  assert.equal(ended2.invitation?.visible, false, "window-ended evidence never sets visibility");
  assert.equal(secondRig.book.cooldownReport(window2End).unanswered.length, 0);

  // Out-of-order evidence still resolves by event time: the visible evidence
  // is older than the window-ended report but belongs to the same window.
  const visible2 = secondRig.book.recordInvitationEvidence(ev(second, second.proposalId, "host_confirmed_visible",
    T0 + 2 * MINUTE, window2End + MINUTE, { windowStart: T0, windowEnd: window2End }));
  assert.equal(visible2.outcome, "applied", JSON.stringify(visible2));
  assert.equal(visible2.invitation?.responseState, "unanswered");
  assert.equal(visible2.invitation?.missedAt, window2End);
});

test("W10 visibility: unknown, busy, invisible, refusal, unverified and unknown-trust evidence never count", async (t) => {
  const mixedRig = rig(t);
  const unknownAttempt = await invite(mixedRig, T0, "unknown-ev");
  const unknownEvidence = mixedRig.book.recordInvitationEvidence(ev(unknownAttempt, unknownAttempt.proposalId,
    "unknown", T0 + MINUTE, T0 + MINUTE));
  assert.equal(unknownEvidence.outcome, "applied", JSON.stringify(unknownEvidence));
  assert.equal(unknownEvidence.invitation?.responseState, "unknown");
  assert.equal(unknownEvidence.invitation?.visible, false);
  assert.equal(unknownEvidence.invitation?.windowEnded, false);

  const busyAttempt = await invite(mixedRig, T0 + 3 * HOUR, "busy-ev");
  const busyStart = T0 + 3 * HOUR;
  const busyEnd = busyStart + 10 * MINUTE;
  const busy = mixedRig.book.recordInvitationEvidence(ev(busyAttempt, busyAttempt.proposalId, "busy",
    busyStart + MINUTE, busyStart + MINUTE));
  assert.equal(busy.outcome, "applied", JSON.stringify(busy));
  assert.equal(busy.invitation?.responseState, "busy");
  // Reliable busy blocks a miss even when later host evidence confirms the
  // notice was visible and its window ended.
  const busyVisible = mixedRig.book.recordInvitationEvidence(ev(busyAttempt, busyAttempt.proposalId,
    "host_confirmed_visible", busyStart + 2 * MINUTE, busyStart + 2 * MINUTE,
    { windowStart: busyStart, windowEnd: busyEnd }));
  assert.equal(busyVisible.outcome, "applied", JSON.stringify(busyVisible));
  assert.equal(busyVisible.invitation?.visible, true);
  const busyEnded = mixedRig.book.recordInvitationEvidence(ev(busyAttempt, busyAttempt.proposalId,
    "host_confirmed_window_ended", busyEnd, busyEnd, { windowStart: busyStart, windowEnd: busyEnd }));
  assert.equal(busyEnded.outcome, "applied", JSON.stringify(busyEnded));
  assert.equal(busyEnded.invitation?.responseState, "busy", "busy is sticky and never becomes unanswered");

  const invisibleAttempt = await invite(mixedRig, T0 + 6 * HOUR, "invisible-ev");
  const invisibleStart = T0 + 6 * HOUR;
  const invisibleEnd = invisibleStart + 10 * MINUTE;
  const invisible = mixedRig.book.recordInvitationEvidence(ev(invisibleAttempt, invisibleAttempt.proposalId,
    "invisible", invisibleStart + MINUTE, invisibleStart + MINUTE));
  assert.equal(invisible.outcome, "applied", JSON.stringify(invisible));
  assert.equal(invisible.invitation?.responseState, "invisible");
  const invisibleVisible = mixedRig.book.recordInvitationEvidence(ev(invisibleAttempt, invisibleAttempt.proposalId,
    "host_confirmed_visible", invisibleStart + 2 * MINUTE, invisibleStart + 2 * MINUTE,
    { windowStart: invisibleStart, windowEnd: invisibleEnd }));
  assert.equal(invisibleVisible.invitation?.visible, true);
  const invisibleEnded = mixedRig.book.recordInvitationEvidence(ev(invisibleAttempt, invisibleAttempt.proposalId,
    "host_confirmed_window_ended", invisibleEnd, invisibleEnd,
    { windowStart: invisibleStart, windowEnd: invisibleEnd }));
  assert.equal(invisibleEnded.invitation?.responseState, "invisible",
    "invisible is sticky and never becomes unanswered");

  const refusedAttempt = await invite(mixedRig, T0 + 9 * HOUR, "refused-ev");
  const refusedAt = T0 + 9 * HOUR + 2 * MINUTE;
  const refusalRoot = evidenceRoot(mixedRig, { rootId: "refusal-root", at: refusedAt, purpose: "feedback" });
  const refused = mixedRig.book.recordInvitationEvidence(ev(refusedAttempt, refusedAttempt.proposalId,
    "explicit_refusal", refusedAt, refusedAt, { rootId: refusalRoot.id, attributed: true }));
  assert.equal(refused.outcome, "applied", JSON.stringify(refused));
  assert.equal(refused.invitation?.responseState, "refused");
  assert.equal(refused.invitation?.responseRootId, refusalRoot.id);
  // Late visibility evidence cannot regress an explicit answer.
  const afterRefusal = mixedRig.book.recordInvitationEvidence(ev(refusedAttempt, refusedAttempt.proposalId,
    "host_confirmed_visible", T0 + 9 * HOUR + 3 * MINUTE, T0 + 9 * HOUR + 3 * MINUTE,
    { windowStart: T0 + 9 * HOUR, windowEnd: T0 + 9 * HOUR + 10 * MINUTE }));
  assert.equal(afterRefusal.outcome, "duplicate");
  assert.equal(afterRefusal.reason, "already_answered");
  assert.equal(afterRefusal.invitation?.responseState, "refused");
  assert.equal(mixedRig.book.cooldownReport(T0 + 9 * HOUR + 20 * MINUTE).cooldowns
    .filter((item) => item.reason === "unanswered_streak").length, 0);
  assert.equal(mixedRig.book.invitations().filter((item) => item.responseState === "unanswered").length, 0);

  // Reliability is an explicit precondition: unverified/unknown-trust reports
  // are recorded but ignored; later reliable evidence still works.
  const trustRig = rig(t);
  const trustAttempt = await invite(trustRig, T0, "trust-ev");
  const trustEnd = T0 + 10 * MINUTE;
  const untrustedVisible = trustRig.book.recordInvitationEvidence(ev(trustAttempt, trustAttempt.proposalId,
    "host_confirmed_visible", T0 + 2 * MINUTE, T0 + 2 * MINUTE,
    { windowStart: T0, windowEnd: trustEnd, trust: "unverified", evidenceId: "unverified-visible" }));
  assert.equal(untrustedVisible.outcome, "denied");
  assert.equal(untrustedVisible.reason, "evidence_unverified");
  assert.equal(untrustedVisible.invitation?.responseState, "pending");
  assert.equal(untrustedVisible.invitation?.visible, false);
  const unknownTrust = trustRig.book.recordInvitationEvidence(ev(trustAttempt, trustAttempt.proposalId,
    "host_confirmed_window_ended", trustEnd, trustEnd,
    { windowStart: T0, windowEnd: trustEnd, trust: "unknown", evidenceId: "unknown-trust-ended" }));
  assert.equal(unknownTrust.outcome, "denied");
  assert.equal(unknownTrust.reason, "evidence_trust_unknown");
  assert.equal(unknownTrust.invitation?.responseState, "pending");
  assert.equal(trustRig.book.invitationEvidence(trustAttempt.attemptId).every((item) => item.disposition === "ignored"), true);

  finishWindow(trustRig, trustAttempt, trustAttempt.proposalId, T0, trustEnd);
  assert.equal(trustRig.book.invitation(trustAttempt.attemptId)?.responseState, "unanswered");

  // Marking a recorded evidence item unverified/unknown is diagnostic only:
  // the current invitation state does not regress.
  const marked = trustRig.book.markInvitationEvidenceUnverified({
    evidenceId: `${trustAttempt.attemptId}:host_confirmed_visible:${T0 + 2 * MINUTE}`, at: trustEnd + MINUTE,
  });
  assert.equal(marked.outcome, "applied", JSON.stringify(marked));
  assert.equal(marked.stateChanged, false);
  assert.equal(marked.evidence?.trust, "unverified");
  assert.equal(marked.evidence?.disposition, "ignored");
  assert.equal(marked.invitation?.responseState, "unanswered");
  assert.equal(trustRig.book.invitation(trustAttempt.attemptId)?.responseState, "unanswered");

  // A fresh evidence report with unknown trust after the miss also keeps the
  // invitation state (no regression) and does not remove the miss by itself.
  const laterUnknown = trustRig.book.recordInvitationEvidence(ev(trustAttempt, trustAttempt.proposalId,
    "unknown", trustEnd + 2 * MINUTE, trustEnd + 2 * MINUTE, { trust: "unknown" }));
  assert.equal(laterUnknown.outcome, "denied");
  assert.equal(laterUnknown.stateChanged, false);
  assert.equal(laterUnknown.invitation?.responseState, "unanswered");
});

test("W10 visibility: two valid unanswered set exact 6h global and 24h same-class cooldown without interest changes", async (t) => {
  const env = rig(t);
  const interestId = addOwnerInterest(env, T0, "潮汐", "我一直对潮汐很感兴趣");
  assert.ok(interestId.length > 0);
  const interestBefore = JSON.stringify(env.interests.currentInterests({ subject: "owner", now: T0 }));
  const first = await invite(env, T0, "c1");
  const c2 = addCandidate(env, { id: "c2" });
  const c3 = addCandidate(env, { id: "c3", origin: "lulu_finding" });
  const c4 = addCandidate(env, { id: "c4" });

  const firstStart = T0;
  const firstEnd = T0 + 10 * MINUTE;
  finishWindow(env, first, first.proposalId, firstStart, firstEnd);
  assert.equal(env.book.invitation(first.attemptId)?.responseState, "unanswered");
  assert.equal(env.book.cooldownReport(firstEnd).cooldowns
    .filter((item) => item.reason === "unanswered_streak").length, 0);

  const secondAt = T0 + 3 * HOUR;
  const secondModel = scriptedModel([{ action: "say", candidateId: c2.candidateId, text: "第二次" }]);
  const secondCompare = await compareAt(env, secondAt, secondModel.model);
  assert.equal(secondCompare.outcome, "say", JSON.stringify(secondCompare));
  const secondProposalId = secondCompare.proposal!.proposalId;
  assert.equal(env.book.recordAttempt({ attemptId: "att:c2", proposalId: secondProposalId, at: secondAt }).outcome, "applied");
  const secondStart = secondAt;
  const secondEnd = secondAt + 10 * MINUTE;
  finishWindow(env, { attemptId: "att:c2" }, secondProposalId, secondStart, secondEnd);
  const secondInvitation = env.book.invitation("att:c2");
  assert.equal(secondInvitation?.responseState, "unanswered");
  assert.equal(secondInvitation?.missedAt, secondEnd);

  const globalUntil = secondEnd + 6 * HOUR;
  const classUntil = secondEnd + 24 * HOUR;
  const beforeGlobal = env.book.cooldownReport(globalUntil - 1);
  const globalRow = beforeGlobal.cooldowns.find((item) => item.kind === "global" && item.reason === "unanswered_streak");
  assert.equal(globalRow?.until, globalUntil);
  assert.equal(globalRow?.active, true);
  assert.equal(beforeGlobal.globalUntil, globalUntil);
  const classRow = beforeGlobal.cooldowns.find((item) => item.kind === "class" && item.key === "owner_update");
  assert.equal(classRow?.until, classUntil);
  assert.equal(classRow?.active, true);
  assert.equal(beforeGlobal.classUntil.owner_update, classUntil);
  assert.equal(beforeGlobal.unanswered.find((item) => item.classId === "owner_update")?.count, 2);
  assert.equal(env.book.timing(globalUntil - 1).cooldowns.globalUntil, globalUntil);

  // Exact boundary: still active 1ms before, inactive at the boundary.
  const atGlobal = env.book.cooldownReport(globalUntil);
  assert.equal(atGlobal.globalUntil, null);
  assert.equal(atGlobal.cooldowns.find((item) => item.kind === "global" && item.reason === "unanswered_streak")?.active, false);
  assert.equal(atGlobal.cooldowns.find((item) => item.kind === "class" && item.key === "owner_update")?.active, true);
  const atClass = env.book.cooldownReport(classUntil);
  assert.equal(atClass.classUntil.owner_update, undefined);
  assert.equal(atClass.cooldowns.find((item) => item.kind === "class" && item.key === "owner_update")?.active, false);

  // Global cooldown blocks every class with zero model calls; after it ends
  // the same class is still downgraded while another class can win.
  const blockedModel = scriptedModel([{ action: "say", candidateId: c3.candidateId, text: "全局冷却" }]);
  const blocked = await compareAt(env, secondEnd + HOUR, blockedModel.model);
  assert.equal(blocked.outcome, "blocked");
  assert.equal(blocked.reason, "cooldown_global");
  assert.equal(blockedModel.calls.length, 0);
  const afterGlobal = globalUntil + MINUTE;
  const otherClassModel = scriptedModel([{ action: "say", candidateId: c3.candidateId, text: "别的类可以" }]);
  const afterGlobalResult = await compareAt(env, afterGlobal, otherClassModel.model);
  assert.equal(afterGlobalResult.outcome, "say", JSON.stringify(afterGlobalResult));
  assert.equal(afterGlobalResult.proposal?.candidateId, c3.candidateId);
  assert.ok(afterGlobalResult.excluded.some((item) => item.candidateId === c4.candidateId && item.reason === "cooldown_class"));

  const beforeClass = await compareAt(env, classUntil - 1, scriptedModel([{ action: "skip" }]).model);
  assert.equal(beforeClass.outcome, "skip", JSON.stringify(beforeClass));
  assert.ok(beforeClass.excluded.some((item) => item.candidateId === c4.candidateId && item.reason === "cooldown_class"));
  const atClassCompare = await compareAt(env, classUntil, scriptedModel([{ action: "say", candidateId: c4.candidateId, text: "到点可以" }]).model);
  assert.equal(atClassCompare.outcome, "say", JSON.stringify(atClassCompare));
  assert.equal(atClassCompare.proposal?.candidateId, c4.candidateId);
  assert.ok(!atClassCompare.excluded.some((item) => item.candidateId === c4.candidateId));

  // W06 interest state is untouched: unanswered streak never deducts interest.
  assert.equal(JSON.stringify(env.interests.currentInterests({ subject: "owner", now: T0 })), interestBefore);
});

test("W10 visibility: late valid reply replaces unanswered once and removes the stale cooldown", async (t) => {
  const env = rig(t);
  const first = await invite(env, T0, "l1");
  const second = await invite(env, T0 + 3 * HOUR, "l2", { classId: "owner_update" });
  const third = addCandidate(env, { id: "l3" });

  finishWindow(env, first, first.proposalId, T0, T0 + 10 * MINUTE);
  const secondStart = T0 + 3 * HOUR;
  const secondEnd = secondStart + 10 * MINUTE;
  finishWindow(env, second, second.proposalId, secondStart, secondEnd);
  const beforeReply = env.book.cooldownReport(T0 + 4 * HOUR - 1);
  assert.equal(beforeReply.cooldowns.filter((item) => item.reason === "unanswered_streak").length, 2);
  const classRevisionBefore = beforeReply.cooldowns.find((item) => item.kind === "class" && item.key === "owner_update")?.revision;

  const replyAt = T0 + 4 * HOUR;
  const replyRoot = evidenceRoot(env, { rootId: "late-reply", at: replyAt, purpose: "feedback" });
  const lateReply = env.book.recordInvitationEvidence(ev(second, second.proposalId, "attributed_reply",
    replyAt, replyAt, { rootId: replyRoot.id, attributed: true, evidenceRef: "root:" + replyRoot.id }));
  assert.equal(lateReply.outcome, "applied", JSON.stringify(lateReply));
  assert.equal(lateReply.stateChanged, true);
  assert.equal(lateReply.invitation?.responseState, "replied");
  assert.equal(lateReply.invitation?.responseRootId, replyRoot.id);
  assert.equal(lateReply.invitation?.responseSource, "attributed_reply");
  assert.equal(lateReply.invitation?.responseObservedAt, replyAt);
  assert.equal(lateReply.invitation?.responseEvidenceRef, "root:" + replyRoot.id);

  const afterReply = env.book.cooldownReport(replyAt + 1);
  assert.equal(afterReply.cooldowns.filter((item) => item.reason === "unanswered_streak").length, 0);
  assert.equal(afterReply.globalUntil, null);
  assert.equal(afterReply.classUntil.owner_update, undefined);
  assert.equal(afterReply.unanswered.find((item) => item.classId === "owner_update")?.count, 1);
  assert.equal(env.book.acceptance(replyAt).length, 0, "a reply alone never raises acceptance");
  assert.equal(env.book.feedback().length, 0);

  // Duplicate reply evidence and the legacy adapter are idempotent: no second
  // cooldown recomputation and no second scoring row.
  const replay = env.book.recordInvitationEvidence(ev(second, second.proposalId, "attributed_reply",
    replyAt, replyAt, { rootId: replyRoot.id, attributed: true, evidenceRef: "root:" + replyRoot.id }));
  assert.equal(replay.outcome, "duplicate");
  assert.equal(replay.reason, "evidence_replay");
  assert.equal(replay.stateChanged, false);
  const legacyReplay = env.book.recordInvitationResponse({
    attemptId: second.attemptId, status: "replied", rootId: replyRoot.id, attributed: true, at: replyAt,
  });
  assert.equal(legacyReplay.outcome, "duplicate");
  assert.equal(env.book.cooldownReport(replyAt + 1).cooldowns.filter((item) => item.reason === "unanswered_streak").length, 0);
  assert.equal(env.book.feedback().length, 0);
  assert.equal(env.book.acceptance(replyAt).length, 0);

  // A later valid attributed refusal corrects the original invitation once;
  // a still older conflicting correction is rejected as stale.
  const correctionAt = replyAt + 10 * MINUTE;
  const correctionRoot = evidenceRoot(env, { rootId: "late-correction", at: correctionAt, purpose: "feedback" });
  const corrected = env.book.recordInvitationEvidence(ev(second, second.proposalId, "explicit_refusal",
    correctionAt, correctionAt, {
      rootId: correctionRoot.id, attributed: true, evidenceRef: "root:" + correctionRoot.id,
      evidenceId: "late-correction-evidence",
    }));
  assert.equal(corrected.outcome, "applied", JSON.stringify(corrected));
  assert.equal(corrected.invitation?.responseState, "refused");
  assert.equal(corrected.invitation?.responseRootId, correctionRoot.id);
  assert.equal(corrected.invitation?.responseSource, "explicit_refusal");
  assert.equal(corrected.invitation?.responseObservedAt, correctionAt);
  const staleRoot = evidenceRoot(env, { rootId: "stale-correction", at: replyAt + 5 * MINUTE, purpose: "feedback" });
  const staleCorrection = env.book.recordInvitationEvidence(ev(second, second.proposalId, "attributed_reply",
    replyAt + 5 * MINUTE, correctionAt + MINUTE, {
      rootId: staleRoot.id, attributed: true, evidenceRef: "root:" + staleRoot.id,
      evidenceId: "stale-correction-evidence",
    }));
  assert.equal(staleCorrection.outcome, "stale");
  assert.equal(staleCorrection.reason, "evidence_stale");
  assert.equal(staleCorrection.stateChanged, false);
  assert.equal(staleCorrection.invitation?.responseState, "refused");
  assert.equal(staleCorrection.invitation?.responseRootId, correctionRoot.id);
  const correctionReplay = env.book.recordInvitationEvidence(ev(second, second.proposalId, "explicit_refusal",
    correctionAt, correctionAt, {
      rootId: correctionRoot.id, attributed: true, evidenceRef: "root:" + correctionRoot.id,
      evidenceId: "late-correction-evidence",
    }));
  assert.equal(correctionReplay.outcome, "duplicate");
  assert.equal(correctionReplay.stateChanged, false);

  // Frequency is rebuilt from the single current response result, not
  // accumulated: one remaining miss has no cooldown and no past catch-up.
  const finalReport = env.book.cooldownReport(classRevisionBefore === undefined ? replyAt : replyAt + 2);
  assert.equal(finalReport.cooldowns.filter((item) => item.reason === "unanswered_streak").length, 0);
  assert.equal(finalReport.unanswered.find((item) => item.classId === "owner_update")?.count, 1);
  assert.equal(env.book.invitationEvidence(second.attemptId).filter((item) => item.disposition === "applied").length >= 1, true);
  const thirdCompare = await compareAt(env, T0 + 6 * HOUR, scriptedModel([{ action: "say", candidateId: third.candidateId, text: "稍后可以" }]).model);
  assert.equal(thirdCompare.outcome, "say", JSON.stringify(thirdCompare));
  assert.equal(thirdCompare.proposal?.candidateId, third.candidateId);
});

test("W10 visibility: acceptance is updated once per invitation and never double-counted", async (t) => {
  const env = rig(t);
  const first = await invite(env, T0, "a1");
  const windowEnd = T0 + 10 * MINUTE;
  finishWindow(env, first, first.proposalId, T0, windowEnd);
  const replyAt = T0 + HOUR;
  const replyRoot = evidenceRoot(env, { rootId: "acceptance-reply", at: replyAt, purpose: "feedback" });
  const replied = env.book.recordInvitationEvidence(ev(first, first.proposalId, "attributed_reply",
    replyAt, replyAt, { rootId: replyRoot.id, attributed: true, evidenceRef: "root:" + replyRoot.id }));
  assert.equal(replied.invitation?.responseState, "replied");
  assert.equal(env.book.acceptance(replyAt + MINUTE).length, 0);

  const feedbackAt = replyAt + 10 * MINUTE;
  const accepted = env.book.recordFeedback({
    attemptId: first.attemptId, rootId: replyRoot.id, attributed: true, acceptance: "accepted", at: feedbackAt,
  });
  assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
  const afterAccepted = env.book.acceptance(feedbackAt + MINUTE);
  assert.deepEqual(afterAccepted.map((item) => ({ classId: item.classId, accepted: item.accepted, declined: item.declined })), [
    { classId: "owner_update", accepted: 1, declined: 0 },
  ]);
  // Replaying the same acceptance feedback does not add a second count.
  const acceptedReplay = env.book.recordFeedback({
    attemptId: first.attemptId, rootId: replyRoot.id, attributed: true, acceptance: "accepted", at: feedbackAt + MINUTE,
  });
  assert.equal(acceptedReplay.outcome, "duplicate");
  const afterReplay = env.book.acceptance(feedbackAt + 2 * MINUTE);
  assert.equal(afterReplay[0]?.accepted, 1);
  assert.equal(afterReplay[0]?.declined, 0);
  assert.equal(env.book.feedback().length, 1);

  // A later correction replaces the one current result instead of adding a
  // contradictory second row; acceptance is recomputed once.
  const correctionRoot = evidenceRoot(env, { rootId: "acceptance-correction", at: feedbackAt + 3 * MINUTE, purpose: "feedback" });
  const declined = env.book.recordFeedback({
    attemptId: first.attemptId, rootId: correctionRoot.id, attributed: true, acceptance: "declined",
    at: feedbackAt + 3 * MINUTE,
  });
  assert.equal(declined.outcome, "applied", JSON.stringify(declined));
  const afterCorrection = env.book.acceptance(feedbackAt + 4 * MINUTE);
  assert.deepEqual(afterCorrection.map((item) => ({ classId: item.classId, accepted: item.accepted, declined: item.declined })), [
    { classId: "owner_update", accepted: 0, declined: 1 },
  ]);
  assert.equal(env.book.feedback().length, 1);
  assert.equal(env.book.feedback()[0]?.revision, 2);
});

test("W10 visibility: duplicate, out-of-order, conflicting, incomplete and mismatched evidence is safe", async (t) => {
  const env = rig(t);
  const target = await invite(env, T0, "e1");
  const proposalId = target.proposalId;
  const windowStart = T0;
  const windowEnd = T0 + 10 * MINUTE;

  // Wrong ids / missing fields / incomplete or non-current windows.
  const badEvidence = (overrides: Partial<OpeningVisibilityEvidenceInput>) =>
    env.book.recordInvitationEvidence(ev(target, proposalId, "host_confirmed_visible",
      T0 + 2 * MINUTE, T0 + 5 * MINUTE, { windowStart, windowEnd, ...overrides }));
  assert.equal(badEvidence({ evidenceId: "" }).outcome, "invalid");
  assert.equal(badEvidence({ evidenceId: "no-ref", evidenceRef: "" }).reason, "invalid_evidence_ref");
  assert.equal(badEvidence({ evidenceId: "no-attempt", attemptId: "att:missing" }).reason, "invitation_not_found");
  assert.equal(badEvidence({ evidenceId: "wrong-proposal", proposalId: "proposal:wrong" }).reason, "proposal_mismatch");
  assert.equal(badEvidence({ evidenceId: "wrong-invitation", invitationId: "inv:wrong" }).reason, "invitation_mismatch");
  assert.equal(badEvidence({ evidenceId: "missing-window", windowStart: undefined, windowEnd: undefined }).reason, "incomplete_window");
  assert.equal(badEvidence({ evidenceId: "bad-window", windowEnd: windowStart }).reason, "invalid_window");
  assert.equal(badEvidence({ evidenceId: "future", observedAt: T0 + 6 * MINUTE }).reason, "evidence_from_future");
  assert.equal(badEvidence({ evidenceId: "before-invite", observedAt: T0 - MINUTE, windowStart: T0 - 5 * MINUTE,
    windowEnd: windowStart + MINUTE }).reason, "evidence_before_invitation");
  assert.equal(badEvidence({ evidenceId: "old-window", windowStart: T0 - 5 * MINUTE, windowEnd: T0 + MINUTE }).reason, "window_not_current");
  assert.equal(badEvidence({ evidenceId: "before-window", observedAt: T0 - MINUTE, windowStart: T0 + MINUTE,
    windowEnd: windowEnd }).reason, "evidence_before_invitation");
  assert.equal(badEvidence({ evidenceId: "not-started", observedAt: T0 + MINUTE, windowStart: T0 + 5 * MINUTE,
    windowEnd }).reason, "window_not_started");
  assert.equal(env.book.recordInvitationEvidence(ev(target, proposalId, "host_confirmed_window_ended",
    T0 + 5 * MINUTE, T0 + 5 * MINUTE, { windowStart, windowEnd })).reason, "window_not_ended");
  assert.equal(env.book.invitation(target.attemptId)?.responseState, "pending");
  assert.equal(env.book.invitation(target.attemptId)?.visible, false);

  // Response evidence without trusted attribution or with an unknown root is
  // rejected and can never mark a miss.
  const replyRoot = evidenceRoot(env, { rootId: "safe-reply-root", at: T0 + 3 * MINUTE, purpose: "feedback" });
  const unattributed = env.book.recordInvitationEvidence(ev(target, proposalId, "attributed_reply",
    T0 + 3 * MINUTE, T0 + 5 * MINUTE, {
      rootId: replyRoot.id, attributed: false, evidenceId: "unattributed-reply",
    }));
  assert.equal(unattributed.outcome, "denied");
  assert.equal(unattributed.reason, "unattributed_response");
  const wrongRoot = env.book.recordInvitationEvidence(ev(target, proposalId, "attributed_reply",
    T0 + 3 * MINUTE, T0 + 5 * MINUTE, {
      rootId: "missing-root", attributed: true, evidenceId: "wrong-root-reply",
    }));
  assert.equal(wrongRoot.outcome, "denied");
  assert.equal(wrongRoot.reason, "root_invalid");
  assert.equal(env.book.invitation(target.attemptId)?.responseState, "pending");

  // Valid visible evidence.
  const visible = env.book.recordInvitationEvidence(ev(target, proposalId, "host_confirmed_visible",
    T0 + 2 * MINUTE, T0 + 5 * MINUTE, { windowStart, windowEnd }));
  assert.equal(visible.outcome, "applied", JSON.stringify(visible));
  assert.equal(visible.invitation?.responseState, "visible");
  // Same evidenceId with a different payload is rejected, original retained.
  const conflictReplay = env.book.recordInvitationEvidence(ev(target, proposalId, "host_confirmed_visible",
    T0 + 3 * MINUTE, T0 + 5 * MINUTE, { windowStart, windowEnd, evidenceId: `${target.attemptId}:host_confirmed_visible:${T0 + 2 * MINUTE}` }));
  assert.equal(conflictReplay.outcome, "invalid");
  assert.equal(conflictReplay.reason, "evidence_conflict");
  const originalEvidence = env.book.invitationEvidence(target.attemptId)
    .find((item) => item.evidenceId === `${target.attemptId}:host_confirmed_visible:${T0 + 2 * MINUTE}`);
  assert.equal(originalEvidence?.observedAt, T0 + 2 * MINUTE);
  assert.equal(env.book.invitation(target.attemptId)?.visibleAt, T0 + 2 * MINUTE);

  // Same source older than the accepted observation is stale, not regressing.
  const staleVisible = env.book.recordInvitationEvidence(ev(target, proposalId, "host_confirmed_visible",
    T0 + MINUTE, T0 + 5 * MINUTE, { windowStart, windowEnd, evidenceId: "stale-visible" }));
  assert.equal(staleVisible.outcome, "stale");
  assert.equal(staleVisible.reason, "evidence_stale");
  assert.equal(staleVisible.invitation?.visibleAt, T0 + 2 * MINUTE);

  // Conflicting kinds at the same observed time are rejected safely.
  const conflictingBusy = env.book.recordInvitationEvidence(ev(target, proposalId, "busy",
    T0 + 2 * MINUTE, T0 + 5 * MINUTE, { evidenceId: "conflicting-busy" }));
  assert.equal(conflictingBusy.outcome, "denied");
  assert.equal(conflictingBusy.reason, "evidence_conflict");
  assert.equal(conflictingBusy.invitation?.responseState, "visible");
  assert.equal(conflictingBusy.invitation?.busyAt, null);

  // A different window for the same invitation is rejected.
  const mismatchedWindow = env.book.recordInvitationEvidence(ev(target, proposalId, "host_confirmed_window_ended",
    T0 + 20 * MINUTE, T0 + 20 * MINUTE, { windowStart: T0, windowEnd: T0 + 20 * MINUTE, evidenceId: "window-mismatch" }));
  assert.equal(mismatchedWindow.outcome, "denied");
  assert.equal(mismatchedWindow.reason, "window_mismatch");
  assert.equal(mismatchedWindow.invitation?.responseState, "visible");

  // Matching window-ended evidence completes the miss.
  const ended = env.book.recordInvitationEvidence(ev(target, proposalId, "host_confirmed_window_ended",
    windowEnd, T0 + 15 * MINUTE, { windowStart, windowEnd }));
  assert.equal(ended.outcome, "applied", JSON.stringify(ended));
  assert.equal(ended.invitation?.responseState, "unanswered");

  // Older same-kind evidence is stale, and same-time conflicting evidence is
  // rejected; the valid miss remains.
  // A window-ended report observed before the window actually ended is
  // invalid; a second report of the same fact at the same time is a no-op.
  const olderEnded = env.book.recordInvitationEvidence(ev(target, proposalId, "host_confirmed_window_ended",
    windowEnd - MINUTE, T0 + 16 * MINUTE, { windowStart, windowEnd, evidenceId: "older-ended" }));
  assert.equal(olderEnded.outcome, "denied");
  assert.equal(olderEnded.reason, "window_not_ended");
  const sameTimeEnded = env.book.recordInvitationEvidence(ev(target, proposalId, "host_confirmed_window_ended",
    windowEnd, T0 + 16 * MINUTE, { windowStart, windowEnd, evidenceId: "same-time-ended" }));
  assert.equal(sameTimeEnded.outcome, "duplicate");
  assert.equal(sameTimeEnded.reason, "no_change");
  const sameTimeBusy = env.book.recordInvitationEvidence(ev(target, proposalId, "busy",
    windowEnd, T0 + 16 * MINUTE, { evidenceId: "same-time-busy" }));
  assert.equal(sameTimeBusy.outcome, "denied");
  assert.equal(sameTimeBusy.reason, "evidence_conflict");
  assert.equal(env.book.invitation(target.attemptId)?.responseState, "unanswered");

  // A newer reliable unknown report corrects the outcome away from a miss; a
  // still newer visible confirmation restores it (unknown is not sticky).
  const correctedUnknown = env.book.recordInvitationEvidence(ev(target, proposalId, "unknown",
    windowEnd + MINUTE, T0 + 16 * MINUTE, { evidenceId: "newer-unknown" }));
  assert.equal(correctedUnknown.outcome, "applied", JSON.stringify(correctedUnknown));
  assert.equal(correctedUnknown.invitation?.responseState, "unknown");
  assert.equal(correctedUnknown.stateChanged, true);
  const restoredVisible = env.book.recordInvitationEvidence(ev(target, proposalId, "host_confirmed_visible",
    windowEnd + 2 * MINUTE, T0 + 17 * MINUTE, { windowStart, windowEnd, evidenceId: "newer-visible" }));
  assert.equal(restoredVisible.outcome, "applied", JSON.stringify(restoredVisible));
  assert.equal(restoredVisible.invitation?.responseState, "unanswered");

  // Every rejected/ignored evidence is retained for diagnosis, never applied.
  const evidence = env.book.invitationEvidence(target.attemptId);
  assert.ok(evidence.some((item) => item.disposition === "rejected" && item.reason === "evidence_conflict"));
  assert.ok(evidence.some((item) => item.disposition === "ignored" && item.reason === "evidence_stale"));
});

test("W10 visibility: skip_once, expired and withdrawn invitations no longer count", async (t) => {
  // W03 skip_once before any visibility evidence: the invitation is skipped
  // and its window evidence cannot make it unanswered.
  const skipRig = rig(t);
  const skipped = await invite(skipRig, T0, "s1");
  const control = skipRig.controls.observe({
    sourceNamespace: "pet", sourceMessageId: "skip-msg-1", contentFingerprint: "fp:skip-msg-1",
    receivedAt: T0 + MINUTE, text: "这期不用", incidentId: "inc:skip-1",
    controls: [{ kind: "skip_once", target: skipped.candidate.target, purpose: "opening", quote: "这期不用" }],
    contentKey: skipped.candidate.contentKey,
  });
  assert.equal(control.outcome, "applied", JSON.stringify(control));
  assert.equal(skipRig.controls.evaluate({
    target: skipped.candidate.target, purpose: "opening", contentKey: skipped.candidate.contentKey, now: T0 + 2 * MINUTE,
  }).reason, "skipped_once");
  const windowEnd = T0 + 10 * MINUTE;
  const skippedVisible = skipRig.book.recordInvitationEvidence(ev(skipped, skipped.proposalId, "host_confirmed_visible",
    T0 + 2 * MINUTE, T0 + 2 * MINUTE, { windowStart: T0, windowEnd }));
  assert.equal(skippedVisible.outcome, "denied");
  assert.equal(skippedVisible.reason, "invitation_skipped_once");
  assert.equal(skippedVisible.invitation?.responseState, "skipped");
  assert.equal(skippedVisible.invitation?.ineligibleReason, "skip_once");
  const skippedEnded = skipRig.book.recordInvitationEvidence(ev(skipped, skipped.proposalId, "host_confirmed_window_ended",
    windowEnd, windowEnd, { windowStart: T0, windowEnd }));
  assert.equal(skippedEnded.outcome, "denied");
  assert.equal(skippedEnded.reason, "invitation_skip_once");
  assert.equal(skippedEnded.invitation?.responseState, "skipped");
  assert.equal(skipRig.book.cooldownReport(windowEnd).unanswered.length, 0);
  assert.equal(skipRig.book.cooldownReport(windowEnd).cooldowns
    .filter((item) => item.reason === "unanswered_streak").length, 0);
  const skippedDiag = skipRig.book.invitationDiagnostics(skipped.attemptId, windowEnd);
  assert.equal(skippedDiag?.eligible, false);
  assert.equal(skippedDiag?.countableUnanswered, false);
  assert.equal(skippedDiag?.ineligibleReason, "skip_once");

  // skip_once after two valid misses marks that invitation skipped and
  // removes the stale cooldown on the next recomputation/read.
  const skipRig2 = rig(t);
  const s1 = await invite(skipRig2, T0, "s2a");
  const s2 = await invite(skipRig2, T0 + 3 * HOUR, "s2b");
  finishWindow(skipRig2, s1, s1.proposalId, T0, T0 + 10 * MINUTE);
  const s2Start = T0 + 3 * HOUR;
  const s2End = s2Start + 10 * MINUTE;
  finishWindow(skipRig2, s2, s2.proposalId, s2Start, s2End);
  assert.equal(skipRig2.book.cooldownReport(s2End).cooldowns
    .filter((item) => item.reason === "unanswered_streak").length, 2);
  const control2 = skipRig2.controls.observe({
    sourceNamespace: "pet", sourceMessageId: "skip-msg-2", contentFingerprint: "fp:skip-msg-2",
    receivedAt: s2End + MINUTE, text: "这期不用", incidentId: "inc:skip-2",
    controls: [{ kind: "skip_once", target: s2.candidate.target, purpose: "opening", quote: "这期不用" }],
    contentKey: s2.candidate.contentKey,
  });
  assert.equal(control2.outcome, "applied", JSON.stringify(control2));
  const afterSkip = skipRig2.book.cooldownReport(s2End + 2 * MINUTE);
  assert.equal(afterSkip.cooldowns.filter((item) => item.reason === "unanswered_streak").length, 0);
  assert.equal(afterSkip.globalUntil, null);
  assert.equal(afterSkip.classUntil.owner_update, undefined);
  assert.equal(skipRig2.book.invitation(s2.attemptId)?.responseState, "skipped");
  assert.equal(skipRig2.book.invitation(s1.attemptId)?.responseState, "unanswered");
  assert.equal(afterSkip.unanswered.find((item) => item.classId === "owner_update")?.count, 1);

  // Withdrawn invitation: no later window evidence can revive it, and an
  // already counted miss is recomputed away.
  const withdrawnRig = rig(t);
  const w1 = await invite(withdrawnRig, T0, "w1");
  const w1End = T0 + 10 * MINUTE;
  const withdrawn = withdrawnRig.book.withdrawInvitation({
    attemptId: w1.attemptId, reason: "withdrawn", at: T0 + 5 * MINUTE,
  });
  assert.equal(withdrawn.outcome, "applied", JSON.stringify(withdrawn));
  assert.equal(withdrawn.invitation?.responseState, "withdrawn");
  assert.equal(withdrawn.invitation?.ineligibleReason, "withdrawn");
  const withdrawnVisible = withdrawnRig.book.recordInvitationEvidence(ev(w1, w1.proposalId, "host_confirmed_visible",
    T0 + 2 * MINUTE, T0 + 5 * MINUTE, { windowStart: T0, windowEnd: w1End }));
  assert.equal(withdrawnVisible.outcome, "denied");
  assert.equal(withdrawnVisible.reason, "invitation_withdrawn");
  assert.equal(withdrawnVisible.invitation?.responseState, "withdrawn");
  const withdrawnEnded = withdrawnRig.book.recordInvitationEvidence(ev(w1, w1.proposalId, "host_confirmed_window_ended",
    w1End, w1End, { windowStart: T0, windowEnd: w1End }));
  assert.equal(withdrawnEnded.outcome, "denied");
  assert.equal(withdrawnEnded.invitation?.responseState, "withdrawn");
  assert.equal(withdrawnRig.book.cooldownReport(w1End).unanswered.length, 0);
  assert.equal(withdrawnRig.book.withdrawInvitation({
    attemptId: w1.attemptId, reason: "withdrawn", at: w1End,
  }).outcome, "duplicate");
  assert.equal(withdrawnRig.book.withdrawInvitation({
    attemptId: w1.attemptId, invitationId: "inv:wrong", at: w1End,
  }).reason, "invitation_mismatch");

  // Expired invitation removes an existing miss and its cooldown.
  const expiredRig = rig(t);
  const e1 = await invite(expiredRig, T0, "e2a");
  const e2 = await invite(expiredRig, T0 + 3 * HOUR, "e2b");
  finishWindow(expiredRig, e1, e1.proposalId, T0, T0 + 10 * MINUTE);
  const e2Start = T0 + 3 * HOUR;
  const e2End = e2Start + 10 * MINUTE;
  finishWindow(expiredRig, e2, e2.proposalId, e2Start, e2End);
  assert.equal(expiredRig.book.cooldownReport(e2End).cooldowns
    .filter((item) => item.reason === "unanswered_streak").length, 2);
  const expired = expiredRig.book.withdrawInvitation({
    attemptId: e2.attemptId, reason: "expired", at: e2End + MINUTE,
  });
  assert.equal(expired.outcome, "applied", JSON.stringify(expired));
  assert.equal(expired.invitation?.responseState, "expired");
  assert.equal(expired.invitation?.ineligibleReason, "expired");
  const afterExpired = expiredRig.book.cooldownReport(e2End + 2 * MINUTE);
  assert.equal(afterExpired.cooldowns.filter((item) => item.reason === "unanswered_streak").length, 0);
  assert.equal(afterExpired.unanswered.find((item) => item.classId === "owner_update")?.count, 1);
  assert.equal(expiredRig.book.invitationDiagnostics(e2.attemptId, e2End + 2 * MINUTE)?.countableUnanswered, false);
  const expiredEvidence = expiredRig.book.recordInvitationEvidence(ev(e2, e2.proposalId, "host_confirmed_visible",
    e2Start + 2 * MINUTE, e2End + 3 * MINUTE,
    { windowStart: e2Start, windowEnd: e2End, evidenceId: "expired-window-evidence" }));
  assert.equal(expiredEvidence.outcome, "denied");
  assert.equal(expiredEvidence.reason, "invitation_expired");
  assert.equal(expiredEvidence.invitation?.responseState, "expired");
});

test("W10 visibility: explicit reminders and W09 experience-disabled paths remain independent", async (t) => {
  const env = rig(t, { experienceMode: "disabled" });
  const at = T0;
  const root = evidenceRoot(env, { rootId: "reflection-root", at, purpose: "reflection" });
  const declared = env.reflection.declareExperience({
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

  const owner = addCandidate(env, {
    id: "a-owner", origin: "owner_update", value: { concreteValue: 0.5 },
  });
  const lulu = addCandidate(env, {
    id: "b-lulu", origin: "lulu_finding", classId: "owner_update", value: { concreteValue: 0.5 },
  });
  const firstModel = scriptedModel((view) => ({
    action: "say", candidateId: view.candidates[0]!.candidateId, text: "经验关闭时按内容排序",
  }));
  const firstCompare = await compareAt(env, at, firstModel.model);
  assert.equal(firstCompare.outcome, "say", JSON.stringify(firstCompare));
  assert.equal(firstCompare.experienceMode, "disabled");
  assert.equal(firstCompare.appliedExperiences.length, 0);
  assert.equal(firstCompare.ranking[0]?.origin, "owner_update");
  assert.equal(firstCompare.ranking.find((item) => item.candidateId === lulu.candidateId)?.experienceAdjustment, 0);
  assert.equal(firstCompare.proposal?.candidateId, owner.candidateId);
  const firstProposalId = firstCompare.proposal!.proposalId;
  assert.equal(env.book.recordAttempt({ attemptId: "att:owner", proposalId: firstProposalId, at }).outcome, "applied");
  const firstEnd = at + 10 * MINUTE;
  finishWindow(env, { attemptId: "att:owner" }, firstProposalId, at, firstEnd);

  // An explicit reminder is recorded as activity only: it neither blocks nor
  // consumes an opening attempt, and it is not an invitation/miss.
  const remindersBefore = env.book.invitations().length;
  const reminder = env.book.recordActivity({
    at: at + 11 * MINUTE, eventId: "explicit-reminder-1", kind: "explicit_reminder",
  });
  assert.equal(reminder.outcome, "applied", JSON.stringify(reminder));
  assert.equal(env.book.invitations().length, remindersBefore);
  assert.equal(env.book.invitationEvidence("att:owner").length, 2);

  const secondAt = at + 3 * HOUR;
  const secondModel = scriptedModel((view) => ({
    action: "say", candidateId: view.candidates[0]!.candidateId, text: "关闭经验仍按内容选择",
  }));
  const secondCompare = await compareAt(env, secondAt, secondModel.model);
  assert.equal(secondCompare.outcome, "say", JSON.stringify(secondCompare));
  assert.equal(secondCompare.experienceMode, "disabled");
  assert.equal(secondCompare.appliedExperiences.length, 0);
  assert.equal(secondCompare.proposal?.candidateId, lulu.candidateId);
  const secondProposalId = secondCompare.proposal!.proposalId;
  assert.equal(env.book.recordAttempt({ attemptId: "att:lulu", proposalId: secondProposalId, at: secondAt }).outcome, "applied");
  const secondEnd = secondAt + 10 * MINUTE;
  finishWindow(env, { attemptId: "att:lulu" }, secondProposalId, secondAt, secondEnd);

  const report = env.book.cooldownReport(secondEnd);
  const globalRow = report.cooldowns.find((item) => item.kind === "global" && item.reason === "unanswered_streak");
  assert.equal(globalRow?.until, secondEnd + 6 * HOUR);
  assert.equal(report.cooldowns.find((item) => item.kind === "class" && item.key === "owner_update")?.until, secondEnd + 24 * HOUR);
  // The reminder itself did not create or clear any unanswered-streak row.
  assert.equal(report.unanswered.find((item) => item.classId === "owner_update")?.count, 2);
  // Experience is still ignored even under a cooldown: the disabled mode does
  // not read W09 experiences for ranking or cooldown computation.
  const duringCooldown = env.book.cooldownReport(secondEnd + MINUTE);
  assert.equal(duringCooldown.globalUntil, secondEnd + 6 * HOUR);
});

test("W10 visibility: legacy host adapters map to evidence and cancelled attempts create no invitation", async (t) => {
  const env = rig(t);
  const first = await invite(env, T0, "h1");
  const observed = env.book.observeInvitation({
    attemptId: first.attemptId, at: T0 + 5 * MINUTE, observation: "visible", windowEnded: true,
  });
  assert.equal(observed.outcome, "applied", JSON.stringify(observed));
  assert.equal(observed.invitation?.responseState, "unanswered");
  assert.equal(observed.invitation?.missedAt, T0 + 5 * MINUTE);
  const evidence = env.book.invitationEvidence(first.attemptId);
  assert.deepEqual(evidence.map((item) => item.source), ["host_confirmed_visible", "host_confirmed_window_ended"]);
  assert.equal(evidence.every((item) => item.trust === "reliable" && item.disposition === "applied"), true);
  assert.equal(evidence[0]?.windowStart, T0);
  assert.equal(evidence[0]?.windowEnd, T0 + 5 * MINUTE);

  const second = await invite(env, T0 + 3 * HOUR, "h2");
  const invisible = env.book.observeInvitation({
    attemptId: second.attemptId, at: T0 + 3 * HOUR + 5 * MINUTE, observation: "not_visible", windowEnded: true,
  });
  assert.equal(invisible.outcome, "applied", JSON.stringify(invisible));
  assert.equal(invisible.invitation?.responseState, "invisible");
  assert.equal(env.book.invitationEvidence(second.attemptId).some((item) => item.source === "invisible"), true);
  assert.equal(env.book.cooldownReport(T0 + 4 * HOUR).cooldowns
    .filter((item) => item.reason === "unanswered_streak").length, 0);

  // Cancelled-before-call attempts still count as attempts but never create
  // an invitation; nothing here changes W11's E placeholder ownership.
  const thirdAt = T0 + 6 * HOUR;
  const thirdCandidate = addCandidate(env, { id: "h3" });
  const thirdCompare = await compareAt(env, thirdAt, scriptedModel([{
    action: "say", candidateId: thirdCandidate.candidateId, text: "取消前不调用",
  }]).model);
  assert.equal(thirdCompare.outcome, "say", JSON.stringify(thirdCompare));
  const thirdProposalId = thirdCompare.proposal!.proposalId;
  const cancelled = env.book.recordAttempt({
    attemptId: "att:h3", proposalId: thirdProposalId, at: thirdAt, state: "cancelled_before_call",
  });
  assert.equal(cancelled.outcome, "applied");
  assert.equal(cancelled.invitationId, null);
  assert.equal(env.book.invitation("att:h3"), null);
  assert.equal(env.book.invitations().some((item) => item.attemptId === "att:h3"), false);
  assert.equal(env.book.attempts().some((item) => item.attemptId === "att:h3"), true);
  assert.equal(env.store.attempts().length, 0, "W10 creates no W01 attempt placeholder");

  // A later attributed reply to the first invitation still replaces its miss
  // and rebuilds frequency once (here there is no remaining miss).
  const replyAt = T0 + 4 * HOUR;
  const replyRoot = evidenceRoot(env, { rootId: "h1-late-reply", at: replyAt, purpose: "feedback" });
  const replied = env.book.recordInvitationEvidence(ev(first, first.proposalId, "attributed_reply",
    replyAt, replyAt, { rootId: replyRoot.id, attributed: true, evidenceRef: "root:" + replyRoot.id }));
  assert.equal(replied.outcome, "applied", JSON.stringify(replied));
  assert.equal(replied.invitation?.responseState, "replied");
  assert.equal(env.book.cooldownReport(replyAt + MINUTE).cooldowns
    .filter((item) => item.reason === "unanswered_streak").length, 0);
  assert.equal(env.book.invitationEvidence(first.attemptId).length, 3);
});

test("W10 visibility: an existing v1 openings store lazily gains the evidence columns and table", (t) => {
  const env = newStore(t, { clock: fixedClock(T0) });
  // Simulate a pre-follow-up store: the v1 opening_meta and opening_invitation
  // shape without the evidence columns or the evidence table.
  env.store.db.exec(`
    CREATE TABLE opening_meta (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      rule_version TEXT NOT NULL,
      schema_version INTEGER NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE opening_invitation (
      invitation_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL UNIQUE,
      proposal_id TEXT,
      class_id TEXT NOT NULL,
      origin TEXT NOT NULL,
      content_key TEXT NOT NULL,
      invited_at INTEGER NOT NULL,
      visible INTEGER NOT NULL DEFAULT 0,
      window_ended INTEGER NOT NULL DEFAULT 0,
      missed_at INTEGER,
      response_state TEXT NOT NULL,
      response_root_id TEXT,
      attributed INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO opening_meta (id, rule_version, schema_version, revision, created_at, updated_at)
      VALUES (1, 'c10@1.0', 1, 0, ${T0}, ${T0});
    INSERT INTO opening_invitation (invitation_id, attempt_id, proposal_id, class_id, origin, content_key,
      invited_at, response_state, created_at, updated_at)
      VALUES ('inv:old', 'att:old', 'proposal:old', 'owner_update', 'owner_update', 'ck:old',
        ${T0}, 'pending', ${T0}, ${T0});
    INSERT INTO opening_invitation (invitation_id, attempt_id, proposal_id, class_id, origin, content_key,
      invited_at, response_state, created_at, updated_at)
      VALUES ('inv:old-unknown', 'att:old-unknown', 'proposal:old-unknown', 'owner_update', 'owner_update',
        'ck:old-unknown', ${T0}, 'unknown', ${T0}, ${T0});
  `);
  const book = new OpeningBook({ store: env.store, now: env.now });
  const snapshot = book.timing(T0 + MINUTE);
  assert.equal(snapshot.timeZone, "Asia/Shanghai");
  const columns = new Set((env.store.db.prepare("PRAGMA table_info(opening_invitation)").all() as { name: string }[])
    .map((row) => row.name));
  for (const name of [
    "base_state", "visible_at", "window_ended_at", "window_start", "window_end",
    "busy_at", "unknown_at", "invisible_at", "last_evidence_kind", "last_evidence_id",
    "last_evidence_ref", "response_source", "response_evidence_ref", "response_observed_at",
    "ineligible_reason", "ineligible_at",
  ]) {
    assert.equal(columns.has(name), true, "missing lazily added column " + name);
  }
  const evidenceTable = env.store.db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'opening_invitation_evidence'",
  ).get() as { name: string } | undefined;
  assert.equal(evidenceTable?.name, "opening_invitation_evidence");
  const old = book.invitation("att:old");
  assert.equal(old?.baseState, "pending");
  assert.equal(old?.responseState, "pending");
  assert.equal(book.invitationEvidence("att:old").length, 0);
  const oldUnknown = book.invitation("att:old-unknown");
  assert.equal(oldUnknown?.baseState, "unknown");
  assert.equal(oldUnknown?.responseState, "unknown");
});
