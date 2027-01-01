import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { StorageError } from "../store/errors.ts";
import type { LayerTx } from "../store/tx.ts";
import { assertTimeZone, nextDayWindow, quotaDayAt, type DayWindow } from "./calendar.ts";
import { BUDGET_CARRY_FORMAT, BUDGET_SCHEMA, BUDGET_SCHEMA_VERSION } from "./schema.ts";
import {
  DEFAULT_BUDGET_LIMITS, DEFAULT_CLOCK_ROLLBACK_TOLERANCE_MS, DEFAULT_MAX_CLOCK_ADVANCE_MS, DEFAULT_TIME_ZONE,
  METERS, RESERVE_METERS, type BudgetCarrySummary, type BudgetClock, type BudgetCommandResult, type BudgetConfig,
  type BudgetEntry, type BudgetEntryResult, type BudgetLimitValues, type BudgetLimitsInput, type BudgetUsage,
  type ConfigureBudgetInput, type ImportCarryResult, type Meter, type MeterUsage, type QuotaDay, type ReleaseInput,
  type ReserveInput, type ReserveMeter, type ReserveResult, type ResumeClockInput, type SettleInput, type SettleOutcome,
  type StepKey, type UsageQuery,
} from "./types.ts";

type Row = Record<string, unknown>;

const num = (value: unknown) => Number(value);
const str = (value: unknown) => (value === null || value === undefined ? null : String(value));
const maybeNum = (value: unknown) => (value === null || value === undefined ? null : Number(value));
const safeCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const LIMIT_KEYS: (keyof BudgetLimitsInput)[] = [
  "researchModel", "openingModel", "plannedModel", "externalRead", "openingAttempt",
  "observationModel", "legacyDailyAttempts",
];

interface Meta {
  schemaVersion: number;
  timeZone: string;
  zoneRevision: number;
  pendingTimeZone: string | null;
  pendingZoneRevision: number | null;
  limits: BudgetLimitValues;
  limitsRevision: number;
  revision: number;
  highWater: number | null;
  suspended: boolean;
  suspendedReason: string | null;
  suspendedAt: number | null;
  suspendedObserved: number | null;
  maxAdvanceMs: number;
  rollbackToleranceMs: number;
  createdAt: number;
  updatedAt: number;
}

interface DayRow {
  dayId: string;
  timeZone: string;
  zoneRevision: number;
  startsAt: number;
  endsAt: number;
  state: "open" | "closed";
  transition: boolean;
  openedAt: number;
  closedAt: number | null;
}

interface ClockTrust {
  trusted: boolean;
  reason: string | null;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

function nonEmpty(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new StorageError("invalid", `${name} is required`);
  if (value.length > 512) throw new StorageError("invalid", `${name} is too long`);
  return value;
}

function positiveInt(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new StorageError("invalid", `${name} must be a positive safe integer`);
  }
  return value;
}

function optionalPositiveInt(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  return positiveInt(value, name);
}

function nonNegativeInt(value: unknown, name: string): number {
  if (!safeCount(value)) throw new StorageError("invalid", `${name} must be a non-negative safe integer`);
  return value;
}

function iso(day: DayRow): QuotaDay {
  return {
    dayId: day.dayId,
    timeZone: day.timeZone,
    zoneRevision: day.zoneRevision,
    startsAt: day.startsAt,
    endsAt: day.endsAt,
    state: day.state,
    transition: day.transition,
    openedAt: day.openedAt,
    closedAt: day.closedAt,
  };
}

function metaFromRow(row: Row): Meta {
  let limits: BudgetLimitValues;
  try {
    limits = JSON.parse(String(row.limits_json)) as BudgetLimitValues;
  } catch {
    throw new StorageError("corrupt", "Budget limits metadata is not valid JSON");
  }
  return {
    schemaVersion: num(row.schema_version),
    timeZone: String(row.time_zone),
    zoneRevision: num(row.zone_revision),
    pendingTimeZone: str(row.pending_time_zone),
    pendingZoneRevision: maybeNum(row.pending_zone_revision),
    limits,
    limitsRevision: num(row.limits_revision),
    revision: num(row.revision),
    highWater: maybeNum(row.clock_high_water),
    suspended: num(row.clock_suspended) === 1,
    suspendedReason: str(row.clock_suspended_reason),
    suspendedAt: maybeNum(row.clock_suspended_at),
    suspendedObserved: maybeNum(row.clock_suspended_observed),
    maxAdvanceMs: num(row.max_advance_ms),
    rollbackToleranceMs: num(row.rollback_tolerance_ms),
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
  };
}

function loadMeta(tx: LayerTx): Meta {
  const row = tx.db.prepare("SELECT * FROM budget_meta WHERE id = 1").get() as Row | undefined;
  if (!row) throw new StorageError("invalid", "Budget metadata is missing");
  const meta = metaFromRow(row);
  if (meta.schemaVersion !== BUDGET_SCHEMA_VERSION) {
    throw new StorageError("unavailable", `Unsupported budget schema version ${meta.schemaVersion}`);
  }
  return meta;
}

function loadDay(tx: LayerTx, dayId: string): DayRow | null {
  const row = tx.db.prepare("SELECT * FROM budget_day WHERE day_id = ?").get(dayId) as Row | undefined;
  return row ? dayFromRow(row) : null;
}

function dayFromRow(row: Row): DayRow {
  return {
    dayId: String(row.day_id),
    timeZone: String(row.time_zone),
    zoneRevision: num(row.zone_revision),
    startsAt: num(row.starts_at),
    endsAt: num(row.ends_at),
    state: row.state as DayRow["state"],
    transition: num(row.transition) === 1,
    openedAt: num(row.opened_at),
    closedAt: maybeNum(row.closed_at),
  };
}

function openDay(tx: LayerTx): DayRow | null {
  const row = tx.db.prepare("SELECT * FROM budget_day WHERE state = 'open'").get() as Row | undefined;
  return row ? dayFromRow(row) : null;
}

function bumpRevision(tx: LayerTx, now: number): void {
  tx.db.prepare("UPDATE budget_meta SET revision = revision + 1, updated_at = ? WHERE id = 1").run(now);
}

function resolveLimits(base: BudgetLimitValues, input: BudgetLimitsInput | undefined): BudgetLimitValues {
  const merged: BudgetLimitsInput = { ...base };
  if (input) {
    for (const key of LIMIT_KEYS) {
      const value = input[key];
      if (value === undefined) continue;
      if ((key === "observationModel" || key === "legacyDailyAttempts") && value === null) {
        merged[key] = null;
        continue;
      }
      if (!safeCount(value)) throw new StorageError("invalid", `${key} must be a non-negative safe integer`);
      merged[key] = value;
    }
  }
  const resolved = merged as BudgetLimitValues;
  for (const key of LIMIT_KEYS) {
    const value = resolved[key];
    if ((key === "observationModel" || key === "legacyDailyAttempts") && value === null) continue;
    if (!safeCount(value)) throw new StorageError("invalid", `${key} must be a non-negative safe integer`);
  }
  return { ...resolved };
}

