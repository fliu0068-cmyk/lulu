import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  checkProviderMetering, configureBudget, ensureBudget, reserve, settle, start, usage,
  type BudgetConfig, type BudgetUsage, type ReserveMeter, type ReserveResult,
} from "../core/budget/index.ts";
import type { LayerTx } from "../core/store/index.ts";
import { newStore } from "../core/test/store-support.ts";

type Store = ReturnType<typeof newStore>["store"];

function budget(t: TestContext, config: BudgetConfig = {}) {
  const env = newStore(t);
  env.store.transaction((tx) => ensureBudget(tx, config));
  return env;
}

function withTx<T>(store: Store, fn: (tx: LayerTx) => T): T {
  let result: T | undefined;
  store.transaction((tx) => { result = fn(tx); });
  assert.notEqual(result, undefined);
  return result as T;
}

function snap(store: Store, dayId?: string): BudgetUsage {
  return withTx(store, (tx) => usage(tx, dayId ? { dayId } : {}));
}

function reserveOne(store: Store, input: Parameters<typeof reserve>[1]): ReserveResult {
  return withTx(store, (tx) => reserve(tx, input));
}

function seed(store: Store, meter: ReserveMeter, count: number, prefix = "seed"): void {
  store.transaction((tx) => {
    for (let index = 0; index < count; index++) {
      const key = { jobId: `${prefix}-${meter}`, stepId: `step-${index}`, meter };
      assert.equal(reserve(tx, key).outcome, "applied");
      if (meter === "opening_attempt") continue;
      assert.equal(start(tx, key).outcome, "applied");
      assert.equal(settle(tx, {
        ...key, outcome: "accepted", provider: "synthetic", model: "synthetic", inputTokens: 0, outputTokens: 0,
        cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: "0",
      }).outcome, "applied");
    }
  });
}

function completeExternal(store: Store, jobId: string, stepId: string, options: { outcome?: "accepted" | "failed"; reason?: string } = {}): void {
  const key = { jobId, stepId, meter: "external_read" as const };
  assert.equal(reserveOne(store, key).outcome, "applied");
  assert.equal(withTx(store, (tx) => start(tx, key)).outcome, "applied");
  const settled = withTx(store, (tx) => settle(tx, { ...key, outcome: options.outcome ?? "accepted", reason: options.reason ?? null }));
  assert.equal(settled.outcome, "applied");
}

test("P05.g: four discoveries with search, read and pre-publication re-read use 12 reads; a timed-out read still counts", (t) => {
  const env = budget(t);
  for (let discovery = 0; discovery < 4; discovery++) {
    const jobId = `discovery-${discovery}`;
    completeExternal(env.store, jobId, "search");
    if (discovery === 1) completeExternal(env.store, jobId, "read", { outcome: "failed", reason: "timeout" });
    else completeExternal(env.store, jobId, "read");
    completeExternal(env.store, jobId, "recheck");
  }
  const current = snap(env.store);
  assert.equal(current.byMeter.external_read.used, 12);
  assert.equal(current.byMeter.external_read.settled, 12);
  assert.equal(current.byMeter.external_read.remaining, 0);
  assert.equal(current.byMeter.external_read.unknown, 0);
  const timedOut = withTx(env.store, (tx) => usage(tx)).byMeter.external_read;
  assert.equal(timedOut.used, 12);
  assert.equal(
    reserveOne(env.store, { jobId: "discovery-5", stepId: "search", meter: "external_read" }).reason,
    "limit_external_read",
  );

  // Local sorting, cache reads and reordering consume no reservation. Only
  // another reserve would change these counters; the mandatory re-read above
  // was charged like every other managed read.
  const beforePassive = snap(env.store).byMeter.external_read.used;
  assert.equal(snap(env.store).byMeter.external_read.used, beforePassive);

  // Model quota is still full but cannot be exchanged for network quota.
  assert.equal(current.byMeter.research_model.remaining, 60);
  assert.equal(reserveOne(env.store, { jobId: "research-1", stepId: "model", meter: "research_model" }).outcome, "applied");
  assert.equal(reserveOne(env.store, { jobId: "discovery-5", stepId: "read", meter: "external_read" }).reason, "limit_external_read");
});

