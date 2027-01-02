import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  LayerStore, ReflectionBook, ReflectionRecomputeDriver, isReflectionRecomputeTask, runReflectionRecompute,
  type ExperienceReconciliation,
} from "../index.ts";
import { fixedClock, newStore, startAt } from "./store-support.ts";

// W09 recompute/reconcile driver tests (E1): W01 pending_task consumption for
// reflection experiences. Fixed clock, temporary SQLite, synthetic evidence
// only; no real model, network, channel or personal data.

const FI = startAt; // 2027-01-04 10:00 Asia/Shanghai
const DAY = 86_400_000;

type Row = Record<string, unknown>;

const BASE_EXPERIENCE = {
  goal: "verify the total", baselineAction: "read_once", chosenAction: "read_three",
  actualAction: "read_three", result: { outcome: "improved", verified: true } as const,
  influence: ["tool_preference"] as const,
};

function recomputeRig(t: TestContext, at = FI) {
  const env = newStore(t, { clock: fixedClock(at) });
  const build = (store: LayerStore) => new ReflectionBook(store, { now: env.now });
  const book = build(env.store);
  const restart = () => {
    env.store.close();
    const store = env.open();
    t.after(() => { try { store.close(); } catch { /* already closed */ } });
    const nextBook = build(store);
    return { store, book: nextBook, driver: new ReflectionRecomputeDriver(nextBook) };
  };
  return { ...env, book, driver: new ReflectionRecomputeDriver(book), restart };
}

function addRoot(store: LayerStore, rootId: string, options: { expiresAt?: number } = {}) {
  return store.transaction((tx) => {
    const at = tx.now();
    const recorded = tx.recordContribution({
      rootType: "research_source", rootId, rootVersion: "v1", purpose: "research",
      subjectId: "Q", factId: "fact-" + rootId, occurredAt: at, expiresAt: options.expiresAt ?? at + 60 * DAY,
    });
    assert.equal(recorded.outcome, "applied", JSON.stringify(recorded));
    return recorded.evidence!;
  });
}

function latestExperienceRow(store: LayerStore, experienceId: string): Row | undefined {
  return store.transaction((tx) => tx.db.prepare(
    "SELECT stage, status, status_reason, revision FROM reflection_experience WHERE experience_id = ? ORDER BY revision DESC LIMIT 1",
  ).get(experienceId) as Row | undefined);
}

function derivedStateAt(store: LayerStore, experienceId: string, revision: number): string | undefined {
  return store.transaction((tx) => {
    const row = tx.db.prepare("SELECT state FROM derived_object WHERE type = 'reflection_experience' AND id = ? AND revision = ?")
      .get(experienceId, revision) as Row | undefined;
    return row ? String(row.state) : undefined;
  });
}

function currentDerivedRevision(store: LayerStore, experienceId: string): number | undefined {
  return store.transaction((tx) => {
    const row = tx.db.prepare("SELECT revision FROM derived_object WHERE type = 'reflection_experience' AND id = ? AND state = 'current'")
      .get(experienceId) as Row | undefined;
    return row ? Number(row.revision) : undefined;
  });
}

function evidenceState(store: LayerStore, evidenceId: string): string | undefined {
  return store.transaction((tx) => {
    const row = tx.db.prepare("SELECT state FROM evidence_use WHERE id = ?").get(evidenceId) as Row | undefined;
    return row ? String(row.state) : undefined;
  });
}

function pendingRecompute(store: LayerStore, targetId: string) {
  return store.tasks({ kind: "recompute", targetType: "derived", targetId, state: "pending" });
}

class FaultyReflectionBook extends ReflectionBook {
  failNext = false;
  override reconcileExperience(experienceId: string, now?: number | null): ExperienceReconciliation {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("synthetic_reconcile_failure");
    }
    return super.reconcileExperience(experienceId, now);
  }
}