function validateClockConfig(maxAdvanceMs: number, toleranceMs: number): void {
  if (!safeCount(maxAdvanceMs) || maxAdvanceMs < 1) throw new StorageError("invalid", "maxClockAdvanceMs must be positive");
  if (!safeCount(toleranceMs)) throw new StorageError("invalid", "clockRollbackToleranceMs must be non-negative");
}

/**
 * Create the budget tables and initialize defaults on the existing W01
 * connection. Safe to call inside every transaction; an existing store is
 * never reset or reconfigured by a later `config` argument.
 */
export function ensureBudget(tx: LayerTx, config: BudgetConfig = {}): void {
  tx.db.exec(BUDGET_SCHEMA);
  const existing = tx.db.prepare("SELECT schema_version FROM budget_meta WHERE id = 1").get() as Row | undefined;
  if (existing) {
    const version = num(existing.schema_version);
    if (version !== BUDGET_SCHEMA_VERSION) {
      throw new StorageError("unavailable", `Unsupported budget schema version ${version}`);
    }
    return;
  }
  const now = tx.now();
  const timeZone = config.timeZone ?? DEFAULT_TIME_ZONE;
  assertTimeZone(timeZone);
  const limits = resolveLimits(DEFAULT_BUDGET_LIMITS, config.limits);
  const maxAdvanceMs = config.maxClockAdvanceMs ?? DEFAULT_MAX_CLOCK_ADVANCE_MS;
  const toleranceMs = config.clockRollbackToleranceMs ?? DEFAULT_CLOCK_ROLLBACK_TOLERANCE_MS;
  validateClockConfig(maxAdvanceMs, toleranceMs);
  tx.db.prepare(`INSERT INTO budget_meta
    (id, schema_version, time_zone, zone_revision, limits_json, limits_revision, revision,
     clock_high_water, clock_suspended, max_advance_ms, rollback_tolerance_ms, created_at, updated_at)
    VALUES (1, ?, ?, 1, ?, 1, 1, ?, 0, ?, ?, ?, ?)`).run(
    BUDGET_SCHEMA_VERSION, timeZone, JSON.stringify(limits), now, maxAdvanceMs, toleranceMs, now, now,
  );
}

function uniqueDayWindow(tx: LayerTx, window: DayWindow): DayWindow {
  let candidate = window.dayId;
  let counter = 1;
  while (loadDay(tx, candidate)) {
    candidate = `${window.dayId}#${window.zoneRevision}${counter > 1 ? `-${counter}` : ""}`;
    counter++;
    if (counter > 1000) throw new StorageError("unavailable", "Cannot assign a unique quota day id");
  }
  return { ...window, dayId: candidate };
}

function insertDay(tx: LayerTx, window: DayWindow, now: number): void {
  tx.db.prepare(`INSERT INTO budget_day
    (day_id, time_zone, zone_revision, starts_at, ends_at, state, transition, opened_at)
    VALUES (?, ?, ?, ?, ?, 'open', ?, ?)`).run(
    window.dayId, window.timeZone, window.zoneRevision, window.startsAt, window.endsAt,
    window.transition ? 1 : 0, now,
  );
}

function releaseReservedForDay(tx: LayerTx, dayId: string, now: number): void {
  tx.db.prepare(`UPDATE budget_entry SET state = 'released', outcome = 'expired_unstarted',
    released_at = ?, reason = 'quota_day_closed', next_condition = 'reserve_new_step',
    updated_at = ?, revision = revision + 1
    WHERE day_id = ? AND state = 'reserved'`).run(now, now, dayId);
}

function closeDay(tx: LayerTx, day: DayRow, now: number): void {
  tx.db.prepare("UPDATE budget_day SET state = 'closed', closed_at = ? WHERE day_id = ? AND state = 'open'").run(now, day.dayId);
  releaseReservedForDay(tx, day.dayId, now);
}

/**
 * Close every elapsed day, release only reservations that never started, and
 * open the current day. A pending time-zone change takes effect at the next
 * old-day boundary as a transition day whose end is the first midnight in the
 * new zone at least 24 hours after the boundary. A forward jump never
 * backfills skipped days: at most the current day is opened.
 */
function advanceCalendar(tx: LayerTx, now: number): void {
  let meta = loadMeta(tx);
  let open = openDay(tx);
  if (!open) {
    const window = uniqueDayWindow(tx, quotaDayAt(meta.timeZone, meta.zoneRevision, now));
    insertDay(tx, window, now);
    bumpRevision(tx, now);
    return;
  }
  let guard = 0;
  while (open && open.endsAt <= now) {
    const ended = open;
    closeDay(tx, ended, now);
    bumpRevision(tx, now);
    meta = loadMeta(tx);
    const pendingZone = meta.pendingTimeZone && meta.pendingTimeZone !== meta.timeZone ? meta.pendingTimeZone : null;
    if (!pendingZone) {
      // A trusted forward jump only opens the day that contains `now`. Days
      // that elapsed while no work ran are closed history, not new quota.
      if (meta.pendingTimeZone) {
        tx.db.prepare("UPDATE budget_meta SET pending_time_zone = NULL, pending_zone_revision = NULL, updated_at = ? WHERE id = 1").run(now);
        meta = loadMeta(tx);
      }
      const target = quotaDayAt(meta.timeZone, meta.zoneRevision, now);
      if (target.startsAt >= ended.endsAt) {
        insertDay(tx, uniqueDayWindow(tx, target), now);
        bumpRevision(tx, now);
        open = openDay(tx);
        break;
      }
    }
    let window: DayWindow;
    if (pendingZone) {
      const pendingRevision = meta.pendingZoneRevision ?? meta.zoneRevision + 1;
      window = nextDayWindow(pendingZone, pendingRevision, ended.endsAt, { transition: true });
      tx.db.prepare(`UPDATE budget_meta SET time_zone = ?, zone_revision = ?, pending_time_zone = NULL,
        pending_zone_revision = NULL, updated_at = ? WHERE id = 1`).run(pendingZone, pendingRevision, now);
    } else {
      if (meta.pendingTimeZone) {
        tx.db.prepare("UPDATE budget_meta SET pending_time_zone = NULL, pending_zone_revision = NULL, updated_at = ? WHERE id = 1").run(now);
      }
      window = nextDayWindow(meta.timeZone, meta.zoneRevision, ended.endsAt, { transition: false });
    }
    insertDay(tx, uniqueDayWindow(tx, window), now);
    bumpRevision(tx, now);
    open = openDay(tx);
    guard++;
    if (guard > 10_000) throw new StorageError("unavailable", "Quota calendar failed to converge");
  }
}

/**
 * Update the trusted-clock high-water mark and advance the calendar. The
 * rollback and jump guards are deliberately monotonic: a backward clock
 * cannot reopen a day, and a jump beyond the configured bound suspends new
 * work until `resumeClock` confirms a trusted observation.
 */
