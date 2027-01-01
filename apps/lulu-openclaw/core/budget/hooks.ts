import type { LayerStore, LayerTx } from "../store/index.ts";
import type {
  AttemptClaimInput, AttemptResult, CommandResult, JobClaimInput, JobClaimResult, JobRef, JobSettleInput, RecheckResult,
} from "../store/types.ts";
import { ensureBudget, getBudgetEntry, release, reserve, settle, start, usage } from "./budget.ts";
import type {
  BudgetConfig, BudgetEntry, BudgetEntryResult, ReserveMeter, ReserveResult,
} from "./types.ts";

/** Internal control-flow marker; `LayerStore.transaction` rolls the savepoint back. */
class Rollback {
  readonly value: unknown;
  constructor(value: unknown) {
    this.value = value;
  }
}

function withRollback<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof Rollback) return error.value as T;
    throw error;
  }
}

function entryOf(entry: BudgetEntry | null): BudgetEntry | null {
  return entry;
}

export interface ClaimReservedJobInput extends JobClaimInput {
  meter: ReserveMeter;
  budget?: { count?: number; claimEpoch?: number };
}

export interface ReservedJobResult extends JobClaimResult {
  budget: ReserveResult | null;
  /** True only when this call inserted a new budget charge. */
  charged: boolean;
}

/**
 * W01 C boundary helper: claim the job and reserve its budget in one
 * transaction. No charge is committed when `claimJob` refuses, and a replay
 * or lease reclaim never charges the same step twice.
 */
export function claimReservedJob(store: LayerStore, input: ClaimReservedJobInput, config: BudgetConfig = {}): ReservedJobResult {
  return withRollback(() => store.transaction((tx) => {
    ensureBudget(tx, config);
    const key = { jobId: input.jobId, stepId: input.stepId, meter: input.meter };
    const existingEntry = getBudgetEntry(tx, key, config);
    const existingJob = tx.job(input.jobId, input.stepId, input.meter);

    if (existingJob) {
      if (!existingEntry) {
        return {
          outcome: "denied", reason: "unbudgeted_job", currentRevision: tx.state().ledgerRevision,
          job: existingJob, reclaimed: false, budget: null, charged: false,
        };
      }
      if (existingEntry.state === "released") {
        return {
          outcome: "denied", reason: "step_released", currentRevision: tx.state().ledgerRevision,
          job: existingJob, reclaimed: false, budget: reserve(tx, key, config), charged: false,
        };
      }
      const jobResult = tx.claimJob({ ...input, meter: input.meter });
      if (jobResult.outcome === "applied" && jobResult.reclaimed && jobResult.job) {
        // Mirror the new W01 claim epoch so the next start uses the current lease.
        tx.db.prepare(`UPDATE budget_entry SET claim_epoch = ?, updated_at = ?, revision = revision + 1
          WHERE job_id = ? AND step_id = ? AND meter = ?`).run(
          jobResult.job.claimEpoch, tx.now(), input.jobId, input.stepId, input.meter,
        );
      }
      if (jobResult.outcome === "held") {
        // W01 turned an expired started job into unknown; keep the budget
        // occupancy in the same state so it is never refunded automatically.
        settle(tx, {
          jobId: input.jobId, stepId: input.stepId, meter: input.meter, outcome: "unknown",
          reason: "started_job_lease_expired", nextCondition: "reconcile_started_job",
        }, config);
      }
      const budget = reserve(tx, key, config);
      return { ...jobResult, budget, charged: false };
    }

    if (!existingEntry) {
      const budget = reserve(tx, {
        ...key, kind: input.kind, count: input.budget?.count, claimEpoch: input.budget?.claimEpoch,
      }, config);
      if (budget.outcome !== "applied") {
        return {
          outcome: budget.outcome, reason: budget.reason, currentRevision: tx.state().ledgerRevision,
          job: null, reclaimed: false, budget, charged: false,
        };
      }
      const job = tx.claimJob({ ...input, meter: input.meter });
      if (job.outcome !== "applied") throw new Rollback({ ...job, budget, charged: false });
      return { ...job, budget, charged: true };
    }

    if (existingEntry.state !== "reserved" && existingEntry.state !== "started") {
      return {
        outcome: "denied", reason: "budget_step_finished", currentRevision: tx.state().ledgerRevision,
        job: null, reclaimed: false, budget: reserve(tx, key, config), charged: false,
      };
    }
    const job = tx.claimJob({ ...input, meter: input.meter });
    if (job.outcome !== "applied") {
      return { ...job, budget: reserve(tx, key, config), charged: false };
    }
    return { ...job, budget: reserve(tx, key, config), charged: false };
  }));
}

