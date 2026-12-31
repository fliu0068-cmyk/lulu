import assert from "node:assert/strict";
import test from "node:test";
import { LayerStore, StorageError } from "../index.ts";
import { fixedClock, newStore, startAt } from "./store-support.ts";

// W01 pending_task consumption API tests (E1). Fixed clock, temporary SQLite,
// synthetic ids only; no real model, network, channel or personal data.

function enqueue(
  store: LayerStore,
  kind: "recompute" | "cleanup",
  targetType: string,
  targetId: string,
  targetRevision = 1,
  reason = "test",
): string {
  assert.equal(store.enqueueTask(kind, targetType, targetId, targetRevision, reason), 1);
  const task = store.tasks({ kind, targetType, targetId, targetRevision, state: "pending" })
    .find((row) => row.reason === reason);
  assert.ok(task, "enqueued task not found");
  return task.id;
}

test("task lifecycle: claim once, settle done with note, duplicate settle is idempotent and survives reopen", (t) => {
  const env = newStore(t, { clock: fixedClock(startAt) });
  const store = env.store;
  const taskId = enqueue(store, "recompute", "derived", "obj-1", 3, "revocation:1");
  const before = store.task(taskId)!;
  assert.equal(before.state, "pending");
  assert.equal(before.attempts, 0);
  assert.equal(before.createdAt, startAt);
  assert.equal(before.updatedAt, startAt);
  assert.equal(before.note, null);

  env.clock.at = startAt + 1_000;
  const claimed = store.claimPendingTask({ kind: "recompute", targetType: "derived", targetId: "obj-1" });
  assert.equal(claimed.outcome, "applied");
  assert.equal(claimed.task!.id, taskId);
  assert.equal(claimed.task!.state, "running");
  assert.equal(claimed.task!.attempts, 1, "claim increments attempts as the claim epoch");
  assert.equal(claimed.task!.updatedAt, env.clock.at);
  assert.equal(claimed.task!.createdAt, startAt);

  // The row is running, so a second claim (even filtered only by kind) finds
  // nothing and cannot double-claim the same attempt.
  const second = store.claimPendingTask({ kind: "recompute" });
  assert.equal(second.outcome, "denied");
  assert.equal(second.reason, "no_pending_task");
  assert.equal(second.task, null);
  const byId = store.claimPendingTask({ id: taskId });
  assert.equal(byId.outcome, "denied");
  assert.equal(byId.reason, "task_not_pending");
  assert.equal(byId.task!.id, taskId);
  assert.equal(byId.task!.state, "running");
  assert.equal(byId.task!.attempts, 1);

  // A wrong attempt cannot settle the running row.
  const wrong = store.settleTask({ id: taskId, attempt: 2, state: "done", note: "wrong worker" });
  assert.equal(wrong.outcome, "stale");
  assert.equal(wrong.reason, "claim_epoch");
  assert.equal(store.task(taskId)!.state, "running");
  assert.equal(store.task(taskId)!.attempts, 1);

  env.clock.at = startAt + 2_000;
  const settled = store.settleTask({ id: taskId, attempt: 1, state: "done", note: "reconcile:rebuilt" });
  assert.equal(settled.outcome, "applied");
  assert.equal(settled.task!.state, "done");
  assert.equal(settled.task!.attempts, 1);
  assert.equal(settled.task!.note, "reconcile:rebuilt");
  assert.equal(settled.task!.updatedAt, env.clock.at);

  // Repeating the same settlement is idempotent: no write, original note kept.
  env.clock.at = startAt + 3_000;
  const duplicate = store.settleTask({ id: taskId, attempt: 1, state: "done", note: "other note" });
  assert.equal(duplicate.outcome, "duplicate");
  assert.equal(duplicate.reason, "already_settled");
  assert.equal(duplicate.task!.note, "reconcile:rebuilt");
  assert.equal(duplicate.task!.updatedAt, startAt + 2_000);

  // Same attempt, conflicting terminal state is refused, not overwritten.
  const conflicting = store.settleTask({ id: taskId, attempt: 1, state: "blocked", note: "late failure" });
  assert.equal(conflicting.outcome, "denied");
  assert.equal(conflicting.reason, "already_settled");
  assert.equal(store.task(taskId)!.state, "done");
  assert.equal(store.task(taskId)!.note, "reconcile:rebuilt");

  // An attempt number ahead of the task is stale after settlement.
  assert.equal(store.settleTask({ id: taskId, attempt: 2, state: "done" }).outcome, "stale");

  // A finished natural key may be enqueued again; the unique open index only
  // blocks pending/running duplicates.
  const secondId = enqueue(store, "recompute", "derived", "obj-1", 3, "revocation:2");
  assert.notEqual(secondId, taskId);
  assert.equal(store.tasks({ targetId: "obj-1" }).length, 2);

  // Persistence across reopen: the done row and the new pending row survive.
  env.store.close();
  const reopened = env.open();
  t.after(() => { try { reopened.close(); } catch { /* already closed */ } });
  assert.equal(reopened.tasks().length, 2);
  assert.equal(reopened.task(taskId)!.state, "done");
  assert.equal(reopened.task(taskId)!.note, "reconcile:rebuilt");
  const reclaimed = reopened.claimPendingTask({ id: secondId });
  assert.equal(reclaimed.outcome, "applied");
  assert.equal(reclaimed.task!.attempts, 1);
  assert.equal(reopened.settleTask({ id: secondId, attempt: 1, state: "done", note: "second" }).outcome, "applied");
  assert.equal(reopened.recovery().pendingTasks, 0);
});

