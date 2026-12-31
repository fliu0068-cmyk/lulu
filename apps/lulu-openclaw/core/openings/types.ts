// Layer-10 W10: qualified candidate competition and timing (C10).
//
// Everything in this module is advice and a disposable proposal. W10 never
// calls a host publication port, never claims a W01 opening attempt and never
// writes a draft. W11 remains the only publisher and the only owner of the E
// placeholder. All identifiers are opaque host-supplied values.

import type { Outcome } from "../store/types.ts";
import type { BudgetUsage } from "../budget/index.ts";

export const OPENING_ORIGINS = ["owner_update", "unfinished_topic", "lulu_finding", "social"] as const;
export type OpeningOrigin = (typeof OPENING_ORIGINS)[number];

export type OpeningExperienceMode = "enabled" | "disabled";

export interface OpeningAcceptanceStat {
  readonly classId: string;
  readonly accepted: number;
  readonly declined: number;
  readonly lastAt: number | null;
}

export interface OpeningHourStat {
  readonly hour: number;
  readonly count: number;
  readonly lastAt: number;
}

export interface OpeningTimingSnapshot {
  readonly now: number;
  readonly timeZone: string;
  readonly quiet: boolean;
  readonly recentOwnerActivityAt: number | null;
  readonly activeHours: readonly OpeningHourStat[];
  readonly busyHours: readonly OpeningHourStat[];
  readonly busyPatternBlocked: boolean;
  readonly avoidWindows: readonly string[];
  readonly preferWindows: readonly string[];
  readonly availability: {
    readonly quietStart: number;
    readonly quietEnd: number;
    readonly nextAvailableAt: number | null;
  };
  readonly cooldowns: {
    readonly globalUntil: number | null;
    readonly classUntil: Readonly<Record<string, number>>;
  };
  readonly lastAttemptAt: number | null;
  readonly attemptsToday: number;
  readonly remainingToday: number;
  readonly dailyLimit: number;
  readonly acceptance: readonly OpeningAcceptanceStat[];
  readonly unanswered: readonly { readonly classId: string; readonly count: number }[];
  readonly nextReviewAt: number | null;
}

export interface OpeningRankingWeights {
  readonly deferralLoss: number;
  readonly concreteValue: number;
  readonly novelty: number;
  readonly comprehensibility: number;
  readonly duplication: number;
  readonly interruptionCost: number;
}

export interface OpeningRules {
  readonly version: string;
  readonly timeZone: string;
  readonly quietStart: number;
  readonly quietEnd: number;
  readonly idleMs: number;
  readonly intervalMs: number;
  readonly dailyAttempts: number;
  readonly verifyModelUnits: number;
  readonly proposalTtlMs: number;
  readonly socialEnabled: boolean;
  readonly socialDailyLimit: number;
  readonly socialCooldownMs: number;
  readonly unansweredThreshold: number;
  readonly unansweredGlobalCooldownMs: number;
  readonly unansweredClassCooldownMs: number;
  readonly busyPatternThreshold: number;
  readonly busyPatternWindowMs: number;
  readonly feedbackWindowMs: number;
  readonly activityWindowMs: number;
  readonly researchFindingTtlMs: number;
  readonly unfinishedTopicTtlMs: number;
  readonly weights: OpeningRankingWeights;
  readonly experienceBonus: number;
  readonly maxCandidatesInView: number;
}

export const DEFAULT_OPENING_WEIGHTS: Readonly<OpeningRankingWeights> = Object.freeze({
  deferralLoss: 0.30,
  concreteValue: 0.25,
  novelty: 0.15,
  comprehensibility: 0.10,
  duplication: 0.15,
  interruptionCost: 0.15,
});

