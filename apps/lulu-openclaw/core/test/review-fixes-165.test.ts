import assert from "node:assert/strict";
import test from "node:test";
import {
  claimBudgetedAttempt, configureBudget, ensureBudget, getBudgetEntry, recoverStarted, reserve, settle, start, usage,
  type BudgetUsage, type ReserveMeter, type StepKey,
} from "../budget/index.ts";
import type { LayerTx } from "../store/index.ts";
import { newStore, startAt } from "./store-support.ts";

type Store = ReturnType<typeof newStore>["store"];

function withTx<T>(store: Store, fn: (tx: LayerTx) => T): T {
  let result: T | undefined;
  store.transaction((tx) => { result = fn(tx); });
  assert.notEqual(result, undefined, "transaction callback did not produce a result");
  return result as T;
}

function snap(store: Store): BudgetUsage {
  return withTx(store, (tx) => usage(tx));
}

function entry(store: Store, key: StepKey) {
  return withTx(store, (tx) => getBudgetEntry(tx, key));
}

test("PR165 review 1: distinct opening attempts cannot share one custom budget key", (t) => {
  const { store } = newStore(t);
  store.transaction((tx) => ensureBudget(tx, { limits: { openingAttempt: 1 } }));
  const dayId = snap(store).activeDayId!;
  const budget = { jobId: "shared-opening-key", stepId: "shared-opening-step" };
  const first = claimBudgetedAttempt(store, {
    attemptId: "attempt-r1", contentEventId: "content-r1", effectiveVersion: "v1",
    substanceKey: "substance-r1", dayId, budget,
  });
  assert.equal(first.outcome, "applied");
  assert.equal(first.charged, true);
  const second = claimBudgetedAttempt(store, {
    attemptId: "attempt-r2", contentEventId: "content-r2", effectiveVersion: "v1",
    substanceKey: "substance-r2", dayId, budget,
  });
  assert.equal(second.outcome, "denied");
  assert.equal(second.reason, "budget_key_collision");
  assert.equal(second.charged, false);
  assert.equal(second.attempt, null);
  assert.equal(store.attempts().some((row) => row.attemptId === "attempt-r2"), false);
  assert.equal(snap(store).byMeter.opening_attempt.used, 1);
  const replay = claimBudgetedAttempt(store, {
    attemptId: "attempt-r1", contentEventId: "content-r1", effectiveVersion: "v1",
    substanceKey: "substance-r1", dayId, budget,
  });
  assert.equal(replay.outcome, "duplicate");
  assert.equal(replay.charged, false);
  assert.equal(snap(store).byMeter.opening_attempt.used, 1);
  assert.equal(store.attempts().length, 1);
});

test("PR165 review 2: recovered started requests carry unknown cost/usage until a complete late receipt", (t) => {
  const { store } = newStore(t);
  store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const key: StepKey = { jobId: "recover-r2", stepId: "research", meter: "research_model" };
  assert.equal(withTx(store, (tx) => reserve(tx, key)).outcome, "applied");
  assert.equal(withTx(store, (tx) => start(tx, key)).outcome, "applied");
  const recovered = withTx(store, (tx) => recoverStarted(tx));
  assert.equal(recovered.outcome, "applied");
  assert.equal(recovered.recovered, 1);
  const unknown = entry(store, key)!;
  assert.equal(unknown.state, "unknown");
  assert.equal(unknown.dayId, "2027-01-04");
  assert.equal(unknown.costUnknown, true);
  assert.equal(unknown.usageUnknown, true);
  assert.equal(unknown.costUsd, null);
  assert.equal(unknown.provider, null);
  assert.equal(unknown.inputTokens, null);
  let current = snap(store);
  assert.equal(current.byMeter.research_model.used, 1);
  assert.equal(current.byMeter.research_model.unknown, 1);
  assert.equal(current.byMeter.research_model.unknownCost, true);
  assert.equal(current.unknownCost, true);

  const receipt = {
    ...key, outcome: "accepted" as const, provider: "provider-a", model: "model-a",
    inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: "0.25",
  };
  const late = withTx(store, (tx) => settle(tx, receipt));
  assert.equal(late.outcome, "applied");
  const known = entry(store, key)!;
  assert.equal(known.state, "settled");
  assert.equal(known.dayId, "2027-01-04");
  assert.equal(known.costUnknown, false);
  assert.equal(known.usageUnknown, false);
  assert.equal(known.costUsd, "0.25");
  current = snap(store);
  assert.equal(current.byMeter.research_model.unknownCost, false);
  assert.equal(current.byMeter.research_model.used, 1);
  const replay = withTx(store, (tx) => settle(tx, { ...receipt, costUsd: "9.99" }));
  assert.equal(replay.outcome, "duplicate");
  assert.equal(entry(store, key)!.costUsd, "0.25");
});