test("recompute driver: revoke root → pending task → rebuild from remaining independent group; old version invalid; repeat/restart no-op; unrelated and cleanup tasks untouched", (t) => {
  const rig = recomputeRig(t);
  const { store, book, driver } = rig;
  const a = addRoot(store, "a");
  const b = addRoot(store, "b");
  const z = addRoot(store, "z");
  const y = addRoot(store, "y");

  const declared = book.declareExperience({
    ...BASE_EXPERIENCE, experienceId: "exp-rebuild", conditions: { domain: "r" },
    supportGroups: [[a.id], [b.id]], stage: "trial",
  });
  assert.equal(declared.outcome, "applied");
  assert.equal(declared.revision, 1);
  const unrelated = book.declareExperience({
    ...BASE_EXPERIENCE, experienceId: "exp-unrelated", conditions: { domain: "r" },
    supportGroups: [[z.id]], stage: "trial",
  });
  assert.equal(unrelated.outcome, "applied");
  assert.equal(unrelated.revision, 1);

  // A foreign derived object with a surviving complete group gets its own W01
  // recompute task; W09 must never claim or settle it.
  const foreignDerived = store.transaction((tx) => tx.addDerived({
    type: "research_finding", id: "foreign-1", expectedRevision: 0, fingerprint: "fp-foreign", payload: { n: 1 },
    groups: [
      [{ kind: "evidence", id: a.id, revision: a.revision }],
      [{ kind: "evidence", id: y.id, revision: y.revision }],
    ],
  }));
  assert.equal(foreignDerived.outcome, "applied");
  // A control-target recompute task (not a derived target) is another consumer's.
  assert.equal(store.enqueueTask("recompute", "control_target", "topic-x", 0, "control:stop"), 1);
  const controlTaskId = store.tasks({ kind: "recompute", targetType: "control_target" })[0]!.id;

  const revoked = store.revoke({ targetType: "evidence_root", targetId: "a", reason: "owner_withdraw" });
  assert.equal(revoked.outcome, "applied");

  // The old experience version is immediately unusable, before the driver runs.
  assert.equal(book.experience("exp-rebuild"), undefined);
  assert.equal(book.applyExperience({ experienceId: "exp-rebuild" }).applied, false);
  assert.equal(derivedStateAt(store, "exp-rebuild", 1), "invalid");
  assert.equal(currentDerivedRevision(store, "exp-rebuild"), undefined);
  assert.equal(evidenceState(store, a.id), "invalid");
  assert.equal(evidenceState(store, b.id), "current");

  const recompute = pendingRecompute(store, "exp-rebuild");
  assert.equal(recompute.length, 1);
  assert.equal(recompute[0]!.targetRevision, 1);
  assert.ok(recompute[0]!.reason.startsWith("revocation:"));
  const foreignTask = pendingRecompute(store, "foreign-1");
  assert.equal(foreignTask.length, 1);
  const cleanup = store.tasks({ kind: "cleanup", state: "pending" });
  assert.equal(cleanup.length, 1);
  assert.equal(cleanup[0]!.targetType, "evidence_root");
  assert.equal(cleanup[0]!.targetId, "a");

  rig.clock.at = FI + 1_000;
  const report = driver.run();
  assert.equal(report.noop, false);
  assert.equal(report.at, FI + 1_000);
  assert.equal(report.reclaimed, 0);
  assert.equal(report.claimed, 1);
  assert.equal(report.done, 1);
  assert.equal(report.blocked, 0);
  assert.equal(report.rebuilt, 1);
  assert.equal(report.suspended, 0);
  assert.equal(report.retired, 0);
  assert.equal(report.unchanged, 0);
  assert.equal(report.targetMissing, 0);
  assert.equal(report.otherRecomputePending, 2, "foreign derived and control target tasks stay pending");
  assert.equal(report.cleanupPending, 1);
  assert.equal(report.remainingOwnedPending, 0);
  assert.equal(report.remainingOwnedRunning, 0);
  assert.equal(report.blockedOwned, 0);
  assert.equal(report.outcomes.length, 1);
  assert.equal(report.outcomes[0]!.taskId, recompute[0]!.id);
  assert.equal(report.outcomes[0]!.targetId, "exp-rebuild");
  assert.equal(report.outcomes[0]!.state, "done");
  assert.equal(report.outcomes[0]!.attempts, 1);
  assert.equal(report.outcomes[0]!.action, "rebuilt");
  assert.equal(report.outcomes[0]!.note, "reconcile:rebuilt");

  const task = store.task(recompute[0]!.id)!;
  assert.equal(task.state, "done");
  assert.equal(task.attempts, 1);
  assert.equal(task.note, "reconcile:rebuilt");
  assert.equal(task.updatedAt, FI + 1_000);

  // Only the remaining independent group is used; the old version stays invalid.
  const rebuilt = book.experience("exp-rebuild")!;
  assert.equal(rebuilt.revision, 2);
  assert.equal(rebuilt.stage, "trial");
  assert.deepEqual(rebuilt.supportGroups, [[{ id: b.id, revision: b.revision }]]);
  assert.equal(derivedStateAt(store, "exp-rebuild", 1), "invalid");
  assert.equal(currentDerivedRevision(store, "exp-rebuild"), 2);
  assert.equal(book.applyExperience({ experienceId: "exp-rebuild" }).applied, true);

  // Unrelated experience, foreign task, control task and cleanup task are untouched.
  assert.equal(book.experience("exp-unrelated")!.revision, 1);
  assert.equal(derivedStateAt(store, "exp-unrelated", 1), "current");
  assert.equal(store.task(foreignTask[0]!.id)!.state, "pending");
  assert.equal(store.task(controlTaskId)!.state, "pending");
  assert.equal(store.task(cleanup[0]!.id)!.state, "pending");
  assert.equal(store.tasks({ kind: "recompute", state: "done" }).length, 1);

  // Repeated run is a no-op: nothing claimed, no new version, no task rewrite.
  rig.clock.at = FI + 2_000;
  const again = driver.run();
  assert.equal(again.noop, true);
  assert.equal(again.claimed, 0);
  assert.equal(again.reclaimed, 0);
  assert.equal(again.done, 0);
  assert.equal(again.rebuilt, 0);
  assert.equal(again.otherRecomputePending, 2);
  assert.equal(again.cleanupPending, 1);
  assert.equal(store.task(recompute[0]!.id)!.updatedAt, FI + 1_000);
  assert.equal(book.experience("exp-rebuild")!.revision, 2);
  assert.equal(store.tasks({ kind: "recompute", state: "done" }).length, 1);
  assert.equal(store.tasks({ kind: "cleanup", state: "pending" }).length, 1);

  // Restart idempotency: a fresh book/driver/store sees done tasks as done and
  // does not rebuild or claim anything again.
  const restarted = rig.restart();
  const afterRestart = restarted.driver.run();
  assert.equal(afterRestart.noop, true);
  assert.equal(afterRestart.claimed, 0);
  assert.equal(restarted.book.experience("exp-rebuild")!.revision, 2);
  assert.equal(restarted.store.task(recompute[0]!.id)!.state, "done");
  assert.equal(restarted.store.task(foreignTask[0]!.id)!.state, "pending");
  assert.equal(restarted.store.task(controlTaskId)!.state, "pending");
  assert.equal(restarted.store.task(cleanup[0]!.id)!.state, "pending");
  assert.equal(restarted.store.tasks({ kind: "recompute", state: "pending" }).length, 2);
});