test("claim is single-writer across connections: no double-claim and deterministic (created_at, id) order", (t) => {
  const env = newStore(t);
  const a = env.store;
  const b = env.open();
  t.after(() => { try { b.close(); } catch { /* already closed */ } });
  const ids = [
    enqueue(a, "recompute", "derived", "d1"),
    enqueue(a, "recompute", "derived", "d2"),
    enqueue(a, "cleanup", "evidence", "e1"),
  ];
  const claimedByA = a.claimPendingTask({ kind: "recompute" });
  const claimedByB = b.claimPendingTask({ kind: "recompute" });
  assert.equal(claimedByA.outcome, "applied");
  assert.equal(claimedByB.outcome, "applied");
  assert.notEqual(claimedByA.task!.id, claimedByB.task!.id);
  assert.deepEqual([claimedByA.task!.id, claimedByB.task!.id].sort(), [ids[0]!, ids[1]!].sort());
  assert.equal(claimedByA.task!.attempts, 1);
  assert.equal(claimedByB.task!.attempts, 1);

  // Both rows are running: a third claim for the recompute kind finds none.
  assert.equal(a.claimPendingTask({ kind: "recompute" }).outcome, "denied");
  assert.equal(b.claimPendingTask({ kind: "recompute" }).outcome, "denied");

  // The cleanup row is a different kind and still claimable exactly once.
  const cleanup = b.claimPendingTask({ kind: "cleanup" });
  assert.equal(cleanup.outcome, "applied");
  assert.equal(cleanup.task!.id, ids[2]);
  assert.equal(a.claimPendingTask({ kind: "cleanup" }).outcome, "denied");

  // A late claim by id sees the running row but cannot take it over.
  const late = a.claimPendingTask({ id: claimedByB.task!.id });
  assert.equal(late.outcome, "denied");
  assert.equal(late.reason, "task_not_pending");
  assert.equal(late.task!.state, "running");
  assert.equal(late.task!.attempts, 1);
});

