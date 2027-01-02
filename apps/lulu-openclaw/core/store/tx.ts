import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { digest } from "../policy.ts";
import { StorageError } from "./errors.ts";
import type {
  AttemptClaimInput, AttemptReceiptInput, AttemptRecord, AttemptResult, CommandResult,
  ConflictRecord, DerivedInput, DerivedMemberInput, DerivedRecord, DraftRecord, EvidenceInput, EvidenceRecord,
  HoldRecord, InboundEvent, InboundStatus, InboundStatusResult, JobClaimInput, JobClaimResult,
  JobRecord, JobRef, JobSettleInput, RegisterResult, RecheckResult, RevokeInput, RevokeResult,
  ScopeState, StoreRecovery, TaskClaimInput, TaskClaimResult, TaskFilter, TaskRecord,
  TaskRecoverInput, TaskRecoverResult, TaskReleaseInput, TaskRequeueInput, TaskResult,
  TaskSettleInput,
} from "./types.ts";

type Row = Record<string, unknown>;

const num = (value: unknown) => Number(value);
const str = (value: unknown) => (value === null || value === undefined ? null : String(value));
const maybeNum = (value: unknown) => (value === null || value === undefined ? null : Number(value));
const rowsOf = <T>(value: unknown) => value as T[];

function inbound(row: Row): InboundEvent {
  return {
    id: String(row.id),
    sourceNamespace: String(row.source_namespace),
    sourceMessageId: String(row.source_message_id),
    contentFingerprint: String(row.content_fingerprint),
    receivedAt: num(row.received_at),
    inputSeq: num(row.input_seq),
    sessionEpoch: String(row.session_epoch),
    status: row.status as InboundStatus,
    failureReason: str(row.failure_reason),
    hostLocator: str(row.host_locator),
    revision: num(row.revision),
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
  };
}

function evidence(row: Row): EvidenceRecord {
  return {
    id: String(row.id),
    rootType: String(row.root_type),
    rootId: String(row.root_id),
    rootVersion: String(row.root_version),
    purpose: String(row.purpose),
    subjectId: String(row.subject_id),
    factId: String(row.fact_id),
    revision: num(row.revision),
    factFingerprint: String(row.fact_fingerprint),
    signal: str(row.signal),
    quoteSpan: str(row.quote_span),
    excerpt: str(row.excerpt),
    occurredAt: num(row.occurred_at),
    expiresAt: maybeNum(row.expires_at),
    sessionEpoch: String(row.session_epoch),
    state: row.state as EvidenceRecord["state"],
    invalidatedBySeq: maybeNum(row.invalidated_by_seq),
    invalidatedAt: maybeNum(row.invalidated_at),
    createdAt: num(row.created_at),
  };
}

function derived(row: Row): DerivedRecord {
  return {
    type: String(row.type),
    id: String(row.id),
    revision: num(row.revision),
    state: row.state as DerivedRecord["state"],
    fingerprint: str(row.fingerprint),
    payload: str(row.payload),
    sessionEpoch: String(row.session_epoch),
    createdAt: num(row.created_at),
    invalidatedBySeq: maybeNum(row.invalidated_by_seq),
    invalidatedAt: maybeNum(row.invalidated_at),
  };
}

function job(row: Row): JobRecord {
  return {
    jobId: String(row.job_id),
    stepId: String(row.step_id),
    meter: String(row.meter),
    kind: String(row.kind),
    state: row.state as JobRecord["state"],
    claimEpoch: num(row.claim_epoch),
    leaseUntil: num(row.lease_until),
    inputVersions: String(row.input_versions),
    budgetDay: str(row.budget_day),
    outcome: str(row.outcome),
    nextCondition: str(row.next_condition),
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
    startedAt: maybeNum(row.started_at),
    settledAt: maybeNum(row.settled_at),
  };
}

function attempt(row: Row): AttemptRecord {
  return {
    attemptId: String(row.attempt_id),
    contentEventId: String(row.content_event_id),
    effectiveVersion: String(row.effective_version),
    substanceKey: String(row.substance_key),
    routeRef: str(row.route_ref),
    sessionEpoch: String(row.session_epoch),
    inputSeq: num(row.input_seq),
    policyRevision: num(row.policy_revision),
    dayId: String(row.day_id),
    claimedAt: num(row.claimed_at),
    state: row.state as AttemptRecord["state"],
    hostCall: String(row.host_call),
    transcript: String(row.transcript),
    channel: String(row.channel),
    phone: String(row.phone),
    attribution: String(row.attribution),
    idempotencyKey: String(row.idempotency_key),
    updatedAt: num(row.updated_at),
  };
}

function task(row: Row): TaskRecord {
  return {
    id: String(row.id),
    kind: row.kind as TaskRecord["kind"],
    targetType: String(row.target_type),
    targetId: String(row.target_id),
    targetRevision: num(row.target_revision),
    reason: String(row.reason),
    state: row.state as TaskRecord["state"],
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
    attempts: num(row.attempts),
    note: str(row.note),
  };
}

const TASK_KINDS = ["recompute", "cleanup"] as const;
const TASK_STATES = ["pending", "running", "done", "blocked"] as const;

function taskWhere(filter: TaskFilter): { clause: string; args: Array<string | number> } {
  const parts: string[] = [];
  const args: Array<string | number> = [];
  const push = (sql: string, value: string | number) => { parts.push(sql); args.push(value); };
  if (filter.id !== undefined) push("id = ?", filter.id);
  if (filter.kind !== undefined) {
    if (!TASK_KINDS.includes(filter.kind)) throw new StorageError("invalid", "Unknown task kind");
    push("kind = ?", filter.kind);
  }
  if (filter.targetType !== undefined) push("target_type = ?", filter.targetType);
  if (filter.targetId !== undefined) push("target_id = ?", filter.targetId);
  if (filter.targetRevision !== undefined) {
    if (!Number.isSafeInteger(filter.targetRevision)) throw new StorageError("invalid", "targetRevision must be an integer");
    push("target_revision = ?", filter.targetRevision);
  }
  if (filter.state !== undefined) {
    const states = Array.isArray(filter.state) ? filter.state : [filter.state];
    if (states.length === 0) {
      parts.push("0");
    } else {
      for (const state of states) {
        if (!TASK_STATES.includes(state)) throw new StorageError("invalid", "Unknown task state");
      }
      parts.push(`state IN (${states.map(() => "?").join(",")})`);
      args.push(...states);
    }
  }
  return { clause: parts.length > 0 ? ` WHERE ${parts.join(" AND ")}` : "", args };
}

function taskAt(value: number | undefined, fallback: number): number {
  const at = value ?? fallback;
  if (typeof at !== "number" || !Number.isFinite(at)) throw new StorageError("invalid", "Task time must be finite");
  return at;
}

function hold(row: Row): HoldRecord {
  return {
    id: String(row.id),
    incidentId: String(row.incident_id),
    targetId: String(row.target_id),
    purpose: String(row.purpose),
    state: row.state as HoldRecord["state"],
    reason: String(row.reason),
    questionVersion: num(row.question_version),
    clarificationClaimed: num(row.clarification_claimed) === 1,
    createdAt: num(row.created_at),
    expiresAt: maybeNum(row.expires_at),
    updatedAt: num(row.updated_at),
  };
}

function draftRecord(row: Row): DraftRecord {
  return {
    id: String(row.id),
    sessionEpoch: String(row.session_epoch),
    contentEventId: String(row.content_event_id),
    effectiveVersion: String(row.effective_version),
    state: row.state as DraftRecord["state"],
    reason: str(row.reason),
    revision: num(row.revision),
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
  };
}

export interface ObservationInput {
  incidentId: string;
  inboundIds: string[];
  expectedLedgerRevision?: number;
  apply?: (tx: LayerTx) => void;
}

export interface HoldInput {
  incidentId: string;
  targetId: string;
  purpose: string;
  reason: string;
  questionVersion?: number;
  expiresAt?: number;
}

export interface ClarifyInput {
  incidentId: string;
  targetId: string;
  purpose: string;
  questionVersion: number;
}

function nonEmpty(value: string | undefined | null, name: string) {
  if (!value || !value.trim()) throw new StorageError("invalid", `${name} is required`);
}

/**
 * One transaction's write primitives. Every method is synchronous and must be
 * called inside LayerStore.transaction(); the enclosing transaction decides
 * whether the changes become visible.
 */
export class LayerTx {
  readonly db: DatabaseSync;
  readonly now: () => number;
  readonly scopeRef: string;
  readonly bindingEpoch: string;

  constructor(db: DatabaseSync, now: () => number, scopeRef: string, bindingEpoch: string) {
    this.db = db;
    this.now = now;
    this.scopeRef = scopeRef;
    this.bindingEpoch = bindingEpoch;
  }