test("recompute driver: only summary/dependent support left suspends and never rebuilds", (t) => {
  const rig = recomputeRig(t);
  const { store, book, driver } = rig;
  const a = addRoot(store, "sa");
  const c = addRoot(store, "sc");
  const declared = book.declareExperience({
    ...BASE_EXPERIENCE, experienceId: "exp-summary", conditions: { domain: "summary" },
    supportGroups: [[a.id], [c.id]], stage: "trial",
  });
  assert.equal(declared.outcome, "applied");
  assert.equal(declared.experience!.supportGroups.length, 2);
  assert.equal(book.markSupportRoot(c.id, { independent: false, derivedFrom: "sa" }).outcome, "applied");

  const revoked = store.revoke({ targetType: "evidence_root", targetId: "sa", reason: "owner_withdraw" });
  assert.equal(revoked.outcome, "applied");
  assert.equal(derivedStateAt(store, "exp-summary", 1), "invalid");
  // c is still current, so W01 considers the surviving group complete and
  // enqueues a recompute task; W09 must not rebuild from a summary root.
  const recompute = pendingRecompute(store, "exp-summary");
  assert.equal(recompute.length, 1);
  assert.equal(evidenceState(store, c.id), "current");

  rig.clock.at = FI + 1_000;
  const report = driver.run();
  assert.equal(report.claimed, 1);
  assert.equal(report.done, 1);
  assert.equal(report.suspended, 1);
  assert.equal(report.rebuilt, 0);
  assert.equal(report.retired, 0);
  assert.equal(report.outcomes[0]!.action, "suspended");
  assert.equal(report.outcomes[0]!.note, "reconcile:suspended");
  const row = latestExperienceRow(store, "exp-summary")!;
  assert.equal(row.stage, "suspended");
  assert.equal(row.status, "suspended");
  assert.equal(row.status_reason, "summary_only");
  assert.equal(row.revision, 1);
  assert.equal(currentDerivedRevision(store, "exp-summary"), undefined);
  assert.equal(derivedStateAt(store, "exp-summary", 1), "invalid");
  assert.equal(book.experience("exp-summary"), undefined);
  assert.equal(book.applyExperience({ experienceId: "exp-summary" }).applied, false);
  const task = store.task(recompute[0]!.id)!;
  assert.equal(task.state, "done");
  assert.equal(task.note, "reconcile:suspended");
  assert.equal(evidenceState(store, c.id), "current", "suspension keeps the remaining root for audit");

  const again = driver.run();
  assert.equal(again.noop, true);
  assert.equal(currentDerivedRevision(store, "exp-summary"), undefined);
  assert.equal(latestExperienceRow(store, "exp-summary")!.stage, "suspended");
  assert.equal(store.tasks({ kind: "recompute", state: "pending", targetId: "exp-summary" }).length, 0);
});

