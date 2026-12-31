// Layer-10 W03 tables. They are created lazily on the W01 connection inside
// the caller's transaction; W01's own schema is never altered. Replaying the
// DDL is idempotent and harmless.
export const controlsSchema = `
CREATE TABLE IF NOT EXISTS control_meta (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  revision INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO control_meta(id, revision) VALUES (1, 0);

CREATE TABLE IF NOT EXISTS control_grant (
  id TEXT PRIMARY KEY,
  target_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('active','revoked','forgotten')),
  version INTEGER NOT NULL,
  incident_id TEXT,
  event_id TEXT,
  fact_id TEXT,
  quote_span TEXT,
  granted_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER,
  revoked_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(target_id, purpose)
);
CREATE INDEX IF NOT EXISTS control_grant_target ON control_grant(target_id, purpose, state);

CREATE TABLE IF NOT EXISTS control_restriction (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL,
  event_id TEXT,
  input_seq INTEGER,
  target_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('stop','pause')),
  state TEXT NOT NULL CHECK(state IN ('active','released','expired')),
  reason TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  effective_at INTEGER NOT NULL,
  expires_at INTEGER,
  released_at INTEGER,
  released_event_id TEXT,
  UNIQUE(incident_id, target_id, purpose, kind)
);
CREATE INDEX IF NOT EXISTS control_restriction_target ON control_restriction(target_id, purpose, state);

CREATE TABLE IF NOT EXISTS control_subscription (
  id TEXT PRIMARY KEY,
  target_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('watch','followup')),
  state TEXT NOT NULL CHECK(state IN ('active','stopped','forgotten','superseded')),
  label TEXT,
  slot TEXT,
  event_id TEXT,
  incident_id TEXT,
  quote_span TEXT,
  version INTEGER NOT NULL,
  due_at INTEGER,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(target_id, kind, purpose)
);

CREATE TABLE IF NOT EXISTS control_skip (
  id TEXT PRIMARY KEY,
  target_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  content_key TEXT NOT NULL,
  incident_id TEXT,
  event_id TEXT,
  quote_span TEXT,
  state TEXT NOT NULL CHECK(state IN ('active','forgotten')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(target_id, purpose, content_key)
);

CREATE TABLE IF NOT EXISTS control_content (
  id TEXT PRIMARY KEY,
  target_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  content_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('current','invalidated')),
  content_event_id TEXT,
  effective_version TEXT,
  version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(target_id, purpose)
);
CREATE INDEX IF NOT EXISTS control_content_key ON control_content(content_key, state);

CREATE TABLE IF NOT EXISTS control_target_map (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_target TEXT NOT NULL,
  to_target TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('alias','replace','slot')),
  state TEXT NOT NULL CHECK(state IN ('active','revoked')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(from_target, to_target, kind)
);

CREATE TABLE IF NOT EXISTS control_evidence_link (
  target_id TEXT NOT NULL,
  root_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(target_id, root_id, purpose)
);

CREATE TABLE IF NOT EXISTS control_applied_event (
  event_id TEXT PRIMARY KEY,
  input_seq INTEGER NOT NULL,
  incident_id TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS control_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_id TEXT NOT NULL,
  event_id TEXT,
  input_seq INTEGER,
  ordinal INTEGER NOT NULL DEFAULT 0,
  action TEXT NOT NULL,
  target_id TEXT,
  source_target TEXT,
  purpose TEXT,
  effective_version INTEGER NOT NULL,
  result TEXT NOT NULL,
  reason TEXT,
  created_at INTEGER NOT NULL,
  forgotten INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS control_question (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  reason TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('close','skip','clarify')),
  yes_meaning TEXT NOT NULL CHECK(yes_meaning IN ('apply','keep','clarify')),
  no_meaning TEXT NOT NULL CHECK(no_meaning IN ('apply','keep','clarify')),
  content_key TEXT,
  question_version INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL CHECK(state IN ('pending','asked','answered','expired','closed')),
  choice TEXT,
  owner_event_id TEXT,
  owner_quote TEXT,
  claimed_at INTEGER,
  asked_at INTEGER,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(incident_id, target_id, purpose)
);
CREATE INDEX IF NOT EXISTS control_question_target ON control_question(target_id, purpose, state);

CREATE TABLE IF NOT EXISTS control_replay (
  key TEXT PRIMARY KEY,
  first_at INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  reason TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS control_pending_result (
  event_id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL,
  input_seq INTEGER NOT NULL,
  payload TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','applied','rejected')),
  reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- C04: stable delegation decisions. The key binds scope/binding/event,
-- normalized target, purpose and action; model wording/retry/slot never enter.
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

-- C02/C04: event-local slots. slot:1 is never a permanent alias for later
-- messages; the same event+slot+label is stable across replay.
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

-- C04: research registration todo. Only references and verified version refs;
-- no conversation text is copied here. Research purpose only.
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

-- C03: per-grant term metadata lives beside control_grant so the pre-existing
-- control_grant column shape (and W12's strict migration whitelist) stays
-- untouched. One row per grant id.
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
