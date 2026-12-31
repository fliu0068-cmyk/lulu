// W09 recompute task driver: consume W01 `pending_task` `recompute` rows that
// belong to reflection experiences, reconcile each experience deterministically
// with the store's trusted time, and settle the task `done` or `blocked`.
//
// The driver never sends, schedules, grants, calls a model or touches cleanup
// tasks. It uses only the W01 task APIs in `core/store/**` (claimPendingTask /
// settleTask / releaseTask / tasks) on the existing `pending_task` columns, so
// no schema or W12 migration table list changes are needed.

import { StorageError } from "../store/index.ts";
import type { LayerStore, LayerTx, TaskRecord } from "../store/index.ts";
import { ReflectionBook } from "./book.ts";
import { hasReflectionSchema } from "./schema.ts";
import type { ExperienceReconciliationAction } from "./types.ts";

/** Action recorded for a claimed recompute task. `target_missing` means the
 *  W01 task outlived a cleaned reflection_experience row (nothing to
 *  reconcile); it is settled done with that note so it cannot loop forever. */
export type ReflectionRecomputeAction = ExperienceReconciliationAction | "target_missing";

function experienceExists(tx: LayerTx, experienceId: string): boolean {
  if (!hasReflectionSchema(tx.db)) return false;
  return !!tx.db.prepare("SELECT 1 AS ok FROM reflection_experience WHERE experience_id = ? LIMIT 1").get(experienceId);
}

/**
 * Ownership test for a W01 recompute task. `pending_task` stores only
 * (kind, target_type, target_id, target_revision); it does not store the
 * derived object's `type`, and cleanup rows carry no reflection owner at all.
 * W09 therefore claims a task only when ALL of the following hold:
 *
 *  - `kind === 'recompute'` (cleanup is always left to W12);
 *  - `target_type === 'derived'` (or the explicit alias `'reflection_experience'`);
 *  - the `derived_object` rows for `(target_id, target_revision)` are all of
 *    type `reflection_experience` (a foreign derived type at the same key is
 *    never claimed, even if ids collide);
 *  - when no derived row exists at that revision (manually enqueued task with
 *    `target_revision = 0`, legacy task, or the row was cleaned by W12), the
 *    target has a `reflection_experience` row and no foreign derived type
 *    uses the same id.
 *
 * A task that fails this test is left pending for its own consumer (W12 or
 * another module driver) and is counted explicitly in the driver report as
 * `otherRecomputePending` or `cleanupPending`; it is never marked done by W09.
 */
export function isReflectionRecomputeTask(
  tx: LayerTx,
  task: Pick<TaskRecord, "kind" | "targetType" | "targetId" | "targetRevision">,
): boolean {
  if (task.kind !== "recompute") return false;
  if (!hasReflectionSchema(tx.db)) return false;
  const explicitType = task.targetType === "reflection_experience";
  if (task.targetType !== "derived" && !explicitType) return false;
  const rows = tx.db.prepare("SELECT type FROM derived_object WHERE id = ? AND revision = ?")
    .all(task.targetId, task.targetRevision) as Array<Record<string, unknown>>;
  if (rows.length > 0) {
    return rows.every((row) => String(row.type) === "reflection_experience");
  }
  if (explicitType) return experienceExists(tx, task.targetId);
  if (!experienceExists(tx, task.targetId)) return false;
  const foreign = tx.db.prepare("SELECT 1 AS ok FROM derived_object WHERE id = ? AND type != 'reflection_experience' LIMIT 1")
    .get(task.targetId);
  return !foreign;
}

export interface ReflectionRecomputeOptions {
  /**
   * Requeue W09-owned `running` recompute tasks left behind by a crashed or
   * stopped driver before consuming pending work. Default true because
   * W09 reconciliation only updates local, idempotent reflection state and has
   * no external side effects; the release is attempt-guarded, so a live
   * worker's later settle becomes `stale`, and two concurrent drivers may
   * duplicate reconciliation work but never duplicate a terminal transition.
   * Set false to leave running tasks untouched. Cleanup and non-W09 tasks are
   * never recovered by this driver.
   */
  readonly recoverRunning?: boolean;
  /** Upper bound on tasks claimed by this run (default 1000; must be positive). */
  readonly maxTasks?: number;
}