test("recompute driver: a pending task whose last support group is gone retires the experience and never rebuilds", (t) => {
  const rig = recomputeRig(t);
  const { store, book, driver } = rig;
  const a = addRoot(store, "ra");
  const b = addRoot(store, "rb");
  const declared = book.declareExperience({
    ...BASE_EXPERIENCE, experienceId: "exp-retire", conditions: { domain: "r" },
    supportGroups: [[a.id], [b.id]], stage: "trial",
  });
  assert.equal(declared.outcome, "applied");
  store.revoke({ targetType: "evidence_root", targetId: "ra", reason: "withdraw" });
  // The task was created while b was still a complete group.
  assert.equal(pendingRecompute(store, "exp-retire").length, 1);
  // b is withdrawn before the driver runs. The derived object is already
  // invalid, so no second recompute task is created.
  store.revoke({ targetType: "evidence_root", targetId: "rb", reason: "withdraw" });
  assert.equal(pendingRecompute(store, "exp-retire").length, 1);

  const report = driver.run();
  assert.equal(report.claimed, 1);
  assert.equal(report.done, 1);
  assert.equal(report.retired, 1);
  assert.equal(report.rebuilt, 0);
  assert.equal(report.suspended, 0);
  assert.equal(report.outcomes[0]!.action, "retired");
  assert.equal(report.outcomes[0]!.note, "reconcile:retired");
  const row = latestExperienceRow(store, "exp-retire")!;
  assert.equal(row.stage, "retired");
  assert.equal(row.status, "retired");
  assert.equal(row.status_reason, "basis_revoked");
  assert.equal(row.revision, 1);
  assert.equal(currentDerivedRevision(store, "exp-retire"), undefined);
  assert.equal(derivedStateAt(store, "exp-retire", 1), "invalid");
  assert.equal(book.experience("exp-retire"), undefined);
  const task = store.tasks({ kind: "recompute", targetId: "exp-retire" })[0]!;
  assert.equal(task.state, "done");
  assert.equal(task.note, "reconcile:retired");

  const again = driver.run();
  assert.equal(again.noop, true);
  assert.equal(currentDerivedRevision(store, "exp-retire"), undefined);
  assert.equal(latestExperienceRow(store, "exp-retire")!.stage, "retired");
});

test("recompute driver: a forgotten experience stays retired when its pending recompute task is consumed", (t) => {
  const rig = recomputeRig(t);
  const { store, book, driver } = rig;
  const a = addRoot(store, "fa");
  const b = addRoot(store, "fb");
  const declared = book.declareExperience({
    ...BASE_EXPERIENCE, experienceId: "exp-forget", conditions: { domain: "f" },
    supportGroups: [[a.id], [b.id]], stage: "trial",
  });
  assert.equal(declared.outcome, "applied");
  store.revoke({ targetType: "evidence_root", targetId: "fa", reason: "withdraw" });
  assert.equal(pendingRecompute(store, "exp-forget").length, 1);
  const forgotten = book.forgetExperience("exp-forget", "owner_forget");
  assert.equal(forgotten.outcome, "applied");
  assert.equal(latestExperienceRow(store, "exp-forget")!.stage, "retired");
  assert.equal(currentDerivedRevision(store, "exp-forget"), undefined);

  const report = driver.run();
  assert.equal(report.claimed, 1);
  assert.equal(report.done, 1);
  assert.equal(report.unchanged, 1);
  assert.equal(report.rebuilt, 0);
  assert.equal(report.suspended, 0);
  assert.equal(report.retired, 0, "the experience was already retired by forgetExperience");
  assert.equal(report.outcomes[0]!.action, "unchanged");
  assert.equal(report.outcomes[0]!.note, "reconcile:unchanged");
  const row = latestExperienceRow(store, "exp-forget")!;
  assert.equal(row.stage, "retired");
  assert.equal(row.status, "retired");
  assert.equal(row.status_reason, "forget:owner_forget");
  assert.equal(row.revision, 1);
  assert.equal(currentDerivedRevision(store, "exp-forget"), undefined);
  assert.equal(derivedStateAt(store, "exp-forget", 1), "invalid");
  assert.equal(book.experience("exp-forget"), undefined);
  assert.equal(evidenceState(store, b.id), "current", "forgetting the experience does not delete independent evidence");
  const task = store.tasks({ kind: "recompute", targetId: "exp-forget" })[0]!;
  assert.equal(task.state, "done");
  assert.equal(task.note, "reconcile:unchanged");
  assert.equal(driver.run().noop, true);
});

