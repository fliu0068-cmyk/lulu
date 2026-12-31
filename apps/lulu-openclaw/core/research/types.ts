// Layer-10 W08: independent research and fair multi-question scheduling (C08).
//
// The research layer owns its own tables on the W01 connection. It never
// opens a second connection, a socket, a model or a provider. Every external
// step and every model call is handed to an injected port; the host's source
// runtime is responsible for the W03/W04 checks that protect the actual I/O.
// Everything here is advice plus durable coordination; the host decides writes.

import type { BudgetConfig } from "../budget/index.ts";
import type { DelegationDecisionRecord, RegistrationRecord } from "../controls/index.ts";

export type ResearchSubjectKind = "owner_watch" | "owner_interest" | "lulu_own";

export type ResearchQuestionStatus = "open" | "waiting" | "paused" | "closed" | "superseded";

export type ResearchDecision =
  | "change_tool" | "change_source" | "change_hypothesis" | "wait" | "finish" | "pause";

export type ResearchTrigger =
  | "two_stalled" | "counter_evidence" | "no_feasible_plan" | "reopen";

export type ResearchRoundStatus =
  | "started" | "completed" | "incomplete" | "revoked" | "interrupted" | "failed";

export type ResearchRoundOutcome =
  | "found" | "unchanged" | "no_match" | "incomplete" | "source_error" | "revoked"
  | "not_authorized" | "no_feasible_step" | "interrupted";

export type ResearchClaimVerdict = "supports" | "refutes" | "partial" | "unknown";

export type ResearchClaimStatus = "support" | "refute" | "partial" | "unknown" | "unavailable";

/** Claim subject domain used to scope an `official` source role. */
export interface ResearchWindow {
  readonly from: number;
  readonly to: number;
}

/**
 * Minimum shape of a W07 `SourceRecord`. The full C08 record is accepted
 * structurally; it is persisted only for the question's open research and is
 * meant to be expired by W12 after closure (see README).
 */
export interface ResearchSourceRecord {
  readonly sourceId: string;
  readonly publisher: string;
  readonly role: "publisher" | "official" | "repost" | "unknown";
  readonly roleScope: readonly string[];
  readonly canonicalUrl: string;
  readonly origin: string;
  readonly originFamily: string | null;
  readonly lineage: "original" | "repost" | "unknown";
  readonly originalUrl: string | null;
  readonly sourceType: "subscription" | "release" | "paper" | "page";
  readonly applicableAt: number | null;
  readonly publishedAt: number | null;
  readonly fetchedAt: number;
  readonly parserVersion: string;
  readonly version: string;
  readonly contentFingerprint: string;
  readonly normalizedText: string;
  readonly excerpt: string;
  readonly quotes: readonly ResearchSourceQuote[];
  readonly claims: readonly ResearchSourceClaim[];
  readonly laterResults: readonly ResearchLaterResult[];
}

export interface ResearchSourceQuote {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly kind: "claim" | "excerpt";
  readonly claimId?: string;
}

export interface ResearchSourceClaim {
  readonly id: string;
  readonly text: string;
  readonly quoteIndex: number;
}

export interface ResearchLaterResult {
  readonly id: string;
  readonly kind: string;
  readonly observedAt: number;
  readonly verified: boolean;
  readonly sourceUrl?: string;
  readonly claimIds?: readonly string[];
}

export interface ResearchSourceTarget {
  readonly canonicalUrl: string;
  readonly sourceType?: "subscription" | "release" | "paper" | "page";
  readonly sourceId?: string | null;
}

export interface ResearchSourcePlanInput {
  /** Allowed public search terms. Never private owner text. */
  readonly terms?: readonly string[];
  readonly sourceTypes?: readonly ("subscription" | "release" | "paper" | "page")[];
  readonly origins: readonly string[];
  readonly sourceIds?: readonly string[];
  /** Host-known article targets (subscriptions, releases, prior records). */
  readonly targets?: readonly ResearchSourceTarget[];
  readonly readWindow?: ResearchWindow | null;
  readonly applicableWindow?: ResearchWindow | null;
  /** Claim domain for an official source's limited role. */
  readonly domain?: string;
  /** Used only to reject private owner text in public terms; never persisted. */
  readonly privateOwnerText?: readonly string[];
}

