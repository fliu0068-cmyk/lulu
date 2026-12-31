import assert from "node:assert/strict";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  budgetDays, claimBudgetedAttempt, claimReservedJob, configureBudget, ensureBudget, exportCarry, getBudgetEntry,
  importCarry, quotaDayAt, recoverStarted, release, reserve, resumeClock, settle, start, startReservedJob, status,
  settleReservedJob, usage, type BudgetConfig, type BudgetUsage, type ReserveInput, type ReserveMeter, type ReserveResult,
} from "../budget/index.ts";
import { StorageError, type LayerTx } from "../store/index.ts";
import { newStore } from "./store-support.ts";

type Store = ReturnType<typeof newStore>["store"];

function budget(t: TestContext, config: BudgetConfig = {}) {
  const env = newStore(t);
  env.store.transaction((tx) => ensureBudget(tx, config));
  return env;
}

function withTx<T>(store: Store, fn: (tx: LayerTx) => T): T {
  let result: T | undefined;
  store.transaction((tx) => { result = fn(tx); });
  assert.notEqual(result, undefined, "transaction callback did not produce a result");
  return result as T;
}

function snap(store: Store, dayId?: string): BudgetUsage {
  return withTx(store, (tx) => usage(tx, dayId ? { dayId } : {}));
}

function reserveOne(store: Store, input: ReserveInput): ReserveResult {
  return withTx(store, (tx) => reserve(tx, input));
}

function seed(store: Store, meter: ReserveMeter, count: number, prefix = "seed"): void {
  store.transaction((tx) => {
    for (let index = 0; index < count; index++) {
      const key = { jobId: `${prefix}-${meter}`, stepId: `step-${index}`, meter };
      const reserved = reserve(tx, key);
      assert.equal(reserved.outcome, "applied", `seed ${meter} ${index}: ${reserved.reason}`);
      if (meter === "opening_attempt") continue;
      const started = start(tx, key);
      assert.equal(started.outcome, "applied", `start ${meter} ${index}: ${started.reason}`);
      const settled = settle(tx, {
        ...key, outcome: "accepted", provider: "synthetic", model: "synthetic", inputTokens: 0, outputTokens: 0,
        cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: "0",
      });
      assert.equal(settled.outcome, "applied", `settle ${meter} ${index}: ${settled.reason}`);
    }
  });
}

test("budget defaults, lazy schema, aggregate refusal and the reserve/start/settle lifecycle", (t) => {
  const env = budget(t);
  const store = env.store;
  const initial = snap(store);
  assert.equal(initial.activeDayId, "2027-01-04");
  assert.equal(initial.day?.timeZone, "Asia/Shanghai");
  assert.equal(initial.day?.startsAt, Date.parse("2027-01-03T16:00:00Z"));
  assert.equal(initial.day?.endsAt, Date.parse("2027-01-04T16:00:00Z"));
  assert.equal(initial.byMeter.research_model.limit, 60);
  assert.equal(initial.byMeter.opening_model.limit, 40);
  assert.equal(initial.byMeter.planned_model.limit, 100);
  assert.equal(initial.byMeter.external_read.limit, 12);
  assert.equal(initial.byMeter.opening_attempt.limit, 10);
  assert.equal(initial.byMeter.observation_model.limit, null);
  assert.equal(initial.byMeter.research_model.remaining, 60);
  assert.equal(initial.byMeter.planned_model.remaining, 100);
  assert.equal(initial.clock.trusted, true);
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'budget_%' ORDER BY name").all() as { name: string }[];
  assert.deepEqual(tables.map((row) => row.name), ["budget_carry", "budget_day", "budget_entry", "budget_meta"]);

  // A later ensure does not reconfigure or reset an existing budget.
  store.transaction((tx) => ensureBudget(tx, { limits: { researchModel: 1 }, timeZone: "UTC" }));
  assert.equal(snap(store).byMeter.research_model.limit, 60);
  assert.equal(snap(store).timeZone, "Asia/Shanghai");

  const aggregate = reserveOne(store, { jobId: "direct", stepId: "total", meter: "planned_model" as never });
  assert.equal(aggregate.outcome, "invalid");
  assert.equal(aggregate.reason, "aggregate_meter");

  const key = { jobId: "job-1", stepId: "step-1", meter: "research_model" as const };
  const first = reserveOne(store, key);
  assert.equal(first.outcome, "applied");
  assert.equal(first.entry?.state, "reserved");
  assert.equal(first.entry?.count, 1);
  assert.equal(first.entry?.costUsd, null);
  assert.equal(first.usage?.reserved, 1);
  assert.equal(first.planned?.used, 1);
  let current = snap(store);
  assert.equal(current.byMeter.research_model.reserved, 1);
  assert.equal(current.byMeter.research_model.remaining, 59);
  assert.equal(current.byMeter.planned_model.remaining, 99);

  const replayed = reserveOne(store, key);
  assert.equal(replayed.outcome, "duplicate");
  assert.equal(replayed.reason, "step_already_reserved");
  assert.equal(replayed.entry?.revision, first.entry?.revision);
  assert.equal(snap(store).byMeter.research_model.used, 1);

  const started = withTx(store, (tx) => start(tx, key));
  assert.equal(started.outcome, "applied");
  assert.equal(started.entry?.state, "started");
  assert.equal(withTx(store, (tx) => start(tx, key)).reason, "already_started");

  const settled = withTx(store, (tx) => settle(tx, { ...key, outcome: "accepted" }));
  assert.equal(settled.outcome, "applied");
  assert.equal(settled.entry?.state, "settled");
  assert.equal(settled.entry?.costUsd, null);
  assert.equal(settled.entry?.costUnknown, true);
  assert.equal(settled.entry?.usageUnknown, true);
  assert.equal(settled.entry?.provider, null);
  current = snap(store);
  assert.equal(current.byMeter.research_model.settled, 1);
  assert.equal(current.byMeter.research_model.reserved, 0);
  assert.equal(current.byMeter.research_model.unknownCost, true);
  assert.equal(current.unknownCost, true);

  const again = withTx(store, (tx) => settle(tx, { ...key, outcome: "accepted", costUsd: "99" }));
  assert.equal(again.outcome, "duplicate");
  assert.equal(again.reason, "already_settled");
  assert.equal(again.entry?.costUsd, null);
  assert.equal(again.entry?.revision, settled.entry?.revision);
});

