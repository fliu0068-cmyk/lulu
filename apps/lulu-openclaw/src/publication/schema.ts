// W11-owned lazy tables. They live in the same W01 SQLite connection and are
// always written inside `LayerStore.transaction`; the W01 schema is untouched.

import type { DatabaseSync } from "node:sqlite";

export const PUBLICATION_SCHEMA = "lulu.publication.v1";
export const PUBLICATION_SCHEMA_VERSION = 1;
export const PUBLICATION_RULE_VERSION = "c11@1.0";
export const PUBLICATION_TABLES = [
  "publication_meta",
  "publication_attempt_meta",
  "publication_receipt",
  "publication_reference",
  "publication_correction",
] as const;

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
}