function trustClock(tx: LayerTx, now: number): ClockTrust {
  const meta = loadMeta(tx);
  if (meta.suspended) return { trusted: false, reason: "clock_suspended" };
  if (meta.highWater !== null) {
    if (now < meta.highWater - meta.rollbackToleranceMs) return { trusted: false, reason: "clock_rollback" };
    if (now - meta.highWater > meta.maxAdvanceMs) {
      tx.db.prepare(`UPDATE budget_meta SET clock_suspended = 1, clock_suspended_reason = 'clock_jump',
        clock_suspended_at = ?, clock_suspended_observed = ?, revision = revision + 1, updated_at = ? WHERE id = 1`)
        .run(now, now, now);
      return { trusted: false, reason: "clock_jump" };
    }
  }
  const open = openDay(tx);
  if (open && now < open.startsAt) return { trusted: false, reason: "clock_rollback" };
  if (meta.highWater === null || now > meta.highWater) {
    tx.db.prepare("UPDATE budget_meta SET clock_high_water = ?, revision = revision + 1, updated_at = ? WHERE id = 1").run(now, now);
  }
  advanceCalendar(tx, now);
  return { trusted: true, reason: null };
}

function clockFrom(meta: Meta, now: number, trust: ClockTrust): BudgetClock {
  return {
    timeZone: meta.timeZone,
    zoneRevision: meta.zoneRevision,
    pendingTimeZone: meta.pendingTimeZone,
    highWater: meta.highWater,
    suspended: meta.suspended,
    reason: trust.reason ?? (meta.suspended ? meta.suspendedReason : null),
    suspendedAt: meta.suspendedAt,
    trusted: trust.trusted,
    checkedAt: now,
  };
}

function entryFromRow(row: Row): BudgetEntry {
  return {
    jobId: String(row.job_id),
    stepId: String(row.step_id),
    meter: row.meter as ReserveMeter,
    kind: String(row.kind),
    count: num(row.count),
    dayId: String(row.day_id),
    timeZone: String(row.time_zone),
    zoneRevision: num(row.zone_revision),
    state: row.state as BudgetEntry["state"],
    outcome: str(row.outcome),
    claimEpoch: num(row.claim_epoch),
    reservedAt: num(row.reserved_at),
    startedAt: maybeNum(row.started_at),
    settledAt: maybeNum(row.settled_at),
    releasedAt: maybeNum(row.released_at),
    updatedAt: num(row.updated_at),
    revision: num(row.revision),
    provider: str(row.provider),
    model: str(row.model),
    inputTokens: maybeNum(row.input_tokens),
    outputTokens: maybeNum(row.output_tokens),
    cacheReadTokens: maybeNum(row.cache_read_tokens),
    cacheWriteTokens: maybeNum(row.cache_write_tokens),
    costUsd: str(row.cost_usd),
    costUnknown: num(row.cost_unknown) === 1,
    usageUnknown: num(row.usage_unknown) === 1,
    attemptRef: str(row.attempt_ref),
    reason: str(row.reason),
    nextCondition: str(row.next_condition),
  };
}

function readEntry(tx: LayerTx, key: StepKey): BudgetEntry | null {
  const row = tx.db.prepare("SELECT * FROM budget_entry WHERE job_id = ? AND step_id = ? AND meter = ?")
    .get(key.jobId, key.stepId, key.meter) as Row | undefined;
  return row ? entryFromRow(row) : null;
}

function readEntryByAttemptRef(tx: LayerTx, attemptRef: string): BudgetEntry | null {
  const row = tx.db.prepare("SELECT * FROM budget_entry WHERE attempt_ref = ? LIMIT 1").get(attemptRef) as Row | undefined;
  return row ? entryFromRow(row) : null;
}

function normalizeKey(input: StepKey): StepKey {
  return { jobId: nonEmpty(input.jobId, "jobId"), stepId: nonEmpty(input.stepId, "stepId"), meter: input.meter };
}

function assertReserveMeter(meter: unknown): ReserveMeter {
  if (typeof meter !== "string" || !(RESERVE_METERS as readonly string[]).includes(meter)) {
    throw new StorageError("invalid", "Unknown budget meter");
  }
  return meter as ReserveMeter;
}

function resultBase(meta: Meta, dayId: string | null): BudgetCommandResult {
  return {
    outcome: "applied",
    reason: null,
    currentRevision: meta.revision,
    dayId,
    zoneRevision: meta.zoneRevision,
    limitsRevision: meta.limitsRevision,
    nextCondition: null,
  };
}

function effectiveAttemptLimit(limits: BudgetLimitValues): number {
  return limits.legacyDailyAttempts === null ? limits.openingAttempt : Math.min(limits.openingAttempt, limits.legacyDailyAttempts);
}

function limitFor(meter: Meter, limits: BudgetLimitValues): number | null {
  switch (meter) {
    case "research_model": return limits.researchModel;
    case "opening_model": return limits.openingModel;
    case "planned_model": return limits.plannedModel;
    case "external_read": return limits.externalRead;
    case "opening_attempt": return effectiveAttemptLimit(limits);
    case "observation_model": return limits.observationModel;
  }
}

interface MeterState {
  reserved: number;
  started: number;
  settled: number;
  unknown: number;
  released: number;
  unknownCostCount: number;
}

function emptyState(): MeterState {
  return { reserved: 0, started: 0, settled: 0, unknown: 0, released: 0, unknownCostCount: 0 };
}

function usageFromState(tx: LayerTx, meta: Meta, day: DayRow | null, meter: Meter, state: MeterState, otherUsed: number): MeterUsage {
  const ledgerUsed = state.reserved + state.started + state.settled + state.unknown;
  const used = ledgerUsed + otherUsed;
  const limit = limitFor(meter, meta.limits);
  const ownRemaining = limit === null ? null : Math.max(0, limit - used);
  return {
    meter,
    dayId: day?.dayId ?? "",
    limit,
    ownRemaining,
    remaining: ownRemaining,
    reserved: state.reserved,
    started: state.started,
    settled: state.settled,
    unknown: state.unknown,
    released: state.released,
    ledgerUsed,
    otherUsed,
    used,
    unknownCost: state.unknownCostCount > 0,
    unknownCostCount: state.unknownCostCount,
  };
}

