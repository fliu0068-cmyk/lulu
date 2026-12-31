// Layer-10 W10 openings schema. These tables are owned by the openings
// package and created lazily inside the caller's W01 transaction. W01's
// schema is never altered and no table here duplicates chat content.

export const OPENINGS_RULE_VERSION = "c10@1.0";
export const OPENINGS_SCHEMA_VERSION = 3;

export const OPENING_TABLES = [
  "opening_meta",
  "opening_candidate",
  "opening_decision",
  "opening_proposal",
  "opening_attempt_link",
  "opening_invitation",
  "opening_invitation_evidence",
  "opening_feedback",
  "opening_activity",
  "opening_cooldown",
] as const;

export const OPENINGS_SCHEMA = `
CREATE TABLE IF NOT EXISTS opening_meta (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  rule_version TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS opening_candidate (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  candidate_id TEXT NOT NULL,
  version TEXT NOT NULL,
  content_event_id TEXT NOT NULL,
  content_key TEXT NOT NULL,
  origin TEXT NOT NULL,
  purpose TEXT NOT NULL,
  target TEXT NOT NULL,
  class_id TEXT NOT NULL,
  social INTEGER NOT NULL DEFAULT 0,
  factual INTEGER NOT NULL DEFAULT 0,
  valid_until INTEGER NOT NULL,
  source_versions TEXT NOT NULL,
  support_groups TEXT NOT NULL,
  required_grants TEXT NOT NULL,
  required_reads TEXT NOT NULL,
  route_ref TEXT,
  recipient_ref TEXT,
  title TEXT,
  body TEXT,
  value TEXT NOT NULL,
  binding_epoch TEXT NOT NULL,
  session_epoch TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'current',
  processed_at INTEGER,
  registered_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(candidate_id, version)
);
CREATE INDEX IF NOT EXISTS opening_candidate_current ON opening_candidate(state, content_key);
CREATE INDEX IF NOT EXISTS opening_candidate_content ON opening_candidate(content_event_id, version);
CREATE TABLE IF NOT EXISTS opening_decision (
  decision_id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  reason TEXT,
  candidate_id TEXT,
  content_event_id TEXT,
  version TEXT,
  content_key TEXT,
  class_id TEXT,
  origin TEXT,
  until INTEGER,
  text TEXT,
  proposal_id TEXT,
  pool_digest TEXT NOT NULL,
  ranking_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS opening_decision_at ON opening_decision(at);
CREATE TABLE IF NOT EXISTS opening_proposal (
  proposal_id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  content_event_id TEXT NOT NULL,
  version TEXT NOT NULL,
  content_key TEXT NOT NULL,
  origin TEXT NOT NULL,
  class_id TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  snapshot_json TEXT NOT NULL,
  external_decision TEXT,
  external_reason TEXT,
  external_evaluated_at INTEGER,
  external_mode TEXT,
  external_snapshot_json TEXT,
  external_checks_json TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS opening_proposal_content ON opening_proposal(content_key, state, expires_at);
CREATE TABLE IF NOT EXISTS opening_attempt_link (
  attempt_id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL,
  candidate_id TEXT,
  content_event_id TEXT NOT NULL,
  version TEXT NOT NULL,
  content_key TEXT NOT NULL,
  class_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  social INTEGER NOT NULL DEFAULT 0,
  attempted_at INTEGER NOT NULL,
  day_id TEXT NOT NULL,
  budget_ref TEXT,
  route_ref TEXT,
  route_revision TEXT,
  channel_binding_ref TEXT,
  state TEXT NOT NULL,
  external_decision TEXT,
  external_reason TEXT,
  external_evaluated_at INTEGER,
  external_mode TEXT,
  external_snapshot_json TEXT,
  external_checks_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS opening_attempt_day ON opening_attempt_link(day_id);
CREATE INDEX IF NOT EXISTS opening_attempt_content ON opening_attempt_link(content_key, content_event_id, version);
CREATE TABLE IF NOT EXISTS opening_invitation (
  invitation_id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL UNIQUE,
  proposal_id TEXT,
  class_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  content_key TEXT NOT NULL,
  invited_at INTEGER NOT NULL,
  visible INTEGER NOT NULL DEFAULT 0,
  window_ended INTEGER NOT NULL DEFAULT 0,
  missed_at INTEGER,
  response_state TEXT NOT NULL,
  response_root_id TEXT,
  attributed INTEGER NOT NULL DEFAULT 0,
  base_state TEXT NOT NULL DEFAULT 'pending',
  visible_at INTEGER,
  window_ended_at INTEGER,
  window_start INTEGER,
  window_end INTEGER,
  busy_at INTEGER,
  unknown_at INTEGER,
  invisible_at INTEGER,
  last_evidence_kind TEXT,
  last_evidence_id TEXT,
  last_evidence_ref TEXT,
  response_source TEXT,
  response_evidence_ref TEXT,
  response_observed_at INTEGER,
  ineligible_reason TEXT,
  ineligible_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS opening_invitation_state ON opening_invitation(response_state, invited_at);
CREATE TABLE IF NOT EXISTS opening_invitation_evidence (
  evidence_id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL,
  invitation_id TEXT NOT NULL,
  proposal_id TEXT,
  source TEXT NOT NULL,
  trust TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  window_start INTEGER,
  window_end INTEGER,
  evidence_ref TEXT NOT NULL,
  root_id TEXT,
  attributed INTEGER NOT NULL DEFAULT 0,
  disposition TEXT NOT NULL,
  reason TEXT,
  state_changed INTEGER NOT NULL DEFAULT 0,
  detail TEXT,
  recorded_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS opening_invitation_evidence_attempt ON opening_invitation_evidence(attempt_id, recorded_at);
CREATE TABLE IF NOT EXISTS opening_feedback (
  invitation_id TEXT NOT NULL,
  axis TEXT NOT NULL,
  root_id TEXT NOT NULL,
  value TEXT NOT NULL,
  window TEXT,
  attributed INTEGER NOT NULL DEFAULT 0,
  task_id TEXT,
  recorded_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(invitation_id, axis)
);
CREATE TABLE IF NOT EXISTS opening_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  local_day TEXT NOT NULL,
  hour INTEGER NOT NULL,
  busy INTEGER NOT NULL DEFAULT 0,
  owner_initiated INTEGER NOT NULL DEFAULT 0,
  source_event_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS opening_activity_at ON opening_activity(at, hour);
CREATE UNIQUE INDEX IF NOT EXISTS opening_activity_event ON opening_activity(source_event_id, kind)
  WHERE source_event_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS opening_cooldown (
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  until INTEGER NOT NULL,
  reason TEXT NOT NULL,
  source_json TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(kind, key)
);
`;

