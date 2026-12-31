// W12-side migration target DDL for the c-core C03/C04 tables. The
// authoritative definitions live in core/controls/schema.ts on the c-core
// branch; W12 does not edit core. Keeping the exact DDL here lets W12 open a
// fresh target and copy these tables before the core branch is merged. When
// the branches meet, the core `controlsSchema` CREATE IF NOT EXISTS statements
// are idempotent with this copy.
import type { DatabaseSync } from "node:sqlite";

export const W03_C03_C04_TABLES = [
  "control_decision",
  "control_event_slot",
  "control_registration",
  "control_grant_term",
] as const;

export const W03_C03_C04_SCHEMA = `
CREATE TABLE IF NOT EXISTS control_decision (
  decision_id TEXT PRIMARY KEY,
  decision_key TEXT NOT NULL UNIQUE,
  scope_ref TEXT NOT NULL,
  binding_epoch TEXT NOT NULL,
  event_id TEXT NOT NULL,
  incident_id TEXT,
  input_seq INTEGER,
  target_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  action TEXT NOT NULL,
  term_kind TEXT,
  term_source TEXT,
  time_quote TEXT,
  source_quote TEXT,
  quote_span TEXT,
  expires_at INTEGER,
  next_review_at INTEGER,
  basis TEXT,
  meaning_fingerprint TEXT NOT NULL,
  result TEXT NOT NULL,
  reason TEXT,
  grant_id TEXT,
  grant_revision INTEGER,
  registration_id TEXT,
  received_at INTEGER NOT NULL,
  effective_version INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS control_decision_target ON control_decision(target_id, purpose, event_id);

CREATE TABLE IF NOT EXISTS control_event_slot (
  scope_ref TEXT NOT NULL,
  binding_epoch TEXT NOT NULL,
  event_id TEXT NOT NULL,
  slot TEXT NOT NULL,
  target_id TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(scope_ref, binding_epoch, event_id, slot)
);

CREATE TABLE IF NOT EXISTS control_registration (
  registration_id TEXT PRIMARY KEY,
  registration_key TEXT NOT NULL UNIQUE,
  scope_ref TEXT NOT NULL,
  binding_epoch TEXT NOT NULL,
  decision_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'research' CHECK(purpose = 'research'),
  grant_revision INTEGER NOT NULL,
  policy_revision INTEGER NOT NULL,
  plan_revision TEXT NOT NULL DEFAULT '0',
  question_id TEXT,
  state TEXT NOT NULL CHECK(state IN (
    'pending','claimed','registered','blocked','failed','withdrawn','expired'
  )),
  claim_epoch INTEGER NOT NULL DEFAULT 0,
  claimed_by TEXT,
  claim_expires_at INTEGER,
  next_due INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS control_registration_target
  ON control_registration(target_id, state, next_due);

CREATE TABLE IF NOT EXISTS control_grant_term (
  grant_id TEXT PRIMARY KEY,
  term_kind TEXT NOT NULL CHECK(term_kind IN ('fixed','until_cancelled')),
  term_source TEXT NOT NULL CHECK(term_source IN ('explicit','default_short','until_cancelled')),
  next_review_at INTEGER,
  review_interval_ms INTEGER,
  basis TEXT,
  decision_id TEXT,
  updated_at INTEGER NOT NULL
);
`;

export function ensureW03C03C04Schema(db: DatabaseSync): void {
  db.exec(W03_C03_C04_SCHEMA);
}
