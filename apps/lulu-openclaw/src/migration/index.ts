// W12: full migration, active-writer cutover, rollback/forward-fix,
// cleanup/forget and backup restore with safety increments.
export { migrate, buildReport, inspectMigration } from "./full.ts";
export type { MigrationRunOptions, CutoverInspection } from "./full.ts";
export { planMigration, inspectSource, planFileOf, pointerFileOf } from "./plan.ts";
export { rollbackMigration, newFactsSince } from "./rollback.ts";
export type { RollbackOptions, RollbackResult, RollbackAction, IncrementSet, NewFacts } from "./rollback.ts";
export { requestForget, requestAppliedForgetCleanup, runCleanup, runExpiryCleanup, cleanupStatus, markCleanupCopy } from "./cleanup.ts";
export type {
  CleanupState, CleanupStatus, CleanupRunStatus, CleanupRunOptions, CleanupRunOutcome, CleanupRetention,
  ForgetOptions, ForgetResult, AppliedForgetCleanupOptions, AppliedForgetCleanupResult,
} from "./cleanup.ts";
export {
  restoreBackup, markBackupCheckpoint, journalRestriction, journalAttempt, journalBudgetUsage,
  journalInvitation, journalGrantTerm,
} from "./restore.ts";
export type { BackupRestoreOptions, RestoreResult, RestoreState } from "./restore.ts";
export { appendIncrement, readIncrements, latestIncrementSeq } from "./journal.ts";
export type { Increment } from "./journal.ts";
export { readPointer, readPlan, defaultPointerFile, defaultPlanFile } from "./pointer.ts";
export {
  MIGRATION_SCHEMA, CLEANUP_COPY_CATEGORIES, CLEANUP_FORGET_STEPS, CLEANUP_EXPIRY_STEPS, CLEANUP_PHASE_ORDER,
} from "./schema.ts";
export type { CleanupCopyCategory, CleanupCopyState } from "./schema.ts";
export type {
  MigrationPlan, MigrationReport, MigrationOptions, MigrationRunResult, MigrationPhase, ActiveWriterPointer,
  MigrationSourceKind, QuarantinedItem, RecordCounts,
} from "./types.ts";
export { OWNER_TABLES, OWNER_ORDER } from "./tables.ts";
export {
  defineGrantTerm, grantTerm, nextReviewDue, inspectGrantTerms, inspectSemantics, inspectStoreSemantics,
  assertTermsRepresentableForRollback, ensureGrantTermSchema, GRANT_TERM_TABLE,
  CONTROL_GRANT_TERM_TABLE,
  DEFAULT_SHORT_TERM_MS, GRANT_TERM_SCHEMA_VERSION, SUPPORTED_LAYER_VERSIONS, SUPPORTED_CONTRACT_VERSIONS,
  SUPPORTED_PUBLICATION_RULES,
} from "./terms.ts";
export { W03_C03_C04_TABLES, W03_C03_C04_SCHEMA, ensureW03C03C04Schema } from "./w03-schema.ts";
export type {
  GrantTerm, GrantTermKind, GrantTermSource, DefineGrantTermInput, DefineGrantTermResult, TermInspection,
  SemanticsInspection,
} from "./terms.ts";
