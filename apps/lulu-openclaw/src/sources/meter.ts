// W04 budget hook for source operations (C05, W07).
//
// Every managed search, first read and pre-publication re-read gets its own
// `external_read` reservation, started before adapter I/O and settled after it
// (timeouts and in-flight revocations still consume the unit). Local cache and
// reordering call no reservation and cannot replace the mandatory re-read.
import {
  ensureBudget, release, reserve, settle, start,
  type BudgetConfig,
} from "../../core/budget/index.ts";
import type { LayerStore } from "../../core/store/index.ts";
import type {
  SourceMeter, SourceMeterAction, SourceMeterDecision, SourceMeterHandle, SourceMeterOutcome,
} from "./types.ts";

export interface BudgetSourceMeterOptions {
  /** Default job id when the runtime action does not carry one. */
  readonly jobId?: string;
  /** Passed to W04 `ensureBudget` / `reserve` / `start` / `settle`. */
  readonly config?: BudgetConfig;
}

export function budgetSourceMeter(store: LayerStore, options: BudgetSourceMeterOptions = {}): SourceMeter {
  const config = options.config ?? {};
  store.transaction((tx) => ensureBudget(tx, config));

  return {
    begin(action: SourceMeterAction): SourceMeterDecision {
      const jobId = action.jobId || options.jobId || "sources";
      const key = { jobId, stepId: action.stepId, meter: "external_read" as const };
      const reserved = store.transaction((tx) => reserve(tx, {
        ...key, kind: `source:${action.kind}`,
      }, config));
      if (reserved.outcome !== "applied") {
        return { allowed: false, reason: reserved.reason ?? "budget_denied" };
      }
      const started = store.transaction((tx) => start(tx, key, config));
      if (started.outcome !== "applied") {
        store.transaction((tx) => release(tx, { ...key, reason: "source_start_failed" }, config));
        return { allowed: false, reason: started.reason ?? "budget_start_failed" };
      }
      const handle: SourceMeterHandle = { kind: action.kind, jobId, stepId: action.stepId, meter: "external_read" };
      return { allowed: true, handle };
    },
    settle(handle: SourceMeterHandle, outcome: SourceMeterOutcome): void {
      const key = { jobId: handle.jobId, stepId: handle.stepId, meter: handle.meter };
      store.transaction((tx) => settle(tx, {
        ...key, outcome: outcome.outcome, reason: outcome.reason ?? null,
      }, config));
    },
  };
}

/** A no-op meter for callers that inject their own accounting. */
export const noopSourceMeter: SourceMeter = {
  begin(action: SourceMeterAction): SourceMeterDecision {
    return {
      allowed: true,
      handle: { kind: action.kind, jobId: action.jobId, stepId: action.stepId, meter: "external_read" },
    };
  },
  settle(): void {},
};
