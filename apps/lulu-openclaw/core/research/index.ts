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
export {
  buildPublicResearchCatalog, canonicalPublicOrigin, canonicalPublicUrl, createCatalogRegistrationPlan,
  resolveCatalogRegistrationPlan,
} from "./scopes.ts";
export type {
  BuildPublicResearchCatalogInput, CatalogPlanResolution, PublicResearchCatalog, PublicResearchDimension,
  PublicResearchSourceConfig, PublicResearchSourceType, PublicResearchTarget, PublicResearchTargetConfig,
} from "./scopes.ts";
