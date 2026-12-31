// Layer-10 ledger schema. It is deliberately separate from the preview
// initiative format (user_version 1/2): an old preview process must never
// write this file, and this process never upgrades a preview file in place.
export const LAYER_FORMAT = "lulu.layer10.v1";
// 2.1 (L10-1231-C) bumps only the recognizable user_version. The format name
// stays stable so v3 readers reject v4 by version instead of silently reading
// new semantics; v3 files remain read-only migration sources and are never
// upgraded in place.
export const LAYER_SCHEMA_VERSION = 4;

export const layerSchema = `
CREATE TABLE store_meta (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  format TEXT NOT NULL,
  scope_ref TEXT NOT NULL,
  binding_epoch TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE scope_state (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  session_epoch TEXT NOT NULL,
  time_zone TEXT NOT NULL,
  input_seq INTEGER NOT NULL DEFAULT 0,
  processed_seq INTEGER NOT NULL DEFAULT 0,
  ledger_revision INTEGER NOT NULL DEFAULT 0,
  control_revision INTEGER NOT NULL DEFAULT 0,
  policy_revision INTEGER NOT NULL DEFAULT 0,
  revocation_seq INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'closed',
  migration_version TEXT
);
CREATE TABLE session_generation (
  epoch TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  ledger_revision INTEGER NOT NULL
);
CREATE TABLE inbound_event (
  id TEXT PRIMARY KEY,
  source_namespace TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  content_fingerprint TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  input_seq INTEGER NOT NULL UNIQUE,
  session_epoch TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('registered','ready','reviewed','applied','unverified')),
  failure_reason TEXT,
  host_locator TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(source_namespace, source_message_id)
);
CREATE INDEX next_inbound ON inbound_event(status, input_seq);
CREATE TABLE inbound_conflict (
  source_namespace TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  existing_fingerprint TEXT NOT NULL,
  conflicting_fingerprint TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  conflicts INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(source_namespace, source_message_id, conflicting_fingerprint)
);
CREATE TABLE observation (
  incident_id TEXT PRIMARY KEY,
  inbound_ids TEXT NOT NULL,
  min_seq INTEGER NOT NULL,
  max_seq INTEGER NOT NULL,
  applied_at INTEGER NOT NULL,
  ledger_revision INTEGER NOT NULL
);
CREATE TABLE draft (
  id TEXT PRIMARY KEY,
  session_epoch TEXT NOT NULL,
  content_event_id TEXT NOT NULL,
  effective_version TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('open','invalidated','published')),
  reason TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX open_drafts ON draft(state, session_epoch);
CREATE TABLE hold (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('active','released','expired')),
  reason TEXT NOT NULL,
  question_version INTEGER NOT NULL DEFAULT 1,
  clarification_claimed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE(incident_id, target_id, purpose)
);
CREATE TABLE evidence_use (
  id TEXT PRIMARY KEY,
  root_type TEXT NOT NULL,
  root_id TEXT NOT NULL,
  root_version TEXT NOT NULL,
  purpose TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  fact_fingerprint TEXT NOT NULL,
  signal TEXT,
  quote_span TEXT,
  excerpt TEXT,
  occurred_at INTEGER NOT NULL,
  expires_at INTEGER,
  session_epoch TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('current','superseded','invalid','expired')),
  invalidated_by_seq INTEGER,
  invalidated_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(root_type, root_id, purpose, subject_id, fact_id, revision)
);
CREATE UNIQUE INDEX evidence_current ON evidence_use(root_type, root_id, purpose, subject_id, fact_id)
  WHERE state = 'current';
CREATE INDEX evidence_root ON evidence_use(root_type, root_id, state);
CREATE TABLE derived_object (
  type TEXT NOT NULL,
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('current','superseded','invalid')),
  fingerprint TEXT,
  payload TEXT,
  session_epoch TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  invalidated_by_seq INTEGER,
  invalidated_at INTEGER,
  PRIMARY KEY(type, id, revision)
);
CREATE UNIQUE INDEX derived_current ON derived_object(type, id) WHERE state = 'current';
CREATE TABLE support_group (
  id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  owner_revision INTEGER NOT NULL,
  group_index INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(owner_type, owner_id, owner_revision, group_index)
);
CREATE INDEX support_owner ON support_group(owner_type, owner_id, owner_revision);
CREATE TABLE support_member (
  group_id TEXT NOT NULL REFERENCES support_group(id) ON DELETE CASCADE,
  member_type TEXT NOT NULL CHECK(member_type IN ('evidence','derived')),
  member_id TEXT NOT NULL,
  member_revision INTEGER NOT NULL,
  PRIMARY KEY(group_id, member_type, member_id, member_revision)
);
CREATE INDEX support_member_ref ON support_member(member_type, member_id, member_revision);
CREATE TABLE derived_dependency (
  owner_type TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  owner_revision INTEGER NOT NULL,
  member_type TEXT NOT NULL,
  member_id TEXT NOT NULL,
  member_revision INTEGER NOT NULL,
  PRIMARY KEY(owner_type, owner_id, owner_revision, member_type, member_id, member_revision)
);
CREATE INDEX derived_dep_ref ON derived_dependency(member_type, member_id, member_revision);
CREATE TABLE revocation (
  seq INTEGER PRIMARY KEY,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  from_version TEXT,
  to_version TEXT,
  created_at INTEGER NOT NULL,
  ledger_revision INTEGER NOT NULL
);
CREATE TABLE replay_mark (
  key TEXT PRIMARY KEY,
  first_at INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  reason TEXT NOT NULL
);
CREATE TABLE pending_task (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('recompute','cleanup')),
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_revision INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','running','done','blocked')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  note TEXT
);
CREATE UNIQUE INDEX pending_task_open ON pending_task(kind, target_type, target_id, target_revision)
  WHERE state IN ('pending','running');
CREATE TABLE job (
  job_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  meter TEXT NOT NULL,
  kind TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('reserved','started','settled','released','unknown')),
  claim_epoch INTEGER NOT NULL,
  lease_until INTEGER NOT NULL,
  input_versions TEXT NOT NULL,
  budget_day TEXT,
  outcome TEXT,
  next_condition TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  settled_at INTEGER,
  PRIMARY KEY(job_id, step_id, meter)
);
CREATE TABLE opening_attempt (
  attempt_id TEXT PRIMARY KEY,
  content_event_id TEXT NOT NULL,
  effective_version TEXT NOT NULL,
  substance_key TEXT NOT NULL,
  route_ref TEXT,
  session_epoch TEXT NOT NULL,
  input_seq INTEGER NOT NULL,
  policy_revision INTEGER NOT NULL,
  day_id TEXT NOT NULL,
  claimed_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('claimed','cancelled_before_call','handed_off','recorded')),
  host_call TEXT NOT NULL,
  transcript TEXT NOT NULL,
  channel TEXT NOT NULL,
  phone TEXT NOT NULL,
  attribution TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  updated_at INTEGER NOT NULL,
  UNIQUE(content_event_id, effective_version),
  UNIQUE(substance_key)
);
CREATE INDEX attempts_by_day ON opening_attempt(day_id);
CREATE TABLE legacy_import (
  migration_id TEXT PRIMARY KEY,
  source_fingerprint TEXT NOT NULL,
  source_version INTEGER NOT NULL,
  source_format TEXT NOT NULL,
  report TEXT NOT NULL,
  imported_at INTEGER NOT NULL,
  ledger_revision INTEGER NOT NULL
);
CREATE TABLE legacy_preview_profile (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  scope TEXT NOT NULL,
  persona TEXT NOT NULL,
  revision INTEGER NOT NULL,
  socialDue INTEGER NOT NULL
);
CREATE TABLE legacy_preview_interest (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  dueAt INTEGER NOT NULL,
  until INTEGER NOT NULL,
  body TEXT NOT NULL
);
CREATE TABLE legacy_preview_mark (
  key TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  erased INTEGER NOT NULL
);
CREATE TABLE legacy_preview_attempt (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  localDay TEXT NOT NULL,
  receipt TEXT NOT NULL
);
CREATE TABLE legacy_preview_last_opening (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  topic TEXT,
  body TEXT NOT NULL
);
CREATE TABLE legacy_preview_classified (
  seq INTEGER PRIMARY KEY,
  body TEXT NOT NULL
);
PRAGMA user_version = ${LAYER_SCHEMA_VERSION};
`;