test("recompute driver: expired experience and expired/superseded support retire or stay unavailable, never rebuild from stale evidence", (t) => {
  const rig = recomputeRig(t);
  const { store, book, driver } = rig;

  // --- experience expiry: pending task + clock past expiry → retired/expired
  const xa = addRoot(store, "xa");
  const xb = addRoot(store, "xb");
  const expiring = book.declareExperience({
    ...BASE_EXPERIENCE, experienceId: "exp-expired", conditions: { domain: "expiry" },
    supportGroups: [[xa.id], [xb.id]], stage: "trial", expiry: FI + 10_000,
  });
  assert.equal(expiring.outcome, "applied");
  store.revoke({ targetType: "evidence_root", targetId: "xa", reason: "withdraw" });
  assert.equal(pendingRecompute(store, "exp-expired").length, 1);
  rig.clock.at = FI + 20_000;
  assert.equal(book.experience("exp-expired"), undefined, "reads reject the expired experience before reconcile");
  assert.equal(book.applyExperience({ experienceId: "exp-expired" }).applied, false);

  // --- support expiry: task created while support was current, support
  // expires before the driver runs → retired, never rebuilt from expired support
  const ca = addRoot(store, "ca");
  const cd = addRoot(store, "cd", { expiresAt: rig.clock.at + 2_000 });
  const supportExpiring = book.declareExperience({
    ...BASE_EXPERIENCE, experienceId: "exp-support-expired", conditions: { domain: "support-expiry" },
    supportGroups: [[ca.id], [cd.id]], stage: "trial",
  });
  assert.equal(supportExpiring.outcome, "applied");
  store.revoke({ targetType: "evidence_root", targetId: "ca", reason: "withdraw" });
  assert.equal(pendingRecompute(store, "exp-support-expired").length, 1, "task exists while cd is still current");
  rig.clock.at = FI + 23_000; // cd is now expired but not swept
  assert.equal(book.experience("exp-support-expired"), undefined);

  // --- superseded support: task created while support was current, support is
  // superseded by a new evidence revision before the driver runs → retired,
  // and the new revision is not in the stored support groups so it is not used
  const sa = addRoot(store, "sa2");
  const sb = addRoot(store, "sb2");
  const superseded = book.declareExperience({
    ...BASE_EXPERIENCE, experienceId: "exp-superseded", conditions: { domain: "supersede" },
    supportGroups: [[sa.id], [sb.id]], stage: "trial",
  });
  assert.equal(superseded.outcome, "applied");
  store.revoke({ targetType: "evidence_root", targetId: "sa2", reason: "withdraw" });
  assert.equal(pendingRecompute(store, "exp-superseded").length, 1);
  const superseding = store.transaction((tx) => tx.recordContribution({
    rootType: "research_source", rootId: "sb2", rootVersion: "v2", purpose: "research",
    subjectId: "Q", factId: "fact-sb2", occurredAt: rig.clock.at, expiresAt: rig.clock.at + 60 * DAY, expectedRevision: sb.revision,
  }));
  assert.equal(superseding.outcome, "applied");
  assert.equal(evidenceState(store, sb.id), "superseded");
  assert.notEqual(superseding.evidence!.id, sb.id);
  assert.equal(evidenceState(store, superseding.evidence!.id), "current");

  const report = driver.run();
  assert.equal(report.claimed, 3);
  assert.equal(report.done, 3);
  assert.equal(report.retired, 3);
  assert.equal(report.rebuilt, 0);
  assert.equal(report.suspended, 0);
  assert.equal(report.blocked, 0);
  assert.deepEqual(report.outcomes.map((row) => row.targetId).sort(), [
    "exp-expired", "exp-superseded", "exp-support-expired",
  ]);
  for (const id of ["exp-expired", "exp-superseded", "exp-support-expired"]) {
    const row = latestExperienceRow(store, id)!;
    assert.equal(row.stage, "retired", id);
    assert.equal(row.status, "retired", id);
    assert.equal(row.revision, 1, id);
    assert.equal(currentDerivedRevision(store, id), undefined, id);
    assert.equal(derivedStateAt(store, id, 1), "invalid", id);
    assert.equal(book.experience(id), undefined, id);
    assert.equal(book.applyExperience({ experienceId: id }).applied, false, id);
    const task = store.tasks({ kind: "recompute", targetId: id })[0]!;
    assert.equal(task.state, "done", id);
    assert.equal(task.note, "reconcile:retired", id);
  }
  assert.equal(latestExperienceRow(store, "exp-expired")!.status_reason, "expired");
  assert.equal(latestExperienceRow(store, "exp-support-expired")!.status_reason, "basis_revoked");
  assert.equal(latestExperienceRow(store, "exp-superseded")!.status_reason, "basis_revoked");
  // No stale evidence was deleted, and the unrelated newer evidence revision survives.
  assert.equal(evidenceState(store, cd.id), "current");
  assert.equal(evidenceState(store, sb.id), "superseded");
  assert.equal(evidenceState(store, superseding.evidence!.id), "current");

  const again = driver.run();
  assert.equal(again.noop, true);
  assert.equal(again.rebuilt, 0);
  for (const id of ["exp-expired", "exp-superseded", "exp-support-expired"]) {
    assert.equal(currentDerivedRevision(store, id), undefined, id);
    assert.equal(latestExperienceRow(store, id)!.stage, "retired", id);
  }
});

