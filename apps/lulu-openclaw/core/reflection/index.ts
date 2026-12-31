// Layer-10 W09: reflection, attribution and retirement (C09).
export { ReflectionBook } from "./book.ts";
export type { ReflectionAttributionRow } from "./book.ts";
export { ResearchReflectionAdapter } from "./adapter.ts";
export type { ResearchReflectionAdapterOptions } from "./adapter.ts";
export * from "./types.ts";
export {
  REFLECTION_RULE_VERSION, REFLECTION_SCHEMA_VERSION, ensureReflectionSchema, hasReflectionSchema,
  reflectionTableNames,
} from "./schema.ts";
export {
  canonicalJson, conditionsEqual, deriveGapShapes, isImmediateTrigger, isInfluence, isStrategyKind,
  mapStrategyKindToResearchDecision, mapStrategyToComputeStage, mapTrialOutcome, sanitizeInfluence,
  sameConditions, sha, stageAfterRebuild, stageForIndependentCount, triggerPriority,
} from "./support.ts";