function computeMeterUsages(tx: LayerTx, meta: Meta, day: DayRow | null): Record<Meter, MeterUsage> {
  const states = new Map<ReserveMeter, MeterState>();
  for (const meter of RESERVE_METERS) states.set(meter, emptyState());
  if (day) {
    const entries = tx.db.prepare("SELECT * FROM budget_entry WHERE day_id = ?").all(day.dayId) as Row[];
    for (const row of entries) {
      const meter = String(row.meter) as ReserveMeter;
      const state = states.get(meter);
      if (!state) continue;
      const count = num(row.count);
      switch (String(row.state)) {
        case "reserved": state.reserved += count; break;
        case "started": state.started += count; break;
        case "settled": state.settled += count; break;
        case "unknown": state.unknown += count; break;
        case "released": state.released += count; break;
        default: break;
      }
      if ((String(row.state) === "settled" || String(row.state) === "unknown") && num(row.cost_unknown) === 1) {
        state.unknownCostCount += 1;
      }
    }
  }
  const carried = new Map<ReserveMeter, number>();
  if (day) {
    const rows = tx.db.prepare("SELECT meter, count FROM budget_carry WHERE day_id = ?").all(day.dayId) as Row[];
    for (const row of rows) carried.set(String(row.meter) as ReserveMeter, num(row.count));
  }
  let attemptOther = 0;
  if (day) {
    if (tableExists(tx.db, "opening_attempt")) {
      const row = tx.db.prepare(`SELECT count(*) AS n FROM opening_attempt WHERE day_id = ?
        AND attempt_id NOT IN (SELECT attempt_ref FROM budget_entry WHERE meter = 'opening_attempt' AND attempt_ref IS NOT NULL)`)
        .get(day.dayId) as Row;
      attemptOther += num(row.n);
    }
    if (tableExists(tx.db, "legacy_preview_attempt")) {
      const row = tx.db.prepare("SELECT count(*) AS n FROM legacy_preview_attempt WHERE localDay = ?").get(day.dayId) as Row;
      attemptOther += num(row.n);
    }
  }
  const byMeter = {} as Record<Meter, MeterUsage>;
  for (const meter of RESERVE_METERS) {
    const other = (carried.get(meter) ?? 0) + (meter === "opening_attempt" ? attemptOther : 0);
    byMeter[meter] = usageFromState(tx, meta, day, meter, states.get(meter) ?? emptyState(), other);
  }
  const research = byMeter.research_model;
  const opening = byMeter.opening_model;
  const plannedState: MeterState = {
    reserved: research.reserved + opening.reserved,
    started: research.started + opening.started,
    settled: research.settled + opening.settled,
    unknown: research.unknown + opening.unknown,
    released: research.released + opening.released,
    unknownCostCount: research.unknownCostCount + opening.unknownCostCount,
  };
  const planned = usageFromState(tx, meta, day, "planned_model", plannedState, research.otherUsed + opening.otherUsed);
  byMeter.planned_model = planned;
  // A sub-meter's real availability is also bounded by the shared planned total.
  for (const meter of ["research_model", "opening_model"] as const) {
    const sub = byMeter[meter];
    if (planned.remaining !== null) {
      sub.remaining = sub.ownRemaining === null ? planned.remaining : Math.min(sub.ownRemaining, planned.remaining);
    }
  }
  return byMeter;
}

function zeroDayMeters(meta: Meta, dayId: string): Record<Meter, MeterUsage> {
  const empty = {} as Record<Meter, MeterUsage>;
  for (const meter of METERS) {
    const limit = limitFor(meter, meta.limits);
    empty[meter] = {
      meter, dayId, limit, ownRemaining: limit, remaining: limit,
      reserved: 0, started: 0, settled: 0, unknown: 0, released: 0,
      ledgerUsed: 0, otherUsed: 0, used: 0, unknownCost: false, unknownCostCount: 0,
    };
  }
  return empty;
}

function buildUsage(
  tx: LayerTx, meta: Meta, active: DayRow | null, target: DayRow | null, queryDayId: string | null | undefined,
  now: number, trust: ClockTrust, selected?: readonly Meter[],
): BudgetUsage {
  const dayId = target?.dayId ?? queryDayId ?? active?.dayId ?? null;
  const byMeter = target ? computeMeterUsages(tx, meta, target) : zeroDayMeters(meta, dayId ?? "");
  if (!target) {
    const planned = byMeter.planned_model;
    for (const meter of ["research_model", "opening_model"] as const) {
      const sub = byMeter[meter];
      if (planned.remaining !== null) sub.remaining = sub.ownRemaining === null ? planned.remaining : Math.min(sub.ownRemaining, planned.remaining);
    }
  }
  const wanted = selected && selected.length ? selected : METERS;
  for (const meter of wanted) {
    if (!(METERS as readonly string[]).includes(meter)) throw new StorageError("invalid", "Unknown budget meter in query");
  }
  const unknownCost = METERS.some((meter) => byMeter[meter].unknownCost);
  return {
    revision: meta.revision,
    limitsRevision: meta.limitsRevision,
    zoneRevision: meta.zoneRevision,
    limits: { ...meta.limits },
    timeZone: meta.timeZone,
    pendingTimeZone: meta.pendingTimeZone,
    activeDayId: active?.dayId ?? null,
    dayId,
    day: target ? iso(target) : null,
    byMeter,
    meters: wanted.map((meter) => byMeter[meter]),
    unknownCost,
    clock: clockFrom(meta, now, trust),
  };
}

function queryUsage(tx: LayerTx, query: UsageQuery = {}, config: BudgetConfig = {}): BudgetUsage {
  ensureBudget(tx, config);
  const now = tx.now();
  const trust = trustClock(tx, now);
  const meta = loadMeta(tx);
  const active = openDay(tx);
  const target = query.dayId ? loadDay(tx, query.dayId) : active;
  return buildUsage(tx, meta, active, target, query.dayId ?? null, now, trust, query.meters);
}

/** Report usage for the active quota day, or for a named historical day. */
export function usage(tx: LayerTx, query: UsageQuery = {}, config: BudgetConfig = {}): BudgetUsage {
  return queryUsage(tx, query, config);
}

/** Alias of `usage`; status also exposes the clock and current limit summaries. */
export function status(tx: LayerTx, query: UsageQuery = {}, config: BudgetConfig = {}): BudgetUsage {
  return queryUsage(tx, query, config);
}

function quotaDenial(
  meta: Meta, day: DayRow, byMeter: Record<Meter, MeterUsage>, meter: ReserveMeter, count: number,
): { deniedBy: Meter; reason: string; nextCondition: string } | null {
  const usage = byMeter[meter];
  const limit = usage.limit;
  if (limit === null) return null;
  if (limit === 0) return { deniedBy: meter, reason: "meter_disabled", nextCondition: "enable_or_raise_limit" };
  if (usage.used + count > limit) return { deniedBy: meter, reason: `limit_${meter}`, nextCondition: "next_quota_day" };
  if (meter === "research_model" || meter === "opening_model") {
    const planned = byMeter.planned_model;
    if (planned.limit !== null) {
      if (planned.limit === 0) return { deniedBy: "planned_model", reason: "meter_disabled", nextCondition: "enable_or_raise_limit" };
      if (planned.used + count > planned.limit) {
        return { deniedBy: "planned_model", reason: "limit_planned_model", nextCondition: "next_quota_day" };
      }
    }
  }
  return null;
}

function replayResult(
  tx: LayerTx, meta: Meta, entry: BudgetEntry, selectedDay: DayRow, requested: Meter,
): ReserveResult {
  const byMeter = computeMeterUsages(tx, meta, selectedDay);
  const base = resultBase(meta, entry.dayId);
  if (entry.state === "released") {
    return {
      ...base, outcome: "denied", reason: "step_released", nextCondition: "reserve_new_step",
      entry, usage: byMeter[requested], planned: byMeter.planned_model, deniedBy: null,
    };
  }
  return {
    ...base, outcome: "duplicate", reason: `step_already_${entry.state}`, nextCondition: null,
    entry, usage: byMeter[requested], planned: byMeter.planned_model, deniedBy: null,
  };
}

/**
 * Reserve one or more units for a unique step key in the caller's existing
 * transaction. The check `reserved + started + settled + unknown + count <=
 * limit` runs against the active day, the meter's own limit and the shared
 * planned-model total. A replay returns the original entry and never charges
 * or reserves again.
 */