test("release/retry: attempt-guarded running -> pending, attempts only increment on the next claim", (t) => {
  const env = newStore(t, { clock: fixedClock(startAt) });
  const store = env.store;
  const taskId = enqueue(store, "recompute", "derived", "r1");
  const claimed = store.claimPendingTask({ id: taskId });
  assert.equal(claimed.task!.attempts, 1);
  assert.equal(claimed.task!.state, "running");

  const wrong = store.releaseTask({ id: taskId, attempt: 9 });
  assert.equal(wrong.outcome, "stale");
  assert.equal(wrong.reason, "claim_epoch");
  assert.equal(store.task(taskId)!.state, "running");

  env.clock.at = startAt + 500;
  const released = store.releaseTask({ id: taskId, attempt: 1, note: "retry_after_transient" });
  assert.equal(released.outcome, "applied");
  assert.equal(released.task!.state, "pending");
  assert.equal(released.task!.attempts, 1, "release does not count as another attempt");
  assert.equal(released.task!.note, "retry_after_transient");
  assert.equal(released.task!.updatedAt, env.clock.at);

  const releasedAgain = store.releaseTask({ id: taskId, attempt: 1 });
  assert.equal(releasedAgain.outcome, "duplicate");
  assert.equal(releasedAgain.reason, "already_released");
  const staleSettle = store.settleTask({ id: taskId, attempt: 1, state: "done" });
  assert.equal(staleSettle.outcome, "stale");
  assert.equal(staleSettle.reason, "task_released");

  const reclaimed = store.claimPendingTask({ id: taskId });
  assert.equal(reclaimed.outcome, "applied");
  assert.equal(reclaimed.task!.attempts, 2);
  assert.equal(reclaimed.task!.state, "running");
  assert.equal(reclaimed.task!.note, "retry_after_transient");

  // The worker from the released attempt can no longer settle or release.
  assert.equal(store.settleTask({ id: taskId, attempt: 1, state: "done" }).outcome, "stale");
  assert.equal(store.releaseTask({ id: taskId, attempt: 1 }).outcome, "stale");

  assert.equal(store.settleTask({ id: taskId, attempt: 2, state: "done", note: "finished" }).outcome, "applied");
  const lateRelease = store.releaseTask({ id: taskId, attempt: 2 });
  assert.equal(lateRelease.outcome, "denied");
  assert.equal(lateRelease.reason, "task_settled");
  assert.equal(store.task(taskId)!.state, "done");
});

test("blocked tasks require explicit requeue; open-key uniqueness is respected", (t) => {
  const env = newStore(t, { clock: fixedClock(startAt) });
  const store = env.store;
  const taskId = enqueue(store, "recompute", "derived", "b1");
  assert.equal(store.claimPendingTask({ id: taskId }).outcome, "applied");
  const blocked = store.settleTask({ id: taskId, attempt: 1, state: "blocked", note: "reconcile_error:synthetic" });
  assert.equal(blocked.outcome, "applied");
  assert.equal(blocked.task!.state, "blocked");
  assert.equal(blocked.task!.note, "reconcile_error:synthetic");

  // A blocked task is not claimable and is never retried automatically.
  assert.equal(store.claimPendingTask({ kind: "recompute" }).outcome, "denied");

  env.clock.at = startAt + 1_000;
  const requeued = store.requeueTask({ id: taskId });
  assert.equal(requeued.outcome, "applied");
  assert.equal(requeued.task!.state, "pending");
  assert.equal(requeued.task!.attempts, 1);
  assert.equal(requeued.task!.note, "reconcile_error:synthetic", "requeue keeps the operator-visible note by default");
  assert.equal(requeued.task!.updatedAt, env.clock.at);
  const again = store.requeueTask({ id: taskId });
  assert.equal(again.outcome, "duplicate");
  assert.equal(again.reason, "already_pending");

  const secondClaim = store.claimPendingTask({ id: taskId });
  assert.equal(secondClaim.task!.attempts, 2);
  assert.equal(store.settleTask({ id: taskId, attempt: 2, state: "blocked", note: "second failure" }).outcome, "applied");

  // Blocked no longer holds the open-task unique key, so a fresh task for the
  // same natural key can be enqueued; the old blocked row cannot be requeued
  // into a conflicting open state until the newer task settles.
  const freshId = enqueue(store, "recompute", "derived", "b1");
  assert.notEqual(freshId, taskId);
  const conflictingRequeue = store.requeueTask({ id: taskId });
  assert.equal(conflictingRequeue.outcome, "denied");
  assert.equal(conflictingRequeue.reason, "duplicate_open_task");
  assert.equal(store.task(taskId)!.state, "blocked");

  const freshClaim = store.claimPendingTask({ id: freshId });
  assert.equal(freshClaim.task!.attempts, 1);
  assert.equal(store.settleTask({ id: freshId, attempt: 1, state: "done", note: "handled" }).outcome, "applied");

  const retried = store.requeueTask({ id: taskId, note: "operator_retry" });
  assert.equal(retried.outcome, "applied");
  assert.equal(retried.task!.state, "pending");
  assert.equal(retried.task!.note, "operator_retry");
  const thirdClaim = store.claimPendingTask({ id: taskId });
  assert.equal(thirdClaim.task!.attempts, 3);
  assert.equal(store.settleTask({ id: taskId, attempt: 3, state: "done", note: "third time" }).outcome, "applied");

  const terminalRequeue = store.requeueTask({ id: taskId });
  assert.equal(terminalRequeue.outcome, "denied");
  assert.equal(terminalRequeue.reason, "task_not_blocked");
});