test("P05.b: last-unit races, sub-limits cannot borrow and a 100 total refuses every new planned request", (t) => {
  // Default limits: research 59, opening 39, total 98. Two tasks race for the
  // last research unit, then the last opening unit; neither can borrow.
  const first = budget(t);
  seed(first.store, "research_model", 59);
  seed(first.store, "opening_model", 39);
  const researchA = reserveOne(first.store, { jobId: "task-a", stepId: "research", meter: "research_model" });
  const researchB = reserveOne(first.store, { jobId: "task-b", stepId: "research", meter: "research_model" });
  assert.equal(researchA.outcome, "applied");
  assert.equal(researchB.outcome, "denied");
  assert.equal(researchB.reason, "limit_research_model");
  assert.equal(reserveOne(first.store, { jobId: "task-a", stepId: "research", meter: "research_model" }).outcome, "duplicate");
  assert.equal(snap(first.store).byMeter.research_model.used, 60);

  const opening = reserveOne(first.store, { jobId: "task-c", stepId: "opening", meter: "opening_model" });
  assert.equal(opening.outcome, "applied");
  assert.equal(snap(first.store).byMeter.planned_model.used, 100);
  assert.equal(snap(first.store).byMeter.planned_model.remaining, 0);
  assert.equal(reserveOne(first.store, { jobId: "task-d", stepId: "research", meter: "research_model" }).reason, "limit_research_model");
  assert.equal(reserveOne(first.store, { jobId: "task-e", stepId: "opening", meter: "opening_model" }).reason, "limit_opening_model");

  // 59 + 40 = 99 with a raised opening sub-limit: only the shared total blocks.
  const second = budget(t, { limits: { openingModel: 60 } });
  seed(second.store, "research_model", 59);
  seed(second.store, "opening_model", 40);
  assert.equal(snap(second.store).byMeter.planned_model.used, 99);
  const openingA = reserveOne(second.store, { jobId: "open-a", stepId: "compare", meter: "opening_model" });
  const openingB = reserveOne(second.store, { jobId: "open-b", stepId: "compare", meter: "opening_model" });
  assert.equal(openingA.outcome, "applied");
  assert.equal(openingB.outcome, "denied");
  assert.equal(openingB.reason, "limit_planned_model");
  assert.equal(snap(second.store).byMeter.planned_model.used, 100);
  assert.equal(snap(second.store).byMeter.opening_model.used, 41);
  assert.equal(reserveOne(second.store, { jobId: "research-last", stepId: "research", meter: "research_model" }).reason, "limit_planned_model");

  // 60 + 39 = 99: the last shared unit is still available to opening until it is taken.
  const third = budget(t, { limits: { openingModel: 60 } });
  seed(third.store, "research_model", 60);
  seed(third.store, "opening_model", 39);
  assert.equal(snap(third.store).byMeter.planned_model.used, 99);
  assert.equal(reserveOne(third.store, { jobId: "open-c", stepId: "compare", meter: "opening_model" }).outcome, "applied");
  assert.equal(reserveOne(third.store, { jobId: "open-d", stepId: "compare", meter: "opening_model" }).reason, "limit_planned_model");
  assert.equal(reserveOne(third.store, { jobId: "research-extra", stepId: "research", meter: "research_model" }).reason, "limit_research_model");
});

test("P05.b: external reads and opening attempts have independent last-unit races", (t) => {
  const env = budget(t);
  seed(env.store, "external_read", 11, "net");
  seed(env.store, "opening_attempt", 9, "attempt");
  const readA = reserveOne(env.store, { jobId: "net-a", stepId: "read", meter: "external_read" });
  const readB = reserveOne(env.store, { jobId: "net-b", stepId: "read", meter: "external_read" });
  assert.equal(readA.outcome, "applied");
  assert.equal(readB.reason, "limit_external_read");
  assert.equal(reserveOne(env.store, { jobId: "net-a", stepId: "read", meter: "external_read" }).outcome, "duplicate");
  const attemptA = reserveOne(env.store, { jobId: "attempt-a", stepId: "placeholder", meter: "opening_attempt" });
  const attemptB = reserveOne(env.store, { jobId: "attempt-b", stepId: "placeholder", meter: "opening_attempt" });
  assert.equal(attemptA.outcome, "applied");
  assert.equal(attemptA.entry?.state, "settled");
  assert.equal(attemptA.entry?.outcome, "consumed");
  assert.equal(attemptB.reason, "limit_opening_attempt");
  assert.equal(reserveOne(env.store, { jobId: "attempt-a", stepId: "placeholder", meter: "opening_attempt" }).outcome, "duplicate");
  assert.equal(snap(env.store).byMeter.external_read.used, 12);
  assert.equal(snap(env.store).byMeter.opening_attempt.used, 10);
  assert.equal(snap(env.store).byMeter.research_model.used, 0);
});

test("opening attempt limits: proposed 10, stricter 2, disabled 0, legacy cap and pre-budget attempts", (t) => {
  const ten = budget(t);
  seed(ten.store, "opening_attempt", 10);
  assert.equal(snap(ten.store).byMeter.opening_attempt.used, 10);
  assert.equal(reserveOne(ten.store, { jobId: "attempt-11", stepId: "placeholder", meter: "opening_attempt" }).reason, "limit_opening_attempt");
  // The 10-attempt plugin limit is independent of the 100 planned-model total.
  assert.equal(snap(ten.store).byMeter.planned_model.limit, 100);
  assert.equal(reserveOne(ten.store, { jobId: "research-still", stepId: "research", meter: "research_model" }).outcome, "applied");
  assert.equal(snap(ten.store).byMeter.planned_model.remaining, 99);

  const strict = budget(t, { limits: { openingAttempt: 2 } });
  seed(strict.store, "opening_attempt", 2);
  assert.equal(reserveOne(strict.store, { jobId: "attempt-3", stepId: "placeholder", meter: "opening_attempt" }).reason, "limit_opening_attempt");

  const disabled = budget(t, { limits: { openingAttempt: 0 } });
  const first = reserveOne(disabled.store, { jobId: "attempt-off", stepId: "placeholder", meter: "opening_attempt" });
  assert.equal(first.outcome, "denied");
  assert.equal(first.reason, "meter_disabled");

  const legacy = budget(t, { limits: { openingAttempt: 10, legacyDailyAttempts: 2 } });
  assert.equal(snap(legacy.store).byMeter.opening_attempt.limit, 2);
  seed(legacy.store, "opening_attempt", 2);
  assert.equal(reserveOne(legacy.store, { jobId: "attempt-legacy", stepId: "placeholder", meter: "opening_attempt" }).reason, "limit_opening_attempt");

  // Attempts written by an unwrapped W01 claimAttempt still count for the day.
  const unwrapped = budget(t);
  const dayId = snap(unwrapped.store).activeDayId;
  assert.ok(dayId);
  for (let index = 0; index < 9; index++) {
    const claimed = unwrapped.store.claimAttempt({
      attemptId: `w01-${index}`, contentEventId: `content-${index}`, effectiveVersion: "v1",
      substanceKey: `substance-${index}`, dayId,
    });
    assert.equal(claimed.outcome, "applied");
  }
  const firstBudgeted = reserveOne(unwrapped.store, { jobId: "budget-1", stepId: "placeholder", meter: "opening_attempt" });
  assert.equal(firstBudgeted.outcome, "applied");
  const after = snap(unwrapped.store).byMeter.opening_attempt;
  assert.equal(after.ledgerUsed, 1);
  assert.equal(after.otherUsed, 9);
  assert.equal(after.used, 10);
  assert.equal(reserveOne(unwrapped.store, { jobId: "budget-2", stepId: "placeholder", meter: "opening_attempt" }).reason, "limit_opening_attempt");
});