export function reserve(tx: LayerTx, input: ReserveInput, config: BudgetConfig = {}): ReserveResult {
  ensureBudget(tx, config);
  const now = tx.now();
  if (String(input.meter) === "planned_model") {
    const meta = loadMeta(tx);
    const active = openDay(tx);
    return {
      ...resultBase(meta, active?.dayId ?? null), outcome: "invalid", reason: "aggregate_meter",
      nextCondition: "reserve_research_or_opening_model", entry: null, usage: null, planned: null, deniedBy: null,
    };
  }
  const meter = assertReserveMeter(input.meter);
  const key = normalizeKey({ ...input, meter });
  const count = input.count === undefined ? 1 : positiveInt(input.count, "count");
  const claimEpoch = optionalPositiveInt(input.claimEpoch, "claimEpoch") ?? 1;
  const kind = input.kind === undefined ? meter : nonEmpty(input.kind, "kind");
  const attemptRef = input.attemptRef === undefined ? null : nonEmpty(input.attemptRef, "attemptRef");

  const trust = trustClock(tx, now);
  let meta = loadMeta(tx);
  let active = openDay(tx);
  if (!trust.trusted) {
    const target = active;
    const byMeter = target ? computeMeterUsages(tx, meta, target) : null;
    return {
      ...resultBase(meta, target?.dayId ?? null), outcome: "denied", reason: trust.reason,
      nextCondition: trust.reason === "clock_suspended" || trust.reason === "clock_jump" ? "reconcile_clock" : "clock_recovers",
      entry: null, usage: byMeter ? byMeter[meter] : null, planned: byMeter?.planned_model ?? null, deniedBy: null,
    };
  }

  const existing = readEntry(tx, key);
  if (existing) {
    const existingDay = loadDay(tx, existing.dayId);
    if (!existingDay) throw new StorageError("corrupt", "Budget entry references a missing day");
    return replayResult(tx, meta, existing, existingDay, meter);
  }
  if (attemptRef) {
    const byRef = readEntryByAttemptRef(tx, attemptRef);
    if (byRef) {
      const refDay = loadDay(tx, byRef.dayId);
      if (!refDay) throw new StorageError("corrupt", "Budget entry references a missing day");
      return replayResult(tx, meta, byRef, refDay, meter);
    }
  }
  if (!active) throw new StorageError("corrupt", "The active quota day is missing");
  const byMeter = computeMeterUsages(tx, meta, active);
  const denial = quotaDenial(meta, active, byMeter, meter, count);
  if (denial) {
    return {
      ...resultBase(meta, active.dayId), outcome: "denied", reason: denial.reason, nextCondition: denial.nextCondition,
      entry: null, usage: byMeter[meter], planned: byMeter.planned_model, deniedBy: denial.deniedBy,
    };
  }

  const consumed = meter === "opening_attempt";
  const state = consumed ? "settled" : "reserved";
  const outcome = consumed ? "consumed" : null;
  tx.db.prepare(`INSERT INTO budget_entry
    (job_id, step_id, meter, kind, count, day_id, time_zone, zone_revision, state, outcome, claim_epoch,
     reserved_at, started_at, settled_at, updated_at, revision, cost_unknown, usage_unknown, attempt_ref)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, ?)`).run(
    key.jobId, key.stepId, meter, kind, count, active.dayId, active.timeZone, active.zoneRevision, state, outcome,
    claimEpoch, now, consumed ? now : null, consumed ? now : null, now, attemptRef,
  );
  bumpRevision(tx, now);
  meta = loadMeta(tx);
  const entry = readEntry(tx, key);
  const after = computeMeterUsages(tx, meta, active);
  return {
    ...resultBase(meta, active.dayId), outcome: "applied", reason: null, nextCondition: null,
    entry, usage: after[meter], planned: after.planned_model, deniedBy: null,
  };
}

function checkClaimEpoch(entry: BudgetEntry, claimEpoch: number | undefined): boolean {
  return claimEpoch === undefined || entry.claimEpoch === claimEpoch;
}

/**
 * Persist `started` before the caller performs external I/O. Only the
 * current, trusted quota day can start a reservation. A reservation from an
 * elapsed day is released here (it is provably unstarted) and reported stale.
 */
export function start(tx: LayerTx, input: StepKey & { claimEpoch?: number }, config: BudgetConfig = {}): BudgetEntryResult {
  ensureBudget(tx, config);
  const meter = assertReserveMeter(input.meter);
  const key = normalizeKey({ ...input, meter });
  const claimEpoch = optionalPositiveInt(input.claimEpoch, "claimEpoch");
  const now = tx.now();
  const trust = trustClock(tx, now);
  let meta = loadMeta(tx);
  const entry = readEntry(tx, key);
  const baseDayId = entry?.dayId ?? openDay(tx)?.dayId ?? null;
  if (!trust.trusted) {
    return { ...resultBase(meta, baseDayId), outcome: "denied", reason: trust.reason,
      nextCondition: trust.reason === "clock_suspended" || trust.reason === "clock_jump" ? "reconcile_clock" : "clock_recovers", entry };
  }
  if (!entry) return { ...resultBase(meta, baseDayId), outcome: "invalid", reason: "unknown_entry", entry: null };
  if (!checkClaimEpoch(entry, claimEpoch)) {
    return { ...resultBase(meta, entry.dayId), outcome: "stale", reason: "claim_epoch", entry };
  }
  if (entry.state === "started") {
    return { ...resultBase(meta, entry.dayId), outcome: "duplicate", reason: "already_started", entry };
  }
  if (entry.state === "settled") {
    return { ...resultBase(meta, entry.dayId), outcome: "invalid", reason: "already_settled", entry };
  }
  if (entry.state === "unknown") {
    return { ...resultBase(meta, entry.dayId), outcome: "invalid", reason: "already_unknown", entry };
  }
  if (entry.state === "released") {
    return { ...resultBase(meta, entry.dayId), outcome: "stale",
      reason: entry.outcome === "expired_unstarted" ? "reservation_expired" : "entry_released",
      nextCondition: "reserve_new_step", entry };
  }
  const active = openDay(tx);
  if (!active || active.dayId !== entry.dayId || now >= active.endsAt) {
    // `trustClock` normally releases this entry already; keep the guard for
    // an inconsistent calendar or a clock observation inside a closed day.
    releaseReservedForDay(tx, entry.dayId, now);
    bumpRevision(tx, now);
    meta = loadMeta(tx);
    return { ...resultBase(meta, entry.dayId), outcome: "stale", reason: "reservation_expired",
      nextCondition: "reserve_new_step", entry: readEntry(tx, key) };
  }
  tx.db.prepare(`UPDATE budget_entry SET state = 'started', started_at = ?, updated_at = ?, revision = revision + 1
    WHERE job_id = ? AND step_id = ? AND meter = ? AND state = 'reserved'`).run(now, now, key.jobId, key.stepId, key.meter);
  bumpRevision(tx, now);
  meta = loadMeta(tx);
  return { ...resultBase(meta, entry.dayId), outcome: "applied", reason: null, nextCondition: null, entry: readEntry(tx, key) };
}

function normalizeCost(value: number | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) throw new StorageError("invalid", "costUsd must be finite and non-negative");
    return String(value);
  }
  if (typeof value !== "string" || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) {
    throw new StorageError("invalid", "costUsd must be a non-negative decimal string");
  }
  return value;
}

function normalizeTokens(value: number | null | undefined, name: string): number | null {
  if (value === null || value === undefined) return null;
  if (!safeCount(value)) throw new StorageError("invalid", `${name} must be a non-negative safe integer or null`);
  return value;
}