test("crash/restart recovery: explicit recoverRunningTasks requeues matching running attempts and old workers become stale", (t) => {
  const env = newStore(t, { clock: fixedClock(startAt) });
  const store = env.store;
  const recompute1 = enqueue(store, "recompute", "derived", "r1");
  const recompute2 = enqueue(store, "recompute", "derived", "r2");
  const cleanup = enqueue(store, "cleanup", "evidence", "root-1", 0);

  // Simulate a process that claimed three tasks and died without settling.
  assert.equal(store.claimPendingTask({ id: recompute1 }).outcome, "applied");
  assert.equal(store.claimPendingTask({ id: recompute2 }).outcome, "applied");
  assert.equal(store.claimPendingTask({ id: cleanup }).outcome, "applied");
  env.store.close();

  const reopened = env.open();
  t.after(() => { try { reopened.close(); } catch { /* already closed */ } });
  assert.deepEqual(reopened.tasks({ state: "running" }).map((row) => row.id).sort(), [cleanup, recompute1, recompute2].sort());
  assert.equal(reopened.recovery().pendingTasks, 3);

  // Only the selected kind is recovered; cleanup ownership/policy stays with
  // its consumer and is not decided by W01.
  env.clock.at = startAt + 1_000;
  const recovered = reopened.recoverRunningTasks({ kind: "recompute" });
  assert.equal(recovered.outcome, "applied");
  assert.equal(recovered.count, 2);
  assert.deepEqual(recovered.tasks.map((row) => row.id).sort(), [recompute1, recompute2].sort());
  assert.equal(reopened.task(recompute1)!.state, "pending");
  assert.equal(reopened.task(recompute1)!.attempts, 1, "recovery preserves the consumed attempt count");
  assert.equal(reopened.task(recompute1)!.updatedAt, env.clock.at);
  assert.equal(reopened.task(cleanup)!.state, "running");

  const noMore = reopened.recoverRunningTasks({ kind: "recompute" });
  assert.equal(noMore.outcome, "denied");
  assert.equal(noMore.reason, "no_running_tasks");
  assert.equal(noMore.count, 0);

  // A re-claim takes the next attempt; the crashed attempt 1 is stale.
  const reclaimed = reopened.claimPendingTask({ id: recompute1 });
  assert.equal(reclaimed.outcome, "applied");
  assert.equal(reclaimed.task!.attempts, 2);
  assert.equal(reopened.settleTask({ id: recompute1, attempt: 1, state: "done", note: "crashed worker" }).outcome, "stale");
  assert.equal(reopened.settleTask({ id: recompute1, attempt: 2, state: "done", note: "restarted worker" }).outcome, "applied");

  // Cleanup recovery is explicit too, with an operator note and a filter.
  const recoveredCleanup = reopened.recoverRunningTasks({
    kind: "cleanup", targetType: "evidence", targetId: "root-1", note: "restart_recovery",
  });
  assert.equal(recoveredCleanup.outcome, "applied");
  assert.equal(recoveredCleanup.count, 1);
  assert.equal(reopened.task(cleanup)!.state, "pending");
  assert.equal(reopened.task(cleanup)!.note, "restart_recovery");
  const cleanupClaim = reopened.claimPendingTask({ kind: "cleanup" });
  assert.equal(cleanupClaim.task!.id, cleanup);
  assert.equal(cleanupClaim.task!.attempts, 2);
  assert.equal(reopened.settleTask({ id: cleanup, attempt: 2, state: "done", note: "cleaned" }).outcome, "applied");

  const second = reopened.claimPendingTask({ id: recompute2 });
  assert.equal(second.task!.attempts, 2);
  assert.equal(reopened.settleTask({ id: recompute2, attempt: 2, state: "done", note: "restarted" }).outcome, "applied");
  assert.equal(reopened.recovery().pendingTasks, 0);
});

