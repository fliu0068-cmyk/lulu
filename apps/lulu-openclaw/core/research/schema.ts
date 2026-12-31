// W08 research tables. They are created lazily on the W01 connection inside
// the caller's transaction; `core/store/**` is not modified. All tables carry a
// `research_` prefix and belong to this module alone.

import type { DatabaseSync } from "node:sqlite";

export const RESEARCH_SCHEMA_VERSION = 2;
export const RESEARCH_RULE_VERSION = "c08@2.0";

export const RESEARCH_SCHEMA = `
CREATE TABLE IF NOT EXISTS research_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  rule_version TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS research_subject (
  subject_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL,
  UNIQUE (kind, ref)
);
CREATE TABLE IF NOT EXISTS research_question (
  question_id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  hypothesis TEXT NOT NULL,
  domain TEXT,
  importance REAL NOT NULL,
  single_source_ok INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  claims_json TEXT NOT NULL,
  round_counter INTEGER NOT NULL DEFAULT 0,
  open_round_id TEXT,
  cursor TEXT,
  cursor_round_id TEXT,
  excluded_json TEXT NOT NULL,
  gap_count INTEGER NOT NULL DEFAULT 0,
  gap_summary TEXT NOT NULL DEFAULT '',
  last_progress_at INTEGER,
  last_reason TEXT,
  next_reason TEXT,
  next_trigger TEXT,
  next_due INTEGER NOT NULL,
  stall_count INTEGER NOT NULL DEFAULT 0,
  substantive_rounds INTEGER NOT NULL DEFAULT 0,
  opportunities INTEGER NOT NULL DEFAULT 0,
  last_opportunity_at INTEGER,
  search_attempts INTEGER NOT NULL DEFAULT 0,
  last_search_at INTEGER,
  priority_value REAL NOT NULL,
  priority_reason TEXT,
  saved_priority REAL,
  saved_reason TEXT,
  priority_position INTEGER,
  closed_at INTEGER,
  reopen_reason TEXT,
  grant_target TEXT NOT NULL,
  grant_revision TEXT NOT NULL,
  grant_state TEXT NOT NULL,
  root_question_id TEXT,
  parent_id TEXT,
  gap_ref TEXT,
  change_reason TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  merged_into TEXT,
  registration_id TEXT,
  delegation_decision_id TEXT,
  plan_revision TEXT NOT NULL DEFAULT '0',
  plan_digest TEXT,
  delegated_grant_version INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS research_question_due ON research_question (status, next_due);
CREATE TABLE IF NOT EXISTS research_source_plan (
  question_id TEXT PRIMARY KEY,
  terms_json TEXT NOT NULL,
  source_types_json TEXT NOT NULL,
  origins_json TEXT NOT NULL,
  source_ids_json TEXT NOT NULL,
  targets_json TEXT NOT NULL,
  read_window_json TEXT,
  applicable_window_json TEXT,
  domain TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS research_claim (
  question_id TEXT NOT NULL,
  claim_ref TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL,
  derived_id TEXT,
  derived_revision INTEGER,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY (question_id, claim_ref)
);
CREATE TABLE IF NOT EXISTS research_gap (
  gap_id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL,
  gap_key TEXT NOT NULL,
  round_id TEXT,
  claim_ref TEXT,
  scope TEXT NOT NULL,
  target TEXT,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER,
  version INTEGER NOT NULL,
  UNIQUE (question_id, gap_key)
);
CREATE INDEX IF NOT EXISTS research_gap_question ON research_gap (question_id, state);
CREATE TABLE IF NOT EXISTS research_round (
  round_id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL,
  round_number INTEGER NOT NULL,
  status TEXT NOT NULL,
  outcome TEXT NOT NULL,
  subject TEXT NOT NULL,
  grant_revision TEXT NOT NULL,
  claim_ids_json TEXT NOT NULL,
  source_plan_json TEXT NOT NULL,
  plan_json TEXT,
  cursor_before TEXT,
  cursor_after TEXT,
  excluded_json TEXT NOT NULL,
  gap_json TEXT NOT NULL,
  next_reason TEXT,
  next_due INTEGER,
  budget_refs_json TEXT NOT NULL,
  progress INTEGER NOT NULL DEFAULT 0,
  substantive_progress INTEGER NOT NULL DEFAULT 0,
  items_json TEXT NOT NULL,
  candidates_json TEXT NOT NULL DEFAULT '[]',
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  version INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS research_round_question ON research_round (question_id, round_number);
CREATE TABLE IF NOT EXISTS research_document (
  question_id TEXT NOT NULL,
  canonical_url TEXT NOT NULL,
  source_id TEXT,
  version TEXT NOT NULL,
  origin_family TEXT,
  lineage TEXT NOT NULL,
  role TEXT NOT NULL,
  role_scope_json TEXT NOT NULL,
  record_json TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  row_version INTEGER NOT NULL,
  PRIMARY KEY (question_id, canonical_url)
);
CREATE TABLE IF NOT EXISTS research_evidence_link (
  question_id TEXT NOT NULL,
  claim_ref TEXT NOT NULL,
  canonical_url TEXT NOT NULL,
  source_id TEXT,
  origin_family TEXT,
  lineage TEXT NOT NULL,
  role TEXT NOT NULL,
  role_applicable INTEGER NOT NULL,
  independent INTEGER NOT NULL,
  version TEXT NOT NULL,
  quote TEXT,
  verdict TEXT NOT NULL,
  evidence_id TEXT,
  evidence_revision INTEGER,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  row_version INTEGER NOT NULL,
  PRIMARY KEY (question_id, claim_ref, canonical_url)
);
CREATE INDEX IF NOT EXISTS research_evidence_question ON research_evidence_link (question_id, state);
CREATE TABLE IF NOT EXISTS research_finding (
  finding_id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL,
  round_id TEXT,
  summary TEXT NOT NULL,
  claim_statuses_json TEXT NOT NULL,
  state TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS research_finding_question ON research_finding (question_id, state);
CREATE TABLE IF NOT EXISTS research_grant (
  question_id TEXT PRIMARY KEY,
  target TEXT NOT NULL,
  grant_revision TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  expires_at INTEGER,
  checked_at INTEGER NOT NULL,
  version INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS research_cursor (
  question_id TEXT PRIMARY KEY,
  round_id TEXT,
  cursor TEXT,
  saved_at INTEGER NOT NULL,
  version INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS research_strategy_review (
  review_id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL,
  round_id TEXT,
  trigger TEXT NOT NULL,
  stall_count INTEGER NOT NULL,
  decision TEXT NOT NULL,
  reason TEXT NOT NULL,
  finding TEXT,
  remaining_gap TEXT,
  next_reason TEXT,
  next_due INTEGER,
  created_at INTEGER NOT NULL,
  version INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS research_strategy_question ON research_strategy_review (question_id, created_at);
CREATE TABLE IF NOT EXISTS research_source_reputation (
  source_id TEXT PRIMARY KEY,
  origin_family TEXT,
  score_milli INTEGER,
  events INTEGER NOT NULL DEFAULT 0,
  positive INTEGER NOT NULL DEFAULT 0,
  negative INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS research_reputation_event (
  event_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  origin_family TEXT,
  result_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  weight INTEGER NOT NULL,
  state TEXT NOT NULL,
  question_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL,
  UNIQUE (source_id, result_id)
);
CREATE INDEX IF NOT EXISTS research_reputation_event_question ON research_reputation_event (question_id, state);
CREATE TABLE IF NOT EXISTS research_invalidation (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  evidence_invalidated INTEGER NOT NULL DEFAULT 0,
  claims_invalidated INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS research_evolution (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  root_question_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  action TEXT NOT NULL,
  parent_id TEXT,
  gap_ref TEXT,
  related_ids_json TEXT NOT NULL DEFAULT '[]',
  change_reason TEXT,
  revision INTEGER NOT NULL,
  actor TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS research_evolution_question ON research_evolution (root_question_id, question_id);
`;

