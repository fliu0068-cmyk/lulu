// Layer-10 W09 reflection, attribution and retirement (C09).
//
// Reflection turns actual action trajectories, tool dependencies and verified
// later results into bounded experience. Everything here is advice or a
// proposal: reflection never sends, reminds, schedules, grants, binds or
// starts research rounds. Existing permissions are re-checked by the actor
// that consumes a suggestion.

import type { BudgetConfig } from "../budget/index.ts";

export type ReflectionStage = "proposed" | "trial" | "stable" | "suspended" | "retired";

export type ExperienceStatus = "active" | "suspended" | "retired";

export type ExperienceInfluence =
  | "tone" | "detail" | "order" | "verification_effort" | "tool_preference" | "candidate_ranking";

export const EXPERIENCE_INFLUENCES: readonly ExperienceInfluence[] = Object.freeze([
  "tone", "detail", "order", "verification_effort", "tool_preference", "candidate_ranking",
]);

export type ExperienceReadMode = "enabled" | "disabled";

export type TrialOutcome = "improved" | "same" | "worse" | "unknown";

export type ReflectionTrigger =
  | "owner_request" | "correction" | "counter_evidence" | "repeated_failure" | "no_progress"
  | "success" | "minor" | "periodic" | "manual";

export type StrategyKind =
  | "change_source" | "change_tool" | "change_hypothesis" | "wait" | "finish" | "pause"
  | "next_question" | "adjust_query";

export const STRATEGY_KINDS: readonly StrategyKind[] = Object.freeze([
  "change_source", "change_tool", "change_hypothesis", "wait", "finish", "pause", "next_question", "adjust_query",
]);

export type Conditions = Readonly<Record<string, string | number | boolean>>;

export type ActionStepStatus = "complete" | "failed" | "no_change" | "counter_evidence" | "summary";

export interface ExperienceResult {
  readonly outcome: TrialOutcome;
  readonly verified: boolean;
  readonly metric?: string;
  readonly detail?: string;
  readonly evidenceId?: string;
}

export interface ExperienceApplicability {
  readonly goal?: string;
  readonly domain?: string;
  readonly conditions?: Conditions;
  readonly toolVersion?: string;
  readonly influence?: readonly ExperienceInfluence[];
}

export interface ReflectionActionStep {
  readonly actionId: string;
  readonly tool: string;
  readonly toolVersion?: string;
  readonly role?: string;
  readonly gapId?: string | null;
  readonly dependsOn?: readonly string[];
  readonly status: ActionStepStatus;
  readonly changed?: boolean;
  readonly derivedFrom?: string;
  readonly evidenceRoot?: string;
}

export interface SupportRootRef {
  readonly id: string;
  readonly revision?: number;
  readonly independent?: boolean;
  readonly derivedFrom?: string | null;
  readonly toolVersion?: string;
  readonly conditions?: Conditions;
}

export type SupportRoot = string | SupportRootRef;

export interface OwnerInstructionInput {
  readonly instructionId: string;
  readonly action: string;
  readonly text?: string;
  readonly scope?: Readonly<Record<string, string | number | boolean>>;
}

export interface ExperienceInput {
  readonly experienceId: string;
  readonly goal: string;
  readonly conditions: Conditions;
  readonly baselineAction: string;
  readonly chosenAction: string;
  readonly actualAction: string;
  readonly result: ExperienceResult;
  readonly applicability?: ExperienceApplicability;
  readonly influence?: readonly ExperienceInfluence[];
  readonly stage?: "proposed" | "trial" | "stable";
  readonly toolVersion?: string;
  readonly expiry?: number;
  readonly supportGroups?: readonly (readonly SupportRoot[])[];
  readonly ownerInstruction?: OwnerInstructionInput;
  readonly occurredAt?: number;
  /** Experience whose promotion must be backed by independent control
   *  validation (e.g. the first low-risk source-order experience). Legacy
   *  declarations default to false so existing records keep their meaning. */
  readonly requiresControl?: boolean;
  /** Free-form provenance tag (e.g. "research_source_order"). */
  readonly origin?: string;
}

