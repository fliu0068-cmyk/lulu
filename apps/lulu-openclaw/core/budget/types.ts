import type { Outcome } from "../store/types.ts";

/** Meters that can be reserved one call at a time. */
export const RESERVE_METERS = [
  "research_model",
  "opening_model",
  "external_read",
  "opening_attempt",
  "observation_model",
] as const;

export type ReserveMeter = (typeof RESERVE_METERS)[number];

/**
 * `planned_model` is an aggregate over `research_model` + `opening_model`. It
 * is reported and enforced but never reserved directly, so one call cannot be
 * charged twice.
 */
export const METERS = [
  "research_model",
  "opening_model",
  "planned_model",
  "external_read",
  "opening_attempt",
  "observation_model",
] as const;

export type Meter = (typeof METERS)[number];

/** Meters whose lifecycle is reserve -> start -> settle/release/recover. */
export const PLANNED_MODEL_METERS = ["research_model", "opening_model"] as const;

export type BudgetEntryState = "reserved" | "started" | "settled" | "released" | "unknown";

export type SettleOutcome = "accepted" | "failed" | "stale" | "unknown" | "released";

export interface BudgetLimitValues {
  researchModel: number;
  openingModel: number;
  plannedModel: number;
  externalRead: number;
  openingAttempt: number;
  /** `null` means tracked but not limited by C05 (observation keeps its own approval). */
  observationModel: number | null;
  /** A stricter legacy daily attempt limit, if the profile still carries one. */
  legacyDailyAttempts: number | null;
}

export type BudgetLimitsInput = Partial<BudgetLimitValues>;

/**
 * Initialization for a fresh budget store. After the first call, only
 * `configureBudget` changes limits or the time zone; passing a different
 * config to `ensureBudget` never resets usage.
 */
export interface BudgetConfig {
  timeZone?: string;
  limits?: BudgetLimitsInput;
  maxClockAdvanceMs?: number;
  clockRollbackToleranceMs?: number;
}

export const DEFAULT_BUDGET_LIMITS: Readonly<BudgetLimitValues> = Object.freeze({
  researchModel: 60,
  openingModel: 40,
  plannedModel: 100,
  externalRead: 12,
  openingAttempt: 10,
  observationModel: null,
  legacyDailyAttempts: null,
});

export const DEFAULT_TIME_ZONE = "Asia/Shanghai";
export const DEFAULT_MAX_CLOCK_ADVANCE_MS = 48 * 3_600_000;
export const DEFAULT_CLOCK_ROLLBACK_TOLERANCE_MS = 0;

export interface QuotaDay {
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

export interface BudgetEntry {
  jobId: string;
  stepId: string;
  meter: ReserveMeter;
  kind: string;
  count: number;
  dayId: string;
  timeZone: string;
  zoneRevision: number;
  state: BudgetEntryState;
  outcome: string | null;
  claimEpoch: number;
  reservedAt: number;
  startedAt: number | null;
  settledAt: number | null;
  releasedAt: number | null;
  updatedAt: number;
  revision: number;
  provider: string | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costUsd: string | null;
  costUnknown: boolean;
  usageUnknown: boolean;
  attemptRef: string | null;
  reason: string | null;
  nextCondition: string | null;
}

export interface BudgetCommandResult {
  outcome: Outcome;
  reason: string | null;
  currentRevision: number;
  dayId: string | null;
  zoneRevision: number;
  limitsRevision: number;
  nextCondition: string | null;
}

export interface StepKey {
  jobId: string;
  stepId: string;
  meter: ReserveMeter;
}

export interface ReserveInput extends StepKey {
  kind?: string;
  /** Number of units this step occupies. Defaults to one. */
  count?: number;
  claimEpoch?: number;
  attemptRef?: string;
}

export interface MeterUsage {
  meter: Meter;
  dayId: string;
  limit: number | null;
  ownRemaining: number | null;
  /** Availability after the shared planned total and any carried usage. */
  remaining: number | null;
  reserved: number;
  started: number;
  settled: number;
  unknown: number;
  released: number;
  ledgerUsed: number;
  otherUsed: number;
  used: number;
  unknownCost: boolean;
  unknownCostCount: number;
}

export interface BudgetClock {
  timeZone: string;
  zoneRevision: number;
  pendingTimeZone: string | null;
  highWater: number | null;
  suspended: boolean;
  reason: string | null;
  suspendedAt: number | null;
  trusted: boolean;
  checkedAt: number;
}

export interface BudgetUsage {
  revision: number;
  limitsRevision: number;
  zoneRevision: number;
  limits: BudgetLimitValues;
  timeZone: string;
  pendingTimeZone: string | null;
  activeDayId: string | null;
  dayId: string | null;
  day: QuotaDay | null;
  byMeter: Record<Meter, MeterUsage>;
  meters: MeterUsage[];
  unknownCost: boolean;
  clock: BudgetClock;
}

export interface ReserveResult extends BudgetCommandResult {
  entry: BudgetEntry | null;
  usage: MeterUsage | null;
  planned: MeterUsage | null;
  deniedBy: Meter | null;
}

export interface BudgetEntryResult extends BudgetCommandResult {
  entry: BudgetEntry | null;
}

export interface SettleInput extends StepKey {
  outcome: SettleOutcome;
  claimEpoch?: number;
  provider?: string | null;
  model?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  costUsd?: number | string | null;
  /** Forces the unknown-cost flag even when other fields are present. */
  costUnknown?: boolean;
  usageUnknown?: boolean;
  reason?: string | null;
  nextCondition?: string | null;
}

export interface ReleaseInput extends StepKey {
  reason?: string | null;
  claimEpoch?: number;
}

export interface ConfigureBudgetInput {
  limits?: BudgetLimitsInput;
  timeZone?: string;
  maxClockAdvanceMs?: number;
  clockRollbackToleranceMs?: number;
}

export interface UsageQuery {
  dayId?: string;
  /** Optional projection; every meter is still computed and present in `byMeter`. */
  meters?: readonly Meter[];
}

export interface ResumeClockInput {
  /** A trusted observation of wall time, normally supplied after host reconciliation. */
  observedAt: number;
}

export interface BudgetCarrySummary {
  format: "lulu.budget.carry.v1";
  sourceFingerprint: string;
  capturedAt: number;
  day: {
    dayId: string;
    timeZone: string;
    zoneRevision: number;
    startsAt: number;
    endsAt: number;
  };
  counts: Record<Exclude<Meter, "planned_model">, number>;
}

export interface ImportCarryResult extends BudgetCommandResult {
  imported: boolean;
  usage: BudgetUsage | null;
}

export interface ProviderPath {
  /** Whether the host can see every provider request attempt. */
  visibleAttempts: boolean;
  /** Whether the SDK or gateway may retry below the host without a new call. */
  transparentRetries: boolean;
  /** Requests one host call may submit; `null` means the host cannot bound it. */
  requestsPerHostCall: number | null;
  /** Whether provider usage/cost fields come back for this path. */
  usageVisible: boolean;
}

export interface ProviderMeteringDecision {
  allowed: boolean;
  reason: string | null;
  costBasis: "exact" | "unknown" | "none";
  reportUnknownCost: boolean;
  nextCondition: string | null;
}