test("revoke-created tasks are consumed through the same API; cleanup stays separate from recompute", (t) => {
  const env = newStore(t);
  const store = env.store;
  const evidence = store.transaction((tx) => {
    const recorded = tx.recordContribution({
      rootType: "research_source", rootId: "root-e1", rootVersion: "v1", purpose: "research",
      subjectId: "Q", factId: "c1", occurredAt: startAt,
    });
    assert.equal(recorded.outcome, "applied");
    return recorded.evidence!;
  });
  const independent = store.transaction((tx) => {
    const recorded = tx.recordContribution({
      rootType: "research_source", rootId: "root-e2", rootVersion: "v1", purpose: "research",
      subjectId: "Q", factId: "c2", occurredAt: startAt,
    });
    assert.equal(recorded.outcome, "applied");
    return recorded.evidence!;
  });
  const derived = store.transaction((tx) => tx.addDerived({
    type: "research_finding", id: "finding-1", expectedRevision: 0, fingerprint: "fp-1", payload: { ok: true },
    groups: [
      [{ kind: "evidence", id: evidence.id, revision: evidence.revision }],
      [{ kind: "evidence", id: independent.id, revision: independent.revision }],
    ],
  }));
  assert.equal(derived.outcome, "applied");
  assert.equal(derived.object!.revision, 1);

  const revoked = store.revoke({ targetType: "evidence_root", targetId: "root-e1", reason: "owner_withdraw" });
  assert.equal(revoked.outcome, "applied");
  assert.equal(revoked.revocationSeq, 1);
  assert.equal(revoked.tasksCreated, 2);

  const cleanup = store.tasks({ kind: "cleanup", state: "pending" });
  assert.equal(cleanup.length, 1);
  assert.equal(cleanup[0]!.targetType, "evidence_root");
  assert.equal(cleanup[0]!.targetId, "root-e1");
  const recompute = store.tasks({ kind: "recompute", state: "pending", targetType: "derived", targetId: "finding-1" });
  assert.equal(recompute.length, 1);
  assert.equal(recompute[0]!.targetRevision, 1);
  assert.ok(recompute[0]!.reason.startsWith("revocation:"));

  // Claiming by kind + target consumes only the selected task.
  const claimed = store.claimPendingTask({ kind: "recompute", targetType: "derived", targetId: "finding-1" });
  assert.equal(claimed.outcome, "applied");
  assert.equal(claimed.task!.id, recompute[0]!.id);
  assert.equal(claimed.task!.state, "running");
  assert.equal(claimed.task!.attempts, 1);
  assert.equal(store.task(cleanup[0]!.id)!.state, "pending", "recompute claim does not touch cleanup");
  assert.equal(store.settleTask({ id: claimed.task!.id, attempt: 1, state: "done", note: "recomputed" }).outcome, "applied");

  const cleanupClaim = store.claimPendingTask({ kind: "cleanup", targetType: "evidence_root", targetId: "root-e1" });
  assert.equal(cleanupClaim.outcome, "applied");
  assert.equal(cleanupClaim.task!.attempts, 1);
  assert.equal(store.settleTask({ id: cleanupClaim.task!.id, attempt: 1, state: "done", note: "w12_cleanup" }).outcome, "applied");
  assert.equal(store.recovery().pendingTasks, 0);
  assert.ok(store.tasks().every((row) => row.state === "done"));
});

