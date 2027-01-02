// Layer-10 W09: reflection, attribution and retirement (C09).
export { ReflectionBook } from "./book.ts";
export type { ReflectionAttributionRow } from "./book.ts";
export { ReflectionRecomputeDriver, isReflectionRecomputeTask, runReflectionRecompute } from "./recompute.ts";
export type {
  ReflectionRecomputeAction, ReflectionRecomputeOptions, ReflectionRecomputeOutcome, ReflectionRecomputeReport,
} from "./recompute.ts";
export { ResearchReflectionAdapter } from "./adapter.ts";
export type { ResearchReflectionAdapterOptions } from "./adapter.ts";
export * from "./types.ts";
export {
  REFLECTION_RULE_VERSION, REFLECTION_SCHEMA_VERSION, ensureReflectionSchema, hasReflectionSchema,
  reflectionTableNames,
} from "./schema.ts";
export {
  canonicalJson, conditionsEqual, deriveGapShapes, isImmediateTrigger, isInfluence, isStrategyKind,
  LOW_RISK_TRIAL_INFLUENCES, mapStrategyKindToResearchDecision, mapStrategyToComputeStage, mapTrialOutcome,
  sanitizeInfluence, sameConditions, sha, SOURCE_ORDERING_GOAL, SOURCE_ORDERING_INFLUENCES,
  SOURCE_ORDERING_ORIGIN, stageAfterRebuild, stageForIndependentCount, triggerPriority,
} from "./support.ts";