  state(): ScopeState {
    const row = this.db.prepare(`SELECT s.*, m.scope_ref, m.binding_epoch, m.created_at AS store_created
      FROM scope_state AS s JOIN store_meta AS m ON m.id = s.id WHERE s.id = 1`).get() as Row | undefined;
    if (!row) throw new StorageError("invalid", "Layer store metadata is missing");
    return {
      scopeRef: String(row.scope_ref),
      bindingEpoch: String(row.binding_epoch),
      sessionEpoch: String(row.session_epoch),
      timeZone: String(row.time_zone),
      inputSeq: num(row.input_seq),
      processedSeq: num(row.processed_seq),
      ledgerRevision: num(row.ledger_revision),
      controlRevision: num(row.control_revision),
      policyRevision: num(row.policy_revision),
      revocationSeq: num(row.revocation_seq),
      mode: String(row.mode),
      migrationVersion: str(row.migration_version),
      createdAt: num(row.store_created),
    };
  }

  private touch(): number {
    this.db.prepare("UPDATE scope_state SET ledger_revision = ledger_revision + 1 WHERE id = 1").run();
    return this.state().ledgerRevision;
  }

  bumpControlRevision() {
    this.db.prepare("UPDATE scope_state SET control_revision = control_revision + 1 WHERE id = 1").run();
  }

  bumpPolicyRevision() {
    this.db.prepare("UPDATE scope_state SET policy_revision = policy_revision + 1 WHERE id = 1").run();
  }

  private result(outcome: CommandResult["outcome"], reason: string | null = null): CommandResult {
    return { outcome, reason, currentRevision: this.state().ledgerRevision };
  }

  // A boundary: dedupe, ordered admission and draft invalidation commit together.
  registerInbound(input: {
    sourceNamespace: string; sourceMessageId: string; contentFingerprint: string;
    receivedAt: number; hostLocator?: string;
  }): RegisterResult {
    nonEmpty(input.sourceNamespace, "sourceNamespace");
    nonEmpty(input.sourceMessageId, "sourceMessageId");
    nonEmpty(input.contentFingerprint, "contentFingerprint");
    if (!Number.isSafeInteger(input.receivedAt) || input.receivedAt < 0) {
      throw new StorageError("invalid", "receivedAt must be a safe timestamp");
    }
    const at = this.now();
    const existing = this.db.prepare(
      "SELECT * FROM inbound_event WHERE source_namespace = ? AND source_message_id = ?",
    ).get(input.sourceNamespace, input.sourceMessageId) as Row | undefined;
    if (existing) {
      if (String(existing.content_fingerprint) === input.contentFingerprint) {
        return { outcome: "duplicate", reason: null, currentRevision: this.state().ledgerRevision, event: inbound(existing) };
      }
      this.db.prepare(`INSERT INTO inbound_conflict
        (source_namespace, source_message_id, existing_fingerprint, conflicting_fingerprint, received_at, conflicts)
        VALUES (?, ?, ?, ?, ?, 1)
        ON CONFLICT(source_namespace, source_message_id, conflicting_fingerprint) DO UPDATE SET
          conflicts = conflicts + 1, received_at = excluded.received_at`).run(
        input.sourceNamespace, input.sourceMessageId, String(existing.content_fingerprint),
        input.contentFingerprint, input.receivedAt,
      );
      this.touch();
      return { outcome: "invalid", reason: "inbound_conflict", currentRevision: this.state().ledgerRevision, event: null };
    }
    const state = this.state();
    const seq = state.inputSeq + 1;
    const id = digest("lulu-inbound-v1", this.scopeRef, this.bindingEpoch, input.sourceNamespace,
      input.sourceMessageId, input.contentFingerprint);
    this.db.prepare(`INSERT INTO inbound_event
      (id, source_namespace, source_message_id, content_fingerprint, received_at, input_seq,
       session_epoch, status, host_locator, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'registered', ?, 1, ?, ?)`).run(
      id, input.sourceNamespace, input.sourceMessageId, input.contentFingerprint, input.receivedAt,
      seq, state.sessionEpoch, input.hostLocator ?? null, at, at,
    );
    this.db.prepare("UPDATE scope_state SET input_seq = ? WHERE id = 1").run(seq);
    this.db.prepare(`UPDATE draft SET state = 'invalidated', reason = 'new_input',
      revision = revision + 1, updated_at = ? WHERE state = 'open'`).run(at);
    this.touch();
    const created = this.db.prepare("SELECT * FROM inbound_event WHERE id = ?").get(id) as Row;
    return { outcome: "applied", reason: null, currentRevision: this.state().ledgerRevision, event: inbound(created) };
  }

  setInboundStatus(id: string, expectedRevision: number, status: InboundStatus, failureReason?: string): InboundStatusResult {
    const row = this.db.prepare("SELECT * FROM inbound_event WHERE id = ?").get(id) as Row | undefined;
    if (!row) return { outcome: "invalid", reason: "unknown_inbound", currentRevision: this.state().ledgerRevision, event: null };
    if (num(row.revision) !== expectedRevision) {
      return { outcome: "stale", reason: "inbound_revision", currentRevision: this.state().ledgerRevision, event: inbound(row) };
    }
    if (status === "applied") {
      return { outcome: "invalid", reason: "applied_only_by_observation", currentRevision: this.state().ledgerRevision, event: inbound(row) };
    }
    const current = row.status as InboundStatus;
    if (current === "applied") {
      return { outcome: "invalid", reason: "already_applied", currentRevision: this.state().ledgerRevision, event: inbound(row) };
    }
    const allowed: Record<InboundStatus, InboundStatus[]> = {
      registered: ["ready", "reviewed", "unverified"],
      ready: ["reviewed", "unverified"],
      reviewed: ["unverified"],
      unverified: ["registered", "ready"],
      applied: [],
    };
    if (current !== status && !allowed[current].includes(status)) {
      return { outcome: "invalid", reason: "inbound_transition", currentRevision: this.state().ledgerRevision, event: inbound(row) };
    }
    if (current === status && (str(row.failure_reason) ?? null) === (failureReason ?? null)) {
      return { outcome: "duplicate", reason: null, currentRevision: this.state().ledgerRevision, event: inbound(row) };
    }
    this.db.prepare("UPDATE inbound_event SET status = ?, failure_reason = ?, revision = revision + 1, updated_at = ? WHERE id = ?")
      .run(status, failureReason ?? null, this.now(), id);
    this.touch();
    const updated = this.db.prepare("SELECT * FROM inbound_event WHERE id = ?").get(id) as Row;
    return { outcome: "applied", reason: null, currentRevision: this.state().ledgerRevision, event: inbound(updated) };
  }

  // B boundary: an observation applies in input order in one transaction.
  commitObservation(input: ObservationInput): CommandResult {
    nonEmpty(input.incidentId, "incidentId");
    if (!Array.isArray(input.inboundIds) || !input.inboundIds.length) {
      return this.result("invalid", "empty_batch");
    }
    const ids = [...new Set(input.inboundIds)];
    if (ids.length !== input.inboundIds.length) return this.result("invalid", "duplicate_batch_ids");
    const state = this.state();
    if (input.expectedLedgerRevision !== undefined && input.expectedLedgerRevision !== state.ledgerRevision) {
      return this.result("stale", "ledger_revision");
    }
    const marks = ids.map(() => "?").join(",");
    const targets = rowsOf<Row>(this.db.prepare(`SELECT * FROM inbound_event WHERE id IN (${marks})`).all(...ids));
    if (targets.length !== ids.length) return this.result("invalid", "unknown_inbound");
    const orderedRows = [...targets].sort((a, b) => Number(a.input_seq) - Number(b.input_seq));
    const seqs = orderedRows.map((row) => num(row.input_seq));
    const orderedIds = orderedRows.map((row) => String(row.id));
    const existingObservation = this.db.prepare("SELECT * FROM observation WHERE incident_id = ?").get(input.incidentId) as Row | undefined;
    if (existingObservation) {
      const same = String(existingObservation.inbound_ids) === JSON.stringify(orderedIds);
      return this.result(same ? "duplicate" : "invalid", same ? "incident_already_committed" : "incident_reused");
    }
    if (targets.some((row) => row.status === "applied")) return this.result("invalid", "partially_applied");
    if (targets.some((row) => row.status === "unverified")) return this.result("held", "unverified_input");
    const min = seqs[0]!;
    const max = seqs[seqs.length - 1]!;
    const firstUnresolved = this.db.prepare(
      "SELECT min(input_seq) AS seq FROM inbound_event WHERE status != 'applied'").get() as Row | undefined;
    if (Number(firstUnresolved?.seq) !== min) return this.result("stale", "earlier_unprocessed");
    const range = this.db.prepare(
      "SELECT input_seq FROM inbound_event WHERE input_seq BETWEEN ? AND ? ORDER BY input_seq").all(min, max) as Row[];
    if (range.length !== seqs.length) return this.result("invalid", "non_contiguous_batch");
    input.apply?.(this);
    const at = this.now();
    for (const id of ids) {
      this.db.prepare("UPDATE inbound_event SET status = 'applied', revision = revision + 1, updated_at = ? WHERE id = ?")
        .run(at, id);
    }
    this.touch();
    this.db.prepare(`INSERT INTO observation(incident_id, inbound_ids, min_seq, max_seq, applied_at, ledger_revision)
      VALUES (?, ?, ?, ?, ?, ?)`).run(input.incidentId, JSON.stringify(orderedIds), min, max, at, this.state().ledgerRevision);
    const remaining = this.db.prepare(
      "SELECT min(input_seq) AS seq FROM inbound_event WHERE status != 'applied'").get() as Row | undefined;
    const processed = remaining?.seq === null || remaining?.seq === undefined
      ? this.state().inputSeq : num(remaining.seq) - 1;
    this.db.prepare("UPDATE scope_state SET processed_seq = ? WHERE id = 1").run(processed);
    return this.result("applied");
  }