test("P05.c: crash boundaries, unknown occupancy, late receipts once and null cost fields", (t) => {
  const env = budget(t);
  let store = env.store;
  const key = (stepId: string) => ({ jobId: "job-c", stepId, meter: "research_model" as const });
  const reopen = () => {
    store.close();
    store = env.open();
    t.after(() => { try { store.close(); } catch { /* already closed */ } });
    return store;
  };

  // Crash after reservation: provably unstarted, so release is allowed.
  assert.equal(reserveOne(store, key("reserved-only")).outcome, "applied");
  reopen();
  assert.equal(getBudgetEntryIn(store, key("reserved-only"))?.state, "reserved");
  assert.equal(snap(store).byMeter.research_model.reserved, 1);
  const released = withTx(store, (tx) => release(tx, { ...key("reserved-only"), reason: "interrupted_before_start" }));
  assert.equal(released.outcome, "applied");
  assert.equal(released.entry?.state, "released");
  assert.equal(snap(store).byMeter.research_model.used, 0);
  assert.equal(snap(store).byMeter.research_model.released, 1);

  // Crash after `started`: unknown occupancy for the original day.
  assert.equal(reserveOne(store, key("started-crash")).outcome, "applied");
  assert.equal(withTx(store, (tx) => start(tx, key("started-crash"))).outcome, "applied");
  reopen();
  const recovered = withTx(store, (tx) => recoverStarted(tx));
  assert.equal(recovered.outcome, "applied");
  assert.equal(recovered.recovered, 1);
  assert.equal(getBudgetEntryIn(store, key("started-crash"))?.state, "unknown");
  let current = snap(store);
  assert.equal(current.byMeter.research_model.unknown, 1);
  assert.equal(current.byMeter.research_model.used, 1);
  assert.equal(withTx(store, (tx) => release(tx, key("started-crash"))).outcome, "invalid");
  assert.equal(withTx(store, (tx) => release(tx, key("started-crash"))).reason, "not_releasable");

  // Late receipt: settles once, keeps the day and keeps missing fields null.
  const late = withTx(store, (tx) => settle(tx, { ...key("started-crash"), outcome: "accepted" }));
  assert.equal(late.outcome, "applied");
  assert.equal(late.entry?.state, "settled");
  assert.equal(late.entry?.dayId, "2027-01-04");
  assert.equal(late.entry?.costUsd, null);
  assert.equal(late.entry?.costUnknown, true);
  assert.equal(late.entry?.provider, null);
  assert.equal(snap(store).byMeter.research_model.used, 1);
  assert.equal(snap(store).byMeter.research_model.settled, 1);
  assert.equal(snap(store).byMeter.research_model.unknownCost, true);
  const lateAgain = withTx(store, (tx) => settle(tx, { ...key("started-crash"), outcome: "accepted", costUsd: "7" }));
  assert.equal(lateAgain.outcome, "duplicate");
  assert.equal(lateAgain.reason, "already_settled");
  assert.equal(lateAgain.entry?.costUsd, null);
  assert.equal(lateAgain.entry?.revision, late.entry?.revision);

  // Provider acceptance followed by a crash before local settlement: the
  // receipt arrives late twice and only the first one counts.
  assert.equal(reserveOne(store, key("late-twice")).outcome, "applied");
  assert.equal(withTx(store, (tx) => start(tx, key("late-twice"))).outcome, "applied");
  reopen();
  assert.equal(withTx(store, (tx) => recoverStarted(tx)).recovered, 1);
  const draft = store.createDraft({ contentEventId: "content-revoked", effectiveVersion: "v1" });
  store.revoke({ targetType: "scope", targetId: "scope", reason: "owner_withdrew" });
  assert.equal(store.drafts().find((row) => row.id === draft.draft!.id)?.state, "invalidated");
  const receipt = {
    ...key("late-twice"), outcome: "accepted" as const, provider: "provider-a", model: "model-a",
    inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: "0.25",
  };
  const firstReceipt = withTx(store, (tx) => settle(tx, receipt));
  assert.equal(firstReceipt.outcome, "applied");
  assert.equal(firstReceipt.entry?.costUsd, "0.25");
  assert.equal(firstReceipt.entry?.costUnknown, false);
  assert.equal(firstReceipt.entry?.usageUnknown, false);
  const secondReceipt = withTx(store, (tx) => settle(tx, { ...receipt, costUsd: "9.99" }));
  assert.equal(secondReceipt.outcome, "duplicate");
  assert.equal(secondReceipt.entry?.costUsd, "0.25");
  current = snap(store);
  assert.equal(current.byMeter.research_model.used, 2);
  assert.equal(current.byMeter.research_model.settled, 2);
  assert.equal(current.byMeter.research_model.unknown, 0);
  assert.equal(store.drafts().find((row) => row.id === draft.draft!.id)?.state, "invalidated");
  assert.equal(store.evidence().length, 0);

  // Crash after settlement: a replay is a duplicate, never a new charge.
  reopen();
  const afterRestart = withTx(store, (tx) => settle(tx, receipt));
  assert.equal(afterRestart.outcome, "duplicate");
  assert.equal(snap(store).byMeter.research_model.used, 2);
});

function getBudgetEntryIn(store: Store, key: { jobId: string; stepId: string; meter: ReserveMeter }) {
  return withTx(store, (tx) => getBudgetEntry(tx, key));
}

