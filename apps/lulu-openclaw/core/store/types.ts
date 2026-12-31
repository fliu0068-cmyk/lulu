export type Outcome =
  "applied" | "duplicate" | "denied" | "held" | "stale" | "invalid" | "unavailable";

export interface CommandResult {
  outcome: Outcome;
  reason: string | null;
  currentRevision: number;
}

export interface ScopeState {
  scopeRef: string;
  bindingEpoch: string;
  sessionEpoch: string;
  timeZone: string;
  inputSeq: number;
  processedSeq: number;
  ledgerRevision: number;
  controlRevision: number;
  policyRevision: number;
  revocationSeq: number;
  mode: string;
  migrationVersion: string | null;
  createdAt: number;
}

export type InboundStatus = "registered" | "ready" | "reviewed" | "applied" | "unverified";

export interface InboundEvent {
  id: string;
  sourceNamespace: string;
  sourceMessageId: string;
  contentFingerprint: string;
  receivedAt: number;
  inputSeq: number;
  sessionEpoch: string;
  status: InboundStatus;
  failureReason: string | null;
  hostLocator: string | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface RegisterResult extends CommandResult {
  event: InboundEvent | null;
}

export interface InboundStatusResult extends CommandResult {
  event: InboundEvent | null;
}

export interface DraftRecord {
  id: string;
  sessionEpoch: string;
  contentEventId: string;
  effectiveVersion: string;
  state: "open" | "invalidated" | "published";
  reason: string | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface HoldRecord {
  id: string;
  incidentId: string;
  targetId: string;
  purpose: string;
  state: "active" | "released" | "expired";
  reason: string;
  questionVersion: number;
  clarificationClaimed: boolean;
  createdAt: number;
  expiresAt: number | null;
  updatedAt: number;
}

export interface EvidenceRecord {
  id: string;
  rootType: string;
  rootId: string;
  rootVersion: string;
  purpose: string;
  subjectId: string;
  factId: string;
  revision: number;
  factFingerprint: string;
  signal: string | null;
  quoteSpan: string | null;
  excerpt: string | null;
  occurredAt: number;
  expiresAt: number | null;
  sessionEpoch: string;
  state: "current" | "superseded" | "invalid" | "expired";
  invalidatedBySeq: number | null;
  invalidatedAt: number | null;
  createdAt: number;
}

export interface DerivedRecord {
  type: string;
  id: string;
  revision: number;
  state: "current" | "superseded" | "invalid";
  fingerprint: string | null;
  payload: string | null;
  sessionEpoch: string;
  createdAt: number;
  invalidatedBySeq: number | null;
  invalidatedAt: number | null;
}

export interface TaskRecord {
  id: string;
  kind: "recompute" | "cleanup";
  targetType: string;
  targetId: string;
  targetRevision: number;
  reason: string;
  state: "pending" | "running" | "done" | "blocked";
  createdAt: number;
  updatedAt: number;
  attempts: number;
  note: string | null;
}

export type TaskKind = TaskRecord["kind"];
export type TaskState = TaskRecord["state"];
export type TaskSettlement = "done" | "blocked";

/**
 * Selector shared by task listing and claiming. `pending_task` has no owner
 * column; callers distinguish owners through `targetType`/`targetId` (W01
 * itself distinguishes `cleanup` from `recompute` through `kind`).
 */
export interface TaskSelector {
  id?: string;
  kind?: TaskKind;
  targetType?: string;
  targetId?: string;
  targetRevision?: number;
}

export interface TaskFilter extends TaskSelector {
  state?: TaskState | readonly TaskState[];
}

/**
 * Claim one pending task. The claimed row moves pending -> running,
 * `attempts` is incremented and becomes the caller's claim epoch (there is no
 * separate claim_epoch/lease column), and `updated_at` is set to `now` (the
 * store's trusted clock unless explicitly overridden). The winning claim is
 * selected in one short `BEGIN IMMEDIATE` transaction, so two writers on the
 * same SQLite file cannot claim the same row.
 */
export interface TaskClaimInput extends TaskSelector {
  now?: number;
}

export interface TaskClaimResult extends CommandResult {
  task: TaskRecord | null;
}

/**
 * Settle a claimed attempt as `done` or `blocked`. `attempt` must equal the
 * claimed row's `attempts` (the implicit claim epoch); a stale worker whose
 * work was released/recovered and reclaimed gets `stale`, and a repeated
 * settle of the same attempt/state is `duplicate` without another write.
 * A different terminal state for an already-settled attempt is `denied`.
 */
export interface TaskSettleInput {
  id: string;
  attempt: number;
  state: TaskSettlement;
  note?: string | null;
  now?: number;
}

/**
 * Release a still-running attempt back to `pending` for a later retry. The
 * attempt guard is the same as settle; `attempts` is not incremented again
 * (the next claim increments it). `note` is left unchanged when omitted.
 */
export interface TaskReleaseInput {
  id: string;
  attempt: number;
  note?: string | null;
  now?: number;
}

/**
 * Explicitly retry a `blocked` task by moving it back to `pending`. This is
 * an operator/consumer decision, not automatic retry: driver runs never
 * requeue blocked rows on their own. Refused while another open task with the
 * same (kind, target_type, target_id, target_revision) exists.
 */
export interface TaskRequeueInput {
  id: string;
  note?: string | null;
  now?: number;
}

/**
 * Crash/restart recovery: move matching `running` rows back to `pending` so
 * they can be claimed again. W01 does not decide whether a task is safe to
 * re-run; the caller must only recover idempotent work (or reconcile any
 * external side effect first). `attempts` is preserved, so a worker from the
 * crashed attempt can no longer settle after the task is reclaimed.
 */
export interface TaskRecoverInput {
  kind?: TaskKind;
  targetType?: string;
  targetId?: string;
  targetRevision?: number;
  note?: string | null;
  now?: number;
}

export interface TaskResult extends CommandResult {
  task: TaskRecord | null;
}

export interface TaskRecoverResult extends CommandResult {
  tasks: TaskRecord[];
  count: number;
}

export type JobState = "reserved" | "started" | "settled" | "released" | "unknown";

export interface JobRecord {
  jobId: string;
  stepId: string;
  meter: string;
  kind: string;
  state: JobState;
  claimEpoch: number;
  leaseUntil: number;
  inputVersions: string;
  budgetDay: string | null;
  outcome: string | null;
  nextCondition: string | null;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  settledAt: number | null;
}

export interface AttemptRecord {
  attemptId: string;
  contentEventId: string;
  effectiveVersion: string;
  substanceKey: string;
  routeRef: string | null;
  sessionEpoch: string;
  inputSeq: number;
  policyRevision: number;
  dayId: string;
  claimedAt: number;
  state: "claimed" | "cancelled_before_call" | "handed_off" | "recorded";
  hostCall: string;
  transcript: string;
  channel: string;
  phone: string;
  attribution: string;
  idempotencyKey: string;
  updatedAt: number;
}

export interface StoreOptions {
  file: string;
  scopeRef: string;
  bindingEpoch: string;
  sessionEpoch?: string;
  timeZone?: string;
  create?: boolean;
  readOnly?: boolean;
  now?: () => number;
  busyTimeoutMs?: number;
}

export interface StoreRecovery {
  inputSeq: number;
  processedSeq: number;
  pendingInputs: number;
  unverified: number;
  activeHolds: number;
  unknownAttempts: number;
  startedJobs: number;
  pendingTasks: number;
  ledgerRevision: number;
  revocationSeq: number;
}

export interface RecheckResult {
  allowed: boolean;
  reason?: string;
  outcome?: Outcome;
}

export interface EvidenceInput {
  rootType: string;
  rootId: string;
  rootVersion: string;
  purpose: string;
  subjectId: string;
  factId: string;
  signal?: string;
  quoteSpan?: string;
  excerpt?: string;
  occurredAt: number;
  expiresAt?: number;
  expectedRevision?: number;
}

export interface DerivedMemberInput {
  kind: "evidence" | "derived";
  id: string;
  revision: number;
}

export interface DerivedInput {
  type: string;
  id: string;
  expectedRevision?: number;
  fingerprint?: string;
  payload?: unknown;
  groups: DerivedMemberInput[][];
}

export type RevocationTarget = "evidence_root" | "evidence" | "derived" | "scope";

export interface RevokeInput {
  targetType: RevocationTarget;
  targetId: string;
  reason: string;
  fromVersion?: string;
  toVersion?: string;
}

export interface RevokeResult extends CommandResult {
  revocationSeq: number | null;
  invalidatedEvidence: number;
  invalidatedDerived: number;
  tasksCreated: number;
}

export interface JobClaimInput {
  jobId: string;
  stepId: string;
  meter?: string;
  kind: string;
  leaseMs: number;
  inputVersions: Record<string, string | number>;
  budgetDay?: string;
}

export interface JobClaimResult extends CommandResult {
  job: JobRecord | null;
  reclaimed: boolean;
}

export interface JobRef {
  jobId: string;
  stepId: string;
  meter?: string;
  claimEpoch: number;
}

export interface JobSettleInput extends JobRef {
  outcome: string;
  nextCondition?: string | null;
}

export interface AttemptClaimInput {
  attemptId: string;
  contentEventId: string;
  effectiveVersion: string;
  substanceKey: string;
  routeRef?: string | null;
  dayId: string;
  idempotencyKey?: string;
  deliveryRequested?: boolean;
}

export interface AttemptResult extends CommandResult {
  attempt: AttemptRecord | null;
}

export interface AttemptReceiptInput {
  attemptId: string;
  state?: AttemptRecord["state"];
  hostCall?: string;
  transcript?: string;
  channel?: string;
  phone?: string;
  attribution?: string;
}

export interface ConflictRecord {
  sourceNamespace: string;
  sourceMessageId: string;
  existingFingerprint: string;
  conflictingFingerprint: string;
  receivedAt: number;
  conflicts: number;
}