test("recompute driver: a reconcile failure blocks with a reason, keeps evidence, and only explicit requeue retries", (t) => {
  const env = newStore(t, { clock: fixedClock(FI) });
  const book = new FaultyReflectionBook(env.store, { now: env.now });
  const driver = new ReflectionRecomputeDriver(book);
  const a = addRoot(env.store, "fail-a");
  const b = addRoot(env.store, "fail-b");
  const declared = book.declareExperience({
    ...BASE_EXPERIENCE, experienceId: "exp-fail", conditions: { domain: "fail" },
    supportGroups: [[a.id], [b.id]], stage: "trial",
  });
  assert.equal(declared.outcome, "applied");
  env.store.revoke({ targetType: "evidence_root", targetId: "fail-a", reason: "withdraw" });
  const recompute = pendingRecompute(env.store, "exp-fail");
  assert.equal(recompute.length, 1);
  assert.equal(env.store.task(recompute[0]!.id)!.state, "pending");

  book.failNext = true;
  env.clock.at = FI + 1_000;
  const first = driver.run();
  assert.equal(first.claimed, 1);
  assert.equal(first.done, 0);
  assert.equal(first.blocked, 1);
  assert.equal(first.rebuilt, 0);
  assert.equal(first.blockedOwned, 1);
  assert.equal(first.outcomes.length, 1);
  assert.equal(first.outcomes[0]!.state, "blocked");
  assert.equal(first.outcomes[0]!.action, null);
  assert.equal(first.outcomes[0]!.attempts, 1);
  assert.equal(first.outcomes[0]!.reason, "synthetic_reconcile_failure");
  assert.equal(first.outcomes[0]!.note, "reconcile_error:synthetic_reconcile_failure");

  const blockedTask = env.store.task(recompute[0]!.id)!;
  assert.equal(blockedTask.state, "blocked");
  assert.equal(blockedTask.attempts, 1);
  assert.equal(blockedTask.note, "reconcile_error:synthetic_reconcile_failure");
  assert.equal(blockedTask.updatedAt, FI + 1_000);
  assert.ok(blockedTask.reason.startsWith("revocation:"));

  // Failure dropped nothing: evidence/derived state is exactly the post-revoke state.
  assert.equal(evidenceState(env.store, b.id), "current");
  assert.equal(evidenceState(env.store, a.id), "invalid");
  assert.equal(derivedStateAt(env.store, "exp-fail", 1), "invalid");
  assert.equal(currentDerivedRevision(env.store, "exp-fail"), undefined);
  const rowAfterFailure = latestExperienceRow(env.store, "exp-fail")!;
  assert.equal(rowAfterFailure.stage, "trial");
  assert.equal(rowAfterFailure.status, "active");
  assert.equal(rowAfterFailure.revision, 1);
  assert.equal(env.store.tasks({ kind: "cleanup", state: "pending" }).length, 1, "cleanup task still untouched");

  // A repeat run does not auto-retry a blocked task.
  env.clock.at = FI + 2_000;
  const second = driver.run();
  assert.equal(second.noop, true);
  assert.equal(second.claimed, 0);
  assert.equal(second.blocked, 0);
  assert.equal(second.blockedOwned, 1);
  assert.equal(env.store.task(recompute[0]!.id)!.state, "blocked");
  assert.equal(env.store.task(recompute[0]!.id)!.updatedAt, FI + 1_000);

  // Explicit requeue lets a later run finish; attempts increments on re-claim.
  const requeued = env.store.requeueTask({ id: recompute[0]!.id, note: "operator_retry" });
  assert.equal(requeued.outcome, "applied");
  assert.equal(requeued.task!.state, "pending");
  const third = driver.run();
  assert.equal(third.claimed, 1);
  assert.equal(third.done, 1);
  assert.equal(third.blocked, 0);
  assert.equal(third.rebuilt, 1);
  assert.equal(third.outcomes[0]!.attempts, 2);
  assert.equal(third.outcomes[0]!.note, "reconcile:rebuilt");
  const doneTask = env.store.task(recompute[0]!.id)!;
  assert.equal(doneTask.state, "done");
  assert.equal(doneTask.attempts, 2);
  assert.equal(doneTask.note, "reconcile:rebuilt");
  assert.equal(book.experience("exp-fail")!.revision, 2);
  assert.deepEqual(book.experience("exp-fail")!.supportGroups, [[{ id: b.id, revision: b.revision }]]);
  assert.equal(book.applyExperience({ experienceId: "exp-fail" }).applied, true);
});

test("recompute driver restart: a crash after claim but before reconcile is recovered and rebuilt once; the crashed attempt is stale", (t) => {
  const rig = recomputeRig(t);
  const a = addRoot(rig.store, "crash-a");
  const b = addRoot(rig.store, "crash-b");
  const declared = rig.book.declareExperience({
    ...BASE_EXPERIENCE, experienceId: "exp-crash-claim", conditions: { domain: "crash" },
    supportGroups: [[a.id], [b.id]], stage: "trial",
  });
  assert.equal(declared.outcome, "applied");
  rig.store.revoke({ targetType: "evidence_root", targetId: "crash-a", reason: "withdraw" });
  const recompute = pendingRecompute(rig.store, "exp-crash-claim");
  assert.equal(recompute.length, 1);

  // Simulate a worker that claimed the task and then died before reconciling.
  const claimed = rig.store.claimPendingTask({ id: recompute[0]!.id });
  assert.equal(claimed.outcome, "applied");
  assert.equal(claimed.task!.state, "running");
  assert.equal(claimed.task!.attempts, 1);
  rig.clock.at = FI + 500;

  const restarted = rig.restart();
  const report = restarted.driver.run();
  assert.equal(report.reclaimed, 1, "the owned running task was requeued at startup");
  assert.equal(report.claimed, 1);
  assert.equal(report.done, 1);
  assert.equal(report.rebuilt, 1);
  assert.equal(report.blocked, 0);
  assert.equal(report.outcomes[0]!.attempts, 2);
  assert.equal(report.outcomes[0]!.note, "reconcile:rebuilt");
  const task = restarted.store.task(recompute[0]!.id)!;
  assert.equal(task.state, "done");
  assert.equal(task.attempts, 2);
  assert.equal(task.note, "reconcile:rebuilt");
  const rebuilt = restarted.book.experience("exp-crash-claim")!;
  assert.equal(rebuilt.revision, 2);
  assert.deepEqual(rebuilt.supportGroups, [[{ id: b.id, revision: b.revision }]]);
  assert.equal(derivedStateAt(restarted.store, "exp-crash-claim", 1), "invalid");
  assert.equal(currentDerivedRevision(restarted.store, "exp-crash-claim"), 2);
  // The crashed worker's attempt 1 can no longer settle or release the task.
  assert.equal(restarted.store.settleTask({ id: recompute[0]!.id, attempt: 1, state: "done", note: "crashed" }).outcome, "stale");
  assert.equal(restarted.store.releaseTask({ id: recompute[0]!.id, attempt: 1 }).outcome, "stale");
  assert.equal(restarted.store.task(recompute[0]!.id)!.note, "reconcile:rebuilt");
});

