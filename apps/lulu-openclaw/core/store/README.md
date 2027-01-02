# W01 layer-10 store: pending task consumption

The layer-10 store exposes `pending_task` work produced by `revoke`
(`recompute` for invalidated derived objects with a complete surviving support
group, `cleanup` for the revoked target) and by other modules' enqueue calls
(e.g. W06/W03). This document covers the task claim/settle API added on top of
the existing table. It does not change the schema, `LAYER_SCHEMA_VERSION`,
format or W12 migration table lists: `pending_task` already has
`state ('pending'|'running'|'done'|'blocked')`, `attempts`, `note`,
`created_at` and `updated_at`.

## API (`LayerStore` / `LayerTx`)

```ts
const claimed = store.claimPendingTask({ kind: "recompute", targetType: "derived", targetId: "d1" });
// claimed.outcome === "applied", claimed.task.state === "running", attempts === 1
const settled = store.settleTask({ id: claimed.task!.id, attempt: claimed.task!.attempts, state: "done", note: "handled" });
// settled.outcome === "applied"; repeating the same call returns "duplicate"
```

- `claimPendingTask({ id?, kind?, targetType?, targetId?, targetRevision?, now? })`
  selects the first matching pending row in `(created_at, id)` order inside one
  `BEGIN IMMEDIATE` transaction, moves it to `running`, increments `attempts`
  and sets `updated_at` to `now` (the store clock unless overridden). It
  returns `denied` (`task_not_pending`, `filter_mismatch` or
  `no_pending_task`) when nothing can be claimed. A second writer on the same
  SQLite file cannot claim the same row.
- `settleTask({ id, attempt, state: "done" | "blocked", note?, now? })` is
  attempt-guarded: `attempt` must equal the row's `attempts` (the claim epoch).
  `applied` = settled; `duplicate` = the same attempt/state was already settled
  (no write, original note/updated_at kept); `stale` = the attempt was released
  and reclaimed, the task is pending, or the attempt is older than the row;
  `denied` = another terminal state was already recorded for that attempt.
- `releaseTask({ id, attempt, note?, now? })` moves a running attempt back to
  `pending` without incrementing `attempts` again (the next claim does). It is
  attempt-guarded and returns `duplicate` on a repeat.
- `requeueTask({ id, note?, now? })` is the explicit retry for a `blocked` task
  (`blocked → pending`). It is never automatic and is refused with
  `duplicate_open_task` while another pending/running task with the same
  `(kind, target_type, target_id, target_revision)` exists.
- `recoverRunningTasks({ kind?, targetType?, targetId?, targetRevision?, note?, now? })`
  is the explicit crash/restart recovery: matching `running` rows become
  `pending` (attempts preserved). W01 does not decide whether a task is safe to
  re-run.
- `tasks(filter?)` lists with optional `id`, `kind`, `state` (single or array),
  `targetType`, `targetId`, `targetRevision` filters in `(created_at, id)`
  order; `task(id)` returns one row.

## Claim epoch and limitations

`pending_task` has no `claim_epoch`, lease expiry or `claimed_by` column.
Instead the claimed row itself is the lock and `attempts` is the implicit claim
epoch:

```
pending --claim--> running (attempts + 1, updated_at = now)
running --settle(attempt)--> done | blocked
running --release(attempt)--> pending (same attempts; retry later)
blocked --requeueTask--> pending (explicit operator/consumer retry)
running --recoverRunningTasks--> pending (explicit crash recovery)
```

Because every claim increments `attempts`, a worker from an earlier attempt
cannot settle/release after the task was released or recovered and reclaimed.
There is no time-based lease: a running task is never considered stale
automatically. A caller that may have crashed must run `recoverRunningTasks`
(or release the observed running attempt via `releaseTask`) at startup for work
it knows is safe to re-run; external-effect tasks must be reconciled by their
owner first.

W01 never runs external side effects and never retries blocked work on its own.
No schema change was needed, so W12's copy-table list and rollback selects for
`pending_task` are unchanged. W12's existing cleanup path may keep its raw-SQL
update, but using `claimPendingTask({ kind: "cleanup" })` + `settleTask` gives
it the same attempt accounting as other consumers.

The reflection recompute consumer is documented in
[`../reflection/README.md`](../reflection/README.md) (`ReflectionRecomputeDriver`
/ `runReflectionRecompute`). Tests: `core/test/tasks.test.ts` and
`core/test/recompute.test.ts`.
