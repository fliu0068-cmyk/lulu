// Layer-10 W10: qualified candidate competition and timing (C10).
export { OpeningBook, OPENING_EXPERIENCE_DOMAIN, OPENING_EXPERIENCE_GOAL } from "./book.ts";
export type { OpeningsOptions } from "./book.ts";
export { evaluateOpeningExternalSync } from "./external.ts";
export type { OpeningExternalEvaluation, OpeningExternalEvaluationFacts } from "./external.ts";
export * from "./types.ts";
export {
  OPENINGS_RULE_VERSION, OPENINGS_SCHEMA, OPENINGS_SCHEMA_VERSION, OPENING_TABLES,
  OPENING_EXTERNAL_COLUMN_MIGRATIONS,
} from "./schema.ts";