export interface ReflectionRecomputeOutcome {
  readonly taskId: string;
  readonly targetId: string;
  readonly targetRevision: number;
  readonly state: "done" | "blocked";
  /** The claim epoch (`attempts`) this outcome settled. */
  readonly attempts: number;
  readonly action: ReflectionRecomputeAction | null;
  readonly note: string;
  readonly reason: string | null;
}

export interface ReflectionRecomputeReport {
  readonly at: number;
  /** Owned running tasks requeued at the start of this run. */
  readonly reclaimed: number;
  /** Tasks claimed (and therefore attempted) by this run. */
  readonly claimed: number;
  readonly done: number;
  readonly blocked: number;
  readonly rebuilt: number;
  readonly suspended: number;
  readonly retired: number;
  readonly unchanged: number;
  readonly targetMissing: number;
  /** Owned pending tasks whose claim was lost to another worker/recovery. */
  readonly lostClaims: number;
  /** Owned pending recompute tasks still pending after this run. */
  readonly remainingOwnedPending: number;
  /** Owned running tasks still running after this run (recoverRunning=false). */
  readonly remainingOwnedRunning: number;
  /** Owned blocked tasks awaiting an explicit `requeueTask`. */
  readonly blockedOwned: number;
  /** Pending recompute tasks left for other consumers (e.g. control_target). */
  readonly otherRecomputePending: number;
  /** Pending cleanup tasks left for W12; the driver never claims or settles them. */
  readonly cleanupPending: number;
  readonly noop: boolean;
  readonly outcomes: readonly ReflectionRecomputeOutcome[];
}

function errorReason(error: unknown): string {
  const name = error instanceof Error ? error.name : "error";
  const raw = error instanceof Error ? error.message : String(error);
  const cleaned = raw.replace(/\s+/g, " ").trim();
  const reason = cleaned.length > 0 ? cleaned : name;
  return reason.length > 240 ? reason.slice(0, 240) : reason;
}

export class ReflectionRecomputeDriver {
  readonly book: ReflectionBook;
  readonly #store: LayerStore;

  constructor(book: ReflectionBook) {
    this.book = book;
    this.#store = book.store;
  }