test("P05.d: pre-boundary/at-boundary/post-boundary reservations, release, original-day settlement and session reset", (t) => {
  const before = Date.parse("2027-01-04T15:59:59.999Z");
  const boundary = Date.parse("2027-01-04T16:00:00.000Z");
  const after = boundary + 1;
  const env = budget(t);
  const store = env.store;
  env.clock.at = before;
  assert.equal(snap(store).activeDayId, "2027-01-04");
  const lateKey = { jobId: "day", stepId: "reserved", meter: "research_model" as const };
  const startedKey = { jobId: "day", stepId: "started", meter: "research_model" as const };
  assert.equal(reserveOne(store, lateKey).outcome, "applied");
  assert.equal(reserveOne(store, startedKey).outcome, "applied");
  assert.equal(withTx(store, (tx) => start(tx, startedKey)).outcome, "applied");

  env.clock.at = boundary;
  const atBoundary = snap(store);
  assert.equal(atBoundary.activeDayId, "2027-01-05");
  assert.equal(atBoundary.day?.startsAt, boundary);
  assert.equal(atBoundary.byMeter.research_model.used, 0);
  const oldDay = snap(store, "2027-01-04");
  assert.equal(oldDay.byMeter.research_model.reserved, 0);
  assert.equal(oldDay.byMeter.research_model.released, 1);
  assert.equal(oldDay.byMeter.research_model.started, 1);
  assert.equal(oldDay.byMeter.research_model.used, 1);
  const expired = withTx(store, (tx) => start(tx, lateKey));
  assert.equal(expired.outcome, "stale");
  assert.equal(expired.reason, "reservation_expired");
  assert.equal(expired.entry?.state, "released");

  env.clock.at = after;
  assert.equal(withTx(store, (tx) => settle(tx, { ...startedKey, outcome: "accepted" })).outcome, "applied");
  const oldAfterSettle = snap(store, "2027-01-04");
  assert.equal(oldAfterSettle.byMeter.research_model.started, 0);
  assert.equal(oldAfterSettle.byMeter.research_model.settled, 1);
  assert.equal(oldAfterSettle.byMeter.research_model.used, 1);
  assert.equal(snap(store).byMeter.research_model.used, 0);
  assert.equal(snap(store).byMeter.research_model.remaining, 60);

  // A new reservation at the boundary belongs to the new day.
  assert.equal(reserveOne(store, { jobId: "day", stepId: "new", meter: "research_model" }).outcome, "applied");
  assert.equal(snap(store).byMeter.research_model.reserved, 1);
  // Session reset does not clear usage or restore quota.
  const reset = store.beginSession("s2");
  assert.equal(reset.outcome, "applied");
  const afterReset = snap(store);
  assert.equal(afterReset.activeDayId, "2027-01-05");
  assert.equal(afterReset.byMeter.research_model.reserved, 1);
  assert.equal(afterReset.byMeter.research_model.remaining, 59);
});

test("P05.d: DST day lengths, a pending zone transition and clock rollback/jump suspension", (t) => {
  // Deterministic IANA calendar: 23-hour and 25-hour local days.
  const spring = quotaDayAt("America/New_York", 1, Date.parse("2027-03-14T12:00:00Z"));
  assert.equal(spring.dayId, "2027-03-14");
  assert.equal(spring.endsAt - spring.startsAt, 23 * 3_600_000);
  const fall = quotaDayAt("America/New_York", 1, Date.parse("2027-11-07T12:00:00Z"));
  assert.equal(fall.dayId, "2027-11-07");
  assert.equal(fall.endsAt - fall.startsAt, 25 * 3_600_000);

  const startAtLocal = Date.parse("2027-01-04T02:00:00Z");
  const oldEnd = Date.parse("2027-01-04T16:00:00Z");
  const env = budget(t, { timeZone: "Asia/Shanghai" });
  const store = env.store;
  env.clock.at = startAtLocal;
  const ongoing = { jobId: "zone", stepId: "ongoing", meter: "research_model" as const };
  assert.equal(reserveOne(store, ongoing).outcome, "applied");
  assert.equal(withTx(store, (tx) => start(tx, ongoing)).outcome, "applied");
  assert.equal(withTx(store, (tx) => configureBudget(tx, { timeZone: "America/Los_Angeles" })).outcome, "applied");
  let current = snap(store);
  assert.equal(current.clock.pendingTimeZone, "America/Los_Angeles");
  assert.equal(current.timeZone, "Asia/Shanghai");
  assert.equal(current.zoneRevision, 1);

  env.clock.at = oldEnd - 1;
  const unstarted = { jobId: "zone", stepId: "pre-boundary", meter: "research_model" as const };
  assert.equal(reserveOne(store, unstarted).outcome, "applied");
  env.clock.at = oldEnd;
  current = snap(store);
  assert.equal(current.activeDayId, "2027-01-05");
  assert.equal(current.day?.timeZone, "America/Los_Angeles");
  assert.equal(current.day?.zoneRevision, 2);
  assert.equal(current.day?.transition, true);
  assert.equal(current.day?.startsAt, oldEnd);
  assert.equal(current.day?.endsAt, Date.parse("2027-01-06T08:00:00Z"));
  assert.equal((current.day?.endsAt ?? 0) - (current.day?.startsAt ?? 0), 40 * 3_600_000);
  assert.equal(current.clock.pendingTimeZone, null);
  assert.equal(snap(store, "2027-01-04").byMeter.research_model.released, 1);

  assert.equal(reserveOne(store, { jobId: "zone", stepId: "transition", meter: "research_model" }).outcome, "applied");
  env.clock.at = oldEnd + 24 * 3_600_000;
  current = snap(store);
  assert.equal(current.activeDayId, "2027-01-05");
  assert.equal(current.day?.endsAt, Date.parse("2027-01-06T08:00:00Z"));
  assert.equal(reserveOne(store, { jobId: "zone", stepId: "transition-2", meter: "research_model" }).outcome, "applied");
  assert.equal(snap(store).byMeter.research_model.used, 2);

  env.clock.at = Date.parse("2027-01-06T08:00:00Z");
  current = snap(store);
  assert.equal(current.activeDayId, "2027-01-06");
  assert.equal(current.day?.transition, false);
  assert.equal(current.day?.startsAt, Date.parse("2027-01-06T08:00:00Z"));
  assert.equal(current.day?.endsAt, Date.parse("2027-01-07T08:00:00Z"));
  assert.equal(current.byMeter.research_model.used, 0);
  assert.equal(snap(store, "2027-01-05").byMeter.research_model.released, 2);

  // Switching back east also waits for the next old-day boundary.
  assert.equal(withTx(store, (tx) => configureBudget(tx, { timeZone: "Asia/Shanghai" })).outcome, "applied");
  env.clock.at = Date.parse("2027-01-07T08:00:00Z");
  current = snap(store);
  assert.equal(current.day?.timeZone, "Asia/Shanghai");
  assert.equal(current.day?.zoneRevision, 3);
  assert.equal(current.day?.transition, true);
  assert.equal(current.day?.startsAt, Date.parse("2027-01-07T08:00:00Z"));
  assert.equal(current.day?.endsAt, Date.parse("2027-01-08T16:00:00Z"));
  assert.equal(current.day?.dayId, "2027-01-08");

  // Rollback cannot reopen a closed day; a jump suspends new work until reconciliation.
  const rollback = budget(t);
  const rStore = rollback.store;
  rollback.clock.at = startAtLocal;
  assert.equal(reserveOne(rStore, { jobId: "roll", stepId: "one", meter: "research_model" }).outcome, "applied");
  rollback.clock.at = startAtLocal - 3_600_000;
  const refused = reserveOne(rStore, { jobId: "roll", stepId: "back", meter: "research_model" });
  assert.equal(refused.outcome, "denied");
  assert.equal(refused.reason, "clock_rollback");
  current = snap(rStore);
  assert.equal(current.clock.trusted, false);
  assert.equal(current.byMeter.research_model.used, 1);
  rollback.clock.at = startAtLocal;
  assert.equal(reserveOne(rStore, { jobId: "roll", stepId: "two", meter: "research_model" }).outcome, "applied");

  rollback.clock.at = startAtLocal + 3 * 86_400_000;
  const jump = reserveOne(rStore, { jobId: "roll", stepId: "jump", meter: "research_model" });
  assert.equal(jump.outcome, "denied");
  assert.equal(jump.reason, "clock_jump");
  current = snap(rStore);
  assert.equal(current.clock.suspended, true);
  assert.equal(current.clock.trusted, false);
  assert.equal(current.activeDayId, "2027-01-04");
  const suspended = reserveOne(rStore, { jobId: "roll", stepId: "suspended", meter: "research_model" });
  assert.equal(suspended.outcome, "denied");
  assert.equal(suspended.reason, "clock_suspended");
  const resumed = withTx(rStore, (tx) => resumeClock(tx, { observedAt: rollback.clock.at }));
  assert.equal(resumed.outcome, "applied");
  assert.equal(resumed.clock.suspended, false);
  current = snap(rStore);
  assert.equal(current.clock.trusted, true);
  assert.equal(current.activeDayId, "2027-01-07");
  assert.equal(current.byMeter.research_model.used, 0);
  assert.equal(current.byMeter.research_model.remaining, 60);
  assert.deepEqual(withTx(rStore, (tx) => budgetDays(tx)).map((day) => day.dayId), ["2027-01-04", "2027-01-07"]);
  assert.equal(reserveOne(rStore, { jobId: "roll", stepId: "fresh", meter: "research_model" }).outcome, "applied");
});