export const DEFAULT_OPENING_RULES: Readonly<OpeningRules> = Object.freeze({
  version: "c10@1.0",
  timeZone: "Asia/Shanghai",
  quietStart: 22,
  quietEnd: 8,
  idleMs: 10 * 60_000,
  intervalMs: 3 * 60 * 60_000,
  dailyAttempts: 10,
  verifyModelUnits: 1,
  proposalTtlMs: 5 * 60_000,
  socialEnabled: false,
  socialDailyLimit: 1,
  socialCooldownMs: 24 * 60 * 60_000,
  unansweredThreshold: 2,
  unansweredGlobalCooldownMs: 6 * 60 * 60_000,
  unansweredClassCooldownMs: 24 * 60 * 60_000,
  busyPatternThreshold: 2,
  busyPatternWindowMs: 30 * 24 * 60 * 60_000,
  feedbackWindowMs: 30 * 24 * 60 * 60_000,
  activityWindowMs: 30 * 24 * 60 * 60_000,
  researchFindingTtlMs: 14 * 24 * 60 * 60_000,
  unfinishedTopicTtlMs: 3 * 24 * 60 * 60_000,
  weights: DEFAULT_OPENING_WEIGHTS,
  experienceBonus: 0.05,
  maxCandidatesInView: 32,
});

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function whole(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function openingRules(input: Partial<OpeningRules> = {}): Readonly<OpeningRules> {
  const base = DEFAULT_OPENING_RULES;
  const weights = { ...base.weights, ...(input.weights ?? {}) };
  const merged: OpeningRules = {
    ...base,
    ...input,
    weights,
    quietStart: input.quietStart ?? base.quietStart,
    quietEnd: input.quietEnd ?? base.quietEnd,
    busyPatternWindowMs: input.busyPatternWindowMs ?? base.busyPatternWindowMs,
    activityWindowMs: input.activityWindowMs ?? base.activityWindowMs,
  };
  if (typeof merged.timeZone !== "string" || !merged.timeZone.trim() ||
      typeof merged.version !== "string" || !merged.version.trim() ||
      !whole(merged.quietStart) || !whole(merged.quietEnd) ||
      merged.quietStart >= 24 || merged.quietEnd >= 24 ||
      !whole(merged.idleMs) || !whole(merged.intervalMs) ||
      !whole(merged.dailyAttempts) || !whole(merged.verifyModelUnits) ||
      merged.verifyModelUnits < 1 ||
      !whole(merged.proposalTtlMs) || merged.proposalTtlMs <= 0 ||
      typeof merged.socialEnabled !== "boolean" ||
      !whole(merged.socialDailyLimit) ||
      !whole(merged.socialCooldownMs) || merged.socialCooldownMs <= 0 ||
      !whole(merged.unansweredThreshold) || merged.unansweredThreshold < 1 ||
      !whole(merged.unansweredGlobalCooldownMs) || !whole(merged.unansweredClassCooldownMs) ||
      !whole(merged.busyPatternThreshold) || merged.busyPatternThreshold < 1 ||
      !whole(merged.busyPatternWindowMs) || !whole(merged.feedbackWindowMs) ||
      !whole(merged.activityWindowMs) || !whole(merged.researchFindingTtlMs) ||
      !whole(merged.unfinishedTopicTtlMs) ||
      !finite(merged.experienceBonus) || merged.experienceBonus < 0 ||
      !whole(merged.maxCandidatesInView) || merged.maxCandidatesInView < 1 ||
      !Object.values(weights).every((value) => finite(value) && value >= 0 && value <= 1)) {
    throw Error("Invalid openings rules");
  }
  return Object.freeze(merged);
}

export interface OpeningCandidateValue {
  readonly deferralLoss: number;
  readonly concreteValue: number;
  readonly novelty: number;
  readonly comprehensibility: number;
  readonly duplication: number;
  readonly interruptionCost: number;
}

export const DEFAULT_CANDIDATE_VALUE: Readonly<OpeningCandidateValue> = Object.freeze({
  deferralLoss: 0.3,
  concreteValue: 0.5,
  novelty: 0.5,
  comprehensibility: 0.5,
  duplication: 0,
  interruptionCost: 0.3,
});

export interface OpeningRequiredGrant {
  readonly target: string;
  readonly purpose: string;
}

export interface OpeningReadRef {
  readonly sourceId: string;
  readonly version: string;
}

export interface OpeningSupportRef {
  readonly kind: "evidence" | "derived";
  readonly id: string;
  readonly revision?: number;
  /** Required for derived refs when the type is not implied by the origin. */
  readonly type?: string;
}

export interface OpeningCandidateInput {
  readonly candidateId?: string;
  readonly contentEventId: string;
  readonly version: string;
  readonly origin: OpeningOrigin;
  readonly purpose?: string;
  readonly target: string;
  readonly contentKey?: string;
  readonly classId?: string;
  /** Marks a pure social invitation even when its origin label differs. */
  readonly social?: boolean;
  /** Whether the content makes factual claims needing an original re-read. */
  readonly factual?: boolean;
  readonly validUntil: number;
  readonly sourceVersions?: Readonly<Record<string, string>>;
  readonly supportGroups?: readonly (readonly OpeningSupportRef[])[];
  readonly requiredGrants?: readonly OpeningRequiredGrant[];
  readonly requiredReads?: readonly OpeningReadRef[];
  readonly routeRef?: string;
  readonly recipientRef?: string;
  readonly title?: string;
  readonly body?: string;
  readonly value?: Partial<OpeningCandidateValue>;
}

export type OpeningCandidateState = "current" | "processed" | "withdrawn";

export interface OpeningCandidateRecord {
  readonly candidateId: string;
  readonly version: string;
  readonly contentEventId: string;
  readonly contentKey: string;
  readonly origin: OpeningOrigin;
  readonly purpose: string;
  readonly target: string;
  readonly classId: string;
  readonly social: boolean;
  readonly factual: boolean;
  readonly validUntil: number;
  readonly sourceVersions: Readonly<Record<string, string>>;
  readonly supportGroups: readonly (readonly OpeningSupportRef[])[];
  readonly requiredGrants: readonly OpeningRequiredGrant[];
  readonly requiredReads: readonly OpeningReadRef[];
  readonly routeRef: string | null;
  readonly recipientRef: string | null;
  readonly title: string | null;
  readonly body: string | null;
  readonly value: OpeningCandidateValue;
  readonly bindingEpoch: string;
  readonly sessionEpoch: string;
  readonly state: OpeningCandidateState;
  readonly registeredAt: number;
  readonly updatedAt: number;
  readonly processedAt: number | null;
}

export interface OpeningTimingInput {
  /** Host-verified current attention. Unknown never allows an opening. */
  readonly attention: "idle" | "busy" | "unknown";
  readonly lastOwnerActivityAt?: number;
  readonly busyReason?: string;
  /** Optional clock override; normally the host clock is used. */
  readonly now?: number;
}

export interface OpeningRouteSnapshot {
  readonly routeRef: string;
  readonly recipientRef?: string;
  readonly sessionEpoch?: string;
}

// ------------------- C10@2.0 / decisions 08 and 09 --------------------------
//
// Independent WeChat permission, at-time eligibility and channel readiness are
// host-verified facts supplied through an explicitly injected policy port.
// W10 never enables real external delivery: it only evaluates and records the
// decision. W11 remains the sole publisher and keeps external delivery closed
// unless its own explicit opt-in and host proof are configured.

export const OPENING_EXTERNAL_DECISIONS = [
  "not_requested", "sync", "main_only_fallback", "deferred_pending_recheck", "blocked",
] as const;
export type OpeningExternalDecision = (typeof OPENING_EXTERNAL_DECISIONS)[number];

export const OPENING_WECHAT_PERMISSIONS = ["granted", "not_requested", "revoked", "unverified"] as const;
export type OpeningWechatPermission = (typeof OPENING_WECHAT_PERMISSIONS)[number];
export const OPENING_WECHAT_CAPABILITIES = ["ready", "not_ready", "unknown"] as const;
export type OpeningWechatCapability = (typeof OPENING_WECHAT_CAPABILITIES)[number];
export const OPENING_WECHAT_ELIGIBILITIES = ["eligible", "ineligible", "unknown"] as const;
export type OpeningWechatEligibility = (typeof OPENING_WECHAT_ELIGIBILITIES)[number];
export const OPENING_LISTENER_STATES = ["unique", "duplicate", "none", "unknown"] as const;
export type OpeningListenerState = (typeof OPENING_LISTENER_STATES)[number];
export const OPENING_CHANNEL_HEALTHS = ["healthy", "degraded", "unknown"] as const;
export type OpeningChannelHealth = (typeof OPENING_CHANNEL_HEALTHS)[number];
export const OPENING_WECHAT_AVAILABILITIES = ["available", "unavailable", "unknown"] as const;
export type OpeningWechatAvailability = (typeof OPENING_WECHAT_AVAILABILITIES)[number];
export const OPENING_PET_STATES = ["online", "offline", "unknown"] as const;
export type OpeningPetState = (typeof OPENING_PET_STATES)[number];

export interface OpeningExternalBinding {
  readonly bindingEpoch: string;
  readonly routeRef: string;
  readonly routeRevision: string;
  /**
   * Opaque host-verified channel/account binding reference. When a record has
   * one, a recovery evaluation must present the same one; a different or
   * missing reference never inherits the old route.
   */
  readonly channelBindingRef?: string;
}

export interface OpeningExternalPetSnapshot {
  readonly state: OpeningPetState;
  readonly observedAt: number | null;
}

export interface OpeningExternalPolicySnapshot {
  readonly observedAt: number;
  readonly permission: OpeningWechatPermission;
  readonly capability: OpeningWechatCapability;
  readonly eligibility: OpeningWechatEligibility;
  readonly listener: OpeningListenerState;
  readonly inbound: OpeningChannelHealth;
  readonly outbound: OpeningChannelHealth;
  readonly availability: OpeningWechatAvailability;
  readonly binding: OpeningExternalBinding | null;
  readonly pet: OpeningExternalPetSnapshot;
  /** Mute/quiet-host gate independent from the opening permission. */
  readonly muted: boolean | "unknown";
}

/** Explicitly injected test/host policy port. There is no live product switch. */
export type OpeningExternalPolicyPort = (
  input: { readonly proposalId: string; readonly attemptId: string | null; readonly signal?: AbortSignal },
) => OpeningExternalPolicySnapshot | null | Promise<OpeningExternalPolicySnapshot | null>;

export interface OpeningExternalSyncInput {
  readonly proposalId: string;
  readonly attemptId?: string;
  readonly snapshot: OpeningExternalPolicySnapshot;
  readonly at?: number;
  readonly mode?: "initial" | "recovery";
}

export interface OpeningExternalSyncResult {
  readonly decision: OpeningExternalDecision;
  readonly reason: string | null;
  readonly proposalId: string;
  readonly attemptId: string | null;
  readonly evaluatedAt: number;
  readonly observedAt: number | null;
  readonly recovery: boolean;
  readonly checks: Readonly<Record<string, string>>;
  readonly snapshot: OpeningExternalPolicySnapshot | null;
}

export interface OpeningExternalRefreshInput {
  readonly proposalId: string;
  readonly attemptId?: string;
  readonly at?: number;
  readonly signal?: AbortSignal;
  readonly mode?: "initial" | "recovery";
}

export interface OpeningExternalSyncState {
  readonly proposalId: string;
  readonly attemptId: string | null;
  readonly decision: OpeningExternalDecision;
  readonly reason: string | null;
  readonly evaluatedAt: number;
  readonly observedAt: number | null;
  readonly recovery: boolean;
  readonly checks: Readonly<Record<string, string>>;
  readonly snapshot: OpeningExternalPolicySnapshot | null;
}

export interface OpeningModelDecision {
  readonly action: "skip" | "defer" | "say";
  readonly candidateId?: string;
  readonly until?: number;
  readonly text?: string;
}

/** Raw model reply; only the declared finite fields are ever read. */
export interface OpeningModelRawDecision {
  readonly action?: unknown;
  readonly candidateId?: unknown;
  readonly candidate_id?: unknown;
  readonly until?: unknown;
  readonly text?: unknown;
}

export type OpeningModelReply = OpeningModelDecision | OpeningModelRawDecision;

export interface OpeningAppliedExperience {
  readonly experienceId: string;
  readonly chosenAction: string;
  readonly stage: string;
  readonly influence: readonly string[];
}

export interface OpeningRankedCandidate {
  readonly candidateId: string;
  readonly contentEventId: string;
  readonly version: string;
  readonly contentKey: string;
  readonly origin: OpeningOrigin;
  readonly classId: string;
  readonly purpose: string;
  readonly target: string;
  readonly validUntil: number;
  readonly title: string | null;
  readonly body: string | null;
  readonly value: OpeningCandidateValue;
  readonly score: number;
  readonly feedbackAdjustment: number;
  readonly experienceAdjustment: number;
  readonly requiredReads: readonly OpeningReadRef[];
  readonly sourceVersions: Readonly<Record<string, string>>;
}

export interface OpeningComparisonView {
  readonly now: number;
  readonly timeZone: string;
  readonly attention: "idle";
  readonly candidates: readonly OpeningRankedCandidate[];
  readonly timing: OpeningTimingSnapshot;
  readonly experienceMode: OpeningExperienceMode;
  readonly appliedExperiences: readonly OpeningAppliedExperience[];
}

export interface OpeningModelPort {
  (view: OpeningComparisonView, signal?: AbortSignal): OpeningModelReply | Promise<OpeningModelReply>;
}

export interface OpeningHostPorts {
  readonly timing: (signal?: AbortSignal) => OpeningTimingInput | Promise<OpeningTimingInput>;
  readonly route?: (signal?: AbortSignal) => OpeningRouteSnapshot | undefined | Promise<OpeningRouteSnapshot | undefined>;
  readonly model: OpeningModelPort;
}

export interface OpeningCompareInput {
  readonly now?: number;
  readonly timing?: OpeningTimingInput;
  readonly route?: OpeningRouteSnapshot;
  readonly model?: OpeningModelPort;
  readonly signal?: AbortSignal;
}

export interface OpeningEligibilityExclusion {
  readonly candidateId: string;
  readonly version: string;
  readonly contentKey: string;
  readonly origin: string | null;
  readonly reason: string;
}

export interface OpeningBudgetRef {
  readonly jobId: string;
  readonly stepId: string;
  readonly meter: "opening_model";
}

export interface OpeningVerificationPlan {
  readonly openingModelUnits: number;
  readonly externalReadUnits: number;
  readonly openingAttemptUnits: number;
  readonly requiredReads: readonly OpeningReadRef[];
}

/**
 * Explicit post-spend accounting for the W11 publication flow. After a strict
 * `checkVerification` passed, W11 spends the plan's `openingModelUnits` and
 * `externalReadUnits` itself; checking the same proposal again must not
 * demand those units a second time. Only the declared units (capped at the
 * plan's own requirement) are deducted from the remaining-quota demand.
 * Callers that have not spent anything must omit this option.
 */
export interface OpeningVerificationOptions {
  readonly consumed?: {
    /** Units already started/settled for this proposal and plan. */
    readonly openingModelUnits?: number;
    /** Units already started/settled for this proposal's required reads. */
    readonly externalReadUnits?: number;
  };
}

export interface OpeningProposalSnapshot {
  readonly candidate: OpeningCandidateRecord;
  readonly timing: OpeningTimingSnapshot;
  readonly route: OpeningRouteSnapshot | null;
  readonly experienceMode: OpeningExperienceMode;
  readonly appliedExperiences: readonly OpeningAppliedExperience[];
  readonly comparison: OpeningBudgetRef;
  readonly verification: OpeningVerificationPlan;
}

export interface OpeningProposal {
  readonly proposalId: string;
  readonly decisionId: string;
  readonly candidateId: string;
  readonly contentEventId: string;
  readonly version: string;
  readonly contentKey: string;
  readonly origin: OpeningOrigin;
  readonly classId: string;
  readonly purpose: string;
  readonly target: string;
  readonly text: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly state: "proposed" | "consumed" | "expired" | "withdrawn";
  readonly revision: number;
  readonly snapshot: OpeningProposalSnapshot;
  readonly bindingEpoch: string;
  readonly sessionEpoch: string;
}

export interface OpeningDeferResult {
  readonly candidateId: string;
  readonly until: number;
}

export interface OpeningCompareResult {
  readonly outcome: "say" | "defer" | "skip" | "silent" | "blocked" | "duplicate";
  readonly reason: string | null;
  readonly now: number;
  readonly decisionId: string | null;
  readonly proposal: OpeningProposal | null;
  readonly defer: OpeningDeferResult | null;
  readonly ranking: readonly OpeningRankedCandidate[];
  readonly excluded: readonly OpeningEligibilityExclusion[];
  readonly modelCalls: number;
  readonly openingModelUsed: number;
  readonly duplicate: boolean;
  readonly experienceMode: OpeningExperienceMode;
  readonly appliedExperiences: readonly OpeningAppliedExperience[];
  readonly budgetRef: OpeningBudgetRef | null;
  readonly timing: OpeningTimingSnapshot | null;
}

export interface OpeningVerificationCheck {
  readonly allowed: boolean;
  readonly reason: string | null;
  readonly proposalId: string;
  readonly required: OpeningVerificationPlan | null;
  readonly remaining: {
    readonly openingModel: number | null;
    readonly externalRead: number | null;
    readonly openingAttempt: number | null;
  };
  readonly expiresAt: number | null;
}

export interface OpeningAttemptInput {
  readonly attemptId: string;
  readonly proposalId: string;
  readonly at?: number;
  readonly state?: "claimed" | "handed_off" | "recorded" | "cancelled_before_call" | "unknown";
  readonly budgetRef?: string | null;
  /** Host route revision observed when the attempt was claimed. */
  readonly routeRevision?: string | null;
  /** Opaque channel/account binding reference observed for the attempt. */
  readonly channelBindingRef?: string | null;
}

export interface OpeningAttemptRecord {
  readonly attemptId: string;
  readonly proposalId: string;
  readonly candidateId: string | null;
  readonly contentEventId: string;
  readonly version: string;
  readonly contentKey: string;
  readonly classId: string;
  readonly origin: OpeningOrigin;
  readonly social: boolean;
  readonly attemptedAt: number;
  readonly dayId: string;
  readonly budgetRef: string | null;
  readonly routeRef: string | null;
  readonly routeRevision: string | null;
  readonly channelBindingRef: string | null;
  readonly state: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface OpeningAttemptOutcome {
  readonly outcome: Outcome;
  readonly reason: string | null;
  readonly attempt: OpeningAttemptRecord | null;
  readonly invitationId: string | null;
}

export type OpeningInvitationState =
  | "pending" | "visible" | "unanswered" | "replied" | "refused" | "unknown" | "busy" | "invisible"
  | "withdrawn" | "expired" | "skipped";

export interface OpeningInvitationRecord {
  readonly invitationId: string;
  readonly attemptId: string;
  readonly proposalId: string | null;
  readonly classId: string;
  readonly origin: OpeningOrigin;
  readonly contentKey: string;
  readonly invitedAt: number;
  /** Base state at creation: pending, or unknown for an unknown receipt. */
  readonly baseState: "pending" | "unknown";
  readonly visible: boolean;
  readonly visibleAt: number | null;
  readonly windowEnded: boolean;
  readonly windowEndedAt: number | null;
  readonly windowStart: number | null;
  readonly windowEnd: number | null;
  readonly missedAt: number | null;
  readonly responseState: OpeningInvitationState;
  readonly responseRootId: string | null;
  readonly attributed: boolean;
  readonly busyAt: number | null;
  readonly unknownAt: number | null;
  readonly invisibleAt: number | null;
  readonly lastEvidenceKind: OpeningVisibilityEvidenceSource | null;
  readonly lastEvidenceId: string | null;
  readonly evidenceRef: string | null;
  readonly responseSource: OpeningVisibilityEvidenceSource | null;
  readonly responseEvidenceRef: string | null;
  readonly responseObservedAt: number | null;
  readonly ineligibleReason: string | null;
  readonly ineligibleAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export const OPENING_VISIBILITY_EVIDENCE_SOURCES = [
  "host_confirmed_visible",
  "host_confirmed_window_ended",
  "attributed_reply",
  "explicit_refusal",
  "busy",
  "unknown",
  "invisible",
] as const;
export type OpeningVisibilityEvidenceSource = (typeof OPENING_VISIBILITY_EVIDENCE_SOURCES)[number];

export const OPENING_VISIBILITY_EVIDENCE_TRUSTS = ["reliable", "unverified", "unknown"] as const;
export type OpeningVisibilityEvidenceTrust = (typeof OPENING_VISIBILITY_EVIDENCE_TRUSTS)[number];

export type OpeningInvitationEvidenceDisposition = "applied" | "duplicate" | "ignored" | "rejected";

/**
 * Explicit, host-supplied visibility / response evidence for one invitation.
 *
 * `evidenceId` is the opaque idempotency key of the evidence report itself.
 * `attemptId` and `proposalId` must identify the invitation and its handoff
 * proposal; a mismatch is rejected. `observedAt` is the host clock time the
 * fact was observed (not the time it was reported). Complete visibility
 * evidence carries the observed window `[windowStart, windowEnd]`; only a
 * reliable `host_confirmed_visible` plus a reliable
 * `host_confirmed_window_ended` for the same window can establish a valid
 * unanswered invitation. `busy`, `unknown`, `invisible`, replies, refusals and
 * unverified/unknown-trust reports never establish visibility or a miss.
 */
export interface OpeningVisibilityEvidenceInput {
  readonly evidenceId: string;
  readonly attemptId: string;
  readonly proposalId: string;
  readonly invitationId?: string;
  readonly source: OpeningVisibilityEvidenceSource;
  readonly trust: OpeningVisibilityEvidenceTrust;
  readonly observedAt: number;
  readonly windowStart?: number;
  readonly windowEnd?: number;
  readonly evidenceRef: string;
  readonly rootId?: string;
  readonly attributed?: boolean;
  readonly detail?: string;
  /** Recording time; defaults to the book clock. */
  readonly at?: number;
}

export interface OpeningInvitationEvidenceRecord {
  readonly evidenceId: string;
  readonly attemptId: string;
  readonly invitationId: string;
  readonly proposalId: string | null;
  readonly source: OpeningVisibilityEvidenceSource;
  readonly trust: OpeningVisibilityEvidenceTrust;
  readonly observedAt: number;
  readonly windowStart: number | null;
  readonly windowEnd: number | null;
  readonly evidenceRef: string;
  readonly rootId: string | null;
  readonly attributed: boolean;
  readonly disposition: OpeningInvitationEvidenceDisposition;
  readonly reason: string | null;
  readonly stateChanged: boolean;
  readonly detail: string | null;
  readonly recordedAt: number;
  readonly updatedAt: number;
}

export interface OpeningInvitationEvidenceOutcome {
  readonly outcome: Outcome;
  readonly reason: string | null;
  readonly invitation: OpeningInvitationRecord | null;
  readonly evidence: OpeningInvitationEvidenceRecord | null;
  /** True only when the invitation's derived response state changed. */
  readonly stateChanged: boolean;
}

export type OpeningInvitationWithdrawalReason = "withdrawn" | "expired" | "skip_once";

export interface OpeningInvitationWithdrawalInput {
  readonly attemptId: string;
  readonly invitationId?: string;
  readonly reason?: OpeningInvitationWithdrawalReason;
  readonly detail?: string;
  readonly at?: number;
}

export interface OpeningInvitationWithdrawalOutcome {
  readonly outcome: Outcome;
  readonly reason: string | null;
  readonly invitation: OpeningInvitationRecord | null;
}

export interface OpeningInvitationDiagnostic {
  readonly invitation: OpeningInvitationRecord;
  readonly eligible: boolean;
  readonly ineligibleReason: string | null;
  readonly countableUnanswered: boolean;
  readonly evidence: readonly OpeningInvitationEvidenceRecord[];
}

export interface OpeningCooldownEntry {
  readonly kind: string;
  readonly key: string;
  readonly until: number;
  readonly reason: string;
  readonly active: boolean;
  readonly sourceAttemptId: string | null;
  readonly revision: number;
}

export interface OpeningCooldownReport {
  readonly now: number;
  readonly globalUntil: number | null;
  readonly classUntil: Readonly<Record<string, number>>;
  readonly cooldowns: readonly OpeningCooldownEntry[];
  readonly unanswered: readonly { readonly classId: string; readonly count: number }[];
  readonly acceptance: readonly OpeningAcceptanceStat[];
}

export interface OpeningInvitationObservationInput {
  readonly attemptId: string;
  readonly at?: number;
  readonly observation: "visible" | "not_visible" | "unknown" | "busy";
  readonly windowEnded?: boolean;
}

export interface OpeningInvitationResponseInput {
  readonly attemptId: string;
  readonly status: "replied" | "refused";
  readonly rootId: string;
  readonly attributed?: boolean;
  readonly at?: number;
}

export interface OpeningInvitationOutcome {
  readonly outcome: Outcome;
  readonly reason: string | null;
  readonly invitation: OpeningInvitationRecord | null;
}

export interface OpeningTimeFeedback {
  readonly window: "morning" | "afternoon" | "evening" | "night";
  readonly value: "avoid" | "prefer";
}

export interface OpeningFeedbackInput {
  readonly invitationId?: string;
  readonly attemptId?: string;
  readonly rootId: string;
  readonly attributed?: boolean;
  readonly taskId?: string;
  readonly at?: number;
  readonly content?: "useful" | "not_useful" | "neutral";
  readonly timing?: OpeningTimeFeedback;
  readonly acceptance?: "accepted" | "declined";
}

export interface OpeningFeedbackOutcome {
  readonly outcome: Outcome;
  readonly reason: string | null;
  readonly applied: readonly string[];
  readonly invitation: OpeningInvitationRecord | null;
}

export interface OpeningFeedbackRecord {
  readonly invitationId: string;
  readonly axis: string;
  readonly rootId: string;
  readonly value: string;
  readonly window: string | null;
  readonly attributed: boolean;
  readonly taskId: string | null;
  readonly recordedAt: number;
  readonly revision: number;
}

export interface OpeningActivityInput {
  readonly at?: number;
  readonly eventId?: string;
  readonly kind?: string;
  readonly busy?: boolean;
  readonly ownerInitiated?: boolean;
}

export interface OpeningActivityRecord {
  readonly id: number;
  readonly kind: string;
  readonly at: number;
  readonly localDay: string;
  readonly hour: number;
  readonly busy: boolean;
  readonly ownerInitiated: boolean;
  readonly sourceEventId: string | null;
  readonly createdAt: number;
}

export interface OpeningActivityOutcome {
  readonly outcome: Outcome;
  readonly reason: string | null;
  readonly activity: OpeningActivityRecord | null;
}

export interface OpeningStatus {
  readonly ruleVersion: string;
  readonly revision: number;
  readonly currentCandidates: number;
  readonly activeProposals: number;
  readonly decisions: number;
  readonly attempts: number;
  readonly invitations: number;
  readonly cooldowns: number;
  readonly experienceMode: OpeningExperienceMode;
}

export interface OpeningImportResult {
  readonly imported: number;
  readonly duplicates: number;
  readonly skipped: number;
  readonly reasons: readonly string[];
}

export interface OpeningImportOutcome {
  readonly research: OpeningImportResult;
  readonly ideas: OpeningImportResult;
  readonly subscriptions: OpeningImportResult;
}

/** Structural budget dependency used by the openings module. */
export interface OpeningBudgetView {
  readonly usage: BudgetUsage;
}