  invalidateDrafts(reason: string) {
    this.db.prepare(`UPDATE draft SET state = 'invalidated', reason = ?, revision = revision + 1,
      updated_at = ? WHERE state = 'open'`).run(reason, this.now());
  }

  createDraft(input: { id?: string; contentEventId: string; effectiveVersion: string; sessionEpoch?: string }): {
    outcome: CommandResult["outcome"]; reason: string | null; currentRevision: number; draft: DraftRecord | null;
  } {
    nonEmpty(input.contentEventId, "contentEventId");
    nonEmpty(input.effectiveVersion, "effectiveVersion");
    const state = this.state();
    const session = input.sessionEpoch ?? state.sessionEpoch;
    const id = input.id ?? digest("lulu-draft-v1", this.scopeRef, this.bindingEpoch, input.contentEventId, input.effectiveVersion);
    const existing = this.db.prepare("SELECT * FROM draft WHERE id = ?").get(id) as Row | undefined;
    if (existing) {
      return { outcome: "duplicate", reason: "draft_exists", currentRevision: state.ledgerRevision, draft: draftRecord(existing) };
    }
    const at = this.now();
    this.db.prepare(`INSERT INTO draft(id, session_epoch, content_event_id, effective_version, state, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'open', 1, ?, ?)`).run(id, session, input.contentEventId, input.effectiveVersion, at, at);
    this.touch();
    const created = this.db.prepare("SELECT * FROM draft WHERE id = ?").get(id) as Row;
    return { outcome: "applied", reason: null, currentRevision: this.state().ledgerRevision, draft: draftRecord(created) };
  }

  drafts(): DraftRecord[] {
    return rowsOf<Row>(this.db.prepare("SELECT * FROM draft ORDER BY created_at, id").all()).map(draftRecord);
  }

  beginSession(sessionEpoch: string): CommandResult {
    nonEmpty(sessionEpoch, "sessionEpoch");
    const state = this.state();
    if (state.sessionEpoch === sessionEpoch) return this.result("duplicate", "same_session_epoch");
    this.db.prepare("UPDATE scope_state SET session_epoch = ? WHERE id = 1").run(sessionEpoch);
    this.bumpControlRevision();
    this.invalidateDrafts("session_changed");
    this.db.prepare("INSERT OR IGNORE INTO session_generation(epoch, started_at, ledger_revision) VALUES (?, ?, ?)")
      .run(sessionEpoch, this.now(), state.ledgerRevision + 1);
    this.touch();
    return this.result("applied");
  }

  // ---- holds -----------------------------------------------------------------

  putHold(input: HoldInput): { outcome: CommandResult["outcome"]; reason: string | null; currentRevision: number; hold: HoldRecord | null } {
    nonEmpty(input.incidentId, "incidentId");
    nonEmpty(input.targetId, "targetId");
    nonEmpty(input.purpose, "purpose");
    nonEmpty(input.reason, "reason");
    const row = this.db.prepare(
      "SELECT * FROM hold WHERE incident_id = ? AND target_id = ? AND purpose = ?",
    ).get(input.incidentId, input.targetId, input.purpose) as Row | undefined;
    const at = this.now();
    if (row) {
      if (row.state !== "active") {
        return { outcome: "invalid", reason: "hold_closed", currentRevision: this.state().ledgerRevision, hold: hold(row) };
      }
      const nextQuestionVersion = input.questionVersion ?? num(row.question_version);
      const nextExpiresAt = input.expiresAt ?? maybeNum(row.expires_at);
      const changed = String(row.reason) !== input.reason
        || num(row.question_version) !== nextQuestionVersion
        || maybeNum(row.expires_at) !== nextExpiresAt;
      if (!changed) {
        return { outcome: "duplicate", reason: null, currentRevision: this.state().ledgerRevision, hold: hold(row) };
      }
      this.db.prepare(`UPDATE hold SET reason = ?, question_version = ?, expires_at = ?, updated_at = ? WHERE id = ?`)
        .run(input.reason, nextQuestionVersion, nextExpiresAt, at, String(row.id));
      this.touch();
      const updated = this.db.prepare("SELECT * FROM hold WHERE id = ?").get(String(row.id)) as Row;
      return { outcome: "applied", reason: null, currentRevision: this.state().ledgerRevision, hold: hold(updated) };
    }
    const id = digest("lulu-hold-v1", this.scopeRef, this.bindingEpoch, input.incidentId, input.targetId, input.purpose);
    this.db.prepare(`INSERT INTO hold(id, incident_id, target_id, purpose, state, reason,
      question_version, clarification_claimed, created_at, expires_at, updated_at)
      VALUES (?, ?, ?, ?, 'active', ?, ?, 0, ?, ?, ?)`).run(
      id, input.incidentId, input.targetId, input.purpose, input.reason,
      input.questionVersion ?? 1, at, input.expiresAt ?? null, at,
    );
    this.touch();
    const created = this.db.prepare("SELECT * FROM hold WHERE id = ?").get(id) as Row;
    return { outcome: "applied", reason: null, currentRevision: this.state().ledgerRevision, hold: hold(created) };
  }

  claimClarification(input: ClarifyInput): { outcome: CommandResult["outcome"]; reason: string | null; currentRevision: number; hold: HoldRecord | null } {
    const row = this.db.prepare(
      "SELECT * FROM hold WHERE incident_id = ? AND target_id = ? AND purpose = ?",
    ).get(input.incidentId, input.targetId, input.purpose) as Row | undefined;
    if (!row) return { outcome: "invalid", reason: "unknown_hold", currentRevision: this.state().ledgerRevision, hold: null };
    if (row.state !== "active") return { outcome: "invalid", reason: "hold_closed", currentRevision: this.state().ledgerRevision, hold: hold(row) };
    if (num(row.clarification_claimed) === 1) return { outcome: "denied", reason: "clarification_already_claimed", currentRevision: this.state().ledgerRevision, hold: hold(row) };
    if (num(row.question_version) !== input.questionVersion) return { outcome: "stale", reason: "question_version", currentRevision: this.state().ledgerRevision, hold: hold(row) };
    this.db.prepare("UPDATE hold SET clarification_claimed = 1, updated_at = ? WHERE id = ?").run(this.now(), String(row.id));
    this.touch();
    const updated = this.db.prepare("SELECT * FROM hold WHERE id = ?").get(String(row.id)) as Row;
    return { outcome: "applied", reason: null, currentRevision: this.state().ledgerRevision, hold: hold(updated) };
  }

  // ---- evidence: idempotent contributions ------------------------------------

  currentEvidenceByKey(rootType: string, rootId: string, purpose: string, subjectId: string, factId: string): EvidenceRecord | undefined {
    const row = this.db.prepare(`SELECT * FROM evidence_use WHERE root_type = ? AND root_id = ?
      AND purpose = ? AND subject_id = ? AND fact_id = ? AND state = 'current'`)
      .get(rootType, rootId, purpose, subjectId, factId) as Row | undefined;
    return row ? evidence(row) : undefined;
  }

  private revoked(key: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM replay_mark WHERE key = ?").get(key);
  }

  private historicalEvidenceRevoked(
    rootType: string, rootId: string, purpose: string, subjectId: string, factId: string,
  ): boolean {
    const rows = this.db.prepare(`SELECT id FROM evidence_use
      WHERE root_type = ? AND root_id = ? AND purpose = ? AND subject_id = ? AND fact_id = ?`).all(
      rootType, rootId, purpose, subjectId, factId,
    ) as Row[];
    return rows.some((row) => this.revoked(`evidence:${String(row.id)}`));
  }

