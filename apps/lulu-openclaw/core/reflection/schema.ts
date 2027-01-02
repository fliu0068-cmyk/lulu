// W09 reflection tables. They live on the W01 single-writer connection and are
// created lazily inside the caller's transaction. `core/store/**` is not
// modified. Every table carries a `reflection_` prefix and belongs to this
// module alone.

import type { DatabaseSync } from "node:sqlite";

export const REFLECTION_SCHEMA_VERSION = 2;
export const REFLECTION_RULE_VERSION = "c09@1.1";

export const REFLECTION_SCHEMA = `
CREATE TABLE IF NOT EXISTS reflection_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  rule_version TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reflection_experience (
  experience_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  goal TEXT NOT NULL,
  conditions_json TEXT NOT NULL,
  baseline_action TEXT NOT NULL,
  chosen_action TEXT NOT NULL,
  actual_action TEXT NOT NULL,
  result_json TEXT NOT NULL,
  support_groups_json TEXT NOT NULL,
  applicability_json TEXT NOT NULL,
  influence_json TEXT NOT NULL,
  tool_version TEXT,
  stage TEXT NOT NULL,
  status TEXT NOT NULL,
  status_reason TEXT,
  expires_at INTEGER,
  owner_instruction_json TEXT,
  requires_control INTEGER NOT NULL DEFAULT 0,
  origin TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (experience_id, revision)
);
CREATE INDEX IF NOT EXISTS reflection_experience_status ON reflection_experience (status, stage);
CREATE TABLE IF NOT EXISTS reflection_trial (
  trial_id TEXT PRIMARY KEY,
  experience_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  goal TEXT NOT NULL,
  conditions_json TEXT NOT NULL,
  baseline_action TEXT,
  chosen_action TEXT NOT NULL,
  actual_action TEXT NOT NULL,
  result_outcome TEXT NOT NULL,
  result_verified INTEGER NOT NULL,
  result_json TEXT NOT NULL,
  applicability_json TEXT NOT NULL,
  tool_version TEXT,
  comparable INTEGER NOT NULL,
  baseline_present INTEGER NOT NULL,
  action_changed INTEGER NOT NULL,
  trajectory_progress INTEGER NOT NULL DEFAULT 1,
  qualifies INTEGER NOT NULL,
  reason TEXT NOT NULL,
  independent_sample INTEGER NOT NULL,
  support_evidence_id TEXT,
  support_evidence_revision INTEGER,
  support_root TEXT,
  occurred_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (experience_id, task_id)
);
CREATE INDEX IF NOT EXISTS reflection_trial_experience ON reflection_trial (experience_id, qualifies);
CREATE TABLE IF NOT EXISTS reflection_attribution (
  result_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  experience_id TEXT,
  gap_id TEXT NOT NULL,
  status TEXT NOT NULL,
  progress INTEGER NOT NULL,
  independent_sample INTEGER NOT NULL,
  tool_versions_json TEXT NOT NULL,
  conditions_json TEXT NOT NULL,
  member_actions_json TEXT NOT NULL,
  summary_actions_json TEXT NOT NULL,
  provisional INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (task_id, gap_id)
);
CREATE INDEX IF NOT EXISTS reflection_attribution_task ON reflection_attribution (task_id);
CREATE TABLE IF NOT EXISTS reflection_tool_attribution (
  task_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  gap_id TEXT NOT NULL,
  result_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  tool_version TEXT,
  role TEXT,
  depends_on_json TEXT NOT NULL,
  status TEXT NOT NULL,
  changed INTEGER NOT NULL,
  derived_from TEXT,
  credit TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, action_id)
);
CREATE TABLE IF NOT EXISTS reflection_root (
  evidence_id TEXT PRIMARY KEY,
  root_type TEXT NOT NULL,
  root_id TEXT NOT NULL,
  independent INTEGER NOT NULL,
  derived_from TEXT,
  tool_version TEXT,
  conditions_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reflection_negative_result (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  experience_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  verified INTEGER NOT NULL,
  strong INTEGER NOT NULL,
  reason TEXT,
  occurred_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (experience_id, task_id)
);
CREATE TABLE IF NOT EXISTS reflection_strategy_suggestion (
  suggestion_id TEXT PRIMARY KEY,
  target TEXT NOT NULL,
  question_id TEXT,
  experience_id TEXT,
  experience_revision INTEGER,
  trigger TEXT NOT NULL,
  input_versions_digest TEXT NOT NULL,
  kind TEXT NOT NULL,
  reason TEXT,
  payload_json TEXT,
  priority INTEGER NOT NULL,
  owner_requested INTEGER NOT NULL,
  status TEXT NOT NULL,
  review_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS reflection_suggestion_target ON reflection_strategy_suggestion (target, question_id, created_at);
CREATE TABLE IF NOT EXISTS reflection_review_log (
  review_id TEXT PRIMARY KEY,
  target TEXT NOT NULL,
  target_id TEXT NOT NULL,
  trigger TEXT NOT NULL,
  input_versions_digest TEXT NOT NULL,
  decision TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS reflection_review_target ON reflection_review_log (target, target_id, created_at);
CREATE TABLE IF NOT EXISTS reflection_owner_instruction (
  instruction_id TEXT PRIMARY KEY,
  experience_id TEXT,
  scope_json TEXT NOT NULL,
  action TEXT NOT NULL,
  text TEXT,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reflection_recompute_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  experience_id TEXT NOT NULL,
  from_revision INTEGER,
  to_revision INTEGER,
  action TEXT NOT NULL,
  reason TEXT NOT NULL,
  valid_groups INTEGER NOT NULL,
  dropped_roots_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reflection_control (
  control_id TEXT PRIMARY KEY,
  experience_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  control_task_id TEXT NOT NULL,
  suggestion_revision INTEGER NOT NULL,
  baseline_action TEXT NOT NULL,
  suggestion_action TEXT NOT NULL,
  actual_action TEXT NOT NULL,
  control_action TEXT NOT NULL,
  treatment_outcome TEXT NOT NULL,
  treatment_verified INTEGER NOT NULL,
  control_outcome TEXT NOT NULL,
  control_verified INTEGER NOT NULL,
  independence TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  evidence_revision INTEGER NOT NULL,
  verifier TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (experience_id, task_id)
);
CREATE INDEX IF NOT EXISTS reflection_control_experience ON reflection_control (experience_id, task_id);
CREATE TABLE IF NOT EXISTS reflection_trial_meta (
  trial_id TEXT PRIMARY KEY,
  experience_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  input_fingerprint TEXT NOT NULL,
  suggestion_revision INTEGER NOT NULL,
  executed_suggestion INTEGER NOT NULL DEFAULT 0,
  control_id TEXT,
  control_validated INTEGER NOT NULL DEFAULT 0,
  sample_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS reflection_trial_meta_sample ON reflection_trial_meta (experience_id, sample_key);
CREATE TABLE IF NOT EXISTS reflection_trial_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  experience_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  prior_json TEXT NOT NULL,
  prior_meta_json TEXT,
  replaced_by_fingerprint TEXT NOT NULL,
  replaced_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reflection_sample (
  sample_key TEXT PRIMARY KEY,
  sample_type TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reflection_attribution_root (
  task_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  gap_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  evidence_revision INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, action_id)
);
`;