interface ReceiptFields {
  provider: string | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costUsd: string | null;
  costUnknown: boolean;
  usageUnknown: boolean;
}

function receiptFrom(input: SettleInput): ReceiptFields {
  const provider = input.provider === undefined || input.provider === null ? null : nonEmpty(input.provider, "provider");
  const model = input.model === undefined || input.model === null ? null : nonEmpty(input.model, "model");
  const tokens = {
    inputTokens: normalizeTokens(input.inputTokens, "inputTokens"),
    outputTokens: normalizeTokens(input.outputTokens, "outputTokens"),
    cacheReadTokens: normalizeTokens(input.cacheReadTokens, "cacheReadTokens"),
    cacheWriteTokens: normalizeTokens(input.cacheWriteTokens, "cacheWriteTokens"),
  };
  const costUsd = normalizeCost(input.costUsd);
  const fieldsMissing = provider === null || model === null ||
    tokens.inputTokens === null || tokens.outputTokens === null ||
    tokens.cacheReadTokens === null || tokens.cacheWriteTokens === null;
  return {
    provider, model, ...tokens, costUsd,
    costUnknown: input.costUnknown === true || costUsd === null,
    usageUnknown: input.usageUnknown === true || fieldsMissing,
  };
}

function releaseInternal(
  tx: LayerTx, entry: BudgetEntry, claimEpoch: number | undefined, reason: string | null, now: number,
): BudgetEntryResult {
  if (!checkClaimEpoch(entry, claimEpoch)) {
    return { ...resultBase(loadMeta(tx), entry.dayId), outcome: "stale", reason: "claim_epoch", entry };
  }
  if (entry.state === "released") {
    return { ...resultBase(loadMeta(tx), entry.dayId), outcome: "duplicate", reason: "already_released", entry };
  }
  if (entry.state !== "reserved") {
    return { ...resultBase(loadMeta(tx), entry.dayId), outcome: "invalid", reason: "not_releasable",
      nextCondition: entry.state === "unknown" ? "reconcile_unknown_usage" : null, entry };
  }
  tx.db.prepare(`UPDATE budget_entry SET state = 'released', outcome = 'released', released_at = ?,
    reason = ?, next_condition = 'reserve_new_step', updated_at = ?, revision = revision + 1
    WHERE job_id = ? AND step_id = ? AND meter = ? AND state = 'reserved'`)
    .run(now, reason, now, entry.jobId, entry.stepId, entry.meter);
  bumpRevision(tx, now);
  const key: StepKey = { jobId: entry.jobId, stepId: entry.stepId, meter: entry.meter };
  return { ...resultBase(loadMeta(tx), entry.dayId), outcome: "applied", reason: null, nextCondition: null,
    entry: readEntry(tx, key) };
}

/**
 * Release a reservation only when it is provably unstarted. The public entry
 * point is `release`; `settle` with outcome `released` has the same guarded
 * behaviour for W01 `settleJob` parity.
 */
export function release(tx: LayerTx, input: ReleaseInput, config: BudgetConfig = {}): BudgetEntryResult {
  ensureBudget(tx, config);
  const meter = assertReserveMeter(input.meter);
  const key = normalizeKey({ ...input, meter });
  const claimEpoch = optionalPositiveInt(input.claimEpoch, "claimEpoch");
  const reason = input.reason === undefined || input.reason === null ? null : nonEmpty(input.reason, "reason");
  const now = tx.now();
  const entry = readEntry(tx, key);
  if (!entry) {
    const meta = loadMeta(tx);
    return { ...resultBase(meta, openDay(tx)?.dayId ?? null), outcome: "invalid", reason: "unknown_entry", entry: null };
  }
  return releaseInternal(tx, entry, claimEpoch, reason, now);
}

const SETTLE_OUTCOMES: readonly SettleOutcome[] = ["accepted", "failed", "stale", "unknown", "released"];

/**
 * Record the one final result for a started step, or a late receipt for an
 * unknown step. The quota day never changes. Missing provider/model/token or
 * cost fields are stored as NULL plus an unknown flag, never as zero. A
 * second settlement returns the original entry as a duplicate.
 */
export function settle(tx: LayerTx, input: SettleInput, config: BudgetConfig = {}): BudgetEntryResult {
  ensureBudget(tx, config);
  const meter = assertReserveMeter(input.meter);
  const key = normalizeKey({ ...input, meter });
  if (!SETTLE_OUTCOMES.includes(input.outcome)) throw new StorageError("invalid", "Unknown settle outcome");
  const claimEpoch = optionalPositiveInt(input.claimEpoch, "claimEpoch");
  const now = tx.now();
  const entry = readEntry(tx, key);
  if (!entry) {
    const meta = loadMeta(tx);
    return { ...resultBase(meta, openDay(tx)?.dayId ?? null), outcome: "invalid", reason: "unknown_entry", entry: null };
  }
  if (!checkClaimEpoch(entry, claimEpoch)) {
    return { ...resultBase(loadMeta(tx), entry.dayId), outcome: "stale", reason: "claim_epoch", entry };
  }
  if (input.outcome === "released") {
    const reason = input.reason === undefined || input.reason === null ? null : nonEmpty(input.reason, "reason");
    return releaseInternal(tx, entry, claimEpoch, reason, now);
  }
  if (entry.state === "settled") {
    return { ...resultBase(loadMeta(tx), entry.dayId), outcome: "duplicate", reason: "already_settled", entry };
  }
  if (entry.state === "released") {
    return { ...resultBase(loadMeta(tx), entry.dayId), outcome: "invalid", reason: "already_released", entry };
  }
  if (entry.state === "unknown" && input.outcome === "unknown") {
    return { ...resultBase(loadMeta(tx), entry.dayId), outcome: "duplicate", reason: "already_unknown", entry };
  }
  if (entry.state === "reserved") {
    return { ...resultBase(loadMeta(tx), entry.dayId), outcome: "invalid", reason: "not_started",
      nextCondition: "start_or_release", entry };
  }
  const receipt = receiptFrom(input);
  const nextState = input.outcome === "unknown" ? "unknown" : "settled";
  const reason = input.reason === undefined || input.reason === null ? null : nonEmpty(input.reason, "reason");
  const nextCondition = input.nextCondition === undefined ? null : input.nextCondition;
  tx.db.prepare(`UPDATE budget_entry SET state = ?, outcome = ?, provider = ?, model = ?,
    input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?, cost_usd = ?,
    cost_unknown = ?, usage_unknown = ?, reason = ?, next_condition = ?, settled_at = ?, updated_at = ?, revision = revision + 1
    WHERE job_id = ? AND step_id = ? AND meter = ?`).run(
    nextState, input.outcome, receipt.provider, receipt.model, receipt.inputTokens, receipt.outputTokens,
    receipt.cacheReadTokens, receipt.cacheWriteTokens, receipt.costUsd, receipt.costUnknown ? 1 : 0,
    receipt.usageUnknown ? 1 : 0, reason, nextCondition, now, now, key.jobId, key.stepId, key.meter,
  );
  bumpRevision(tx, now);
  return { ...resultBase(loadMeta(tx), entry.dayId), outcome: "applied", reason: null, nextCondition, entry: readEntry(tx, key) };
}