export interface ResearchSourcePlanRecord {
  readonly terms: readonly string[];
  readonly sourceTypes: readonly ("subscription" | "release" | "paper" | "page")[];
  readonly origins: readonly string[];
  readonly sourceIds: readonly string[];
  readonly targets: readonly ResearchSourceTarget[];
  readonly readWindow: ResearchWindow | null;
  readonly applicableWindow: ResearchWindow | null;
  readonly domain: string | null;
}

/** The subset of W07 `SourceCheckPlan` the research layer produces. */
export interface ResearchSourceCheckPlan {
  readonly questionId: string;
  readonly roundId: string;
  readonly subject: string;
  readonly grantRevision: string;
  readonly claimIds?: readonly string[];
  readonly query?: {
    readonly terms: readonly string[];
    readonly sourceTypes?: readonly string[];
    readonly origins?: readonly string[];
    readonly applicableWindow?: ResearchWindow | null;
  };
  readonly targets?: readonly {
    readonly canonicalUrl: string;
    readonly sourceType?: string;
    readonly sourceId?: string | null;
    readonly known?: ResearchSourceRecord | null;
    readonly requiredQuotes?: readonly string[];
  }[];
  readonly known?: Readonly<Record<string, ResearchSourceRecord>>;
  readonly requiredQuotes?: Readonly<Record<string, readonly string[]>>;
  readonly excludedHypotheses?: readonly string[];
  readonly cursor?: string | null;
  readonly maxReads?: number;
  /** Host-only routing hint; W07 ignores unknown plan fields. */
  readonly invocationId?: string;
}

export interface ResearchSourceItem {
  readonly state: "found" | "unchanged" | "no_match" | "incomplete" | "source_error" | "revoked";
  readonly canonicalUrl: string | null;
  readonly sourceId: string | null;
  readonly originFamily: string | null;
  readonly sourceType: string | null;
  readonly record: ResearchSourceRecord | null;
  readonly reason: string | null;
  readonly cursor: string | null;
  readonly verifiedVersion: string | null;
  readonly previousVersion: string | null;
  readonly comparison: string;
  readonly usable: boolean;
  readonly invalidatesDraft: boolean;
}

export interface ResearchSourceGap {
  readonly scope: "plan" | "search" | "article" | "candidate";
  readonly target: string | null;
  readonly state: string;
  readonly reason: string | null;
}

export interface ResearchSourceCandidate {
  readonly candidate: { readonly canonicalUrl: string; readonly sourceId?: string };
  readonly verified: boolean;
  readonly read: boolean;
  readonly reason: string | null;
}

/** The subset of W07 `SourceGroupResult` the research layer consumes. */
export interface ResearchSourceGroup {
  readonly questionId: string;
  readonly roundId: string;
  readonly subject: string;
  readonly grantRevision: string;
  readonly claimIds: readonly string[];
  readonly sourcePlan: readonly string[];
  readonly items: readonly ResearchSourceItem[];
  readonly candidates: readonly ResearchSourceCandidate[];
  readonly refusals: readonly { readonly stage: string; readonly target: string | null; readonly reason: string }[];
  readonly search: { readonly state: string; readonly reason: string | null; readonly cursor: string | null; readonly truncated: boolean } | null;
  readonly cursor: string | null;
  readonly gap: readonly ResearchSourceGap[];
  readonly excludedHypotheses: readonly string[];
  readonly nextReason: string | null;
  readonly nextDue: number | null;
  readonly budgetRefs: readonly string[];
  readonly complete: boolean;
}

/**
 * One bounded source step. The host builds a W07 `SourceRuntime` from the
 * context (per-question policy, grant hook, `budgetSourceMeter`) and runs it.
 */
export interface ResearchSourcePort {
  check(plan: ResearchSourceCheckPlan, signal: AbortSignal): Promise<ResearchSourceGroup>;
}

export interface ResearchSourceContext {
  readonly questionId: string;
  readonly subject: string;
  readonly subjectKind: ResearchSubjectKind;
  readonly subjectRef: string;
  readonly label: string;
  readonly grantTarget: string;
  readonly grantRevision: string;
  readonly domain: string | null;
  readonly plan: ResearchSourcePlanRecord;
  /** Unique per bounded step; use as the W04/W07 job id. */
  readonly invocationId: string;
}

export type ResearchSourceProvider = (context: ResearchSourceContext) => ResearchSourcePort;