test("recompute driver restart: a crash after reconcile but before settle is recovered as an idempotent no-op and settled done", (t) => {
  const rig = recomputeRig(t);
  const c = addRoot(rig.store, "crash-c");
  const d = addRoot(rig.store, "crash-d");
  const declared = rig.book.declareExperience({
    ...BASE_EXPERIENCE, experienceId: "exp-crash-settle", conditions: { domain: "crash" },
    supportGroups: [[c.id], [d.id]], stage: "trial",
  });
  assert.equal(declared.outcome, "applied");
  rig.store.revoke({ targetType: "evidence_root", targetId: "crash-c", reason: "withdraw" });
  const recompute = pendingRecompute(rig.store, "exp-crash-settle");
  assert.equal(recompute.length, 1);

  // A worker claimed, reconciled (rebuild to revision 2), then died before settling.
  const claimed = rig.store.claimPendingTask({ id: recompute[0]!.id });
  assert.equal(claimed.task!.attempts, 1);
  assert.equal(rig.book.reconcileExperience("exp-crash-settle", rig.clock.at).action, "rebuilt");
  assert.equal(currentDerivedRevision(rig.store, "exp-crash-settle"), 2);
  assert.equal(rig.store.task(recompute[0]!.id)!.state, "running");

  const restarted = rig.restart();
  const report = restarted.driver.run();
  assert.equal(report.reclaimed, 1);
  assert.equal(report.claimed, 1);
  assert.equal(report.done, 1);
  assert.equal(report.rebuilt, 0, "the rebuild already happened before the crash");
  assert.equal(report.unchanged, 1);
  assert.equal(report.outcomes[0]!.attempts, 2);
  assert.equal(report.outcomes[0]!.action, "unchanged");
  assert.equal(report.outcomes[0]!.note, "reconcile:unchanged");
  const task = restarted.store.task(recompute[0]!.id)!;
  assert.equal(task.state, "done");
  assert.equal(task.attempts, 2);
  assert.equal(task.note, "reconcile:unchanged");
  // No third derived version was created and the rebuilt content remains usable.
  assert.equal(currentDerivedRevision(restarted.store, "exp-crash-settle"), 2);
  assert.equal(derivedStateAt(restarted.store, "exp-crash-settle", 1), "invalid");
  assert.equal(restarted.book.experience("exp-crash-settle")!.revision, 2);
  assert.deepEqual(restarted.book.experience("exp-crash-settle")!.supportGroups, [[{ id: d.id, revision: d.revision }]]);
  assert.equal(restarted.store.tasks({ kind: "recompute", targetId: "exp-crash-settle", state: "done" }).length, 1);
  assert.equal(restarted.store.tasks({ kind: "recompute", targetId: "exp-crash-settle" }).length, 1);
});