export interface ExperienceRecordResult {
  readonly outcome: "applied" | "duplicate" | "held" | "invalid" | "stale";
  readonly reason: string | null;
  readonly revision: number;
  readonly experience: ReflectionExperienceView | null;
}

export interface ExperienceSupportMember {
  readonly id: string;
  readonly revision: number;
}

export interface ReflectionExperienceView {
  readonly experienceId: string;
  readonly revision: number;
  readonly goal: string;
  readonly conditions: Conditions;
  readonly baselineAction: string;
  readonly chosenAction: string;
  readonly actualAction: string;
  readonly result: ExperienceResult;
  readonly supportGroups: readonly (readonly ExperienceSupportMember[])[];
  readonly applicability: ExperienceApplicability;
  readonly influence: readonly ExperienceInfluence[];
  readonly toolVersion: string | null;
  readonly stage: ReflectionStage;
  readonly status: ExperienceStatus;
  readonly statusReason: string | null;
  readonly expiresAt: number | null;
  readonly ownerInstruction: OwnerInstructionInput | null;
  readonly requiresControl: boolean;
  readonly origin: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TrialInput {
  readonly experienceId: string;
  readonly taskId: string;
  readonly goal?: string;
  readonly conditions?: Conditions;
  readonly baselineAction?: string | null;
  readonly chosenAction?: string;
  readonly actualAction: string;
  readonly result: ExperienceResult;
  readonly toolVersion?: string;
  readonly trajectory?: readonly ReflectionActionStep[];
  readonly supportRoots?: readonly SupportRoot[];
  readonly strongCounterEvidence?: boolean;
  readonly occurredAt?: number;
  /** Experience revision that produced the suggestion being tried. A trial
   *  against a stale suggestion version is not charged to the experience. */
  readonly suggestionRevision?: number;
  /** Independent control validation recorded before this trial. Required
   *  when the experience was declared with `requiresControl`. */
  readonly controlId?: string;
  /** Logical task identity used to avoid counting retries, renamed tasks or
   *  sub-tasks as independent samples. Defaults to the trial task id. */
  readonly sampleKey?: string;
}

export interface ReflectionTrialRecord {
  readonly trialId: string;
  readonly experienceId: string;
  readonly taskId: string;
  readonly baselineAction: string | null;
  readonly chosenAction: string;
  readonly actualAction: string;
  readonly outcome: TrialOutcome;
  readonly verified: boolean;
  readonly comparable: boolean;
  readonly baselinePresent: boolean;
  readonly actionChanged: boolean;
  readonly trajectoryProgress: boolean;
  readonly qualifies: boolean;
  readonly reason: string;
  readonly independentSample: boolean;
  readonly supportEvidenceId: string | null;
  readonly supportEvidenceRevision: number | null;
  readonly suggestionRevision: number;
  readonly executedSuggestion: boolean;
  readonly controlId: string | null;
  readonly controlValidated: boolean;
  readonly sampleKey: string;
  readonly occurredAt: number;
  readonly createdAt: number;
}

/** Independent control run for one suggestion/trial pair. The control arm
 *  executes the baseline action on a different task; the treatment arm
 *  executes the suggested action. Both results must be verified, and the
 *  control must be backed by its own current W01 evidence root. */
export interface ControlValidationInput {
  readonly controlId?: string;
  readonly experienceId: string;
  readonly taskId: string;
  readonly controlTaskId: string;
  readonly suggestionRevision: number;
  readonly baselineAction: string;
  readonly suggestionAction: string;
  readonly actualAction: string;
  readonly controlAction: string;
  readonly treatmentResult: ExperienceResult;
  readonly controlResult: ExperienceResult;
  readonly evidenceRoot: SupportRoot;
  readonly verifier: string;
  readonly independence?: "separate_task" | "historical_comparable";
  readonly occurredAt?: number;
}

export interface ControlValidationRecord {
  readonly controlId: string;
  readonly experienceId: string;
  readonly taskId: string;
  readonly controlTaskId: string;
  readonly suggestionRevision: number;
  readonly baselineAction: string;
  readonly suggestionAction: string;
  readonly actualAction: string;
  readonly controlAction: string;
  readonly treatmentResult: ExperienceResult;
  readonly controlResult: ExperienceResult;
  readonly evidenceId: string;
  readonly evidenceRevision: number;
  readonly verifier: string;
  readonly independence: "separate_task" | "historical_comparable";
  readonly occurredAt: number;
  readonly createdAt: number;
}

export interface ControlValidationResult {
  readonly outcome: "applied" | "duplicate" | "invalid" | "held" | "stale";
  readonly reason: string | null;
  readonly control: ControlValidationRecord | null;
}

export interface TrialRecordResult {
  readonly outcome: "applied" | "duplicate" | "held" | "invalid" | "stale";
  readonly reason: string | null;
  readonly revision: number;
  readonly trial: ReflectionTrialRecord | null;
  readonly experience: ReflectionExperienceView | null;
}

export interface TrajectoryInput {
  readonly taskId: string;
  readonly gapId?: string;
  readonly experienceId?: string;
  readonly steps: readonly ReflectionActionStep[];
  readonly conditions?: Conditions;
  readonly toolVersion?: string;
  readonly occurredAt?: number;
  /** Logical sample identity across retries/renames/sub-tasks. When the same
   *  key already produced a counted sample, the new round stays attributed
   *  for audit but adds no independent sample. */
  readonly sampleKey?: string;
  /** An incomplete round may resume under the same round id; a later final notification replaces this provisional attribution. */
  readonly provisional?: boolean;
}

export interface GapAttribution {
  readonly gapId: string;
  readonly resultId: string;
  readonly status: "complete" | "counter_evidence" | "no_change" | "incomplete" | "summary" | "empty";
  readonly progress: boolean;
  readonly independentSample: boolean;
  readonly members: readonly {
    readonly actionId: string;
    readonly tool: string;
    readonly toolVersion: string | null;
    readonly role: string | null;
    readonly status: string;
    readonly changed: boolean;
    readonly derived: boolean;
  }[];
  readonly summaries: number;
}

export interface ToolAttribution {
  readonly taskId: string;
  readonly actionId: string;
  readonly gapId: string;
  readonly resultId: string;
  readonly tool: string;
  readonly toolVersion: string | null;
  readonly role: string | null;
  readonly status: string;
  readonly changed: boolean;
  readonly derivedFrom: string | null;
  readonly credit: "shared" | "none" | "derived";
}

export interface TrajectoryResult {
  readonly outcome: "applied" | "duplicate";
  readonly taskId: string;
  readonly gapResults: readonly GapAttribution[];
  readonly toolAttributions: readonly ToolAttribution[];
  readonly samplesAdded: number;
  readonly progress: boolean;
  readonly summaryOnly: boolean;
  readonly modelCalls: number;
}

export interface NegativeResultInput {
  readonly experienceId: string;
  readonly taskId: string;
  readonly outcome: TrialOutcome;
  readonly verified: boolean;
  readonly strong?: boolean;
  readonly reason?: string;
  readonly occurredAt?: number;
}

export interface ApplyExperienceInput {
  readonly experienceId: string;
  readonly now?: number;
  readonly goal?: string;
  readonly conditions?: Conditions;
  readonly domain?: string;
  readonly toolVersion?: string;
  readonly requestedInfluence?: ExperienceInfluence;
  readonly ownerInstruction?: OwnerInstructionInput;
  readonly mode?: ExperienceReadMode;
}

export interface ApplyExperienceResult {
  readonly applied: boolean;
  readonly reason: string | null;
  readonly influence: readonly ExperienceInfluence[];
  readonly experience: ReflectionExperienceView | null;
  readonly ownerInstruction: OwnerInstructionInput | null;
}

export interface ReadExperienceFilter {
  readonly now?: number;
  readonly goal?: string;
  readonly conditions?: Conditions;
  readonly domain?: string;
  readonly toolVersion?: string;
  readonly mode?: ExperienceReadMode;
}

export interface TrialCandidateFilter {
  readonly now?: number;
  readonly goal?: string;
  readonly conditions?: Conditions;
  readonly domain?: string;
  readonly toolVersion?: string;
  readonly mode?: ExperienceReadMode;
  /** Restrict to these influences. Defaults to the low-risk order/tool set. */
  readonly influences?: readonly ExperienceInfluence[];
}

export interface TrialCandidate {
  readonly experienceId: string;
  readonly revision: number;
  readonly suggestionVersion: number;
  readonly goal: string;
  readonly conditions: Conditions;
  readonly domain: string | null;
  readonly baselineAction: string;
  readonly chosenAction: string;
  readonly influence: readonly ExperienceInfluence[];
  readonly stage: "proposed" | "trial";
  readonly result: ExperienceResult;
}

export interface ApplyTrialInput {
  readonly experienceId: string;
  readonly now?: number;
  readonly goal?: string;
  readonly conditions?: Conditions;
  readonly domain?: string;
  readonly toolVersion?: string;
  readonly requestedInfluence?: ExperienceInfluence;
  readonly mode?: ExperienceReadMode;
}

export interface OwnerInstructionRecord extends OwnerInstructionInput {
  readonly experienceId: string | null;
  readonly scope: Readonly<Record<string, string | number | boolean>>;
  readonly state: "active" | "superseded";
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface StrategyProposal {
  readonly kind: string;
  readonly reason?: string;
  readonly questionId?: string;
  readonly experienceId?: string;
  readonly target?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface StrategyProposalInput {
  readonly target: "research" | "experience" | "question";
  readonly questionId?: string;
  readonly experienceId?: string;
  readonly trigger: ReflectionTrigger;
  readonly inputVersions?: Readonly<Record<string, string | number>>;
  readonly proposals?: readonly StrategyProposal[];
  readonly ownerRequested?: boolean;
  readonly now?: number;
}

export interface StrategySuggestionRecord {
  readonly suggestionId: string;
  readonly target: string;
  readonly questionId: string | null;
  readonly experienceId: string | null;
  readonly experienceRevision: number | null;
  readonly trigger: ReflectionTrigger;
  readonly inputVersionsDigest: string;
  readonly kind: StrategyKind;
  readonly reason: string | null;
  readonly payload: Readonly<Record<string, unknown>> | null;
  readonly priority: number;
  readonly ownerRequested: boolean;
  readonly status: "proposed";
  readonly reviewId: string;
  readonly createdAt: number;
}

export interface RejectedProposal {
  readonly kind: string;
  readonly reason: string;
}

export interface StrategyReviewResult {
  readonly reviewed: boolean;
  readonly due: boolean;
  readonly reason: string;
  readonly reviewId: string;
  readonly accepted: readonly StrategySuggestionRecord[];
  readonly rejected: readonly RejectedProposal[];
}

export interface ReviewCheckInput {
  readonly target: "research" | "experience" | "question";
  readonly targetId?: string;
  readonly trigger: ReflectionTrigger;
  readonly inputVersions?: Readonly<Record<string, string | number>>;
  readonly ownerRequested?: boolean;
  readonly now?: number;
}

export interface ReviewCheckResult {
  readonly due: boolean;
  readonly reason: string;
  readonly priority: number;
}

export interface ReflectionRules {
  /** Two independent applicable tasks with a changed actual action and a
   *  verified improvement are the default stable threshold. */
  readonly stableThreshold: number;
  /** Baseline observation window for trial statistics (suggested 30 days). */
  readonly trialWindowMs: number;
  /** Compute advice deadline. */
  readonly computeTimeoutMs: number;
  /** Priority values used only for ordering suggestions, never permission. */
  readonly ownerPriority: number;
  readonly correctionPriority: number;
  readonly counterEvidencePriority: number;
  readonly repeatedFailurePriority: number;
  readonly periodicPriority: number;
}

export const DEFAULT_REFLECTION_RULES: Readonly<ReflectionRules> = Object.freeze({
  stableThreshold: 2,
  trialWindowMs: 30 * 86_400_000,
  computeTimeoutMs: 2_000,
  ownerPriority: 100,
  correctionPriority: 90,
  counterEvidencePriority: 80,
  repeatedFailurePriority: 70,
  periodicPriority: 10,
});

export interface ReflectionComputeAdvice {
  readonly status: "ok" | "invalid" | "unavailable" | "timed_out" | "stale";
  readonly payload?: unknown;
  readonly usedRoots?: readonly string[];
  readonly reason?: string;
}

/** W05 compute advice (`experience.reduce` / `evidence.review`). No model call
 *  is made by Python; the result is never authoritative. */
export interface ReflectionComputePort {
  available(operation: "experience.reduce" | "evidence.review"): boolean;
  submit(input: {
    readonly operation: "experience.reduce" | "evidence.review";
    readonly jobId: string;
    readonly generation: number;
    readonly expectedVersions: Readonly<Record<string, string | number>>;
    readonly deadline: number;
    readonly payload: unknown;
    readonly signal?: AbortSignal;
  }): Promise<ReflectionComputeAdvice>;
}

export interface ReflectionModelRequest {
  readonly target: "research" | "experience" | "question";
  readonly questionId: string | null;
  readonly experienceId: string | null;
  readonly trigger: ReflectionTrigger;
  readonly goal: string | null;
  readonly stage: ReflectionStage | "research_round";
  readonly inputVersions: Readonly<Record<string, string | number>>;
}

/** A model call is advice only. Reflection reserves `research_model` before
 *  calling and filters every returned proposal before it is logged. */
export interface ReflectionModelPort {
  advise(request: ReflectionModelRequest, signal: AbortSignal): Promise<{ readonly proposals?: readonly StrategyProposal[] } | null>;
}

export interface ReflectionBookOptions {
  readonly now?: () => number;
  readonly compute?: ReflectionComputePort;
  readonly model?: ReflectionModelPort;
  readonly budget?: BudgetConfig;
  readonly rules?: Partial<ReflectionRules>;
  /** W10 can disable experience globally. Default is enabled (empty when no
   *  valid experience exists). */
  readonly experienceMode?: ExperienceReadMode;
}

export interface ReconciliationResult {
  readonly at: number;
  readonly rebuilt: number;
  readonly suspended: number;
  readonly retired: number;
  readonly unchanged: number;
  readonly revision: number;
}

export type ExperienceReconciliationAction = "rebuilt" | "suspended" | "retired" | "unchanged";

/** Result of reconciling one experience (the same deterministic rules as
 *  `reconcile`, so repeated calls are idempotent). `revision` is the
 *  reflection_meta revision after the call. */
export interface ExperienceReconciliation {
  readonly at: number;
  readonly experienceId: string;
  readonly action: ExperienceReconciliationAction;
  readonly revision: number;
}

export interface ReflectionComputeInput {
  readonly as_of: number;
  readonly experience_ref: string;
  readonly version: number;
  readonly current_stage: "tentative" | "trial" | "stable" | "narrowed" | "degraded" | "expired";
  readonly scope_ref: string;
  readonly comparisons: readonly {
    readonly task_ref: string;
    readonly comparable: boolean;
    readonly baseline_ref: string | null;
    readonly outcome: "better" | "same" | "worse" | "unknown";
  }[];
  readonly revocations: readonly string[];
}

export interface ReflectionComputeOutcome {
  readonly applied: false;
  readonly reason: string;
  readonly advice: ReflectionComputeAdvice | null;
  readonly suggestedStage: string | null;
}

export interface ReflectionStatus {
  readonly ruleVersion: string;
  readonly revision: number;
  readonly experiences: number;
  readonly active: number;
  readonly trials: number;
  readonly qualifyingTrials: number;
  readonly attributionResults: number;
  readonly suggestions: number;
  readonly retired: number;
}