export interface ResearchPlanAdvice {
  readonly questionRef: string;
  readonly action: "read" | "search" | "pause" | "stop";
  readonly gapRef: string | null;
  readonly targetRef: string | null;
  readonly expectedGain: string;
  readonly exitCondition: string;
  readonly usedRoots: readonly string[];
}

export interface ResearchModelRequest {
  readonly kind: "evidence_review" | "strategy_review";
  readonly questionId: string;
  readonly roundId: string | null;
  readonly trigger: ResearchTrigger | null;
  readonly claims: readonly { readonly claimRef: string; readonly text: string }[];
  readonly evidence: readonly {
    readonly claimRef: string;
    readonly sourceId: string;
    readonly canonicalUrl: string;
    readonly version: string;
    readonly quote: string;
    readonly originFamily: string | null;
    readonly role: string;
  }[];
  readonly gaps: readonly string[];
  readonly excludedHypotheses: readonly string[];
  readonly stallCount: number;
  readonly remaining: { readonly externalRead: number | null; readonly researchModel: number | null };
}

export interface ResearchModelAdvice {
  readonly verdicts?: readonly { readonly claimRef: string; readonly verdict: ResearchClaimVerdict }[];
  readonly decision?: ResearchDecision;
  readonly reason?: string;
  readonly finding?: string;
  readonly remainingGap?: string;
}

/** A model call is advice only. The research layer reserves `research_model`
 *  before calling and never lets an answer authorize an action. */
export interface ResearchModelPort {
  advise(request: ResearchModelRequest, signal: AbortSignal): Promise<ResearchModelAdvice | null>;
}

export interface ResearchComputeAdvice {
  readonly status: "ok" | "invalid" | "unavailable" | "timed_out" | "stale";
  readonly payload?: unknown;
  readonly usedRoots?: readonly string[];
  readonly reason?: string;
}

/** W05 compute advice (`research.plan` / `evidence.review`). The host adapts
 *  `ComputeClient` or `fallbackCompute`; no model extraction happens in Python. */
export interface ResearchComputePort {
  available(operation: "research.plan" | "evidence.review" | "experience.reduce"): boolean;
  submit(input: {
    readonly operation: "research.plan" | "evidence.review" | "experience.reduce";
    readonly jobId: string;
    readonly generation: number;
    readonly expectedVersions: Readonly<Record<string, string | number>>;
    readonly deadline: number;
    readonly payload: unknown;
    readonly signal?: AbortSignal;
  }): Promise<ResearchComputeAdvice>;
}

export interface ResearchRules {
  /** Next wake after a completed/no-progress round. */
  readonly reviewIntervalMs: number;
  /** Next wake after a missing/revoked authorization. */
  readonly grantRetryMs: number;
  /** Next wake after an incomplete step or a wait. */
  readonly incompleteRetryMs: number;
  /** Next wake after a strategy decision to wait. */
  readonly strategyWaitMs: number;
  /** Same public query may be refreshed after this interval. */
  readonly searchRefreshMs: number;
  readonly maxQuestionsPerWake: number;
  /** One bounded source step reads at most this many articles. */
  readonly maxReadsPerRound: number;
  /** Independent origin families needed before a claim is `support`. */
  readonly supportThreshold: number;
  /** Research evidence retention (suggested 30 days after the result). */
  readonly evidenceRetentionMs: number;
  /** Compute advice deadline. */
  readonly computeTimeoutMs: number;
}

export const DEFAULT_RESEARCH_RULES: Readonly<ResearchRules> = Object.freeze({
  reviewIntervalMs: 3_600_000,
  grantRetryMs: 3_600_000,
  incompleteRetryMs: 30 * 60_000,
  strategyWaitMs: 86_400_000,
  searchRefreshMs: 86_400_000,
  maxQuestionsPerWake: 8,
  maxReadsPerRound: 1,
  supportThreshold: 2,
  evidenceRetentionMs: 30 * 86_400_000,
  computeTimeoutMs: 2_000,
});

export interface ResearchClaimInput {
  readonly claimRef: string;
  readonly text: string;
}