export function reflectionTableNames(): string[] {
  return [
    "reflection_meta", "reflection_experience", "reflection_trial", "reflection_attribution",
    "reflection_tool_attribution", "reflection_root", "reflection_negative_result",
    "reflection_strategy_suggestion", "reflection_review_log", "reflection_owner_instruction",
    "reflection_recompute_log", "reflection_control", "reflection_trial_meta",
    "reflection_trial_history", "reflection_sample", "reflection_attribution_root",
  ];
}

export function hasReflectionSchema(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = 'reflection_experience'").get();
  return !!row;
}

/** Idempotent lazy DDL. The caller must be inside a W01 transaction. */
export function ensureReflectionSchema(db: DatabaseSync, now: number): void {
  db.exec(REFLECTION_SCHEMA);
  // Older E1 stores predate the control/suggestion columns. Add them in place;
  // no table is dropped and existing rows keep the safe legacy defaults
  // (requires_control = 0, origin = NULL).
  const columns = new Set(
    (db.prepare("PRAGMA table_info(reflection_experience)").all() as { name?: unknown }[])
      .map((row) => String(row.name ?? "")),
  );
  if (!columns.has("requires_control")) {
    db.exec("ALTER TABLE reflection_experience ADD COLUMN requires_control INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.has("origin")) {
    db.exec("ALTER TABLE reflection_experience ADD COLUMN origin TEXT");
  }
  const meta = db.prepare("SELECT id FROM reflection_meta WHERE id = 1").get();
  if (!meta) {
    db.prepare("INSERT INTO reflection_meta(id, rule_version, revision, updated_at) VALUES (1, ?, 1, ?)")
      .run(REFLECTION_RULE_VERSION, now);
  } else {
    db.prepare("UPDATE reflection_meta SET rule_version = ?, updated_at = ? WHERE id = 1 AND rule_version <> ?")
      .run(REFLECTION_RULE_VERSION, now, REFLECTION_RULE_VERSION);
  }
}