  recordContribution(input: EvidenceInput): { outcome: CommandResult["outcome"]; reason: string | null; currentRevision: number; evidence: EvidenceRecord | null } {
    for (const [key, value] of [
      ["rootType", input.rootType], ["rootId", input.rootId], ["rootVersion", input.rootVersion],
      ["purpose", input.purpose], ["subjectId", input.subjectId], ["factId", input.factId],
    ] as const) nonEmpty(value, key);
    if (!Number.isSafeInteger(input.occurredAt) || input.occurredAt < 0) {
      throw new StorageError("invalid", "occurredAt must be a safe timestamp");
    }
    const at = this.now();
    if (this.revoked(`evidence_root:${input.rootId}`)) {
      return { outcome: "invalid", reason: "root_revoked", currentRevision: this.state().ledgerRevision, evidence: null };
    }
    if (this.historicalEvidenceRevoked(input.rootType, input.rootId, input.purpose, input.subjectId, input.factId)) {
      return { outcome: "invalid", reason: "evidence_revoked", currentRevision: this.state().ledgerRevision, evidence: null };
    }
    if (input.expiresAt !== undefined && input.expiresAt <= at) {
      return { outcome: "invalid", reason: "already_expired", currentRevision: this.state().ledgerRevision, evidence: null };
    }
    const factFingerprint = digest("lulu-fact-v1", JSON.stringify([
      input.rootVersion, input.signal ?? null, input.quoteSpan ?? null, input.excerpt ?? null, input.expiresAt ?? null,
    ]));
    const current = this.currentEvidenceByKey(input.rootType, input.rootId, input.purpose, input.subjectId, input.factId);
    let nextRevision: number;
    let superseded: EvidenceRecord | undefined;
    if (current) {
      if (current.factFingerprint === factFingerprint) {
        return { outcome: "duplicate", reason: null, currentRevision: this.state().ledgerRevision, evidence: current };
      }
      if (input.expectedRevision === undefined || input.expectedRevision !== current.revision) {
        return { outcome: "stale", reason: "evidence_revision", currentRevision: this.state().ledgerRevision, evidence: current };
      }
      this.db.prepare("UPDATE evidence_use SET state = 'superseded' WHERE id = ?").run(current.id);
      superseded = current;
      nextRevision = current.revision + 1;
    } else {
      const maxRow = this.db.prepare(`SELECT max(revision) AS n FROM evidence_use
        WHERE root_type = ? AND root_id = ? AND purpose = ? AND subject_id = ? AND fact_id = ?`)
        .get(input.rootType, input.rootId, input.purpose, input.subjectId, input.factId) as Row | undefined;
      const maxRevision = Number(maxRow?.n ?? 0);
      if (input.expectedRevision !== undefined && input.expectedRevision !== maxRevision) {
        return { outcome: "stale", reason: "evidence_revision", currentRevision: this.state().ledgerRevision, evidence: null };
      }
      nextRevision = maxRevision + 1;
    }
    const id = digest("lulu-evidence-v1", this.scopeRef, this.bindingEpoch, input.rootType, input.rootId,
      input.purpose, input.subjectId, input.factId, nextRevision);
    this.db.prepare(`INSERT INTO evidence_use
      (id, root_type, root_id, root_version, purpose, subject_id, fact_id, revision, fact_fingerprint,
       signal, quote_span, excerpt, occurred_at, expires_at, session_epoch, state, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'current',?)`).run(
      id, input.rootType, input.rootId, input.rootVersion, input.purpose, input.subjectId, input.factId,
      nextRevision, factFingerprint, input.signal ?? null, input.quoteSpan ?? null, input.excerpt ?? null,
      input.occurredAt, input.expiresAt ?? null, this.state().sessionEpoch, at,
    );
    this.touch();
    if (superseded) {
      const dependent = this.invalidateDependents(
        [{ kind: "evidence", id: superseded.id, revision: superseded.revision }], null, at,
      );
      for (const object of dependent) {
        if (this.supportGroups(object.type, object.id, object.revision).some((id) => this.groupComplete(id))) {
          this.enqueueTask("recompute", "derived", object.id, object.revision, `evidence_superseded:${superseded.id}`);
        }
      }
    }
    const created = this.db.prepare("SELECT * FROM evidence_use WHERE id = ?").get(id) as Row;
    return { outcome: "applied", reason: null, currentRevision: this.state().ledgerRevision, evidence: evidence(created) };
  }

  // ---- derived objects, support groups and dependency checks ------------------

  private memberComplete(member: DerivedMemberInput): boolean {
    if (member.kind === "evidence") {
      const row = this.db.prepare("SELECT state, revision, expires_at FROM evidence_use WHERE id = ?")
        .get(member.id) as Row | undefined;
      if (!row || row.state !== "current" || num(row.revision) !== member.revision) return false;
      const expires = maybeNum(row.expires_at);
      return expires === null || expires > this.now();
    }
    const row = this.db.prepare("SELECT state, revision FROM derived_object WHERE id = ? AND revision = ?")
      .get(member.id, member.revision) as Row | undefined;
    return !!row && row.state === "current";
  }

  private groupMembers(groupId: string): DerivedMemberInput[] {
    return rowsOf<Row>(this.db.prepare(
      "SELECT member_type, member_id, member_revision FROM support_member WHERE group_id = ?").all(groupId),
    ).map((row) => ({
      kind: row.member_type as DerivedMemberInput["kind"], id: String(row.member_id), revision: num(row.member_revision),
    }));
  }

  private groupComplete(groupId: string): boolean {
    const members = this.groupMembers(groupId);
    return members.length > 0 && members.every((member) => this.memberComplete(member));
  }

  private supportGroups(ownerType: string, ownerId: string, ownerRevision: number): string[] {
    return rowsOf<Row>(this.db.prepare(
      "SELECT id FROM support_group WHERE owner_type = ? AND owner_id = ? AND owner_revision = ? ORDER BY group_index",
    ).all(ownerType, ownerId, ownerRevision)).map((row) => String(row.id));
  }

  // Invalidate current derived owners reachable through support members. The
  // caller decides whether this is a revocation (numeric seq) or a superseded
  // input revision (null seq); independent groups remain stored for recompute.
  private invalidateDependents(
    initial: readonly DerivedMemberInput[], seq: number | null, at: number,
  ): DerivedRecord[] {
    const invalidated: DerivedRecord[] = [];
    const queue = initial.map((member) => ({ ...member }));
    while (queue.length) {
      const member = queue.shift()!;
      const groups = this.db.prepare(`SELECT g.* FROM support_member AS m JOIN support_group AS g ON g.id = m.group_id
        WHERE m.member_type = ? AND m.member_id = ? AND m.member_revision = ?`)
        .all(member.kind, member.id, member.revision) as Row[];
      for (const group of groups) {
        const row = this.db.prepare(`SELECT * FROM derived_object WHERE type = ? AND id = ? AND revision = ? AND state = 'current'`)
          .get(String(group.owner_type), String(group.owner_id), num(group.owner_revision)) as Row | undefined;
        if (!row) continue;
        this.db.prepare(`UPDATE derived_object SET state = 'invalid', invalidated_by_seq = ?, invalidated_at = ?
          WHERE type = ? AND id = ? AND revision = ?`).run(seq, at, String(row.type), String(row.id), num(row.revision));
        invalidated.push(derived({ ...row, state: "invalid", invalidated_by_seq: seq, invalidated_at: at }));
        queue.push({ kind: "derived", id: String(row.id), revision: num(row.revision) });
      }
    }
    return invalidated;
  }