export interface ResearchRegisterInput {
  readonly questionId?: string;
  readonly subjectKind: ResearchSubjectKind;
  readonly subjectRef: string;
  readonly label?: string;
  readonly grantTarget?: string;
  readonly hypothesis: string;
  readonly importance?: number;
  readonly claims: readonly ResearchClaimInput[];
  readonly sourcePlan: ResearchSourcePlanInput;
  readonly excludedHypotheses?: readonly string[];
  readonly nextDue?: number;
  /** A claim with a locatable source claim quote may be supported by one
   *  independent family. Default false (two independent families). */
  readonly singleSourceOk?: boolean;
  /** C08@2.0 evolution: root/parent/gap/revision and plan version metadata. */
  readonly rootQuestionId?: string;
  readonly parentId?: string;
  readonly gapRef?: string;
  readonly changeReason?: string;
  readonly revision?: number;
  readonly planRevision?: string;
  /** W03 delegation provenance (verified references only, never raw text). */
  readonly registrationId?: string;
  readonly delegationDecisionId?: string;
  readonly delegatedGrantVersion?: number;
}

export interface ResearchQuestionRecord {
  readonly questionId: string;
  readonly subjectId: string;
  readonly subjectKind: ResearchSubjectKind;
  readonly subjectRef: string;
  readonly label: string;
  readonly grantTarget: string;
  readonly domain: string | null;
  readonly hypothesis: string;
  readonly importance: number;
  readonly status: ResearchQuestionStatus;
  readonly claims: readonly ResearchClaimInput[];
  readonly singleSourceOk: boolean;
  readonly roundCounter: number;
  readonly openRoundId: string | null;
  readonly cursor: string | null;
  readonly cursorRoundId: string | null;
  readonly excludedHypotheses: readonly string[];
  readonly gapCount: number;
  readonly gapSummary: string;
  readonly lastProgressAt: number | null;
  readonly lastReason: string | null;
  readonly nextReason: string | null;
  readonly nextTrigger: string | null;
  readonly nextDue: number;
  readonly stallCount: number;
  readonly substantiveRounds: number;
  readonly opportunities: number;
  readonly lastOpportunityAt: number | null;
  readonly searchAttempts: number;
  readonly lastSearchAt: number | null;
  readonly priorityValue: number;
  readonly priorityReason: string | null;
  readonly savedPriority: number | null;
  readonly savedReason: string | null;
  readonly priorityPosition: number | null;
  readonly closedAt: number | null;
  readonly reopenReason: string | null;
  readonly grantRevision: string;
  readonly grantState: string;
  readonly version: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly sourcePlan: ResearchSourcePlanRecord;
  /** C08@2.0 question lineage and plan/grant snapshot. */
  readonly rootQuestionId: string;
  readonly parentId: string | null;
  readonly gapRef: string | null;
  readonly changeReason: string | null;
  readonly revision: number;
  readonly mergedInto: string | null;
  readonly registrationId: string | null;
  readonly delegationDecisionId: string | null;
  readonly planRevision: string;
  readonly planDigest: string;
  readonly delegatedGrantVersion: number | null;
}

export interface ResearchAuthorization {
  readonly allowed: boolean;
  readonly reason: string | null;
  readonly kind: "grant" | "subject" | "window" | "plan" | null;
  readonly target: string;
  readonly grantRevision: string;
  readonly expiresAt: number | null;
}

export interface ResearchGrantSnapshot {
  readonly questionId: string;
  readonly target: string;
  readonly grantRevision: string;
  readonly state: "valid" | "denied" | "unchecked" | "revoked" | "expired";
  readonly reason: string | null;
  readonly expiresAt: number | null;
  readonly checkedAt: number;
  readonly version: number;
}

export interface ResearchRoundRecord {
  readonly roundId: string;
  readonly questionId: string;
  readonly roundNumber: number;
  readonly status: ResearchRoundStatus;
  readonly outcome: ResearchRoundOutcome;
  readonly subject: string;
  readonly grantRevision: string;
  readonly claimIds: readonly string[];
  readonly sourcePlan: readonly string[];
  readonly cursorBefore: string | null;
  readonly cursorAfter: string | null;
  readonly excludedHypotheses: readonly string[];
  readonly gap: readonly string[];
  readonly nextReason: string | null;
  readonly nextDue: number | null;
  readonly budgetRefs: readonly string[];
  readonly progress: boolean;
  readonly substantiveProgress: boolean;
  readonly items: readonly {
    readonly state: string;
    readonly canonicalUrl: string | null;
    readonly sourceId: string | null;
    readonly originFamily: string | null;
    readonly version: string | null;
    readonly reason: string | null;
  }[];
  readonly candidates: readonly {
    readonly canonicalUrl: string;
    readonly sourceId: string | null;
    readonly verified: boolean;
    readonly read: boolean;
    readonly reason: string | null;
  }[];
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly version: number;
}