test("task list/filter helpers and invalid input fail closed", (t) => {
  const env = newStore(t);
  const store = env.store;
  const a = enqueue(store, "recompute", "derived", "x1", 1, "a");
  const b = enqueue(store, "recompute", "control_target", "t1", 0, "b");
  const c = enqueue(store, "cleanup", "evidence", "e1", 0, "c");
  assert.equal(store.tasks().length, 3);
  assert.deepEqual(store.tasks({ state: "pending" }).map((row) => row.id).sort(), [a, b, c].sort());
  assert.deepEqual(store.tasks({ state: ["pending", "running"] }).map((row) => row.id).sort(), [a, b, c].sort());
  assert.deepEqual(store.tasks({ state: [] }), []);
  assert.deepEqual(store.tasks({ kind: "cleanup" }).map((row) => row.id), [c]);
  assert.deepEqual(store.tasks({ kind: "recompute", targetType: "control_target" }).map((row) => row.id), [b]);
  assert.deepEqual(store.tasks({ targetRevision: 0 }).map((row) => row.id).sort(), [b, c].sort());
  assert.equal(store.task(a)!.id, a);
  assert.equal(store.task("missing"), undefined);
  assert.equal(store.task(a)!.reason, "a");

  // Pending claim filters that match nothing are a clean denial.
  const miss = store.claimPendingTask({ kind: "cleanup", targetType: "derived" });
  assert.equal(miss.outcome, "denied");
  assert.equal(miss.reason, "no_pending_task");
  assert.equal(miss.task, null);
  const mismatch = store.claimPendingTask({ id: b, kind: "cleanup" });
  assert.equal(mismatch.outcome, "denied");
  assert.equal(mismatch.reason, "filter_mismatch");
  assert.equal(mismatch.task!.id, b);

  // Malformed selectors / writes throw StorageError("invalid"); unknown ids
  // are reported as invalid results and never create a row.
  assert.throws(() => store.claimPendingTask({ kind: "bogus" as "recompute" }), (error: unknown) =>
    error instanceof StorageError && error.kind === "invalid");
  assert.throws(() => store.claimPendingTask({ targetRevision: 1.5 }), (error: unknown) =>
    error instanceof StorageError && error.kind === "invalid");
  assert.throws(() => store.settleTask({ id: a, attempt: 1, state: "pending" as "done" }), (error: unknown) =>
    error instanceof StorageError && error.kind === "invalid");
  assert.throws(() => store.settleTask({ id: a, attempt: 0, state: "done" }), (error: unknown) =>
    error instanceof StorageError && error.kind === "invalid");
  assert.throws(() => store.releaseTask({ id: a, attempt: -1 }), (error: unknown) =>
    error instanceof StorageError && error.kind === "invalid");
  assert.equal(store.settleTask({ id: "missing", attempt: 1, state: "done" }).outcome, "invalid");
  assert.equal(store.settleTask({ id: "missing", attempt: 1, state: "done" }).reason, "unknown_task");
  assert.equal(store.releaseTask({ id: "missing", attempt: 1 }).outcome, "invalid");
  assert.equal(store.requeueTask({ id: "missing" }).outcome, "invalid");
  assert.equal(store.tasks().length, 3, "no failed call created or removed a task");
});