export function openingsSchemaVersionStatement(): string {
  return `PRAGMA user_version`;
}

/**
 * Columns added to the existing `opening_invitation` table after schema v1.
 * `CREATE TABLE IF NOT EXISTS` never alters an existing table, so the book
 * adds any missing column lazily inside its W01 transaction. All additions are
 * nullable (or carry a default) so old rows and W12 migration fixtures remain
 * valid without a separate migration step.
 */
export const OPENING_INVITATION_COLUMN_MIGRATIONS: Readonly<Record<string, string>> = Object.freeze({
  base_state: "TEXT NOT NULL DEFAULT 'pending'",
  visible_at: "INTEGER",
  window_ended_at: "INTEGER",
  window_start: "INTEGER",
  window_end: "INTEGER",
  busy_at: "INTEGER",
  unknown_at: "INTEGER",
  invisible_at: "INTEGER",
  last_evidence_kind: "TEXT",
  last_evidence_id: "TEXT",
  last_evidence_ref: "TEXT",
  response_source: "TEXT",
  response_evidence_ref: "TEXT",
  response_observed_at: "INTEGER",
  ineligible_reason: "TEXT",
  ineligible_at: "INTEGER",
});

/**
 * Additive C10@2.0 columns for decisions 08/09. They record the latest
 * external-sync decision on the proposal and, once claimed, on the attempt
 * link. Missing values on old rows stay NULL (unknown), never "not_requested".
 */
export const OPENING_EXTERNAL_COLUMN_MIGRATIONS: Readonly<
  Record<"opening_proposal" | "opening_attempt_link", Readonly<Record<string, string>>>
> = Object.freeze({
  opening_proposal: Object.freeze({
    external_decision: "TEXT",
    external_reason: "TEXT",
    external_evaluated_at: "INTEGER",
    external_mode: "TEXT",
    external_snapshot_json: "TEXT",
    external_checks_json: "TEXT",
  }),
  opening_attempt_link: Object.freeze({
    route_revision: "TEXT",
    channel_binding_ref: "TEXT",
    external_decision: "TEXT",
    external_reason: "TEXT",
    external_evaluated_at: "INTEGER",
    external_mode: "TEXT",
    external_snapshot_json: "TEXT",
    external_checks_json: "TEXT",
  }),
});