export interface ResearchGapRecord {
  readonly gapId: string;
  readonly questionId: string;
  readonly roundId: string | null;
  readonly claimRef: string | null;
  readonly scope: string;
  readonly target: string | null;
  readonly kind: string;
  readonly state: "open" | "closed";
  readonly reason: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closedAt: number | null;
  readonly version: number;
}

export interface ResearchClaimRecord {
  readonly claimRef: string;
  readonly text: string;
  readonly status: ResearchClaimStatus;
  readonly verdict: ResearchClaimVerdict | null;
  readonly independentFamilies: readonly string[];
  readonly evidenceGroupIds: readonly string[];
  readonly derivedId: string | null;
  readonly derivedRevision: number | null;
  readonly updatedAt: number;
}

export interface ResearchEvidenceLink {
  readonly questionId: string;
  readonly claimRef: string;
  readonly sourceId: string | null;
  readonly canonicalUrl: string;
  readonly originFamily: string | null;
  readonly lineage: string;
  readonly role: string;
  readonly roleApplicable: boolean;
  readonly independent: boolean;
  readonly version: string;
  readonly quote: string | null;
  readonly verdict: ResearchClaimVerdict;
  readonly evidenceId: string | null;
  readonly evidenceRevision: number | null;
  readonly state: "current" | "invalid";
  readonly updatedAt: number;
}