test("P05.d: a DST fall-back day closes once and a backward clock cannot reopen the closed day", (t) => {
  const env = newStore(t);
  const store = env.store;
  const dayStart = Date.parse("2027-11-07T04:00:00Z");
  const dayEnd = Date.parse("2027-11-08T05:00:00Z");
  env.clock.at = dayStart;
  store.transaction((tx) => ensureBudget(tx, { timeZone: "America/New_York" }));
  env.clock.at = dayEnd - 1_000;
  let current = snap(store);
  assert.equal(current.activeDayId, "2027-11-07");
  assert.equal(current.day?.startsAt, dayStart);
  assert.equal(current.day?.endsAt, dayEnd);
  assert.equal((current.day?.endsAt ?? 0) - (current.day?.startsAt ?? 0), 25 * 3_600_000);
  const started = { jobId: "fall", stepId: "work", meter: "research_model" as const };
  assert.equal(reserveOne(store, started).outcome, "applied");
  assert.equal(withTx(store, (tx) => start(tx, started)).outcome, "applied");

  env.clock.at = dayEnd;
  current = snap(store);
  assert.equal(current.activeDayId, "2027-11-08");
  assert.equal(current.byMeter.research_model.used, 0);
  env.clock.at = dayEnd - 1;
  const rolledBack = reserveOne(store, { jobId: "fall", stepId: "back", meter: "research_model" });
  assert.equal(rolledBack.outcome, "denied");
  assert.equal(rolledBack.reason, "clock_rollback");
  current = snap(store);
  assert.equal(current.activeDayId, "2027-11-08");
  assert.deepEqual(withTx(store, (tx) => budgetDays(tx)).map((day) => day.dayId), ["2027-11-07", "2027-11-08"]);
  const oldDay = snap(store, "2027-11-07");
  assert.equal(oldDay.day?.state, "closed");
  assert.equal(oldDay.byMeter.research_model.started, 1);
  assert.equal(oldDay.byMeter.research_model.used, 1);
});

test("P05.d: re-pairing carries non-content counters instead of resetting the day", (t) => {
  const env = budget(t);
  seed(env.store, "research_model", 3, "old");
  seed(env.store, "opening_model", 2, "old");
  seed(env.store, "external_read", 5, "old");
  seed(env.store, "opening_attempt", 4, "old");
  const carry = withTx(env.store, (tx) => exportCarry(tx));
  assert.equal(carry.format, "lulu.budget.carry.v1");
  assert.equal(carry.counts.research_model, 3);
  assert.equal(carry.counts.opening_model, 2);
  assert.equal(carry.counts.external_read, 5);
  assert.equal(carry.counts.opening_attempt, 4);
  assert.ok(!JSON.stringify(carry).includes("excerpt"));
  assert.ok(!JSON.stringify(carry).includes("prompt"));

  const target = newStore(t, {
    dir: env.dir, file: join(env.dir, "paired.sqlite"), binding: "b2", clock: { clock: env.clock, now: env.now },
  });
  target.store.transaction((tx) => ensureBudget(tx));
  const imported = withTx(target.store, (tx) => importCarry(tx, carry));
  assert.equal(imported.outcome, "applied");
  assert.equal(imported.imported, true);
  let current = snap(target.store);
  assert.equal(current.byMeter.research_model.used, 3);
  assert.equal(current.byMeter.opening_model.used, 2);
  assert.equal(current.byMeter.external_read.used, 5);
  assert.equal(current.byMeter.opening_attempt.used, 4);
  assert.equal(current.byMeter.planned_model.used, 5);
  assert.equal(current.byMeter.planned_model.remaining, 95);
  assert.equal(current.byMeter.research_model.remaining, 57);

  const repeated = withTx(target.store, (tx) => importCarry(tx, carry));
  assert.equal(repeated.outcome, "duplicate");
  assert.equal(repeated.reason, "already_carried");
  assert.equal(repeated.imported, false);
  assert.equal(snap(target.store).byMeter.research_model.used, 3);
  const sameBinding = withTx(env.store, (tx) => importCarry(tx, carry));
  assert.equal(sameBinding.outcome, "duplicate");
  assert.equal(sameBinding.reason, "same_binding");
  const wrongDay = withTx(target.store, (tx) => importCarry(tx, { ...carry, day: { ...carry.day, dayId: "2027-01-03" } }));
  assert.equal(wrongDay.outcome, "denied");
  assert.equal(wrongDay.reason, "day_mismatch");
  assert.equal(snap(target.store).byMeter.research_model.used, 3);

  assert.equal(withTx(target.store, (tx) => configureBudget(tx, { limits: { legacyDailyAttempts: 2 } })).outcome, "applied");
  assert.equal(snap(target.store).byMeter.opening_attempt.limit, 2);
  assert.equal(reserveOne(target.store, { jobId: "new-attempt", stepId: "placeholder", meter: "opening_attempt" }).reason, "limit_opening_attempt");
});

