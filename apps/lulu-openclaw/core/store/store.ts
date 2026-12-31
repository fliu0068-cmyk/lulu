import type { DatabaseSync } from "node:sqlite";
import { StorageError, toStorageError } from "./errors.ts";
import { openLayerDatabase } from "./open.ts";
import { LayerTx, type ClarifyInput, type HoldInput, type ObservationInput } from "./tx.ts";
import type {
  AttemptClaimInput, AttemptReceiptInput, AttemptRecord, AttemptResult, CommandResult, ConflictRecord,
  DerivedInput, DerivedRecord, EvidenceInput, EvidenceRecord, HoldRecord, InboundEvent, InboundStatus,
  InboundStatusResult, JobClaimInput, JobClaimResult, JobRecord, JobRef, JobSettleInput, RegisterResult,
  RecheckResult, RevokeInput, RevokeResult, ScopeState, StoreOptions, StoreRecovery, TaskClaimInput,
  TaskClaimResult, TaskFilter, TaskRecord, TaskRecoverInput, TaskRecoverResult, TaskReleaseInput,
  TaskRequeueInput, TaskResult, TaskSettleInput,
} from "./types.ts";

export class LayerStore {
  readonly db: DatabaseSync;
  readonly scopeRef: string;
  readonly bindingEpoch: string;
  readonly created: boolean;
  private readonly tx: LayerTx;
  private depth = 0;
  private savepoints = 0;

  private constructor(db: DatabaseSync, options: StoreOptions, created: boolean, now: () => number) {
    this.db = db;
    this.scopeRef = options.scopeRef;
    this.bindingEpoch = options.bindingEpoch;
    this.created = created;
    this.tx = new LayerTx(db, now, options.scopeRef, options.bindingEpoch);
  }

  /** Open an existing store, or create one only when `create` is explicit. */
  static open(options: StoreOptions): LayerStore {
    const opened = openLayerDatabase({
      ...options,
      now: options.now,
    });
    return new LayerStore(opened.db, options, opened.created, opened.now);
  }

  close() {
    if (this.db.isTransaction) this.db.exec("ROLLBACK");
    this.db.close();
  }

