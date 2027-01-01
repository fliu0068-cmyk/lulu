export const BUDGET_SCHEMA_VERSION = 1;
export const BUDGET_CARRY_FORMAT = "lulu.budget.carry.v1" as const;

/**
 * W04 owns these tables. They are created lazily with the W01 connection and
 * transaction, never by editing `core/store/schema.ts`. Keeping the DDL
 * idempotent lets a store that predates W04 add the budget ledger without a
 * separate migration or a second writer.
 */
export const BUDGET_SCHEMA = `
CREATE TABLE IF NOT EXISTS budget_meta (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  schema_version INTEGER NOT NULL,
  time_zone TEXT NOT NULL,
  zone_revision INTEGER NOT NULL,
  pending_time_zone TEXT,
  pending_zone_revision INTEGER,
  limits_json TEXT NOT NULL,
  limits_revision INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  clock_high_water INTEGER,
  clock_suspended INTEGER NOT NULL DEFAULT 0,
  clock_suspended_reason TEXT,
  clock_suspended_at INTEGER,
  clock_suspended_observed INTEGER,
  max_advance_ms INTEGER NOT NULL,
  rollback_tolerance_ms INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS budget_day (
  day_id TEXT PRIMARY KEY,
  time_zone TEXT NOT NULL,
  zone_revision INTEGER NOT NULL,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('open','closed')),
  transition INTEGER NOT NULL DEFAULT 0,
  opened_at INTEGER NOT NULL,
  closed_at INTEGER,
  UNIQUE(time_zone, zone_revision, starts_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS budget_one_open_day ON budget_day(state) WHERE state = 'open';
CREATE INDEX IF NOT EXISTS budget_day_by_time ON budget_day(starts_at, ends_at);
CREATE TABLE IF NOT EXISTS budget_entry (
  job_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  meter TEXT NOT NULL CHECK(meter IN ('research_model','opening_model','external_read','opening_attempt','observation_model')),
  kind TEXT NOT NULL,
  count INTEGER NOT NULL CHECK(count > 0),
  day_id TEXT NOT NULL REFERENCES budget_day(day_id),
  time_zone TEXT NOT NULL,
  zone_revision INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('reserved','started','settled','released','unknown')),
  outcome TEXT,
  claim_epoch INTEGER NOT NULL DEFAULT 1,
  reserved_at INTEGER NOT NULL,
  started_at INTEGER,
  settled_at INTEGER,
  released_at INTEGER,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  provider TEXT,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  cost_usd TEXT,
  cost_unknown INTEGER NOT NULL DEFAULT 0,
  usage_unknown INTEGER NOT NULL DEFAULT 0,
  attempt_ref TEXT,
  reason TEXT,
  next_condition TEXT,
  PRIMARY KEY(job_id, step_id, meter)
);
CREATE INDEX IF NOT EXISTS budget_entry_day_meter ON budget_entry(day_id, meter, state);
CREATE INDEX IF NOT EXISTS budget_entry_attempt ON budget_entry(attempt_ref);
CREATE TABLE IF NOT EXISTS budget_carry (
  day_id TEXT NOT NULL REFERENCES budget_day(day_id),
  meter TEXT NOT NULL CHECK(meter IN ('research_model','opening_model','external_read','opening_attempt','observation_model')),
  count INTEGER NOT NULL CHECK(count >= 0),
  source_fingerprint TEXT NOT NULL,
  imported_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(day_id, meter)
);
`;