test("recompute driver: manual tasks match by reflection experience; foreign, ambiguous and cleanup tasks stay pending and are reported", (t) => {
  const rig = recomputeRig(t);
  const { store, book, driver } = rig;
  const a = addRoot(store, "m-a");
  const b = addRoot(store, "m-b");
  const declared = book.declareExperience({
    ...BASE_EXPERIENCE, experienceId: "exp-manual", conditions: { domain: "manual" },
    supportGroups: [[a.id], [b.id]], stage: "trial",
  });
  assert.equal(declared.outcome, "applied");

  // Manually enqueued (target_revision 0, no derived row at 0): the reflection
  // experience row is the ownership evidence.
  assert.equal(store.enqueueTask("recompute", "derived", "exp-manual", 0, "manual:recheck"), 1);
  const manualTaskId = store.tasks({ kind: "recompute", targetId: "exp-manual" })[0]!.id;
  // Unknown target: not ours.
  assert.equal(store.enqueueTask("recompute", "derived", "ghost", 5, "manual:ghost"), 1);
  const ghostTaskId = store.tasks({ kind: "recompute", targetId: "ghost" })[0]!.id;
  // Foreign derived object: not ours.
  const foreign = store.transaction((tx) => tx.addDerived({
    type: "research_finding", id: "foreign-manual", expectedRevision: 0, fingerprint: "fp-m", payload: { n: 2 },
    groups: [[{ kind: "evidence", id: b.id, revision: b.revision }]],
  }));
  assert.equal(foreign.outcome, "applied");
  assert.equal(store.enqueueTask("recompute", "derived", "foreign-manual", 1, "manual:foreign"), 1);
  // Cleanup task: never ours.
  assert.equal(store.enqueueTask("cleanup", "evidence", "m-a", 0, "revocation:manual"), 1);
  const cleanupTaskId = store.tasks({ kind: "cleanup", state: "pending" })[0]!.id;

  // The ownership helper agrees before any claim.
  store.transaction((tx) => {
    const rows = tx.tasks({ kind: "recompute", state: "pending" });
    assert.equal(isReflectionRecomputeTask(tx, rows.find((row) => row.id === manualTaskId)!), true);
    assert.equal(isReflectionRecomputeTask(tx, rows.find((row) => row.id === ghostTaskId)!), false);
    assert.equal(isReflectionRecomputeTask(tx, rows.find((row) => row.targetId === "foreign-manual")!), false);
    assert.equal(isReflectionRecomputeTask(tx, tx.task(cleanupTaskId)!), false);
  });

  const first = driver.run();
  assert.equal(first.claimed, 1);
  assert.equal(first.done, 1);
  assert.equal(first.unchanged, 1);
  assert.equal(first.rebuilt, 0);
  assert.equal(first.outcomes[0]!.taskId, manualTaskId);
  assert.equal(first.outcomes[0]!.action, "unchanged");
  assert.equal(first.outcomes[0]!.note, "reconcile:unchanged");
  assert.equal(first.otherRecomputePending, 2);
  assert.equal(first.cleanupPending, 1);
  assert.equal(store.task(manualTaskId)!.state, "done");
  assert.equal(store.task(ghostTaskId)!.state, "pending");
  assert.equal(store.tasks({ kind: "recompute", targetId: "foreign-manual" })[0]!.state, "pending");
  assert.equal(store.task(cleanupTaskId)!.state, "pending");
  assert.equal(book.experience("exp-manual")!.revision, 1, "a manual recheck of a healthy experience does not rebuild it");

  // Id collision at the task's revision: a reflection derived row and a
  // foreign derived row share (id, revision), so the task is ambiguous and
  // must be left pending for coordination rather than silently marked done.
  store.revoke({ targetType: "evidence_root", targetId: "m-a", reason: "withdraw" });
  const collide = pendingRecompute(store, "exp-manual");
  assert.equal(collide.length, 1);
  const collideTaskId = collide[0]!.id;
  const foreignCollision = store.transaction((tx) => tx.addDerived({
    type: "research_finding", id: "exp-manual", expectedRevision: 0, fingerprint: "fp-collide", payload: { n: 3 },
    groups: [[{ kind: "evidence", id: b.id, revision: b.revision }]],
  }));
  assert.equal(foreignCollision.outcome, "applied");
  assert.equal(foreignCollision.object!.type, "research_finding");
  assert.equal(foreignCollision.object!.revision, 1);
  assert.equal(store.tasks({ kind: "recompute", targetId: "exp-manual", state: "pending" }).length, 1);

  const second = driver.run();
  assert.equal(second.noop, true);
  assert.equal(second.claimed, 0);
  assert.equal(second.otherRecomputePending, 3, "ghost, foreign-manual and the ambiguous exp-manual task");
  assert.equal(store.task(collideTaskId)!.state, "pending");
  assert.equal(store.task(collideTaskId)!.attempts, 0);
  assert.equal(store.tasks({ kind: "recompute", state: "pending", targetId: "exp-manual" }).length, 1);
  assert.equal(store.task(ghostTaskId)!.state, "pending");
  assert.equal(store.task(cleanupTaskId)!.state, "pending");
  // The ambiguous task did not let W09 silently retire/rebuild an experience
  // whose revocation task it could not unambiguously own.
  assert.equal(derivedStateAt(store, "exp-manual", 1), "invalid");
  assert.equal(currentDerivedRevision(store, "exp-manual"), undefined);
});

test("runReflectionRecompute convenience wrapper returns the same report and does not create reflection tables when no task matches", (t) => {
  const env = newStore(t);
  const book = new ReflectionBook(env.store, { now: env.now });
  assert.equal(env.store.enqueueTask("cleanup", "evidence", "x", 0, "revocation:1"), 1);
  const report = runReflectionRecompute(book);
  assert.equal(report.noop, true);
  assert.equal(report.claimed, 0);
  assert.equal(report.cleanupPending, 1);
  assert.equal(report.at, env.clock.at);
  assert.equal(env.store.tasks({ kind: "cleanup", state: "pending" }).length, 1);
  // No reflection_experience table was needed (and none was created) merely
  // because a non-reflection cleanup task existed.
  const hasTable = env.store.transaction((tx) => !!tx.db.prepare(
    "SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = 'reflection_experience'",
  ).get());
  assert.equal(hasTable, false);
});
