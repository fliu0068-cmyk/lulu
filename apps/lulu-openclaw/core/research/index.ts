// Layer-10 W08: independent research and fair multi-question scheduling.
export { ResearchBook, revalidateResearchSource } from "./book.ts";
export * from "./types.ts";
export {
  RESEARCH_RULE_VERSION, RESEARCH_SCHEMA_VERSION, ensureResearchSchema, hasResearchSchema, researchTableNames,
} from "./schema.ts";
export {
  canonicalPlanKey, mergeCompatiblePlans, planNarrowingError,
  isIndependentSource, isReputationEligibleLaterResult, matchClaimVerdict, reputationScore, reputationWeight,
  researchDigest, roleApplies, sameSourceQualification,
} from "./support.ts";
