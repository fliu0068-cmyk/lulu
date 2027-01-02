// W11-owned lazy tables. They live in the same W01 SQLite connection and are
// always written inside `LayerStore.transaction`; the W01 schema is untouched.

import type { DatabaseSync } from "node:sqlite";

export const PUBLICATION_SCHEMA = "lulu.publication.v1";
export const PUBLICATION_SCHEMA_VERSION = 2;
export const PUBLICATION_RULE_VERSION = "c11@2.0";
export const PUBLICATION_TABLES = [
  "publication_meta",
  "publication_attempt_meta",
  "publication_attempt_context",
  "publication_provenance",
  "publication_provenance_quarantine",
  "publication_segment",
  "publication_receipt",
  "publication_reference",
  "publication_correction",
] as const;

export const PUBLICATION_PROVENANCE_KINDS = [
  "host_queue_id", "account_ref", "peer_ref", "route_ref", "client_id", "server_message_id", "segment",
] as const;
export type PublicationProvenanceKind = (typeof PUBLICATION_PROVENANCE_KINDS)[number];

/** Additive columns for databases created by c11@1.0. Missing columns stay
 * NULL / default; the new reader treats absent values as unknown, never as a
 * guessed value. */
function ensureColumns(db: DatabaseSync, table: string, columns: readonly (readonly [string, string])[]): void {
  const existing = new Set(
    (db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as { name?: unknown }[])
      .map((row) => String(row.name)),
  );
  for (const [name, ddl] of columns) {
    if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
  }
}

export function ensurePublicationSchema(db: DatabaseSync): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS publication_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  schema_version INTEGER NOT NULL,
  rule_version TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS publication_attempt_meta (
  attempt_id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL,
  delivery_requested INTEGER NOT NULL,
  external_requested INTEGER NOT NULL,
  verify_budget_ref TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS publication_attempt_context (
  attempt_id TEXT PRIMARY KEY,
  proposal_id TEXT,
  scope_ref TEXT,
  binding_epoch TEXT,
  route_revision TEXT,
  policy_revision INTEGER,
  session_epoch TEXT,
  session_id TEXT,
  generation_ref TEXT,
  route_ref TEXT,
  input_seq INTEGER,
  day_id TEXT,
  content_event_id TEXT,
  effective_version TEXT,
  target TEXT,
  content_key TEXT,
  recipient_ref TEXT,
  required_grants_json TEXT,
  route_signal TEXT NOT NULL DEFAULT 'unknown',
  visibility TEXT NOT NULL DEFAULT 'unknown',
  visibility_source TEXT,
  visibility_ref TEXT,
  delivery_claim_id TEXT,
  delivery_claimed_at INTEGER,
  delivery_claim_state TEXT,
  delivery_aborted_reason TEXT,
  external_decision TEXT,
  external_reason TEXT,
  external_snapshot_json TEXT,
  external_checked_at INTEGER,
  external_recovery INTEGER NOT NULL DEFAULT 0,
  suppressed INTEGER,
  suppression_reason TEXT,
  guard_record_json TEXT,
  guard_state TEXT,
  guard_handoff TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS publication_provenance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  segment_seq INTEGER,
  source TEXT NOT NULL,
  trusted INTEGER NOT NULL,
  evidence_ref TEXT,
  recorded_at INTEGER NOT NULL
);
DROP INDEX IF EXISTS publication_provenance_key;
CREATE UNIQUE INDEX IF NOT EXISTS publication_provenance_unique
  ON publication_provenance(kind, value, COALESCE(segment_seq, -1))
  WHERE kind NOT IN ('account_ref', 'peer_ref', 'route_ref');
CREATE UNIQUE INDEX IF NOT EXISTS publication_provenance_shared_attempt
  ON publication_provenance(attempt_id, kind, value, COALESCE(segment_seq, -1))
  WHERE kind IN ('account_ref', 'peer_ref', 'route_ref');
CREATE INDEX IF NOT EXISTS publication_provenance_by_attempt ON publication_provenance(attempt_id, id);
CREATE TABLE IF NOT EXISTS publication_provenance_quarantine (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  segment_seq INTEGER,
  existing_attempt_id TEXT,
  reason TEXT NOT NULL,
  source TEXT,
  recorded_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS publication_quarantine_by_attempt ON publication_provenance_quarantine(attempt_id, id);
CREATE TABLE IF NOT EXISTS publication_segment (
  attempt_id TEXT NOT NULL,
  segment_seq INTEGER NOT NULL,
  state TEXT NOT NULL,
  source TEXT NOT NULL,
  trusted INTEGER NOT NULL,
  evidence_ref TEXT,
  detail TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (attempt_id, segment_seq)
);
CREATE TABLE IF NOT EXISTS publication_receipt (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id TEXT NOT NULL,
  layer TEXT NOT NULL,
  value TEXT NOT NULL,
  source TEXT NOT NULL,
  evidence_ref TEXT,
  trusted INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS publication_receipt_by_attempt ON publication_receipt(attempt_id, id);
CREATE TABLE IF NOT EXISTS publication_reference (
  reference_id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL,
  content_event_id TEXT NOT NULL,
  effective_version TEXT NOT NULL,
  platform_message_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  account_id TEXT NOT NULL,
  sender_ref TEXT,
  provenance TEXT NOT NULL,
  trusted INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  UNIQUE(channel, account_id, platform_message_id)
);
CREATE INDEX IF NOT EXISTS publication_reference_by_attempt ON publication_reference(attempt_id);
CREATE TABLE IF NOT EXISTS publication_correction (
  correction_id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL,
  root_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  applied INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL,
  UNIQUE(attempt_id, root_id, kind)
);
`);
  // Older c11@1.0 publication rows keep working: additive, nullable fields.
  ensureColumns(db, "publication_attempt_meta", [
    ["scope_ref", "TEXT"], ["binding_epoch", "TEXT"], ["route_revision", "TEXT"],
    ["policy_revision", "INTEGER"], ["session_epoch", "TEXT"], ["input_seq", "INTEGER"],
    ["day_id", "TEXT"], ["content_event_id", "TEXT"], ["effective_version", "TEXT"],
    ["visibility", "TEXT NOT NULL DEFAULT 'unknown'"], ["route_signal", "TEXT NOT NULL DEFAULT 'unknown'"],
  ]);
  ensureColumns(db, "publication_attempt_context", [
    ["recipient_ref", "TEXT"], ["external_decision", "TEXT"], ["external_reason", "TEXT"],
    ["external_snapshot_json", "TEXT"], ["external_checked_at", "INTEGER"],
    ["external_recovery", "INTEGER NOT NULL DEFAULT 0"], ["suppressed", "INTEGER"],
    ["suppression_reason", "TEXT"],
    ["guard_record_json", "TEXT"], ["guard_state", "TEXT"], ["guard_handoff", "TEXT"],
  ]);
}