export function researchTableNames(): string[] {
  return [
    "research_meta", "research_subject", "research_question", "research_source_plan", "research_claim",
    "research_gap", "research_round", "research_document", "research_evidence_link", "research_finding",
    "research_grant", "research_cursor", "research_strategy_review", "research_source_reputation",
    "research_reputation_event", "research_invalidation", "research_evolution",
  ];
}

export function hasResearchSchema(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = 'research_question'").get();
  return !!row;
}

/** Idempotent lazy DDL. The caller must be inside a W01 transaction. */
export function ensureResearchSchema(db: DatabaseSync, now: number): void {
  db.exec(RESEARCH_SCHEMA);
  // c08@2.0: add the evolution/plan/delegation columns to an existing
  // c08@1.0 question table. Every step is idempotent and stays on the W08
  // table; W01's schema and version are untouched.
  const columns = new Set(
    (db.prepare("PRAGMA table_info(research_question)").all() as { name: string }[]).map((row) => row.name),
  );
  const add = (name: string, ddl: string): void => {
    if (!columns.has(name)) db.exec(`ALTER TABLE research_question ADD COLUMN ${name} ${ddl}`);
  };
  add("root_question_id", "TEXT");
  add("parent_id", "TEXT");
  add("gap_ref", "TEXT");
  add("change_reason", "TEXT");
  add("revision", "INTEGER NOT NULL DEFAULT 1");
  add("merged_into", "TEXT");
  add("registration_id", "TEXT");
  add("delegation_decision_id", "TEXT");
  add("plan_revision", "TEXT NOT NULL DEFAULT '0'");
  add("plan_digest", "TEXT");
  add("delegated_grant_version", "INTEGER");
  db.prepare("UPDATE research_question SET root_question_id = question_id WHERE root_question_id IS NULL").run();
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS research_question_root_gap ON research_question (root_question_id, gap_ref) WHERE gap_ref IS NOT NULL");
  const meta = db.prepare("SELECT id FROM research_meta WHERE id = 1").get();
  if (!meta) {
    db.prepare("INSERT INTO research_meta(id, rule_version, revision, updated_at) VALUES (1, ?, 1, ?)")
      .run(RESEARCH_RULE_VERSION, now);
  } else {
    db.prepare("UPDATE research_meta SET rule_version = ? WHERE id = 1 AND rule_version <> ?")
      .run(RESEARCH_RULE_VERSION, RESEARCH_RULE_VERSION);
  }
}