export interface ResearchFinding {
  readonly findingId: string;
  readonly questionId: string;
  readonly roundId: string | null;
  readonly summary: string;
  readonly claimStatuses: readonly { readonly claimRef: string; readonly status: ResearchClaimStatus }[];
  readonly version: number;
  readonly state: "current" | "invalid";
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ResearchStrategyReviewRecord {
  readonly reviewId: string;
  readonly questionId: string;
  readonly roundId: string | null;
  readonly trigger: ResearchTrigger;
  readonly stallCount: number;
  readonly decision: ResearchDecision;
  readonly reason: string;
  readonly finding: string | null;
  readonly remainingGap: string | null;
  readonly nextReason: string | null;
  readonly nextDue: number | null;
  readonly createdAt: number;
  readonly version: number;
}

export interface ResearchSourceReputation {
  readonly sourceId: string;
  readonly originFamily: string | null;
  /** `null` until at least one verified, evidence-like later result exists. */
  readonly score: number | null;
  readonly events: number;
  readonly positive: number;
  readonly negative: number;
  readonly updatedAt: number;
  readonly version: number;
}

export interface ResearchCursor {
  readonly questionId: string;
  readonly roundId: string | null;
  readonly cursor: string | null;
  readonly savedAt: number;
  readonly version: number;
}

export interface ResearchSubjectView {
  readonly subjectId: string;
  readonly kind: ResearchSubjectKind;
  readonly ref: string;
  readonly label: string;
  readonly version: number;
}

export interface ResearchStepResult {
  readonly questionId: string;
  readonly roundId: string | null;
  readonly action: "source" | "strategy" | "paused" | "finish" | "wait" | "budget" | "denied";
  readonly outcome: ResearchRoundOutcome | null;
  readonly reason: string | null;
  readonly externalBudgetRefs: readonly string[];
  readonly modelCalls: number;
  readonly progress: boolean;
}

export interface ResearchCycleResult {
  readonly wake: "processed" | "idle" | "cancelled";
  readonly steps: readonly ResearchStepResult[];
  readonly reasons: readonly string[];
  /** Registration handoffs consumed by this wake (when a plan hook is wired). */
  readonly registrations?: readonly ResearchRegistrationConsumption[];
}

export interface ResearchBookOptions {
  readonly now?: () => number;
  readonly controls?: import("../controls/index.ts").ControlBook;
  readonly interests?: import("../interests/index.ts").InterestBook;
  readonly sources: ResearchSourceProvider;
  readonly model?: ResearchModelPort;
  readonly compute?: ResearchComputePort;
  readonly budget?: BudgetConfig;
  readonly rules?: Partial<ResearchRules>;
  /** Optional W09 reflection port. It receives each round's outcome as a
   *  trajectory and may propose a strategy decision during review. Advice
   *  only: every next read still re-checks the current grant and budget. */
  readonly reflection?: ResearchReflectionPort;
  /** Host-built, verified public research plan for a W03 registration todo.
   *  When set, `cycle()` consumes due registrations after startup recovery
   *  and before normal scheduling. */
  readonly registrationPlan?: (registration: RegistrationRecord, decision: DelegationDecisionRecord | null) => ResearchRegistrationPlan | null;
  readonly registrationHolder?: string;
}

/** A host-built public research plan for one W03 delegation registration.
 *  It must be derived from the public research catalog, never from private
 *  owner text. The research layer still checks public terms and scope. */
export interface ResearchRegistrationPlan {
  readonly hypothesis: string;
  readonly label?: string;
  readonly importance?: number;
  readonly claims: readonly ResearchClaimInput[];
  readonly sourcePlan: ResearchSourcePlanInput;
  readonly excludedHypotheses?: readonly string[];
  readonly singleSourceOk?: boolean;
  readonly nextDue?: number;
  readonly planRevision?: string;
}

export interface ResearchRegistrationProcessOptions {
  readonly holder?: string;
  readonly registrationId?: string;
  readonly target?: string;
  readonly now?: number;
  readonly claimTtlMs?: number;
  /** Required hook: maps a claimed W03 registration to a public plan. */
  readonly plan: (registration: RegistrationRecord, decision: DelegationDecisionRecord | null) => ResearchRegistrationPlan | null;
}

export interface ResearchRegistrationConsumption {
  readonly registrationId: string;
  readonly targetId: string;
  readonly questionId: string | null;
  readonly outcome: "registered" | "duplicate" | "blocked" | "failed" | "denied" | "not_found" | "invalid";
  readonly reason: string | null;
  readonly registration: RegistrationRecord | null;
}

export interface ResearchEvolutionRecord {
  readonly id: number;
  readonly rootQuestionId: string;
  readonly questionId: string;
  readonly action: string;
  readonly parentId: string | null;
  readonly gapRef: string | null;
  readonly relatedIds: readonly string[];
  readonly changeReason: string | null;
  readonly revision: number;
  readonly actor: string | null;
  readonly createdAt: number;
}

export interface ResearchEvolutionResult {
  readonly outcome: "applied" | "duplicate" | "denied" | "invalid";
  readonly reason: string | null;
  readonly questionIds: readonly string[];
  readonly questions?: readonly ResearchQuestionRecord[];
}

export interface ResearchSplitChildInput {
  readonly questionId?: string;
  readonly gapRef: string;
  readonly hypothesis: string;
  readonly label?: string;
  readonly importance?: number;
  readonly claims?: readonly ResearchClaimInput[];
  readonly sourcePlan: ResearchSourcePlanInput;
  readonly excludedHypotheses?: readonly string[];
  readonly singleSourceOk?: boolean;
  readonly changeReason?: string;
  readonly nextDue?: number;
}

export interface ResearchSplitInput {
  readonly reason: string;
  readonly revision?: number;
  readonly children: readonly ResearchSplitChildInput[];
  readonly now?: number;
}

export interface ResearchMergeInput {
  readonly questionIds: readonly string[];
  readonly reason: string;
  readonly now?: number;
}

export interface ResearchReviseInput {
  readonly reason: string;
  readonly hypothesis?: string;
  readonly importance?: number;
  readonly claims?: readonly ResearchClaimInput[];
  readonly sourcePlan?: ResearchSourcePlanInput;
  readonly excludedHypotheses?: readonly string[];
  readonly now?: number;
}

export interface ResearchResumeOptions {
  readonly now?: number;
}

/** W09 reflection receives each bounded round's outcome (advice-only port). */
export interface ResearchRoundReflectionInput {
  readonly questionId: string;
  readonly subjectRef: string;
  readonly roundId: string | null;
  readonly outcome: ResearchRoundOutcome | null;
  readonly reason: string | null;
  readonly trigger: ResearchTrigger | null;
  readonly progress: boolean;
  readonly counterEvidence?: boolean;
  readonly stallCount?: number;
  readonly grantRevision?: string | null;
  readonly occurredAt?: number;
}

/** Strategy advice from W09, consumed only when feasible and authorized. */
export interface ResearchReflectionSuggestion {
  readonly decision: ResearchDecision;
  readonly reason?: string | null;
  readonly nextQuestion?: string | null;
}

export interface ResearchReflectionPort {
  readonly afterRound?: (input: ResearchRoundReflectionInput) => void;
  readonly suggestion?: (questionId: string) => ResearchReflectionSuggestion | null;
}