test("limits: raising keeps usage, lowering applies immediately, invalid config is rejected", (t) => {
  const env = budget(t);
  seed(env.store, "research_model", 5);
  assert.equal(snap(env.store).byMeter.research_model.used, 5);
  assert.equal(withTx(env.store, (tx) => configureBudget(tx, { limits: { researchModel: 4 } })).outcome, "applied");
  let current = snap(env.store);
  assert.equal(current.byMeter.research_model.limit, 4);
  assert.equal(current.byMeter.research_model.used, 5);
  assert.equal(current.byMeter.research_model.remaining, 0);
  assert.equal(reserveOne(env.store, { jobId: "limit", stepId: "lowered", meter: "research_model" }).reason, "limit_research_model");

  assert.equal(withTx(env.store, (tx) => configureBudget(tx, { limits: { researchModel: 10 } })).outcome, "applied");
  current = snap(env.store);
  assert.equal(current.byMeter.research_model.used, 5);
  assert.equal(current.byMeter.research_model.remaining, 5);
  assert.equal(reserveOne(env.store, { jobId: "limit", stepId: "raised", meter: "research_model" }).outcome, "applied");

  assert.equal(withTx(env.store, (tx) => configureBudget(tx, { limits: { researchModel: 6 } })).outcome, "applied");
  assert.equal(reserveOne(env.store, { jobId: "limit", stepId: "lowered-again", meter: "research_model" }).reason, "limit_research_model");
  assert.equal(withTx(env.store, (tx) => configureBudget(tx, { limits: { researchModel: 6 } })).outcome, "duplicate");

  assert.throws(() => withTx(env.store, (tx) => configureBudget(tx, { limits: { researchModel: -1 } })), StorageError);
  assert.throws(() => withTx(env.store, (tx) => configureBudget(tx, { timeZone: "Not/A_Zone" })), StorageError);
  assert.throws(() => withTx(env.store, (tx) => configureBudget(tx, { maxClockAdvanceMs: 0 })), StorageError);
  assert.throws(() => withTx(env.store, (tx) => configureBudget(tx, { clockRollbackToleranceMs: -1 })), StorageError);
  assert.equal(snap(env.store).byMeter.research_model.limit, 6);
});

test("observation_model is tracked separately and never draws from planned_model", (t) => {
  const env = budget(t);
  seed(env.store, "research_model", 60);
  seed(env.store, "opening_model", 40);
  assert.equal(snap(env.store).byMeter.planned_model.used, 100);
  const key = { jobId: "observe", stepId: "batch-1", meter: "observation_model" as const };
  const observed = reserveOne(env.store, key);
  assert.equal(observed.outcome, "applied");
  assert.equal(observed.usage?.limit, null);
  assert.equal(observed.usage?.remaining, null);
  assert.equal(snap(env.store).byMeter.planned_model.used, 100);
  assert.equal(snap(env.store).byMeter.observation_model.used, 1);
  assert.equal(withTx(env.store, (tx) => start(tx, key)).outcome, "applied");
  assert.equal(withTx(env.store, (tx) => settle(tx, { ...key, outcome: "accepted" })).outcome, "applied");
  assert.equal(snap(env.store).byMeter.planned_model.used, 100);

  assert.equal(withTx(env.store, (tx) => configureBudget(tx, { limits: { observationModel: 0 } })).outcome, "applied");
  assert.equal(reserveOne(env.store, { jobId: "observe", stepId: "batch-2", meter: "observation_model" }).reason, "meter_disabled");
  assert.equal(withTx(env.store, (tx) => configureBudget(tx, { limits: { observationModel: 2 } })).outcome, "applied");
  assert.equal(reserveOne(env.store, { jobId: "observe", stepId: "batch-3", meter: "observation_model" }).outcome, "applied");
  assert.equal(reserveOne(env.store, { jobId: "observe", stepId: "batch-4", meter: "observation_model" }).reason, "limit_observation_model");
  assert.equal(snap(env.store).byMeter.research_model.used, 60);
});

test("transaction rollback discards a reservation and a second config never resets defaults", (t) => {
  const env = budget(t);
  assert.throws(() => env.store.transaction((tx) => {
    const reserved = reserve(tx, { jobId: "rollback", stepId: "step", meter: "research_model" });
    assert.equal(reserved.outcome, "applied");
    throw new Error("boom");
  }), /boom/);
  assert.equal(snap(env.store).byMeter.research_model.used, 0);
  assert.equal(snap(env.store).byMeter.research_model.reserved, 0);
  assert.equal(getBudgetEntryIn(env.store, { jobId: "rollback", stepId: "step", meter: "research_model" }), null);

  const direct = budget(t, { timeZone: "UTC", limits: { researchModel: 7 } });
  direct.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai", limits: { researchModel: 99 } }));
  assert.equal(snap(direct.store).timeZone, "UTC");
  assert.equal(snap(direct.store).byMeter.research_model.limit, 7);
});

