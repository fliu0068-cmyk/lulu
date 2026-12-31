// W12-owned lazy tables. They live on the same W01 single-writer connection
// as every other layer-10 package. `core/store/**` is never modified.
export const MIGRATION_TABLES = [
  "w12_migration",
  "w12_recovery",
  "w12_cleanup_run",
  "w12_cleanup_step",
  "w12_cleanup_copy",
  "w12_backup",
  "w12_failure_notice",
  "w12_lost_disposition",
] as const;

export const MIGRATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS w12_migration (
  migration_id TEXT PRIMARY KEY,
  source_fingerprint TEXT NOT NULL,
  source_version TEXT NOT NULL,
  target_version TEXT NOT NULL,
  phase TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  report_json TEXT,
  cutover_generation INTEGER,
  cutover_revision INTEGER NOT NULL DEFAULT 0,
  recovery_log_position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS w12_recovery (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  migration_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  log_position INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS w12_cleanup_run (
  run_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('disabled','clearing','partial','complete')),
  requested_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  target TEXT,
  cursor INTEGER NOT NULL DEFAULT 0,
  steps_json TEXT NOT NULL,
  selectors_json TEXT NOT NULL DEFAULT '{}',
  deleted_json TEXT NOT NULL DEFAULT '{}',
  notes_json TEXT NOT NULL DEFAULT '[]',
  reason TEXT
);
CREATE TABLE IF NOT EXISTS w12_cleanup_step (
  run_id TEXT NOT NULL,
  step TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','running','done','blocked')),
  detail TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(run_id, step)
);
CREATE TABLE IF NOT EXISTS w12_cleanup_copy (
  category TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK(state IN ('unverified','cleared','purged','not_managed')),
  note TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS w12_backup (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  journal_baseline INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS w12_failure_notice (
  failure_key TEXT NOT NULL,
  failure_version TEXT NOT NULL,
  reason TEXT NOT NULL,
  next_condition TEXT,
  deadline_risk TEXT NOT NULL,
  urgency TEXT NOT NULL,
  notice_state TEXT NOT NULL,
  notice_endpoint TEXT,
  noticed_at INTEGER,
  retry_attempts INTEGER NOT NULL DEFAULT 0,
  first_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(failure_key, failure_version)
);
CREATE TABLE IF NOT EXISTS w12_lost_disposition (
  disposition_id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  event_revision INTEGER NOT NULL,
  scope_fingerprint TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT,
  result TEXT NOT NULL,
  at INTEGER NOT NULL
);
`;

export const CLEANUP_COPY_CATEGORIES = [
  "main_db", "logs", "index", "summary", "cache", "metrics", "backup", "late_work", "host_chat", "host_notes",
] as const;
export type CleanupCopyCategory = (typeof CLEANUP_COPY_CATEGORIES)[number];
export type CleanupCopyState = "unverified" | "cleared" | "purged" | "not_managed";

export const CLEANUP_FORGET_STEPS = [
  "block_invalid", "w01_tasks", "w06_cleanup", "w08_cleanup", "w09_cleanup", "w10_cleanup", "w11_cleanup", "verify",
] as const;

export const CLEANUP_EXPIRY_STEPS = ["expiry"] as const;

/** Logical 2.1 cleanup order inside the first step / startup expiry path:
 * block invalid content first, then let W09 reconcile/recompute what still
 * needs it, then W12 physical cleanup. */
export const CLEANUP_PHASE_ORDER = ["block_invalid", "w09_reconcile", "w12_cleanup"] as const;

export function hasW12Schema(db: { prepare(sql: string): { get(...args: unknown[]): unknown } }): boolean {
  try {
    return !!db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = 'w12_migration'").get();
  } catch {
    return false;
  }
}
