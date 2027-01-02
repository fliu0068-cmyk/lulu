// Layer-10 W06 tables. They live on the W01 single-writer connection and are
// created lazily inside the caller's transaction. W01's schema is never
// altered. Every statement is idempotent.
export const interestsSchema = `
CREATE TABLE IF NOT EXISTS interest_meta (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  revision INTEGER NOT NULL DEFAULT 0,
  rule_version TEXT NOT NULL DEFAULT 'c07@1.0',
  updated_at INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO interest_meta(id, revision, rule_version, updated_at)
  VALUES (1, 0, 'c07@1.0', 0);

CREATE TABLE IF NOT EXISTS interest_topic (
  topic_id TEXT PRIMARY KEY,
  subject TEXT NOT NULL CHECK(subject IN ('owner','lulu')),
  label TEXT NOT NULL,
  label_key TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT 'owner_inferred',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(subject, label_key)
);
CREATE INDEX IF NOT EXISTS interest_topic_subject ON interest_topic(subject, label_key);

CREATE TABLE IF NOT EXISTS interest_relation (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL CHECK(subject IN ('owner','lulu')),
  from_topic TEXT NOT NULL,
  to_topic TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('synonym','parent','child','sibling')),
  state TEXT NOT NULL CHECK(state IN ('active','revoked')),
  source_root TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS interest_relation_active
  ON interest_relation(subject, from_topic, to_topic, kind) WHERE state = 'active';
CREATE INDEX IF NOT EXISTS interest_relation_from ON interest_relation(subject, from_topic, state);
CREATE INDEX IF NOT EXISTS interest_relation_to ON interest_relation(subject, to_topic, state);

CREATE TABLE IF NOT EXISTS interest_state (
  subject TEXT NOT NULL CHECK(subject IN ('owner','lulu')),
  topic_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('tentative','active','fading','archived')),
  confirmed INTEGER NOT NULL DEFAULT 0,
  confidence REAL NOT NULL DEFAULT 0,
  support_count INTEGER NOT NULL DEFAULT 0,
  support_root_ids TEXT NOT NULL DEFAULT '[]',
  support_dates TEXT NOT NULL DEFAULT '[]',
  last_independent_at INTEGER,
  review_at INTEGER,
  rule_version TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(subject, topic_id)
);
CREATE INDEX IF NOT EXISTS interest_state_current ON interest_state(subject, state);

CREATE TABLE IF NOT EXISTS interest_contribution (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL CHECK(subject IN ('owner','lulu')),
  topic_id TEXT NOT NULL,
  root_type TEXT NOT NULL,
  root_id TEXT NOT NULL,
  root_version TEXT NOT NULL,
  purpose TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  signal TEXT NOT NULL,
  attribution TEXT NOT NULL CHECK(attribution IN ('owner','clue')),
  counted INTEGER NOT NULL DEFAULT 1,
  quote_span TEXT,
  evidence_id TEXT,
  evidence_revision INTEGER,
  occurred_at INTEGER NOT NULL,
  local_date TEXT NOT NULL,
  evidence_expires_at INTEGER NOT NULL,
  stat_expires_at INTEGER NOT NULL,
  delegation_id TEXT,
  rule_version TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('current','expired','invalid')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(root_type, root_id, purpose, subject, fact_id)
);
CREATE INDEX IF NOT EXISTS interest_contribution_topic
  ON interest_contribution(subject, topic_id, state);
CREATE INDEX IF NOT EXISTS interest_contribution_root
  ON interest_contribution(root_type, root_id);

CREATE TABLE IF NOT EXISTS interest_experience (
  experience_id TEXT PRIMARY KEY,
  subject TEXT NOT NULL CHECK(subject IN ('owner','lulu')),
  topic_id TEXT NOT NULL,
  basis_root_id TEXT NOT NULL,
  basis_date TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('current','merged','invalid')),
  merged_into TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS interest_experience_topic
  ON interest_experience(subject, topic_id, state);

CREATE TABLE IF NOT EXISTS interest_delegation (
  delegation_id TEXT PRIMARY KEY,
  subject TEXT NOT NULL CHECK(subject IN ('owner','lulu')),
  purpose TEXT NOT NULL,
  end_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('active','ended','revoked')),
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS interest_feedback (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL CHECK(subject IN ('owner','lulu')),
  target_id TEXT NOT NULL,
  axis TEXT NOT NULL CHECK(axis IN ('content','style','timing','frequency','accuracy')),
  value TEXT NOT NULL,
  root_type TEXT NOT NULL,
  root_id TEXT NOT NULL,
  root_version TEXT NOT NULL,
  purpose TEXT NOT NULL,
  evidence_id TEXT,
  evidence_revision INTEGER,
  occurred_at INTEGER NOT NULL,
  local_date TEXT NOT NULL,
  evidence_expires_at INTEGER NOT NULL,
  stat_expires_at INTEGER NOT NULL,
  rule_version TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('current','expired','invalid')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(root_type, root_id, subject, target_id, axis)
);
CREATE INDEX IF NOT EXISTS interest_feedback_target
  ON interest_feedback(subject, target_id, axis, state);
CREATE INDEX IF NOT EXISTS interest_feedback_root
  ON interest_feedback(root_type, root_id);

CREATE TABLE IF NOT EXISTS lulu_idea (
  idea_id TEXT PRIMARY KEY,
  subject TEXT NOT NULL CHECK(subject = 'lulu'),
  topic_id TEXT,
  label TEXT NOT NULL,
  origin TEXT NOT NULL,
  novelty REAL NOT NULL CHECK(novelty >= 0 AND novelty <= 1),
  support TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL CHECK(state IN ('active','fading','archived')),
  expires_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS lulu_idea_valid ON lulu_idea(subject, state, expires_at);
CREATE TABLE IF NOT EXISTS lulu_idea_meta (
  idea_id TEXT PRIMARY KEY,
  material_json TEXT NOT NULL DEFAULT '[]',
  gaps_json TEXT NOT NULL DEFAULT '[]',
  last_progress_at INTEGER,
  review_at INTEGER,
  next_review_condition TEXT,
  rule_version TEXT NOT NULL,
  catalog_id TEXT,
  catalog_version TEXT,
  entry_id TEXT,
  entry_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS lulu_idea_evidence (
  id TEXT PRIMARY KEY,
  idea_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('gap_filled','counter_evidence','new_question')),
  evidence_id TEXT NOT NULL,
  evidence_revision INTEGER NOT NULL,
  root_type TEXT NOT NULL,
  root_id TEXT NOT NULL,
  root_version TEXT NOT NULL,
  purpose TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  signal TEXT NOT NULL DEFAULT '',
  detail TEXT,
  occurred_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'current' CHECK(state IN ('current','invalid')),
  created_at INTEGER NOT NULL,
  UNIQUE(idea_id, evidence_id, evidence_revision, kind)
);
CREATE INDEX IF NOT EXISTS lulu_idea_evidence_idea ON lulu_idea_evidence(idea_id, state);
CREATE TABLE IF NOT EXISTS lulu_idea_tombstone (
  idea_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

export const INTEREST_EVIDENCE_PURPOSES = [
  "interest.observed",
  "interest.delegated",
  "feedback.content",
  "feedback.style",
  "feedback.timing",
  "feedback.frequency",
  "feedback.accuracy",
] as const;

export const INTEREST_RULE_VERSION = "c07@1.0";
export const DEFAULT_EVIDENCE_RETENTION_MS = 7 * 86_400_000;
export const DEFAULT_TRIAL_WINDOW_MS = 30 * 86_400_000;
export const DEFAULT_FEEDBACK_WINDOW_MS = 30 * 86_400_000;
export const DEFAULT_PROMOTION_DATES = 2;