  /**
   * The single write boundary. Nested calls use savepoints so a package can
   * compose the A–E primitives without opening a second writer or connection.
   */
  transaction<T>(fn: (tx: LayerTx) => T): T {
    if (this.depth > 0) {
      const savepoint = `lulu_sp_${++this.savepoints}`;
      this.depth++;
      let started = false;
      try {
        this.db.exec(`SAVEPOINT ${savepoint}`);
        started = true;
        const result = fn(this.tx);
        this.db.exec(`RELEASE ${savepoint}`);
        return result;
      } catch (error) {
        try {
          if (started) {
            this.db.exec(`ROLLBACK TO ${savepoint}`);
            this.db.exec(`RELEASE ${savepoint}`);
          }
        } catch { /* the outer transaction will decide */ }
        throw storageOrOriginal(error);
      } finally {
        this.depth--;
      }
    }
    this.depth++;
    let started = false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      started = true;
      const result = fn(this.tx);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        if (started && this.db.isTransaction) this.db.exec("ROLLBACK");
      } catch { /* the connection is already unusable; the outer error is kept */ }
      throw storageOrOriginal(error);
    } finally {
      this.depth--;
    }
  }

  state(): ScopeState { return this.tx.state(); }
  recovery(): StoreRecovery { return this.tx.recovery(); }
  pendingInputCount(): number { return this.tx.pendingInputCount(); }

  registerInbound(input: Parameters<LayerTx["registerInbound"]>[0]): RegisterResult {
    return this.transaction((tx) => tx.registerInbound(input));
  }

  setInboundStatus(id: string, expectedRevision: number, status: InboundStatus, failureReason?: string): InboundStatusResult {
    return this.transaction((tx) => tx.setInboundStatus(id, expectedRevision, status, failureReason));
  }

  commitObservation(input: ObservationInput): CommandResult {
    return this.transaction((tx) => tx.commitObservation(input));
  }

  invalidateDrafts(reason: string): void {
    this.transaction((tx) => tx.invalidateDrafts(reason));
  }

  createDraft(input: Parameters<LayerTx["createDraft"]>[0]) {
    return this.transaction((tx) => tx.createDraft(input));
  }

  drafts() { return this.tx.drafts(); }

  beginSession(sessionEpoch: string): CommandResult {
    return this.transaction((tx) => tx.beginSession(sessionEpoch));
  }

  putHold(input: HoldInput) {
    return this.transaction((tx) => tx.putHold(input));
  }

  claimClarification(input: ClarifyInput) {
    return this.transaction((tx) => tx.claimClarification(input));
  }

  currentEvidenceByKey(rootType: string, rootId: string, purpose: string, subjectId: string, factId: string): EvidenceRecord | undefined {
    return this.tx.currentEvidenceByKey(rootType, rootId, purpose, subjectId, factId);
  }

  recordContribution(input: EvidenceInput) {
    return this.transaction((tx) => tx.recordContribution(input));
  }

  currentDerived(id: string): DerivedRecord | undefined { return this.tx.currentDerived(id); }
  derivedRevision(id: string, revision: number): DerivedRecord | undefined { return this.tx.derivedRevision(id, revision); }

  addDerived(input: DerivedInput) {
    return this.transaction((tx) => tx.addDerived(input));
  }

  revoke(input: RevokeInput): RevokeResult {
    return this.transaction((tx) => tx.revoke(input));
  }

  enqueueTask(kind: TaskRecord["kind"], targetType: string, targetId: string, targetRevision: number, reason: string): number {
    return this.transaction((tx) => tx.enqueueTask(kind, targetType, targetId, targetRevision, reason));
  }

  /** Claim one pending task atomically; see LayerTx.claimPendingTask. */
  claimPendingTask(input: TaskClaimInput = {}): TaskClaimResult {
    return this.transaction((tx) => tx.claimPendingTask(input));
  }

  /** Settle the exact claimed attempt (attempts acts as the claim epoch). */
  settleTask(input: TaskSettleInput): TaskResult {
    return this.transaction((tx) => tx.settleTask(input));
  }

  /** Release a running attempt back to pending (attempt-guarded retry). */
  releaseTask(input: TaskReleaseInput): TaskResult {
    return this.transaction((tx) => tx.releaseTask(input));
  }

  /** Explicitly retry a blocked task (blocked -> pending); never automatic. */
  requeueTask(input: TaskRequeueInput): TaskResult {
    return this.transaction((tx) => tx.requeueTask(input));
  }

  /** Explicit crash/restart recovery for idempotent running tasks. */
  recoverRunningTasks(input: TaskRecoverInput = {}): TaskRecoverResult {
    return this.transaction((tx) => tx.recoverRunningTasks(input));
  }

  task(id: string): TaskRecord | undefined { return this.tx.task(id); }

  job(jobId: string, stepId: string, meter = "work"): JobRecord | undefined {
    return this.tx.job(jobId, stepId, meter);
  }

  claimJob(input: JobClaimInput): JobClaimResult {
    return this.transaction((tx) => tx.claimJob(input));
  }

  startJob(input: JobRef): CommandResult {
    return this.transaction((tx) => tx.startJob(input));
  }

  settleJob(input: JobSettleInput): CommandResult {
    return this.transaction((tx) => tx.settleJob(input));
  }

  claimAttempt(input: AttemptClaimInput, recheck?: (tx: LayerTx) => RecheckResult): AttemptResult {
    return this.transaction((tx) => tx.claimAttempt(input, recheck));
  }

  cancelAttemptBeforeCall(attemptId: string, reason: string): AttemptResult {
    return this.transaction((tx) => tx.cancelAttemptBeforeCall(attemptId, reason));
  }

  recordAttemptReceipt(input: AttemptReceiptInput): AttemptResult {
    return this.transaction((tx) => tx.recordAttemptReceipt(input));
  }

  inboundEvents(): InboundEvent[] { return this.tx.inboundEvents(); }
  holds(): HoldRecord[] { return this.tx.holds(); }
  evidence(): EvidenceRecord[] { return this.tx.evidence(); }
  derivedObjects(): DerivedRecord[] { return this.tx.derivedObjects(); }
  tasks(filter: TaskFilter = {}): TaskRecord[] { return this.tx.tasks(filter); }
  jobs(): JobRecord[] { return this.tx.jobs(); }
  attempts(): AttemptRecord[] { return this.tx.attempts(); }
  conflicts(): ConflictRecord[] { return this.tx.conflicts(); }
}

function storageOrOriginal(error: unknown): unknown {
  if (error instanceof StorageError) return error;
  const candidate = error as { errcode?: unknown } | null;
  if (typeof candidate?.errcode === "number") return toStorageError(error);
  return error;
}