  /**
   * Consume W09-owned pending recompute tasks. For each task:
   *  1. claim it atomically (`attempts` becomes the claim epoch);
   *  2. reconcile only its experience via `ReflectionBook.reconcileExperience`
   *     with the store's trusted time (`tx.now()` captured once per run);
   *  3. settle `done` with note `reconcile:<action>` (or `target_missing`);
   *     if reconciliation throws, settle `blocked` with note
   *     `reconcile_error:<reason>` and leave every evidence/reflection row as
   *     the rolled-back transaction left it.
   *
   * Repeated runs and restarts are idempotent: completed tasks are never
   * claimed again, reconciliation of an already-reconciled experience is a
   * no-op, and a crash between claim and settle is recovered by requeueing
   * only W09-owned running rows (then re-running the idempotent reconcile).
   */
  run(options: ReflectionRecomputeOptions = {}): ReflectionRecomputeReport {
    const maxTasks = options.maxTasks ?? 1000;
    if (!Number.isSafeInteger(maxTasks) || maxTasks <= 0) {
      throw new StorageError("invalid", "maxTasks must be a positive integer");
    }
    const at = this.#store.transaction((tx) => tx.now());
    let reclaimed = 0;
    if (options.recoverRunning !== false) {
      for (const task of this.#owned("running")) {
        // Attempt-guarded reopen of the exact running attempt observed.
        const released = this.#store.releaseTask({ id: task.id, attempt: task.attempts });
        if (released.outcome === "applied") reclaimed += 1;
      }
    }
    let claimed = 0;
    let done = 0;
    let blocked = 0;
    let rebuilt = 0;
    let suspended = 0;
    let retired = 0;
    let unchanged = 0;
    let targetMissing = 0;
    let lostClaims = 0;
    const outcomes: ReflectionRecomputeOutcome[] = [];
    const seen = new Set<string>();
    while (claimed < maxTasks) {
      const candidate = this.#nextOwnedPending(seen);
      if (!candidate) break;
      seen.add(candidate.id);
      const claim = this.#store.claimPendingTask({ id: candidate.id });
      if (claim.outcome !== "applied" || !claim.task) {
        lostClaims += 1;
        continue;
      }
      claimed += 1;
      const task = claim.task;
      let action: ReflectionRecomputeAction;
      let note: string;
      try {
        if (!this.#experienceExists(task.targetId)) {
          action = "target_missing";
          note = "target_missing";
        } else {
          const reconciliation = this.book.reconcileExperience(task.targetId, at);
          action = reconciliation.action;
          note = `reconcile:${action}`;
        }
      } catch (error) {
        const reason = errorReason(error);
        const errorNote = `reconcile_error:${reason}`;
        // reconcileExperience runs in a transaction: a throw rolled back any
        // partial mutation. Marking blocked keeps the task visible and never
        // deletes evidence; only an explicit requeueTask retries it.
        const settled = this.#store.settleTask({ id: task.id, attempt: task.attempts, state: "blocked", note: errorNote });
        if (settled.outcome === "applied" || settled.outcome === "duplicate") {
          blocked += 1;
          outcomes.push({
            taskId: task.id, targetId: task.targetId, targetRevision: task.targetRevision,
            state: "blocked", attempts: task.attempts, action: null, note: errorNote, reason,
          });
        }
        continue;
      }
      const settled = this.#store.settleTask({ id: task.id, attempt: task.attempts, state: "done", note });
      if (settled.outcome === "applied" || settled.outcome === "duplicate") {
        done += 1;
        if (action === "rebuilt") rebuilt += 1;
        else if (action === "suspended") suspended += 1;
        else if (action === "retired") retired += 1;
        else if (action === "unchanged") unchanged += 1;
        else targetMissing += 1;
        outcomes.push({
          taskId: task.id, targetId: task.targetId, targetRevision: task.targetRevision,
          state: "done", attempts: task.attempts, action, note, reason: null,
        });
      }
      // A stale/denied settle means the attempt was released/recovered and
      // reclaimed, or already settled with another terminal state: that
      // outcome is not ours to report, and the newer claimant owns the task.
    }
    return {
      at, reclaimed, claimed, done, blocked, rebuilt, suspended, retired, unchanged, targetMissing,
      lostClaims, ...this.#remaining(), noop: reclaimed === 0 && claimed === 0, outcomes,
    };
  }

  #owned(state: "pending" | "running"): TaskRecord[] {
    return this.#store.transaction((tx) => tx.tasks({ kind: "recompute", state })
      .filter((task) => isReflectionRecomputeTask(tx, task)));
  }

  #nextOwnedPending(excluded: ReadonlySet<string>): TaskRecord | undefined {
    return this.#store.transaction((tx) => tx.tasks({ kind: "recompute", state: "pending" })
      .find((task) => !excluded.has(task.id) && isReflectionRecomputeTask(tx, task)));
  }

  #experienceExists(experienceId: string): boolean {
    return this.#store.transaction((tx) => experienceExists(tx, experienceId));
  }

  #remaining(): Pick<ReflectionRecomputeReport,
    "remainingOwnedPending" | "remainingOwnedRunning" | "blockedOwned" | "otherRecomputePending" | "cleanupPending"> {
    return this.#store.transaction((tx) => {
      let remainingOwnedPending = 0;
      let remainingOwnedRunning = 0;
      let blockedOwned = 0;
      let otherRecomputePending = 0;
      for (const task of tx.tasks({ kind: "recompute", state: ["pending", "running", "blocked"] })) {
        const owned = isReflectionRecomputeTask(tx, task);
        if (task.state === "pending") {
          if (owned) remainingOwnedPending += 1;
          else otherRecomputePending += 1;
        } else if (owned && task.state === "running") {
          remainingOwnedRunning += 1;
        } else if (owned && task.state === "blocked") {
          blockedOwned += 1;
        }
      }
      return {
        remainingOwnedPending, remainingOwnedRunning, blockedOwned, otherRecomputePending,
        cleanupPending: tx.tasks({ kind: "cleanup", state: "pending" }).length,
      };
    });
  }
}

/** Convenience wrapper for a one-shot driver run (same as new Driver(book).run(options)). */
export function runReflectionRecompute(
  book: ReflectionBook,
  options: ReflectionRecomputeOptions = {},
): ReflectionRecomputeReport {
  return new ReflectionRecomputeDriver(book).run(options);
}