test("settle(released) releases only a reservation and claim epochs reject stale callers", (t) => {
  const env = budget(t);
  const store = env.store;
  const key = { jobId: "epoch", stepId: "step", meter: "research_model" as const };
  const reserved = reserveOne(store, { ...key, claimEpoch: 2 });
  assert.equal(reserved.outcome, "applied");
  assert.equal(reserved.entry?.claimEpoch, 2);
  assert.equal(withTx(store, (tx) => start(tx, { ...key, claimEpoch: 1 })).outcome, "stale");
  assert.equal(withTx(store, (tx) => start(tx, { ...key, claimEpoch: 1 })).reason, "claim_epoch");
  assert.equal(withTx(store, (tx) => start(tx, { ...key, claimEpoch: 2 })).outcome, "applied");
  assert.equal(withTx(store, (tx) => settle(tx, { ...key, claimEpoch: 1, outcome: "accepted" })).outcome, "stale");
  assert.equal(withTx(store, (tx) => settle(tx, { ...key, claimEpoch: 2, outcome: "accepted" })).outcome, "applied");

  const releasable = { jobId: "epoch", stepId: "released-by-settle", meter: "research_model" as const };
  assert.equal(reserveOne(store, releasable).outcome, "applied");
  assert.equal(withTx(store, (tx) => settle(tx, { ...releasable, outcome: "released", reason: "cancelled" })).outcome, "applied");
  const released = getBudgetEntryIn(store, releasable);
  assert.equal(released?.state, "released");
  assert.equal(released?.outcome, "released");
  assert.equal(withTx(store, (tx) => release(tx, releasable)).outcome, "duplicate");
  const replay = reserveOne(store, releasable);
  assert.equal(replay.outcome, "denied");
  assert.equal(replay.reason, "step_released");
});

test("W01 C boundary wrappers: claim/start/settle are atomic and refuse unbudgeted or unstartable steps", (t) => {
  const env = budget(t);
  const store = env.store;
  const job = { jobId: "job-wrap", stepId: "research", meter: "research_model" as const };
  const claimed = claimReservedJob(store, {
    ...job, kind: "research", leaseMs: 60_000, inputVersions: { plan: "v1" },
  });
  assert.equal(claimed.outcome, "applied");
  assert.equal(claimed.charged, true);
  assert.equal(claimed.job?.state, "reserved");
  assert.equal(snap(store).byMeter.research_model.reserved, 1);

  const replayed = claimReservedJob(store, {
    ...job, kind: "research", leaseMs: 60_000, inputVersions: { plan: "v1" },
  });
  assert.equal(replayed.outcome, "denied");
  assert.equal(replayed.reason, "job_claimed");
  assert.equal(replayed.charged, false);
  assert.equal(snap(store).byMeter.research_model.used, 1);

  const started = startReservedJob(store, { ...job, claimEpoch: 1 });
  assert.equal(started.outcome, "applied");
  assert.equal(started.committed, true);
  assert.equal(started.entry?.state, "started");
  assert.equal(store.job(job.jobId, job.stepId, job.meter)?.state, "started");
  assert.equal(startReservedJob(store, { ...job, claimEpoch: 1 }).outcome, "duplicate");

  const settled = settleReservedJob(store, {
    ...job, claimEpoch: 1, outcome: "accepted", provider: "provider-a", model: "model-a",
    inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: "0.01",
  });
  assert.equal(settled.outcome, "applied");
  assert.equal(settled.committed, true);
  assert.equal(settled.entry?.state, "settled");
  assert.equal(settled.entry?.costUsd, "0.01");
  assert.equal(store.job(job.jobId, job.stepId, job.meter)?.state, "settled");
  const settledAgain = settleReservedJob(store, { ...job, claimEpoch: 1, outcome: "accepted", costUsd: "9" });
  assert.equal(settledAgain.outcome, "duplicate");
  assert.equal(settledAgain.committed, false);
  assert.equal(snap(store).byMeter.research_model.used, 1);

  // A budget refusal prevents the W01 job from being claimed at all.
  assert.equal(withTx(store, (tx) => configureBudget(tx, { limits: { researchModel: 0 } })).outcome, "applied");
  const refused = claimReservedJob(store, { jobId: "job-off", stepId: "research", meter: "research_model", kind: "research", leaseMs: 60_000, inputVersions: {} });
  assert.equal(refused.outcome, "denied");
  assert.equal(refused.reason, "meter_disabled");
  assert.equal(refused.charged, false);
  assert.equal(store.job("job-off", "research", "research_model"), undefined);
  assert.equal(withTx(store, (tx) => configureBudget(tx, { limits: { researchModel: 60 } })).outcome, "applied");
  assert.equal(snap(store).byMeter.research_model.used, 1);

  // If the budget start is refused, the W01 start is rolled back as well.
  const held = claimReservedJob(store, { jobId: "job-clock", stepId: "research", meter: "research_model", kind: "research", leaseMs: 60_000, inputVersions: {} });
  assert.equal(held.outcome, "applied");
  env.clock.at -= 3_600_000;
  const blocked = startReservedJob(store, { jobId: "job-clock", stepId: "research", meter: "research_model", claimEpoch: 1 });
  assert.equal(blocked.outcome, "denied");
  assert.equal(blocked.reason, "clock_rollback");
  assert.equal(blocked.committed, false);
  assert.equal(store.job("job-clock", "research", "research_model")?.state, "reserved");
  assert.equal(getBudgetEntryIn(store, { jobId: "job-clock", stepId: "research", meter: "research_model" })?.state, "reserved");
  env.clock.at += 3_600_000;
  assert.equal(startReservedJob(store, { jobId: "job-clock", stepId: "research", meter: "research_model", claimEpoch: 1 }).outcome, "applied");

  // Lease expiry: a fresh W01 job cannot start; an expired started job becomes unknown
  // and its late receipt settles the budget entry once without re-running W01.
  const lease = claimReservedJob(store, { jobId: "job-lease", stepId: "research", meter: "research_model", kind: "research", leaseMs: 1_000, inputVersions: {} });
  assert.equal(lease.outcome, "applied");
  env.clock.at += 5_000;
  const leaseRefused = startReservedJob(store, { jobId: "job-lease", stepId: "research", meter: "research_model", claimEpoch: 1 });
  assert.equal(leaseRefused.outcome, "stale");
  assert.equal(leaseRefused.reason, "lease_expired");
  assert.equal(store.job("job-lease", "research", "research_model")?.state, "reserved");

  const expiring = claimReservedJob(store, { jobId: "job-unknown", stepId: "research", meter: "research_model", kind: "research", leaseMs: 1_000, inputVersions: {} });
  assert.equal(expiring.outcome, "applied");
  assert.equal(startReservedJob(store, { jobId: "job-unknown", stepId: "research", meter: "research_model", claimEpoch: 1 }).outcome, "applied");
  env.clock.at += 5_000;
  const unknown = claimReservedJob(store, { jobId: "job-unknown", stepId: "research", meter: "research_model", kind: "research", leaseMs: 60_000, inputVersions: {} });
  assert.equal(unknown.outcome, "held");
  assert.equal(unknown.reason, "started_job_lease_expired");
  assert.equal(store.job("job-unknown", "research", "research_model")?.state, "unknown");
  assert.equal(getBudgetEntryIn(store, { jobId: "job-unknown", stepId: "research", meter: "research_model" })?.state, "unknown");
  const late = settleReservedJob(store, { jobId: "job-unknown", stepId: "research", meter: "research_model", claimEpoch: 1, outcome: "accepted" });
  assert.equal(late.outcome, "applied");
  assert.equal(late.committed, true);
  assert.equal(late.entry?.state, "settled");
  assert.equal(store.job("job-unknown", "research", "research_model")?.state, "unknown");
});