export interface StartReservedJobInput extends JobRef {
  meter: ReserveMeter;
}

export interface ReservedJobStartResult extends CommandResult {
  job: CommandResult;
  budget: BudgetEntryResult | null;
  entry: BudgetEntry | null;
  committed: boolean;
}

/**
 * W01 C boundary helper: mark the job and its budget entry started in one
 * transaction. `started` is committed before any external I/O. If the budget
 * refuses, the W01 start is rolled back so an unmetered step cannot run.
 */
export function startReservedJob(store: LayerStore, input: StartReservedJobInput, config: BudgetConfig = {}): ReservedJobStartResult {
  return withRollback(() => store.transaction((tx) => {
    ensureBudget(tx, config);
    const key = { jobId: input.jobId, stepId: input.stepId, meter: input.meter };
    const job = tx.startJob({ jobId: input.jobId, stepId: input.stepId, meter: input.meter, claimEpoch: input.claimEpoch });
    if (job.outcome !== "applied") {
      return {
        ...job, job, budget: null, entry: entryOf(getBudgetEntry(tx, key, config)), committed: false,
      };
    }
    const budget = start(tx, { ...key, claimEpoch: input.claimEpoch }, config);
    if (budget.outcome !== "applied") {
      throw new Rollback({ ...budget, job, budget, entry: entryOf(getBudgetEntry(tx, key, config)), committed: false });
    }
    return { ...budget, job, budget, entry: budget.entry, committed: true };
  }));
}

export interface SettleReservedJobInput extends JobSettleInput {
  meter: ReserveMeter;
  provider?: string | null;
  model?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  costUsd?: number | string | null;
  costUnknown?: boolean;
  usageUnknown?: boolean;
  reason?: string | null;
}

export interface ReservedJobSettleResult extends CommandResult {
  job: CommandResult;
  budget: BudgetEntryResult | null;
  entry: BudgetEntry | null;
  committed: boolean;
}

/**
 * W01 C boundary helper: settle the job and the budget entry together. The
 * special late-receipt case (W01 job is `unknown`, budget entry is `unknown`
 * or already `settled`) settles only the budget bookkeeping; W01's job stays
 * unknown and is never re-run. A fresh start->settle flow commits both.
 */
export function settleReservedJob(store: LayerStore, input: SettleReservedJobInput, config: BudgetConfig = {}): ReservedJobSettleResult {
  return withRollback(() => store.transaction((tx) => {
    ensureBudget(tx, config);
    const outcomes = ["accepted", "failed", "stale", "unknown", "released"] as const;
    if (!(outcomes as readonly string[]).includes(input.outcome)) {
      return {
        outcome: "invalid", reason: "unsupported_outcome", currentRevision: tx.state().ledgerRevision,
        job: { outcome: "invalid", reason: "unsupported_outcome", currentRevision: tx.state().ledgerRevision },
        budget: null, entry: getBudgetEntry(tx, { jobId: input.jobId, stepId: input.stepId, meter: input.meter }, config),
        committed: false,
      };
    }
    const settleOutcome = input.outcome as (typeof outcomes)[number];
    const key = { jobId: input.jobId, stepId: input.stepId, meter: input.meter };
    const entry = getBudgetEntry(tx, key, config);
    if (!entry) {
      return {
        outcome: "invalid", reason: "unknown_budget_entry", currentRevision: tx.state().ledgerRevision,
        job: { outcome: "invalid", reason: "unknown_budget_entry", currentRevision: tx.state().ledgerRevision },
        budget: null, entry: null, committed: false,
      };
    }
    const job = tx.settleJob({
      jobId: input.jobId, stepId: input.stepId, meter: input.meter, claimEpoch: input.claimEpoch,
      outcome: input.outcome, nextCondition: input.nextCondition,
    });
    const budgetInput = {
      jobId: input.jobId, stepId: input.stepId, meter: input.meter, claimEpoch: input.claimEpoch,
      outcome: settleOutcome, nextCondition: input.nextCondition, reason: input.reason,
      provider: input.provider, model: input.model, inputTokens: input.inputTokens, outputTokens: input.outputTokens,
      cacheReadTokens: input.cacheReadTokens, cacheWriteTokens: input.cacheWriteTokens,
      costUsd: input.costUsd, costUnknown: input.costUnknown, usageUnknown: input.usageUnknown,
    } as const;

    const lateOrReplay = job.outcome === "invalid" && job.reason === "job_not_started" &&
      (entry.state === "unknown" || entry.state === "settled") && settleOutcome !== "released";
    if (lateOrReplay) {
      const budget = settle(tx, budgetInput, config);
      return {
        outcome: budget.outcome, reason: budget.reason, currentRevision: tx.state().ledgerRevision,
        job, budget, entry: budget.entry, committed: budget.outcome === "applied",
      };
    }
    if (job.outcome !== "applied") {
      return {
        ...job, job, budget: null, entry, committed: false,
      };
    }
    const budget = settleOutcome === "released"
      ? release(tx, { jobId: input.jobId, stepId: input.stepId, meter: input.meter, claimEpoch: input.claimEpoch, reason: input.reason ?? null }, config)
      : settle(tx, budgetInput, config);
    if (budget.outcome !== "applied" && budget.outcome !== "duplicate") {
      throw new Rollback({ ...budget, job, budget, entry, committed: false });
    }
    return {
      ...budget, job, budget, entry: budget.entry, committed: budget.outcome === "applied",
    };
  }));
}