test("PR165 review 3: a time-zone change does not retroactively apply to an already passed old-day boundary", (t) => {
  const opened = Date.parse("2027-01-04T02:00:00Z");
  const later = Date.parse("2027-01-05T02:00:00Z");
  const setup = () => {
    const env = newStore(t);
    env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
    env.clock.at = opened;
    assert.equal(snap(env.store).activeDayId, "2027-01-04");
    env.clock.at = later;
    return env;
  };
  const directEnv = setup();
  const directConfigure = withTx(directEnv.store, (tx) => configureBudget(tx, { timeZone: "America/Los_Angeles" }));
  assert.equal(directConfigure.outcome, "applied");
  const direct = snap(directEnv.store);
  const controlEnv = setup();
  assert.equal(snap(controlEnv.store).activeDayId, "2027-01-05");
  assert.equal(withTx(controlEnv.store, (tx) => configureBudget(tx, { timeZone: "America/Los_Angeles" })).outcome, "applied");
  const control = snap(controlEnv.store);
  for (const current of [direct, control]) {
    assert.equal(current.activeDayId, "2027-01-05");
    assert.equal(current.day?.timeZone, "Asia/Shanghai");
    assert.equal(current.timeZone, "Asia/Shanghai");
    assert.equal(current.pendingTimeZone, "America/Los_Angeles");
    assert.equal(current.day?.startsAt, Date.parse("2027-01-04T16:00:00Z"));
    assert.equal(current.day?.endsAt, Date.parse("2027-01-05T16:00:00Z"));
    assert.equal(current.byMeter.research_model.used, 0);
  }
  for (const env of [directEnv, controlEnv]) {
    env.clock.at = Date.parse("2027-01-05T16:00:00Z");
    const transition = snap(env.store);
    assert.equal(transition.day?.timeZone, "America/Los_Angeles");
    assert.equal(transition.day?.startsAt, Date.parse("2027-01-05T16:00:00Z"));
    assert.equal(transition.day?.endsAt, Date.parse("2027-01-07T08:00:00Z"));
  }

  // A rollback must remain untrusted and must not schedule/retroactively apply the zone.
  const rollback = setup();
  rollback.clock.at = opened - 60_000;
  const refused = withTx(rollback.store, (tx) => configureBudget(tx, { timeZone: "America/Los_Angeles" }));
  assert.equal(refused.outcome, "denied");
  assert.equal(refused.reason, "clock_rollback");
  const after = snap(rollback.store);
  assert.equal(after.clock.trusted, false);
  assert.equal(after.timeZone, "Asia/Shanghai");
  assert.equal(after.pendingTimeZone, null);
  assert.equal(after.activeDayId, "2027-01-04");
  assert.equal(snap(rollback.store).clock.trusted, false);
});