test("W01 E boundary wrapper: placeholder consumes one attempt, refused claims and replays do not charge", (t) => {
  const env = budget(t);
  const store = env.store;
  const dayId = snap(store).activeDayId;
  assert.ok(dayId);
  const first = claimBudgetedAttempt(store, {
    attemptId: "attempt-1", contentEventId: "content-1", effectiveVersion: "v1", substanceKey: "substance-1",
    dayId, deliveryRequested: false,
  });
  assert.equal(first.outcome, "applied");
  assert.equal(first.charged, true);
  assert.equal(first.attempt?.attemptId, "attempt-1");
  assert.equal(first.budget?.entry?.state, "settled");
  assert.equal(first.budget?.entry?.outcome, "consumed");
  assert.equal(snap(store).byMeter.opening_attempt.used, 1);
  assert.equal(snap(store).byMeter.opening_attempt.settled, 1);

  const replay = claimBudgetedAttempt(store, {
    attemptId: "attempt-1", contentEventId: "content-1", effectiveVersion: "v1", substanceKey: "substance-1",
    dayId, deliveryRequested: false,
  });
  assert.equal(replay.outcome, "duplicate");
  assert.equal(replay.charged, false);
  assert.equal(snap(store).byMeter.opening_attempt.used, 1);

  // Cancelling the host call before it happens still consumes the attempt.
  assert.equal(store.cancelAttemptBeforeCall("attempt-1", "owner_cancelled").outcome, "applied");
  assert.equal(snap(store).byMeter.opening_attempt.used, 1);

  const wrongDay = claimBudgetedAttempt(store, {
    attemptId: "attempt-day", contentEventId: "content-day", effectiveVersion: "v1", substanceKey: "substance-day",
    dayId: "2027-01-03",
  });
  assert.equal(wrongDay.outcome, "stale");
  assert.equal(wrongDay.reason, "day_mismatch");
  assert.equal(wrongDay.charged, false);
  assert.equal(attemptsNamed(store, "attempt-day"), 0);

  assert.equal(withTx(store, (tx) => configureBudget(tx, { limits: { openingAttempt: 1 } })).outcome, "applied");
  const refused = claimBudgetedAttempt(store, {
    attemptId: "attempt-2", contentEventId: "content-2", effectiveVersion: "v1", substanceKey: "substance-2", dayId,
  });
  assert.equal(refused.outcome, "denied");
  assert.equal(refused.reason, "limit_opening_attempt");
  assert.equal(refused.charged, false);
  assert.equal(attemptsNamed(store, "attempt-2"), 0);
  assert.equal(snap(store).byMeter.opening_attempt.used, 1);

  // A claim refused by W01 (pending input) rolls back the budget charge.
  assert.equal(withTx(store, (tx) => configureBudget(tx, { limits: { openingAttempt: 10 } })).outcome, "applied");
  store.registerInbound({ sourceNamespace: "wechat", sourceMessageId: "m-pending", contentFingerprint: "fp-pending", receivedAt: env.clock.at });
  const held = claimBudgetedAttempt(store, {
    attemptId: "attempt-3", contentEventId: "content-3", effectiveVersion: "v1", substanceKey: "substance-3", dayId,
  });
  assert.equal(held.outcome, "held");
  assert.equal(held.reason, "pending_input");
  assert.equal(held.charged, false);
  assert.equal(attemptsNamed(store, "attempt-3"), 0);
  assert.equal(snap(store).byMeter.opening_attempt.used, 1);
  assert.equal(getBudgetEntryIn(store, { jobId: "attempt-3", stepId: "attempt", meter: "opening_attempt" }), null);

  // A recheck refusal also charges nothing.
  const clean = budget(t);
  const cleanDay = snap(clean.store).activeDayId;
  assert.ok(cleanDay);
  const rechecked = claimBudgetedAttempt(clean.store, {
    attemptId: "attempt-recheck", contentEventId: "content-recheck", effectiveVersion: "v1",
    substanceKey: "substance-recheck", dayId: cleanDay,
  }, { recheck: () => ({ allowed: false, reason: "source_changed", outcome: "denied" }) });
  assert.equal(rechecked.outcome, "denied");
  assert.equal(rechecked.reason, "source_changed");
  assert.equal(rechecked.charged, false);
  assert.equal(snap(clean.store).byMeter.opening_attempt.used, 0);
});

function attemptsNamed(store: Store, attemptId: string): number {
  return store.attempts().filter((row) => row.attemptId === attemptId).length;
}

test("usage/status projections report all counters, unknown cost and the current clock", (t) => {
  const env = budget(t);
  seed(env.store, "research_model", 1);
  assert.equal(reserveOne(env.store, { jobId: "status", stepId: "started", meter: "opening_model" }).outcome, "applied");
  assert.equal(withTx(env.store, (tx) => start(tx, { jobId: "status", stepId: "started", meter: "opening_model" })).outcome, "applied");
  const projection = withTx(env.store, (tx) => status(tx, { meters: ["external_read"] }));
  assert.equal(projection.meters.length, 1);
  assert.equal(projection.meters[0]?.meter, "external_read");
  assert.equal(projection.byMeter.research_model.settled, 1);
  assert.equal(projection.byMeter.opening_model.started, 1);
  assert.equal(projection.byMeter.planned_model.used, 2);
  assert.equal(projection.byMeter.external_read.remaining, 12);
  assert.equal(projection.clock.trusted, true);
  assert.equal(projection.dayId, "2027-01-04");
});