/**
 * Startup recovery: every step still `started` in this store cannot be
 * proven to have completed, so it becomes `unknown` and keeps occupying its
 * original day. It is never automatically refunded or re-run.
 */
export function recoverStarted(tx: LayerTx, config: BudgetConfig = {}): BudgetCommandResult & {
  recovered: number;
  entries: BudgetEntry[];
} {
  ensureBudget(tx, config);
  const now = tx.now();
  const started = tx.db.prepare("SELECT * FROM budget_entry WHERE state = 'started'").all() as Row[];
  if (started.length > 0) {
    tx.db.prepare(`UPDATE budget_entry SET state = 'unknown', outcome = 'unknown',
      cost_unknown = 1, usage_unknown = 1, next_condition = 'reconcile_started_step',
      updated_at = ?, revision = revision + 1
      WHERE state = 'started'`).run(now);
    bumpRevision(tx, now);
  }
  const meta = loadMeta(tx);
  const entries = tx.db.prepare("SELECT * FROM budget_entry WHERE state = 'unknown' ORDER BY day_id, job_id, step_id, meter")
    .all() as Row[];
  return {
    ...resultBase(meta, openDay(tx)?.dayId ?? null),
    outcome: started.length > 0 ? "applied" : "duplicate",
    reason: started.length > 0 ? null : "no_started_steps",
    recovered: started.length,
    entries: entries.map(entryFromRow),
  };
}

/** Alias used in host documentation for `recoverStarted`. */
export function markStartedUnknown(tx: LayerTx, config: BudgetConfig = {}): ReturnType<typeof recoverStarted> {
  return recoverStarted(tx, config);
}

/**
 * Update limits, storage bounds or the locked time zone. Raising a limit
 * keeps and reuses existing counters; lowering affects the next reservation
 * immediately. A time-zone change is pending until the next old-day boundary.
 */
export function configureBudget(tx: LayerTx, input: ConfigureBudgetInput, config: BudgetConfig = {}): BudgetCommandResult {
  ensureBudget(tx, config);
  const now = tx.now();
  let meta = loadMeta(tx);
  const nextLimits = input.limits ? resolveLimits(meta.limits, input.limits) : { ...meta.limits };
  let nextZone = meta.timeZone;
  let nextZoneRevision = meta.zoneRevision;
  let nextPendingZone = meta.pendingTimeZone;
  let nextPendingRevision = meta.pendingZoneRevision;
  let nextMaxAdvance = meta.maxAdvanceMs;
  let nextTolerance = meta.rollbackToleranceMs;
  let changed = false;
  if (JSON.stringify(nextLimits) !== JSON.stringify(meta.limits)) changed = true;
  if (input.timeZone !== undefined) {
    assertTimeZone(input.timeZone);
    const hasDays = (tx.db.prepare("SELECT count(*) AS n FROM budget_day").get() as Row).n;
    if (num(hasDays) === 0) {
      if (input.timeZone !== meta.timeZone) {
        nextZone = input.timeZone;
        nextZoneRevision = meta.zoneRevision + 1;
        nextPendingZone = null;
        nextPendingRevision = null;
        changed = true;
      }
    } else {
      // The request may be the first budget operation after midnight, and it
      // may even name the current zone to cancel a pending change. Reconcile
      // elapsed days under the current configuration before deciding whether
      // that pending change already became due. A clock rollback/jump must
      // never be bypassed by configuring a zone.
      const trust = trustClock(tx, now);
      meta = loadMeta(tx);
      if (!trust.trusted) {
        return {
          ...resultBase(meta, openDay(tx)?.dayId ?? null), outcome: "denied", reason: trust.reason,
          nextCondition: trust.reason === "clock_suspended" || trust.reason === "clock_jump"
            ? "reconcile_clock" : "clock_recovers",
        };
      }
      nextZone = meta.timeZone;
      nextZoneRevision = meta.zoneRevision;
      nextPendingZone = meta.pendingTimeZone;
      nextPendingRevision = meta.pendingZoneRevision;
      if (input.timeZone === meta.timeZone) {
        if (meta.pendingTimeZone !== null) {
          nextPendingZone = null;
          nextPendingRevision = null;
          changed = true;
        }
      } else if (meta.pendingTimeZone !== input.timeZone) {
        nextPendingZone = input.timeZone;
        nextPendingRevision = meta.zoneRevision + 1;
        changed = true;
      }
    }
  }
  if (input.maxClockAdvanceMs !== undefined) {
    if (!safeCount(input.maxClockAdvanceMs) || input.maxClockAdvanceMs < 1) {
      throw new StorageError("invalid", "maxClockAdvanceMs must be positive");
    }
    if (input.maxClockAdvanceMs !== meta.maxAdvanceMs) { nextMaxAdvance = input.maxClockAdvanceMs; changed = true; }
  }
  if (input.clockRollbackToleranceMs !== undefined) {
    if (!safeCount(input.clockRollbackToleranceMs)) throw new StorageError("invalid", "clockRollbackToleranceMs must be non-negative");
    if (input.clockRollbackToleranceMs !== meta.rollbackToleranceMs) {
      nextTolerance = input.clockRollbackToleranceMs; changed = true;
    }
  }
  if (!changed) {
    return { ...resultBase(meta, openDay(tx)?.dayId ?? null), outcome: "duplicate", reason: "no_change" };
  }
  tx.db.prepare(`UPDATE budget_meta SET time_zone = ?, zone_revision = ?, pending_time_zone = ?, pending_zone_revision = ?,
    limits_json = ?, limits_revision = limits_revision + ?, max_advance_ms = ?, rollback_tolerance_ms = ?,
    revision = revision + 1, updated_at = ? WHERE id = 1`).run(
    nextZone, nextZoneRevision, nextPendingZone, nextPendingRevision, JSON.stringify(nextLimits),
    JSON.stringify(nextLimits) !== JSON.stringify(meta.limits) ? 1 : 0, nextMaxAdvance, nextTolerance, now,
  );
  const updated = loadMeta(tx);
  return { ...resultBase(updated, openDay(tx)?.dayId ?? null), outcome: "applied", reason: null };
}

/**
 * Clear a clock trust suspension after the host has reconciled time. Time
 * may be ahead of the old high-water mark; skipped days are never recreated
 * and no quota is backfilled.
 */
export function resumeClock(tx: LayerTx, input: ResumeClockInput, config: BudgetConfig = {}): BudgetCommandResult & { clock: BudgetClock } {
  ensureBudget(tx, config);
  const observedAt = nonNegativeInt(input.observedAt, "observedAt");
  let meta = loadMeta(tx);
  const now = tx.now();
  if (meta.highWater !== null && observedAt < meta.highWater - meta.rollbackToleranceMs) {
    return { ...resultBase(meta, openDay(tx)?.dayId ?? null), outcome: "denied", reason: "clock_rollback",
      nextCondition: "clock_recovers", clock: clockFrom(meta, now, { trusted: false, reason: "clock_rollback" }) };
  }
  if (!meta.suspended && (meta.highWater === null || observedAt <= meta.highWater)) {
    const rolledBack = meta.highWater !== null && now < meta.highWater - meta.rollbackToleranceMs;
    return { ...resultBase(meta, openDay(tx)?.dayId ?? null), outcome: "duplicate", reason: "clock_already_trusted",
      clock: clockFrom(meta, now, rolledBack ? { trusted: false, reason: "clock_rollback" } : { trusted: true, reason: null }) };
  }
  const highWater = meta.highWater === null ? observedAt : Math.max(meta.highWater, observedAt);
  tx.db.prepare(`UPDATE budget_meta SET clock_high_water = ?, clock_suspended = 0, clock_suspended_reason = NULL,
    clock_suspended_at = NULL, clock_suspended_observed = NULL, revision = revision + 1, updated_at = ? WHERE id = 1`)
    .run(highWater, now);
  advanceCalendar(tx, observedAt);
  meta = loadMeta(tx);
  return { ...resultBase(meta, openDay(tx)?.dayId ?? null), outcome: "applied", reason: "clock_reconciled",
    clock: clockFrom(meta, now, { trusted: true, reason: null }) };
}