export interface ClaimBudgetedAttemptInput extends AttemptClaimInput {
  budget?: { jobId?: string; stepId?: string; count?: number };
}

export interface BudgetedAttemptResult extends AttemptResult {
  budget: BudgetEntryResult | null;
  /** True only when this call inserted a new opening_attempt charge. */
  charged: boolean;
}

export interface ClaimBudgetedAttemptOptions {
  recheck?: (tx: LayerTx) => RecheckResult;
  config?: BudgetConfig;
}

/**
 * W01 E boundary helper: one `opening_attempt` charge is reserved and
 * consumed in the same transaction as `claimAttempt`, before any host call.
 * A refused claim (pending input, replay block, recheck failure, duplicate)
 * never charges. A crash after the placeholder leaves the consumed charge in
 * place; cancelling before call does not refund it.
 */
export function claimBudgetedAttempt(
  store: LayerStore, input: ClaimBudgetedAttemptInput, options: ClaimBudgetedAttemptOptions = {},
): BudgetedAttemptResult {
  const config = options.config ?? {};
  return withRollback(() => store.transaction((tx) => {
    ensureBudget(tx, config);
    const current = usage(tx, {}, config);
    if (!current.clock.trusted) {
      const reason = current.clock.reason ?? "clock_untrusted";
      return {
        outcome: "denied", reason, currentRevision: tx.state().ledgerRevision, attempt: null,
        budget: null, charged: false,
      };
    }
    if (current.activeDayId !== input.dayId) {
      return {
        outcome: "stale", reason: "day_mismatch", currentRevision: tx.state().ledgerRevision,
        attempt: null, budget: null, charged: false,
      };
    }
    const key = {
      jobId: input.budget?.jobId ?? input.attemptId,
      stepId: input.budget?.stepId ?? "attempt",
      meter: "opening_attempt" as const,
    };
    const budget = reserve(tx, {
      ...key, kind: "opening_attempt", count: input.budget?.count, attemptRef: input.attemptId,
    }, config);
    if (budget.outcome !== "applied" && budget.outcome !== "duplicate") {
      return {
        ...budget, attempt: null, budget, charged: false,
      };
    }
    if (budget.outcome === "duplicate" && budget.entry?.attemptRef !== input.attemptId) {
      return {
        ...budget, outcome: "denied", reason: "budget_key_collision", attempt: null, budget, charged: false,
      };
    }
    if (budget.outcome === "duplicate" && budget.entry?.state === "released") {
      return { ...budget, attempt: null, budget, charged: false };
    }
    const attempt = tx.claimAttempt(input, options.recheck);
    if (budget.outcome === "applied" && attempt.outcome !== "applied") {
      throw new Rollback({ ...attempt, budget, charged: false });
    }
    return {
      ...attempt,
      outcome: attempt.outcome === "applied" && budget.outcome === "applied" ? "applied" : attempt.outcome,
      budget, charged: budget.outcome === "applied" && attempt.outcome === "applied",
    };
  }));
}