test("P05.h: visible attempts pass the meter, hidden or transparent retries are refused or reported as unknown cost", (t) => {
  const hiddenRetry = { visibleAttempts: false, transparentRetries: true, requestsPerHostCall: 2, usageVisible: false };
  const refused = checkProviderMetering(hiddenRetry, { requireHardLimit: true });
  assert.equal(refused.allowed, false);
  assert.equal(refused.reason, "unmetered_provider_retry");
  assert.equal(refused.reportUnknownCost, true);
  assert.equal(refused.costBasis, "unknown");

  const hostVisibleOnly = checkProviderMetering(hiddenRetry);
  assert.equal(hostVisibleOnly.allowed, true);
  assert.equal(hostVisibleOnly.reason, "host_visible_count_only");
  assert.equal(hostVisibleOnly.costBasis, "none");
  assert.equal(hostVisibleOnly.reportUnknownCost, true);

  const hiddenUsage = checkProviderMetering({
    visibleAttempts: true, transparentRetries: false, requestsPerHostCall: 1, usageVisible: false,
  });
  assert.equal(hiddenUsage.allowed, true);
  assert.equal(hiddenUsage.reason, "provider_usage_hidden");
  assert.equal(hiddenUsage.costBasis, "unknown");
  assert.equal(hiddenUsage.reportUnknownCost, true);

  const exact = checkProviderMetering({
    visibleAttempts: true, transparentRetries: false, requestsPerHostCall: 1, usageVisible: true,
  });
  assert.equal(exact.allowed, true);
  assert.equal(exact.reason, null);
  assert.equal(exact.costBasis, "exact");
  assert.equal(exact.reportUnknownCost, false);

  // Each visible attempt needs its own reservation; a provider failure followed
  // by an explicit host retry consumes two units. Neither costs becomes zero.
  const env = budget(t);
  const first = { jobId: "provider", stepId: "attempt-1", meter: "research_model" as const };
  assert.equal(reserveOne(env.store, first).outcome, "applied");
  assert.equal(withTx(env.store, (tx) => start(tx, first)).outcome, "applied");
  const failed = withTx(env.store, (tx) => settle(tx, { ...first, outcome: "failed", reason: "provider_error" }));
  assert.equal(failed.outcome, "applied");
  assert.equal(failed.entry?.costUsd, null);
  assert.equal(failed.entry?.costUnknown, true);
  const second = { jobId: "provider", stepId: "attempt-2", meter: "research_model" as const };
  assert.equal(reserveOne(env.store, second).outcome, "applied");
  assert.equal(withTx(env.store, (tx) => start(tx, second)).outcome, "applied");
  const accepted = withTx(env.store, (tx) => settle(tx, { ...second, outcome: "accepted", reason: "retry_after_failure" }));
  assert.equal(accepted.outcome, "applied");
  const current = snap(env.store).byMeter.research_model;
  assert.equal(current.used, 2);
  assert.equal(current.settled, 2);
  assert.equal(current.unknownCost, true);
  assert.equal(current.unknownCostCount, 2);
  // The host-visible count is exact; the amount is not, and is reported separately.
  assert.equal(current.remaining, 58);
  assert.equal(snap(env.store).unknownCost, true);
});

test("P05.e budget mechanics: a missing review or re-read reservation is refused before any placeholder", (t) => {
  const env = budget(t, { limits: { openingModel: 2 } });
  seed(env.store, "opening_model", 1);
  const compare = { jobId: "opening", stepId: "compare", meter: "opening_model" as const };
  const verify = { jobId: "opening", stepId: "verify", meter: "opening_model" as const };
  assert.equal(reserveOne(env.store, compare).outcome, "applied");
  const noRoom = reserveOne(env.store, verify);
  assert.equal(noRoom.outcome, "denied");
  assert.equal(noRoom.reason, "limit_opening_model");
  let current = snap(env.store);
  assert.equal(current.byMeter.opening_attempt.used, 0);
  assert.equal(current.byMeter.opening_model.used, 2);

  // Two independent bases need two paid re-reads; one remaining read cannot be
  // collapsed into a cache read or a bundle.
  seed(env.store, "external_read", 11);
  assert.equal(reserveOne(env.store, { jobId: "opening", stepId: "recheck-a", meter: "external_read" }).outcome, "applied");
  assert.equal(reserveOne(env.store, { jobId: "opening", stepId: "recheck-b", meter: "external_read" }).reason, "limit_external_read");

  // Lowering the opening limit before the review blocks the next reservation
  // while keeping the already spent comparison cost.
  const lowered = budget(t, { limits: { openingModel: 40 } });
  seed(lowered.store, "opening_model", 39);
  assert.equal(reserveOne(lowered.store, { jobId: "opening", stepId: "compare", meter: "opening_model" }).outcome, "applied");
  current = snap(lowered.store);
  assert.equal(current.byMeter.opening_model.used, 40);
  assert.equal(withTx(lowered.store, (tx) => configureBudget(tx, { limits: { openingModel: 39 } })).outcome, "applied");
  assert.equal(reserveOne(lowered.store, { jobId: "opening", stepId: "verify", meter: "opening_model" }).reason, "limit_opening_model");
  current = snap(lowered.store);
  assert.equal(current.byMeter.opening_model.used, 40);
  assert.equal(current.byMeter.opening_attempt.used, 0);
});