function bindingFingerprint(scopeRef: string, bindingEpoch: string): string {
  return createHash("sha256").update(JSON.stringify(["lulu.budget.carry.v1", scopeRef, bindingEpoch])).digest("hex");
}

/** Export the active day's non-content counters for a re-pairing migration. */
export function exportCarry(tx: LayerTx, config: BudgetConfig = {}): BudgetCarrySummary {
  ensureBudget(tx, config);
  const now = tx.now();
  const trust = trustClock(tx, now);
  if (!trust.trusted) throw new StorageError("unavailable", `Clock is not trusted: ${trust.reason ?? "unknown"}`);
  const meta = loadMeta(tx);
  const day = openDay(tx);
  if (!day) throw new StorageError("invalid", "No active quota day");
  const byMeter = computeMeterUsages(tx, meta, day);
  return {
    format: BUDGET_CARRY_FORMAT,
    sourceFingerprint: bindingFingerprint(tx.scopeRef, tx.bindingEpoch),
    capturedAt: now,
    day: {
      dayId: day.dayId, timeZone: day.timeZone, zoneRevision: day.zoneRevision,
      startsAt: day.startsAt, endsAt: day.endsAt,
    },
    counts: {
      research_model: byMeter.research_model.used,
      opening_model: byMeter.opening_model.used,
      external_read: byMeter.external_read.used,
      opening_attempt: byMeter.opening_attempt.used,
      observation_model: byMeter.observation_model.used,
    },
  };
}

function validCarry(value: unknown): value is BudgetCarrySummary {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.format !== BUDGET_CARRY_FORMAT) return false;
  if (typeof candidate.sourceFingerprint !== "string" || candidate.sourceFingerprint.length < 16) return false;
  if (!safeCount(candidate.capturedAt)) return false;
  const day = candidate.day as Record<string, unknown> | null;
  const counts = candidate.counts as Record<string, unknown> | null;
  if (!day || typeof day !== "object" || !counts || typeof counts !== "object") return false;
  if (typeof day.dayId !== "string" || typeof day.timeZone !== "string") return false;
  if (!safeCount(day.zoneRevision) || !safeCount(day.startsAt) || !safeCount(day.endsAt) || day.endsAt <= day.startsAt) return false;
  for (const meter of RESERVE_METERS) if (!safeCount(counts[meter])) return false;
  return true;
}

/**
 * Adopt another binding's non-content counters into the matching active day.
 * A mismatched day or window is refused, never mapped onto a fresh quota.
 * Re-importing the same or a smaller summary is idempotent (max, not add).
 */
export function importCarry(tx: LayerTx, summary: BudgetCarrySummary, config: BudgetConfig = {}): ImportCarryResult {
  ensureBudget(tx, config);
  const now = tx.now();
  const trust = trustClock(tx, now);
  const meta = loadMeta(tx);
  const baseDayId = openDay(tx)?.dayId ?? null;
  if (!trust.trusted) {
    return { ...resultBase(meta, baseDayId), outcome: "denied", reason: trust.reason,
      nextCondition: trust.reason === "clock_suspended" || trust.reason === "clock_jump" ? "reconcile_clock" : "clock_recovers",
      imported: false, usage: null };
  }
  if (!validCarry(summary)) {
    return { ...resultBase(meta, baseDayId), outcome: "invalid", reason: "invalid_carry_summary",
      nextCondition: null, imported: false, usage: null };
  }
  const active = openDay(tx);
  if (!active) throw new StorageError("corrupt", "The active quota day is missing");
  if (summary.day.dayId !== active.dayId || summary.day.timeZone !== active.timeZone ||
      summary.day.startsAt !== active.startsAt || summary.day.endsAt !== active.endsAt) {
    return { ...resultBase(meta, active.dayId), outcome: "denied", reason: "day_mismatch",
      nextCondition: "wait_for_same_quota_day", imported: false, usage: null };
  }
  if (summary.sourceFingerprint === bindingFingerprint(tx.scopeRef, tx.bindingEpoch)) {
    const current = queryUsage(tx, {}, config);
    return { ...resultBase(meta, active.dayId), outcome: "duplicate", reason: "same_binding",
      nextCondition: null, imported: false, usage: current };
  }
  let changed = false;
  for (const meter of RESERVE_METERS) {
    const incoming = summary.counts[meter as Exclude<Meter, "planned_model">];
    const existing = tx.db.prepare("SELECT count FROM budget_carry WHERE day_id = ? AND meter = ?").get(active.dayId, meter) as Row | undefined;
    if (existing && num(existing.count) >= incoming) continue;
    tx.db.prepare(`INSERT INTO budget_carry(day_id, meter, count, source_fingerprint, imported_at, revision)
      VALUES (?, ?, ?, ?, ?, 1)
      ON CONFLICT(day_id, meter) DO UPDATE SET count = excluded.count,
        source_fingerprint = excluded.source_fingerprint, imported_at = excluded.imported_at,
        revision = budget_carry.revision + 1`).run(active.dayId, meter, incoming, summary.sourceFingerprint, now);
    changed = true;
  }
  if (changed) {
    bumpRevision(tx, now);
    const updated = loadMeta(tx);
    const current = buildUsage(tx, updated, active, active, active.dayId, now, { trusted: true, reason: null });
    return { ...resultBase(updated, active.dayId), outcome: "applied", reason: null, nextCondition: null,
      imported: true, usage: current };
  }
  const current = buildUsage(tx, meta, active, active, active.dayId, now, { trusted: true, reason: null });
  return { ...resultBase(meta, active.dayId), outcome: "duplicate", reason: "already_carried",
    nextCondition: null, imported: false, usage: current };
}

/** Read one budget entry without advancing the calendar. */
export function getBudgetEntry(tx: LayerTx, key: StepKey, config: BudgetConfig = {}): BudgetEntry | null {
  ensureBudget(tx, config);
  const meter = assertReserveMeter(key.meter);
  return readEntry(tx, normalizeKey({ ...key, meter }));
}

/** Read all quota-day windows, oldest first. */
export function budgetDays(tx: LayerTx, config: BudgetConfig = {}): QuotaDay[] {
  ensureBudget(tx, config);
  const rows = tx.db.prepare("SELECT * FROM budget_day ORDER BY starts_at, day_id").all() as Row[];
  return rows.map((row) => iso(dayFromRow(row)));
}