  // The dependency graph is directed owner -> member. A new owner edge to a
  // member is a cycle when the owner is reachable from that member's exact
  // revision, following only active dependency rows from current revisions.
  private cycle(ownerId: string, memberId: string, memberRevision: number): boolean {
    if (ownerId === memberId) return true;
    const seen = new Set<string>();
    const queue: { id: string; revision: number }[] = [{ id: memberId, revision: memberRevision }];
    while (queue.length) {
      const node = queue.shift()!;
      const key = `${node.id}\u0000${node.revision}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const current = this.db.prepare("SELECT 1 AS ok FROM derived_object WHERE id = ? AND revision = ? AND state = 'current'")
        .get(node.id, node.revision) as Row | undefined;
      if (!current) continue;
      const next = this.db.prepare(`SELECT member_id, member_revision FROM derived_dependency
        WHERE owner_id = ? AND owner_revision = ?`).all(node.id, node.revision) as Row[];
      for (const row of next) {
        const nextId = String(row.member_id);
        if (nextId === ownerId) return true;
        queue.push({ id: nextId, revision: num(row.member_revision) });
      }
    }
    return false;
  }

  currentDerived(id: string): DerivedRecord | undefined {
    const row = this.db.prepare("SELECT * FROM derived_object WHERE id = ? AND state = 'current'").get(id) as Row | undefined;
    return row ? derived(row) : undefined;
  }

  derivedRevision(id: string, revision: number): DerivedRecord | undefined {
    const row = this.db.prepare("SELECT * FROM derived_object WHERE id = ? AND revision = ?").get(id, revision) as Row | undefined;
    return row ? derived(row) : undefined;
  }

  addDerived(input: DerivedInput): { outcome: CommandResult["outcome"]; reason: string | null; currentRevision: number; object: DerivedRecord | null } {
    nonEmpty(input.type, "type");
    nonEmpty(input.id, "id");
    if (!Array.isArray(input.groups) || !input.groups.length || input.groups.some((g) => !Array.isArray(g) || !g.length)) {
      return { outcome: "invalid", reason: "support_groups_required", currentRevision: this.state().ledgerRevision, object: null };
    }
    if (this.revoked(`derived:${input.id}`)) {
      return { outcome: "invalid", reason: "derived_revoked", currentRevision: this.state().ledgerRevision, object: null };
    }
    const current = this.currentDerived(input.id);
    if (current && current.type !== input.type) {
      return { outcome: "invalid", reason: "derived_id_type_conflict", currentRevision: this.state().ledgerRevision, object: current };
    }
    const prior = this.db.prepare("SELECT max(revision) AS n FROM derived_object WHERE type = ? AND id = ?")
      .get(input.type, input.id) as Row | undefined;
    const maxRevision = Number(prior?.n ?? 0);
    let nextRevision: number;
    if (current) {
      if (input.expectedRevision === undefined || input.expectedRevision !== current.revision) {
        return { outcome: "stale", reason: "derived_revision", currentRevision: this.state().ledgerRevision, object: current };
      }
      nextRevision = current.revision + 1;
    } else {
      if (maxRevision > 0) {
        if (input.expectedRevision !== undefined && input.expectedRevision !== maxRevision) {
          return { outcome: "stale", reason: "derived_revision", currentRevision: this.state().ledgerRevision, object: null };
        }
      } else if (input.expectedRevision !== undefined && input.expectedRevision !== 0) {
        return { outcome: "stale", reason: "derived_revision", currentRevision: this.state().ledgerRevision, object: null };
      }
      nextRevision = maxRevision + 1;
    }
    const groups = input.groups.map((group) => [...group]);
    for (const group of groups) {
      for (const member of group) {
        if (!this.memberComplete(member)) {
          return { outcome: "held", reason: "support_group_incomplete", currentRevision: this.state().ledgerRevision, object: null };
        }
        if (member.kind === "derived" && this.cycle(input.id, member.id, member.revision)) {
          return { outcome: "invalid", reason: "dependency_cycle", currentRevision: this.state().ledgerRevision, object: null };
        }
      }
    }
    if (current) this.db.prepare("UPDATE derived_object SET state = 'superseded' WHERE type = ? AND id = ? AND revision = ?")
      .run(input.type, input.id, current.revision);
    const at = this.now();
    this.db.prepare(`INSERT INTO derived_object(type, id, revision, state, fingerprint, payload, session_epoch, created_at)
      VALUES (?, ?, ?, 'current', ?, ?, ?, ?)`).run(
      input.type, input.id, nextRevision, input.fingerprint ?? null,
      input.payload === undefined ? null : JSON.stringify(input.payload), this.state().sessionEpoch, at,
    );
    const dependencyEdges = new Set<string>();
    groups.forEach((group, index) => {
      const groupId = digest("lulu-group-v1", this.scopeRef, this.bindingEpoch, input.type, input.id, nextRevision, index);
      this.db.prepare("INSERT INTO support_group(id, owner_type, owner_id, owner_revision, group_index, created_at) VALUES (?,?,?,?,?,?)")
        .run(groupId, input.type, input.id, nextRevision, index, at);
      for (const member of group) {
        this.db.prepare("INSERT INTO support_member(group_id, member_type, member_id, member_revision) VALUES (?,?,?,?)")
          .run(groupId, member.kind, member.id, member.revision);
        if (member.kind === "derived") {
          const edge = `${member.id}\u0000${member.revision}`;
          if (!dependencyEdges.has(edge)) {
            dependencyEdges.add(edge);
            this.db.prepare(`INSERT INTO derived_dependency(owner_type, owner_id, owner_revision, member_type, member_id, member_revision)
              VALUES (?, ?, ?, 'derived', ?, ?)`).run(input.type, input.id, nextRevision, member.id, member.revision);
          }
        }
      }
    });
    this.touch();
    const created = this.db.prepare("SELECT * FROM derived_object WHERE type = ? AND id = ? AND revision = ?")
      .get(input.type, input.id, nextRevision) as Row;
    return { outcome: "applied", reason: null, currentRevision: this.state().ledgerRevision, object: derived(created) };
  }

  // ---- D boundary: revocation, immediate invalidation, deferred work ---------

  revoke(input: RevokeInput): RevokeResult {
    nonEmpty(input.targetId, "targetId");
    nonEmpty(input.reason, "reason");
    if (!["evidence_root", "evidence", "derived", "scope"].includes(input.targetType)) {
      throw new StorageError("invalid", "Unknown revocation target");
    }
    const state = this.state();
    const seq = state.revocationSeq + 1;
    const at = this.now();
    this.db.prepare("UPDATE scope_state SET revocation_seq = ? WHERE id = 1").run(seq);
    this.db.prepare(`INSERT INTO revocation(seq, target_type, target_id, reason, from_version, to_version, created_at, ledger_revision)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(seq, input.targetType, input.targetId, input.reason,
      input.fromVersion ?? null, input.toVersion ?? null, at, state.ledgerRevision + 1);
    this.db.prepare("INSERT OR IGNORE INTO replay_mark(key, first_at, seq, reason) VALUES (?, ?, ?, ?)")
      .run(`${input.targetType}:${input.targetId}`, at, seq, input.reason);
    this.invalidateDrafts(`revocation:${seq}`);
    const invalidatedEvidence: EvidenceRecord[] = [];
    const invalidatedDerived: DerivedRecord[] = [];
    const queue: DerivedMemberInput[] = [];
    const selectivelyInvalidate = (row: Row) => {
      if (row.state !== "current") return;
      this.db.prepare("UPDATE evidence_use SET state = 'invalid', invalidated_by_seq = ?, invalidated_at = ? WHERE id = ?")
        .run(seq, at, String(row.id));
      const updated = this.db.prepare("SELECT * FROM evidence_use WHERE id = ?").get(String(row.id)) as Row;
      invalidatedEvidence.push(evidence(updated));
      queue.push({ kind: "evidence", id: String(row.id), revision: num(row.revision) });
    };
    if (input.targetType === "scope") {
      for (const row of this.db.prepare("SELECT * FROM evidence_use WHERE state = 'current'").all() as Row[]) selectivelyInvalidate(row);
      for (const row of this.db.prepare("SELECT * FROM derived_object WHERE state = 'current'").all() as Row[]) {
        this.db.prepare("UPDATE derived_object SET state = 'invalid', invalidated_by_seq = ?, invalidated_at = ? WHERE type = ? AND id = ? AND revision = ?")
          .run(seq, at, String(row.type), String(row.id), num(row.revision));
        invalidatedDerived.push(derived({ ...row, state: "invalid", invalidated_by_seq: seq, invalidated_at: at }));
        queue.push({ kind: "derived", id: String(row.id), revision: num(row.revision) });
      }
    } else if (input.targetType === "evidence_root") {
      for (const row of this.db.prepare("SELECT * FROM evidence_use WHERE root_id = ? AND state = 'current'").all(input.targetId) as Row[]) {
        const version = row.root_version;
        if (input.fromVersion !== undefined || input.toVersion !== undefined) {
          // Opaque versions cannot be ordered here; a bounded revocation must
          // name the exact version(s), otherwise it is treated as unbounded.
          if (version !== input.fromVersion && version !== input.toVersion) continue;
        }
        selectivelyInvalidate(row);
      }
    } else if (input.targetType === "evidence") {
      const row = this.db.prepare("SELECT * FROM evidence_use WHERE id = ?").get(input.targetId) as Row | undefined;
      if (row) selectivelyInvalidate(row);
    } else {
      const row = this.db.prepare("SELECT * FROM derived_object WHERE id = ? AND state = 'current'").get(input.targetId) as Row | undefined;
      if (row) {
        this.db.prepare("UPDATE derived_object SET state = 'invalid', invalidated_by_seq = ?, invalidated_at = ? WHERE type = ? AND id = ? AND revision = ?")
          .run(seq, at, String(row.type), String(row.id), num(row.revision));
        invalidatedDerived.push(derived({ ...row, state: "invalid", invalidated_by_seq: seq, invalidated_at: at }));
        queue.push({ kind: "derived", id: String(row.id), revision: num(row.revision) });
      }
    }
    // Propagate invalidation through support groups. Every affected derived
    // object is invalidated before any recompute decision is made.
    while (queue.length) {
      const member = queue.shift()!;
      const groups = this.db.prepare(`SELECT g.* FROM support_member AS m JOIN support_group AS g ON g.id = m.group_id
        WHERE m.member_type = ? AND m.member_id = ? AND m.member_revision = ?`)
        .all(member.kind, member.id, member.revision) as Row[];
      for (const group of groups) {
        const row = this.db.prepare(`SELECT * FROM derived_object WHERE type = ? AND id = ? AND revision = ? AND state = 'current'`)
          .get(String(group.owner_type), String(group.owner_id), num(group.owner_revision)) as Row | undefined;
        if (!row) continue;
        this.db.prepare("UPDATE derived_object SET state = 'invalid', invalidated_by_seq = ?, invalidated_at = ? WHERE type = ? AND id = ? AND revision = ?")
          .run(seq, at, String(row.type), String(row.id), num(row.revision));
        invalidatedDerived.push(derived({ ...row, state: "invalid", invalidated_by_seq: seq, invalidated_at: at }));
        queue.push({ kind: "derived", id: String(row.id), revision: num(row.revision) });
      }
    }
    let tasksCreated = 0;
    const explicitDerived = input.targetType === "derived" ? input.targetId : null;
    for (const object of invalidatedDerived) {
      if (explicitDerived !== null && object.id === explicitDerived) continue;
      const complete = this.supportGroups(object.type, object.id, object.revision).some((id) => this.groupComplete(id));
      if (complete) tasksCreated += this.enqueueTask("recompute", "derived", object.id, object.revision, `revocation:${seq}`);
    }
    tasksCreated += this.enqueueTask("cleanup", input.targetType, input.targetId, 0, `revocation:${seq}`);
    this.touch();
    return {
      outcome: "applied", reason: null, currentRevision: this.state().ledgerRevision,
      revocationSeq: seq, invalidatedEvidence: invalidatedEvidence.length,
      invalidatedDerived: invalidatedDerived.length, tasksCreated,
    };
  }

  enqueueTask(kind: TaskRecord["kind"], targetType: string, targetId: string, targetRevision: number, reason: string): number {
    const at = this.now();
    const id = randomUUID();
    const result = this.db.prepare(`INSERT OR IGNORE INTO pending_task
      (id, kind, target_type, target_id, target_revision, reason, state, created_at, updated_at, attempts)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, 0)`).run(id, kind, targetType, targetId, targetRevision, reason, at, at);
    return Number(result.changes);
  }

  // ---- pending task consumption (W01) ----------------------------------------
  // `pending_task` has no claim_epoch, lease or claimed_by column, so the task
  // row itself is the lock and `attempts` is the implicit claim epoch:
  //   pending --claim--> running (attempts + 1, updated_at = now)
  //   running --settle(attempt)--> done | blocked
  //   running --release(attempt)--> pending (same attempts, retry later)
  //   blocked --requeueTask--> pending (explicit retry, never automatic)
  //   running --recoverRunningTasks--> pending (explicit crash recovery)
  // Claim/settle/release each run inside one short single-writer transaction.
  // No external side effect happens here, and W01 never automatically retries
  // a blocked or stale running task; the consumer chooses and records that.

  task(id: string): TaskRecord | undefined {
    const row = this.db.prepare("SELECT * FROM pending_task WHERE id = ?").get(id) as Row | undefined;
    return row ? task(row) : undefined;
  }

  /** List tasks with optional filters, in stable (created_at, id) order. */
  tasks(filter: TaskFilter = {}): TaskRecord[] {
    const { clause, args } = taskWhere(filter);
    return rowsOf<Row>(this.db.prepare(`SELECT * FROM pending_task${clause} ORDER BY created_at, id`).all(...args)).map(task);
  }

  /**
   * Claim at most one pending task matching the selector. The first matching
   * row in (created_at, id) order is moved to `running`, `attempts` is
   * incremented (the returned `attempts` is the claim epoch for settle/release)
   * and `updated_at` becomes `now` (store clock by default). A second claim
   * cannot see the row: it is already `running`.
   */
  claimPendingTask(input: TaskClaimInput = {}): TaskClaimResult {
    const at = taskAt(input.now, this.now());
    const current = this.state().ledgerRevision;
    const { clause, args } = taskWhere({ ...input, state: "pending" });
    const row = this.db.prepare(`SELECT * FROM pending_task${clause} ORDER BY created_at, id LIMIT 1`).get(...args) as Row | undefined;
    if (!row) {
      const existing = input.id !== undefined
        ? this.db.prepare("SELECT * FROM pending_task WHERE id = ?").get(input.id) as Row | undefined
        : undefined;
      const reason = !existing ? "no_pending_task" : String(existing.state) !== "pending" ? "task_not_pending" : "filter_mismatch";
      return { outcome: "denied", reason, currentRevision: current, task: existing ? task(existing) : null };
    }
    const id = String(row.id);
    const updated = this.db.prepare(`UPDATE pending_task SET state = 'running', attempts = attempts + 1, updated_at = ?
      WHERE id = ? AND state = 'pending'`).run(at, id);
    if (Number(updated.changes) !== 1) {
      return { outcome: "denied", reason: "task_not_pending", currentRevision: current, task: this.task(id) ?? null };
    }
    this.touch();
    return { outcome: "applied", reason: null, currentRevision: this.state().ledgerRevision, task: this.task(id) ?? null };
  }

  /**
   * Finish the claimed attempt as `done` or `blocked` with an optional note.
   * Requires the claim epoch (`attempts`) returned by claimPendingTask:
   *  - applied: this exact running attempt was settled;
   *  - duplicate: the same attempt/state was already settled (no new write);
   *  - stale: the attempt was released and reclaimed, or the task is pending;
   *  - denied: another terminal state was already recorded for that attempt;
   *  - invalid: the id is unknown (or the input is malformed).
   */
  settleTask(input: TaskSettleInput): TaskResult {
    nonEmpty(input.id, "id");
    if (input.state !== "done" && input.state !== "blocked") throw new StorageError("invalid", "Unknown task settlement state");
    if (!Number.isSafeInteger(input.attempt) || input.attempt <= 0) throw new StorageError("invalid", "attempt must be a positive integer");
    const at = taskAt(input.now, this.now());
    const row = this.db.prepare("SELECT * FROM pending_task WHERE id = ?").get(input.id) as Row | undefined;
    if (!row) return { outcome: "invalid", reason: "unknown_task", currentRevision: this.state().ledgerRevision, task: null };
    const currentTask = task(row);
    const current = this.state().ledgerRevision;
    if (currentTask.attempts !== input.attempt) {
      return {
        outcome: "stale", reason: currentTask.state === "running" ? "claim_epoch" : "attempt_superseded",
        currentRevision: current, task: currentTask,
      };
    }
    if (currentTask.state === "running") {
      this.db.prepare("UPDATE pending_task SET state = ?, note = ?, updated_at = ? WHERE id = ? AND state = 'running' AND attempts = ?")
        .run(input.state, input.note ?? null, at, input.id, input.attempt);
      this.touch();
      return { outcome: "applied", reason: null, currentRevision: this.state().ledgerRevision, task: this.task(input.id) ?? null };
    }
    if (currentTask.state === "pending") {
      return { outcome: "stale", reason: "task_released", currentRevision: current, task: currentTask };
    }
    if (currentTask.state === input.state) {
      return { outcome: "duplicate", reason: "already_settled", currentRevision: current, task: currentTask };
    }
    return { outcome: "denied", reason: "already_settled", currentRevision: current, task: currentTask };
  }

  /**
   * Release a still-running attempt back to `pending` for a later retry,
   * keeping `attempts` unchanged. The same attempt guard as settle applies:
   * a stale worker (claim epoch advanced), a released task (`duplicate`) or a
   * settled task (`denied`) cannot undo another worker's progress.
   */
  releaseTask(input: TaskReleaseInput): TaskResult {
    nonEmpty(input.id, "id");
    if (!Number.isSafeInteger(input.attempt) || input.attempt <= 0) throw new StorageError("invalid", "attempt must be a positive integer");
    const at = taskAt(input.now, this.now());
    const row = this.db.prepare("SELECT * FROM pending_task WHERE id = ?").get(input.id) as Row | undefined;
    if (!row) return { outcome: "invalid", reason: "unknown_task", currentRevision: this.state().ledgerRevision, task: null };
    const currentTask = task(row);
    const current = this.state().ledgerRevision;
    if (currentTask.attempts !== input.attempt) {
      return {
        outcome: "stale", reason: currentTask.state === "running" ? "claim_epoch" : "attempt_superseded",
        currentRevision: current, task: currentTask,
      };
    }
    if (currentTask.state === "pending") {
      return { outcome: "duplicate", reason: "already_released", currentRevision: current, task: currentTask };
    }
    if (currentTask.state !== "running") {
      return { outcome: "denied", reason: "task_settled", currentRevision: current, task: currentTask };
    }
    if (input.note !== undefined) {
      this.db.prepare("UPDATE pending_task SET state = 'pending', note = ?, updated_at = ? WHERE id = ? AND state = 'running' AND attempts = ?")
        .run(input.note, at, input.id, input.attempt);
    } else {
      this.db.prepare("UPDATE pending_task SET state = 'pending', updated_at = ? WHERE id = ? AND state = 'running' AND attempts = ?")
        .run(at, input.id, input.attempt);
    }
    this.touch();
    return { outcome: "applied", reason: null, currentRevision: this.state().ledgerRevision, task: this.task(input.id) ?? null };
  }

  /**
   * Explicit retry of a blocked task: blocked -> pending. Never called
   * automatically by a driver run; an operator or the owning consumer decides
   * (for example after fixing the cause recorded in `note`). Refused with
   * `duplicate_open_task` while another pending/running task with the same
   * natural key exists, because the open-task unique index must hold.
   */
  requeueTask(input: TaskRequeueInput): TaskResult {
    nonEmpty(input.id, "id");
    const at = taskAt(input.now, this.now());
    const row = this.db.prepare("SELECT * FROM pending_task WHERE id = ?").get(input.id) as Row | undefined;
    if (!row) return { outcome: "invalid", reason: "unknown_task", currentRevision: this.state().ledgerRevision, task: null };
    const currentTask = task(row);
    const current = this.state().ledgerRevision;
    if (currentTask.state === "pending") {
      return { outcome: "duplicate", reason: "already_pending", currentRevision: current, task: currentTask };
    }
    if (currentTask.state !== "blocked") {
      return { outcome: "denied", reason: "task_not_blocked", currentRevision: current, task: currentTask };
    }
    const conflict = this.db.prepare(`SELECT id FROM pending_task WHERE id != ? AND kind = ? AND target_type = ?
      AND target_id = ? AND target_revision = ? AND state IN ('pending','running') LIMIT 1`)
      .get(input.id, currentTask.kind, currentTask.targetType, currentTask.targetId, currentTask.targetRevision) as Row | undefined;
    if (conflict) {
      return { outcome: "denied", reason: "duplicate_open_task", currentRevision: current, task: currentTask };
    }
    const note = input.note !== undefined ? input.note : currentTask.note;
    this.db.prepare("UPDATE pending_task SET state = 'pending', note = ?, updated_at = ? WHERE id = ? AND state = 'blocked'")
      .run(note, at, input.id);
    this.touch();
    return { outcome: "applied", reason: null, currentRevision: this.state().ledgerRevision, task: this.task(input.id) ?? null };
  }

  /**
   * Explicit crash/restart recovery for idempotent work: every matching
   * `running` task is moved back to `pending` (attempts unchanged) so a later
   * claim can re-run it. A worker holding the old attempt then gets `stale` on
   * settle/release. W01 does not know which consumers are safe to re-run, so
   * this is never automatic; cleanup/external-effect tasks must be reconciled
   * by their owner first (or left running).
   */
  recoverRunningTasks(input: TaskRecoverInput = {}): TaskRecoverResult {
    const at = taskAt(input.now, this.now());
    const { clause, args } = taskWhere({
      kind: input.kind, targetType: input.targetType, targetId: input.targetId,
      targetRevision: input.targetRevision, state: "running",
    });
    const rows = rowsOf<Row>(this.db.prepare(`SELECT * FROM pending_task${clause} ORDER BY created_at, id`).all(...args));
    const recovered: TaskRecord[] = [];
    for (const row of rows) {
      const id = String(row.id);
      if (input.note !== undefined) {
        this.db.prepare("UPDATE pending_task SET state = 'pending', note = ?, updated_at = ? WHERE id = ? AND state = 'running'")
          .run(input.note, at, id);
      } else {
        this.db.prepare("UPDATE pending_task SET state = 'pending', updated_at = ? WHERE id = ? AND state = 'running'").run(at, id);
      }
      const updated = this.task(id);
      if (updated) recovered.push(updated);
    }
    if (recovered.length > 0) this.touch();
    return {
      outcome: recovered.length > 0 ? "applied" : "denied",
      reason: recovered.length > 0 ? null : "no_running_tasks",
      currentRevision: this.state().ledgerRevision, tasks: recovered, count: recovered.length,
    };
  }

  // ---- C boundary: job claim/settle ------------------------------------------

  job(jobId: string, stepId: string, meter = "work"): JobRecord | undefined {
    const row = this.db.prepare("SELECT * FROM job WHERE job_id = ? AND step_id = ? AND meter = ?").get(jobId, stepId, meter) as Row | undefined;
    return row ? job(row) : undefined;
  }

  claimJob(input: JobClaimInput): JobClaimResult {
    nonEmpty(input.jobId, "jobId");
    nonEmpty(input.stepId, "stepId");
    nonEmpty(input.kind, "kind");
    if (!Number.isSafeInteger(input.leaseMs) || input.leaseMs <= 0) throw new StorageError("invalid", "leaseMs must be positive");
    const meter = input.meter?.trim() || "work";
    const at = this.now();
    const row = this.job(input.jobId, input.stepId, meter);
    if (row) {
      if (row.state === "reserved") {
        if (row.leaseUntil > at) {
          return { outcome: "denied", reason: "job_claimed", currentRevision: this.state().ledgerRevision, job: row, reclaimed: false };
        }
        this.db.prepare(`UPDATE job SET claim_epoch = claim_epoch + 1, lease_until = ?, input_versions = ?, updated_at = ?
          WHERE job_id = ? AND step_id = ? AND meter = ?`).run(at + input.leaseMs, JSON.stringify(input.inputVersions), at, input.jobId, input.stepId, meter);
        this.touch();
        return { outcome: "applied", reason: "lease_expired_reclaimed", currentRevision: this.state().ledgerRevision,
          job: this.job(input.jobId, input.stepId, meter) ?? null, reclaimed: true };
      }
      if (row.state === "started") {
        if (row.leaseUntil > at) {
          return { outcome: "denied", reason: "job_claimed", currentRevision: this.state().ledgerRevision, job: row, reclaimed: false };
        }
        this.db.prepare(`UPDATE job SET state = 'unknown', outcome = 'lease_expired', next_condition = 'reconcile_started_job',
          updated_at = ? WHERE job_id = ? AND step_id = ? AND meter = ?`).run(at, input.jobId, input.stepId, meter);
        this.touch();
        return { outcome: "held", reason: "started_job_lease_expired", currentRevision: this.state().ledgerRevision,
          job: this.job(input.jobId, input.stepId, meter) ?? null, reclaimed: false };
      }
      return { outcome: row.state === "unknown" ? "denied" : "duplicate",
        reason: row.state === "unknown" ? "reconcile_unknown" : "job_already_finished",
        currentRevision: this.state().ledgerRevision, job: row, reclaimed: false };
    }
    this.db.prepare(`INSERT INTO job(job_id, step_id, meter, kind, state, claim_epoch, lease_until, input_versions,
      budget_day, created_at, updated_at) VALUES (?,?,?,?, 'reserved', 1, ?, ?, ?, ?, ?)`).run(
      input.jobId, input.stepId, meter, input.kind, at + input.leaseMs, JSON.stringify(input.inputVersions),
      input.budgetDay ?? null, at, at,
    );
    this.touch();
    return { outcome: "applied", reason: null, currentRevision: this.state().ledgerRevision,
      job: this.job(input.jobId, input.stepId, meter) ?? null, reclaimed: false };
  }

  startJob(input: JobRef): CommandResult {
    const meter = input.meter?.trim() || "work";
    const row = this.job(input.jobId, input.stepId, meter);
    if (!row) return this.result("invalid", "unknown_job");
    if (row.claimEpoch !== input.claimEpoch) return this.result("stale", "claim_epoch");
    if (row.state === "started") return this.result("duplicate", "already_started");
    if (row.state !== "reserved") return this.result("invalid", "job_not_reserved");
    const at = this.now();
    if (row.leaseUntil <= at) return this.result("stale", "lease_expired");
    this.db.prepare("UPDATE job SET state = 'started', started_at = ?, updated_at = ? WHERE job_id = ? AND step_id = ? AND meter = ?")
      .run(at, at, input.jobId, input.stepId, meter);
    this.touch();
    return this.result("applied");
  }

  settleJob(input: JobSettleInput): CommandResult {
    const meter = input.meter?.trim() || "work";
    const row = this.job(input.jobId, input.stepId, meter);
    if (!row) return this.result("invalid", "unknown_job");
    if (row.claimEpoch !== input.claimEpoch) return this.result("stale", "claim_epoch");
    const at = this.now();
    if (row.state === "reserved" && input.outcome === "released") {
      this.db.prepare("UPDATE job SET state = 'released', outcome = 'released', updated_at = ? WHERE job_id = ? AND step_id = ? AND meter = ?")
        .run(at, input.jobId, input.stepId, meter);
      this.touch();
      return this.result("applied");
    }
    if (row.state !== "started") return this.result("invalid", "job_not_started");
    const state = input.outcome === "unknown" ? "unknown" : "settled";
    this.db.prepare(`UPDATE job SET state = ?, outcome = ?, next_condition = ?, settled_at = ?, updated_at = ?
      WHERE job_id = ? AND step_id = ? AND meter = ?`).run(state, input.outcome, input.nextCondition ?? null, at, at, input.jobId, input.stepId, meter);
    this.touch();
    return this.result("applied");
  }

  // ---- E boundary: unique attempt before the host call -----------------------

  claimAttempt(input: AttemptClaimInput, recheck?: (tx: LayerTx) => RecheckResult): AttemptResult {
    nonEmpty(input.attemptId, "attemptId");
    nonEmpty(input.contentEventId, "contentEventId");
    nonEmpty(input.effectiveVersion, "effectiveVersion");
    nonEmpty(input.substanceKey, "substanceKey");
    nonEmpty(input.dayId, "dayId");
    const state = this.state();
    const unresolved = this.db.prepare(
      "SELECT count(*) AS n FROM inbound_event WHERE status IN ('registered','ready','reviewed','unverified')").get() as Row;
    if (Number(unresolved.n) > 0) {
      return { outcome: "held", reason: "pending_input", currentRevision: state.ledgerRevision, attempt: null };
    }
    if (this.revoked(`content:${input.contentEventId}:${input.effectiveVersion}`) || this.revoked(`substance:${input.substanceKey}`)) {
      return { outcome: "denied", reason: "replay_blocked", currentRevision: state.ledgerRevision, attempt: null };
    }
    const idempotencyKey = input.idempotencyKey ?? digest("lulu-attempt-v1", this.scopeRef, this.bindingEpoch,
      input.contentEventId, input.effectiveVersion);
    const existing = this.db.prepare(`SELECT * FROM opening_attempt WHERE attempt_id = ? OR
      (content_event_id = ? AND effective_version = ?) OR substance_key = ? OR idempotency_key = ?`)
      .get(input.attemptId, input.contentEventId, input.effectiveVersion, input.substanceKey, idempotencyKey) as Row | undefined;
    if (existing) {
      return { outcome: "duplicate", reason: "attempt_exists", currentRevision: state.ledgerRevision, attempt: attempt(existing) };
    }
    if (recheck) {
      const checked = recheck(this);
      if (!checked.allowed) {
        return { outcome: checked.outcome ?? "denied", reason: checked.reason ?? "recheck_refused",
          currentRevision: this.state().ledgerRevision, attempt: null };
      }
    }
    const at = this.now();
    this.db.prepare(`INSERT INTO opening_attempt
      (attempt_id, content_event_id, effective_version, substance_key, route_ref, session_epoch, input_seq,
       policy_revision, day_id, claimed_at, state, host_call, transcript, channel, phone, attribution, idempotency_key, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?, 'claimed', 'pending', 'pending', ?, 'unknown', 'none', ?, ?)`).run(
      input.attemptId, input.contentEventId, input.effectiveVersion, input.substanceKey, input.routeRef ?? null,
      state.sessionEpoch, state.processedSeq, state.policyRevision, input.dayId, at,
      input.deliveryRequested ? "pending" : "not_requested", idempotencyKey, at,
    );
    this.touch();
    const created = this.db.prepare("SELECT * FROM opening_attempt WHERE attempt_id = ?").get(input.attemptId) as Row;
    return { outcome: "applied", reason: null, currentRevision: this.state().ledgerRevision, attempt: attempt(created) };
  }

  cancelAttemptBeforeCall(attemptId: string, reason: string): AttemptResult {
    const row = this.db.prepare("SELECT * FROM opening_attempt WHERE attempt_id = ?").get(attemptId) as Row | undefined;
    if (!row) return { outcome: "invalid", reason: "unknown_attempt", currentRevision: this.state().ledgerRevision, attempt: null };
    if (row.state !== "claimed" || row.host_call !== "pending") {
      return { outcome: "denied", reason: "already_handed_off", currentRevision: this.state().ledgerRevision, attempt: attempt(row) };
    }
    const at = this.now();
    this.db.prepare(`UPDATE opening_attempt SET state = 'cancelled_before_call', host_call = 'skipped',
      transcript = 'skipped', channel = 'not_requested', attribution = ?, updated_at = ? WHERE attempt_id = ?`)
      .run(`cancelled_before_call:${reason}`.slice(0, 120), at, attemptId);
    this.touch();
    const updated = this.db.prepare("SELECT * FROM opening_attempt WHERE attempt_id = ?").get(attemptId) as Row;
    return { outcome: "applied", reason: null, currentRevision: this.state().ledgerRevision, attempt: attempt(updated) };
  }

  recordAttemptReceipt(input: AttemptReceiptInput): AttemptResult {
    const row = this.db.prepare("SELECT * FROM opening_attempt WHERE attempt_id = ?").get(input.attemptId) as Row | undefined;
    if (!row) return { outcome: "invalid", reason: "unknown_attempt", currentRevision: this.state().ledgerRevision, attempt: null };
    const hostCalls = ["pending", "posted", "failed", "skipped", "unknown"];
    const transcripts = ["pending", "written", "failed", "skipped", "unknown"];
    const channels = ["pending", "not_requested", "submitted", "accepted", "failed", "unknown"];
    const phones = ["unknown", "confirmed", "not_confirmed"];
    const attributions = ["none", "exact", "unmapped", "unknown"];
    if (input.hostCall !== undefined && !hostCalls.includes(input.hostCall)) throw new StorageError("invalid", "Unknown host_call value");
    if (input.transcript !== undefined && !transcripts.includes(input.transcript)) throw new StorageError("invalid", "Unknown transcript value");
    if (input.channel !== undefined && !channels.includes(input.channel)) throw new StorageError("invalid", "Unknown channel value");
    if (input.phone !== undefined && !phones.includes(input.phone)) throw new StorageError("invalid", "Unknown phone value");
    if (input.attribution !== undefined && !attributions.includes(input.attribution)) throw new StorageError("invalid", "Unknown attribution value");
    const state = input.state ?? (row.state === "claimed" && input.hostCall && input.hostCall !== "pending"
      ? "handed_off" : row.state as AttemptRecord["state"]);
    if (!["claimed", "cancelled_before_call", "handed_off", "recorded"].includes(state)) throw new StorageError("invalid", "Unknown attempt state");
    if (row.state === "recorded" && state !== "recorded") {
      return { outcome: "invalid", reason: "state_regression", currentRevision: this.state().ledgerRevision, attempt: attempt(row) };
    }
    if (row.state === "cancelled_before_call" && state !== "cancelled_before_call") {
      return { outcome: "invalid", reason: "state_regression", currentRevision: this.state().ledgerRevision, attempt: attempt(row) };
    }
    if (row.state === "handed_off" && (state !== "handed_off" && state !== "recorded")) {
      return { outcome: "invalid", reason: "state_regression", currentRevision: this.state().ledgerRevision, attempt: attempt(row) };
    }
    if (row.state === "handed_off" && input.hostCall === "pending") {
      return { outcome: "invalid", reason: "state_regression", currentRevision: this.state().ledgerRevision, attempt: attempt(row) };
    }
    const next = {
      host_call: input.hostCall ?? String(row.host_call),
      transcript: input.transcript ?? String(row.transcript),
      channel: input.channel ?? String(row.channel),
      phone: input.phone ?? String(row.phone),
      attribution: input.attribution ?? String(row.attribution),
      state,
      updated_at: this.now(),
    };
    this.db.prepare(`UPDATE opening_attempt SET host_call = ?, transcript = ?, channel = ?, phone = ?, attribution = ?,
      state = ?, updated_at = ? WHERE attempt_id = ?`).run(next.host_call, next.transcript, next.channel,
      next.phone, next.attribution, next.state, next.updated_at, input.attemptId);
    this.touch();
    const updated = this.db.prepare("SELECT * FROM opening_attempt WHERE attempt_id = ?").get(input.attemptId) as Row;
    return { outcome: "applied", reason: null, currentRevision: this.state().ledgerRevision, attempt: attempt(updated) };
  }

  // ---- queries ---------------------------------------------------------------

  inboundEvents(): InboundEvent[] {
    return rowsOf<Row>(this.db.prepare("SELECT * FROM inbound_event ORDER BY input_seq").all()).map(inbound);
  }

  holds(): HoldRecord[] {
    return rowsOf<Row>(this.db.prepare("SELECT * FROM hold ORDER BY created_at, id").all()).map(hold);
  }

  evidence(): EvidenceRecord[] {
    return rowsOf<Row>(this.db.prepare("SELECT * FROM evidence_use ORDER BY created_at, id").all()).map(evidence);
  }

  derivedObjects(): DerivedRecord[] {
    return rowsOf<Row>(this.db.prepare("SELECT * FROM derived_object ORDER BY created_at, id, revision").all()).map(derived);
  }

  jobs(): JobRecord[] {
    return rowsOf<Row>(this.db.prepare("SELECT * FROM job ORDER BY created_at, job_id, step_id").all()).map(job);
  }

  attempts(): AttemptRecord[] {
    return rowsOf<Row>(this.db.prepare("SELECT * FROM opening_attempt ORDER BY claimed_at, attempt_id").all()).map(attempt);
  }

  conflicts(): ConflictRecord[] {
    return rowsOf<Row>(this.db.prepare("SELECT * FROM inbound_conflict ORDER BY received_at, source_message_id").all())
      .map((row) => ({
        sourceNamespace: String(row.source_namespace), sourceMessageId: String(row.source_message_id),
        existingFingerprint: String(row.existing_fingerprint), conflictingFingerprint: String(row.conflicting_fingerprint),
        receivedAt: num(row.received_at), conflicts: num(row.conflicts),
      }));
  }

  pendingInputCount(): number {
    const row = this.db.prepare(
      "SELECT count(*) AS n FROM inbound_event WHERE status IN ('registered','ready','reviewed','unverified')").get() as Row;
    return num(row.n);
  }

  recovery(): StoreRecovery {
    const state = this.state();
    const count = (sql: string) => num((this.db.prepare(sql).get() as Row).n);
    return {
      inputSeq: state.inputSeq, processedSeq: state.processedSeq,
      pendingInputs: this.pendingInputCount(),
      unverified: count("SELECT count(*) AS n FROM inbound_event WHERE status = 'unverified'"),
      activeHolds: count("SELECT count(*) AS n FROM hold WHERE state = 'active'"),
      unknownAttempts: count(`SELECT count(*) AS n FROM opening_attempt WHERE state != 'cancelled_before_call'
        AND (host_call IN ('pending','unknown') OR transcript IN ('pending','unknown') OR channel IN ('pending','unknown'))`),
      startedJobs: count("SELECT count(*) AS n FROM job WHERE state IN ('started','unknown')"),
      pendingTasks: count("SELECT count(*) AS n FROM pending_task WHERE state IN ('pending','running')"),
      ledgerRevision: state.ledgerRevision, revocationSeq: state.revocationSeq,
    };
  }
}