test("PR165 review 3B: same-zone configuration after a passed boundary preserves the due pending transition", (t) => {
  const opened = Date.parse("2027-01-04T02:00:00Z");
  const later = Date.parse("2027-01-05T02:00:00Z");
  const boundary = Date.parse("2027-01-04T16:00:00Z");
  const transitionEnd = Date.parse("2027-01-06T08:00:00Z");
  const scheduled = () => {
    const env = newStore(t);
    env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
    env.clock.at = opened;
    assert.equal(snap(env.store).activeDayId, "2027-01-04");
    assert.equal(withTx(env.store, (tx) => configureBudget(tx, { timeZone: "America/Los_Angeles" })).outcome, "applied");
    assert.equal(snap(env.store).pendingTimeZone, "America/Los_Angeles");
    env.clock.at = later;
    return env;
  };
  const directEnv = scheduled();
  const directConfig = withTx(directEnv.store, (tx) => configureBudget(tx, { timeZone: "Asia/Shanghai" }));
  assert.equal(directConfig.outcome, "applied");
  const controlEnv = scheduled();
  assert.equal(snap(controlEnv.store).day?.timeZone, "America/Los_Angeles");
  assert.equal(withTx(controlEnv.store, (tx) => configureBudget(tx, { timeZone: "Asia/Shanghai" })).outcome, "applied");
  const direct = snap(directEnv.store);
  const control = snap(controlEnv.store);
  for (const current of [direct, control]) {
    assert.equal(current.activeDayId, "2027-01-05");
    assert.equal(current.day?.timeZone, "America/Los_Angeles");
    assert.equal(current.day?.transition, true);
    assert.equal(current.day?.startsAt, boundary);
    assert.equal(current.day?.endsAt, transitionEnd);
    assert.equal(current.pendingTimeZone, "Asia/Shanghai");
  }
  const directKey = { jobId: "same-zone-direct", stepId: "research", meter: "research_model" as const };
  const controlKey = { jobId: "same-zone-control", stepId: "research", meter: "research_model" as const };
  assert.equal(withTx(directEnv.store, (tx) => reserve(tx, directKey)).outcome, "applied");
  assert.equal(withTx(controlEnv.store, (tx) => reserve(tx, controlKey)).outcome, "applied");
  for (const env of [directEnv, controlEnv]) env.clock.at = boundary + 24 * 3_600_000;
  const directStill = snap(directEnv.store);
  const controlStill = snap(controlEnv.store);
  for (const current of [directStill, controlStill]) {
    assert.equal(current.activeDayId, "2027-01-05");
    assert.equal(current.day?.timeZone, "America/Los_Angeles");
    assert.equal(current.day?.endsAt, transitionEnd);
    assert.equal(current.byMeter.research_model.used, 1);
    assert.equal(current.pendingTimeZone, "Asia/Shanghai");
  }
  for (const env of [directEnv, controlEnv]) env.clock.at = transitionEnd;
  for (const current of [snap(directEnv.store), snap(controlEnv.store)]) {
    assert.equal(current.day?.timeZone, "Asia/Shanghai");
    assert.equal(current.day?.transition, true);
    assert.equal(current.day?.startsAt, transitionEnd);
    assert.equal(current.pendingTimeZone, null);
  }

  // Cancelling a pending future transition before its old-day boundary still works.
  const cancelEnv = scheduled();
  cancelEnv.clock.at = Date.parse("2027-01-04T10:00:00Z");
  const cancelled = withTx(cancelEnv.store, (tx) => configureBudget(tx, { timeZone: "Asia/Shanghai" }));
  assert.equal(cancelled.outcome, "applied");
  const cancelledState = snap(cancelEnv.store);
  assert.equal(cancelledState.activeDayId, "2027-01-04");
  assert.equal(cancelledState.day?.timeZone, "Asia/Shanghai");
  assert.equal(cancelledState.day?.endsAt, boundary);
  assert.equal(cancelledState.pendingTimeZone, null);

  // Rollback and clock suspension cannot cancel or rewrite the existing pending zone.
  const rollbackEnv = scheduled();
  rollbackEnv.clock.at = opened - 3_600_000;
  const rollback = withTx(rollbackEnv.store, (tx) => configureBudget(tx, { timeZone: "Asia/Shanghai" }));
  assert.equal(rollback.outcome, "denied");
  assert.equal(rollback.reason, "clock_rollback");
  assert.equal(snap(rollbackEnv.store).pendingTimeZone, "America/Los_Angeles");
  assert.equal(snap(rollbackEnv.store).activeDayId, "2027-01-04");

  const jumpEnv = scheduled();
  jumpEnv.clock.at = later + 72 * 3_600_000;
  const jumped = withTx(jumpEnv.store, (tx) => configureBudget(tx, { timeZone: "Asia/Shanghai" }));
  assert.equal(jumped.outcome, "denied");
  assert.equal(jumped.reason, "clock_jump");
  assert.equal(snap(jumpEnv.store).pendingTimeZone, "America/Los_Angeles");
  const suspended = withTx(jumpEnv.store, (tx) => configureBudget(tx, { timeZone: "Asia/Shanghai" }));
  assert.equal(suspended.outcome, "denied");
  assert.equal(suspended.reason, "clock_suspended");
  assert.equal(snap(jumpEnv.store).pendingTimeZone, "America/Los_Angeles");
});
