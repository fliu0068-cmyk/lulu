// W12: failure state and bounded notice state for C12 / X04.
//
// A failure always records `reason`, `next_condition`, `deadline_risk` and
// `notice_state`. Ordinary ongoing failures are only explained in natural
// chat. Urgent failures (explicit deadline at risk or high impact) may be
// announced once per failure version through an already-authorized, available
// entry. Success recovery never adds a notice. Unknown external handoff is
// reconciliation-only and never retried. W12 only records/plans state here; the
// host remains responsible for actually delivering any notice.

import type { DatabaseSync } from "node:sqlite";
import { StorageError } from "../../core/store/errors.ts";
import type { LayerStore } from "../../core/store/store.ts";
import { MIGRATION_SCHEMA } from "../migration/schema.ts";
type Row = Record<string, unknown>;

export type FailureUrgency = "ordinary" | "urgent";
export type DeadlineRisk = "none" | "at_risk" | "missed" | "impact";
export type FailureNoticeState =
  "none" | "natural_chat" | "urgent_pending" | "urgent_noticing" | "urgent_noticed" | "state_only" | "reconcile_only" | "superseded" | "recovered";
export type FailureHandoff = "none" | "unknown" | "known";

export interface FailureClassification {
  readonly reason: string;
  readonly nextCondition: string | null;
  readonly deadlineRisk: DeadlineRisk;
  readonly urgency: FailureUrgency;
  readonly noticeState: FailureNoticeState;
}

export interface ClassifyFailureInput {
  readonly reason: string;
  readonly nextCondition?: string | null;
  /// Explicit deadline or high impact is the only path to an urgent notice.
  readonly explicitDeadline?: number | null;
  readonly highImpact?: boolean;
  readonly deadlineRisk?: DeadlineRisk;
  readonly externalHandoff?: FailureHandoff;
  readonly now: number;
  readonly authorizedEntryAvailable?: boolean;
}

export function classifyFailure(input: ClassifyFailureInput): FailureClassification {
  const highImpact = input.highImpact === true;
  const deadlineRisk: DeadlineRisk = input.deadlineRisk
    ?? (input.explicitDeadline !== undefined && input.explicitDeadline !== null
      ? (input.now >= input.explicitDeadline ? "missed" : "at_risk")
      : highImpact ? "impact" : "none");
  const urgent = highImpact || deadlineRisk === "at_risk" || deadlineRisk === "missed" || deadlineRisk === "impact";
  // An unknown external handoff is reconcile-only: no retry and no fresh
  // proactive notice that could be mistaken for a local failure.
  const noticeState: FailureNoticeState = input.externalHandoff === "unknown"
    ? "reconcile_only"
    : urgent
      ? (input.authorizedEntryAvailable === false ? "state_only" : "urgent_pending")
      : "natural_chat";
  return {
    reason: input.reason, nextCondition: input.nextCondition ?? null,
    deadlineRisk, urgency: urgent ? "urgent" : "ordinary", noticeState,
  };
}

export interface FailureRecord extends FailureClassification {
  readonly failureKey: string;
  readonly failureVersion: string;
  readonly retryAttempts: number;
  readonly noticeEndpoint: string | null;
  readonly noticedAt: number | null;
  readonly firstAt: number;
  readonly updatedAt: number;
}

export interface RegisterFailureInput extends ClassifyFailureInput {
  readonly store: LayerStore;
  readonly failureKey: string;
  /** Caller-defined failure version; the same version is deduplicated across endpoints. */
  readonly failureVersion: string;
}

export interface RegisterFailureResult {
  readonly outcome: "applied" | "duplicate";
  readonly failure: FailureRecord;
}

function ensure(db: DatabaseSync): void {
  db.exec(MIGRATION_SCHEMA);
}

function recordFromRow(row: Row): FailureRecord {
  return {
    failureKey: String(row.failure_key), failureVersion: String(row.failure_version),
    reason: String(row.reason),
    nextCondition: row.next_condition === null || row.next_condition === undefined ? null : String(row.next_condition),
    deadlineRisk: String(row.deadline_risk) as DeadlineRisk,
    urgency: String(row.urgency) as FailureUrgency,
    noticeState: String(row.notice_state) as FailureNoticeState,
    retryAttempts: Number(row.retry_attempts),
    noticeEndpoint: row.notice_endpoint === null || row.notice_endpoint === undefined ? null : String(row.notice_endpoint),
    noticedAt: row.noticed_at === null || row.noticed_at === undefined ? null : Number(row.noticed_at),
    firstAt: Number(row.first_at), updatedAt: Number(row.updated_at),
  };
}

export function registerFailure(input: RegisterFailureInput): RegisterFailureResult {
  if (!input.failureKey?.trim() || !input.failureVersion?.trim() || !input.reason?.trim()) {
    throw new StorageError("invalid", "A failure needs key, version and reason");
  }
  const store = input.store;
  return store.transaction((tx) => {
    ensure(tx.db);
    const existing = tx.db.prepare(
      "SELECT * FROM w12_failure_notice WHERE failure_key = ? AND failure_version = ?",
    ).get(input.failureKey, input.failureVersion) as Row | undefined;
    if (existing) return { outcome: "duplicate" as const, failure: recordFromRow(existing) };
    const classified = classifyFailure(input);
    const now = input.now;
    tx.db.prepare(`INSERT INTO w12_failure_notice
      (failure_key, failure_version, reason, next_condition, deadline_risk, urgency, notice_state,
       retry_attempts, first_at, updated_at) VALUES (?,?,?,?,?,?,?,0,?,?)`).run(
      input.failureKey, input.failureVersion, classified.reason, classified.nextCondition,
      classified.deadlineRisk, classified.urgency, classified.noticeState, now, now,
    );
    // A new failure version supersedes an older pending notice for the same
    // key: the older version can no longer be claimed.
    tx.db.prepare(`UPDATE w12_failure_notice SET notice_state = 'superseded', updated_at = ?
      WHERE failure_key = ? AND failure_version != ? AND notice_state IN ('urgent_pending', 'state_only')`)
      .run(now, input.failureKey, input.failureVersion);
    const row = tx.db.prepare(
      "SELECT * FROM w12_failure_notice WHERE failure_key = ? AND failure_version = ?",
    ).get(input.failureKey, input.failureVersion) as Row;
    return { outcome: "applied" as const, failure: recordFromRow(row) };
  });
}

export function failureRecord(store: LayerStore, failureKey: string, failureVersion: string): FailureRecord | null {
  try {
    const row = store.db.prepare(
      "SELECT * FROM w12_failure_notice WHERE failure_key = ? AND failure_version = ?",
    ).get(failureKey, failureVersion) as Row | undefined;
    return row ? recordFromRow(row) : null;
  } catch {
    return null;
  }
}

/** Read-only listing for the owner-visible state and diagnostics. */
export function failureNotices(store: LayerStore): FailureRecord[] {
  try {
    return (store.db.prepare(
      "SELECT * FROM w12_failure_notice ORDER BY updated_at DESC, failure_key, failure_version",
    ).all() as Row[]).map(recordFromRow);
  } catch {
    return [];
  }
}

/**
 * A successful retry/recovery clears the failure without adding any notice.
 * If an urgent notice was already sent it remains as history, but the current
 * state is `recovered` and no new notice is planned.
 */
export function recoverFailure(
  store: LayerStore, failureKey: string, failureVersion: string, now = Date.now(),
): { readonly outcome: "applied" | "duplicate" | "invalid"; readonly failure: FailureRecord | null } {
  return store.transaction((tx) => {
    ensure(tx.db);
    const row = tx.db.prepare(
      "SELECT * FROM w12_failure_notice WHERE failure_key = ? AND failure_version = ?",
    ).get(failureKey, failureVersion) as Row | undefined;
    if (!row) return { outcome: "invalid" as const, failure: null };
    if (String(row.notice_state) === "recovered") return { outcome: "duplicate" as const, failure: recordFromRow(row) };
    tx.db.prepare(`UPDATE w12_failure_notice SET notice_state = 'recovered', updated_at = ?
      WHERE failure_key = ? AND failure_version = ?`).run(now, failureKey, failureVersion);
    const updated = tx.db.prepare(
      "SELECT * FROM w12_failure_notice WHERE failure_key = ? AND failure_version = ?",
    ).get(failureKey, failureVersion) as Row;
    return { outcome: "applied" as const, failure: recordFromRow(updated) };
  });
}

export interface RetryPlanInput {
  readonly store: LayerStore;
  readonly failureKey: string;
  readonly failureVersion: string;
  readonly now: number;
  readonly nextRetryAt?: number;
  /** Original schedule/deadline/budget carried by the caller. */
  readonly originalDeadline?: number | null;
  readonly budgetRemaining?: number | null;
  readonly maxAttempts?: number | null;
  readonly externalHandoff?: FailureHandoff;
}

export interface RetryPlan {
  readonly allowed: boolean;
  readonly reason: string | null;
  readonly nextAt: number | null;
  readonly attempts: number;
  readonly action: "retry" | "wait" | "reconcile_only" | "none";
}

function retryDecision(row: Row, input: RetryPlanInput): RetryPlan {
  const attempts = Number(row.retry_attempts);
  const handoff = input.externalHandoff ?? "none";
  if (handoff === "unknown") {
    return { allowed: false, reason: "external_handoff_unknown_reconcile_only", nextAt: null, attempts, action: "reconcile_only" };
  }
  if (String(row.notice_state) === "recovered") {
    return { allowed: false, reason: "already_recovered", nextAt: null, attempts, action: "none" };
  }
  const maxAttempts = input.maxAttempts ?? null;
  if (maxAttempts !== null && attempts >= maxAttempts) {
    return { allowed: false, reason: "retry_budget_exhausted", nextAt: null, attempts, action: "none" };
  }
  if (input.budgetRemaining !== undefined && input.budgetRemaining !== null && input.budgetRemaining <= 0) {
    return { allowed: false, reason: "retry_budget_exhausted", nextAt: null, attempts, action: "none" };
  }
  if (input.originalDeadline !== undefined && input.originalDeadline !== null && input.now >= input.originalDeadline) {
    return { allowed: false, reason: "original_deadline_passed", nextAt: null, attempts, action: "none" };
  }
  if (input.nextRetryAt !== undefined && input.nextRetryAt > input.now) {
    return { allowed: false, reason: "retry_not_due", nextAt: input.nextRetryAt, attempts, action: "wait" };
  }
  return { allowed: true, reason: null, nextAt: input.now, attempts, action: "retry" };
}

/** Read-only retry decision; never increments attempts. */
export function planFailureRetry(input: RetryPlanInput): RetryPlan {
  const row = input.store.db.prepare(
    "SELECT * FROM w12_failure_notice WHERE failure_key = ? AND failure_version = ?",
  ).get(input.failureKey, input.failureVersion) as Row | undefined;
  if (!row) return { allowed: false, reason: "unknown_failure", nextAt: null, attempts: 0, action: "none" };
  return retryDecision(row, input);
}

/** Authorize and count one bounded retry inside the original schedule,
 * deadline and budget. Unknown external handoff is never retried. */
export function authorizeFailureRetry(input: RetryPlanInput): RetryPlan {
  return input.store.transaction((tx) => {
    ensure(tx.db);
    const row = tx.db.prepare(
      "SELECT * FROM w12_failure_notice WHERE failure_key = ? AND failure_version = ?",
    ).get(input.failureKey, input.failureVersion) as Row | undefined;
    if (!row) return { allowed: false, reason: "unknown_failure", nextAt: null, attempts: 0, action: "none" };
    const decision = retryDecision(row, input);
    if (decision.allowed) {
      tx.db.prepare(`UPDATE w12_failure_notice SET retry_attempts = retry_attempts + 1, updated_at = ?
        WHERE failure_key = ? AND failure_version = ?`).run(input.now, input.failureKey, input.failureVersion);
    }
    return { ...decision, attempts: decision.attempts + (decision.allowed ? 1 : 0) };
  });
}

export interface NoticeEntry {
  readonly available: boolean;
  /** True only when the host proves this entry is already authorized for proactive notice. */
  readonly authorized: boolean;
  readonly endpoint?: string;
}

export interface NoticeClaimResult {
  readonly outcome: "deliver" | "duplicate" | "denied" | "state_only";
  readonly reason: string | null;
  readonly notice: {
    readonly failureKey: string; readonly failureVersion: string; readonly reason: string;
    readonly nextCondition: string | null; readonly deadlineRisk: DeadlineRisk; readonly urgency: FailureUrgency;
    readonly title: string; readonly body: string; readonly actions: readonly string[];
  } | null;
  readonly failure: FailureRecord | null;
}

function noticeFor(failure: FailureRecord) {
  return {
    failureKey: failure.failureKey, failureVersion: failure.failureVersion, reason: failure.reason,
    nextCondition: failure.nextCondition, deadlineRisk: failure.deadlineRisk, urgency: failure.urgency,
    title: "尚未办成",
    body: [failure.reason, failure.nextCondition ? "条件：" + failure.nextCondition : null,
      failure.deadlineRisk === "none" ? null : "影响：" + failure.deadlineRisk].filter((part): part is string => part !== null).join("；"),
    actions: ["查看本人状态", "停止相关事项"],
  };
}

/**
 * Claim the single urgent notice for one failure version. The same failure
 * version is deduplicated across endpoints: once `urgent_noticed`, every other
 * endpoint is `duplicate` and gets no notice. No authorized entry => keep the
 * owner-query state (`state_only`), never borrow the channel or bypass quiet.
 */
export function claimFailureNotice(
  store: LayerStore, failureKey: string, failureVersion: string, entry: NoticeEntry, now = Date.now(),
): NoticeClaimResult {
  return store.transaction((tx) => {
    ensure(tx.db);
    const row = tx.db.prepare(
      "SELECT * FROM w12_failure_notice WHERE failure_key = ? AND failure_version = ?",
    ).get(failureKey, failureVersion) as Row | undefined;
    if (!row) return { outcome: "denied" as const, reason: "unknown_failure", notice: null, failure: null };
    const failure = recordFromRow(row);
    if (failure.noticeState === "urgent_noticed" || failure.noticeState === "urgent_noticing") {
      return { outcome: "duplicate" as const, reason: "same_failure_version_already_noticed", notice: null, failure };
    }
    if (failure.noticeState === "recovered") {
      return { outcome: "denied" as const, reason: "already_recovered", notice: null, failure };
    }
    if (failure.noticeState === "natural_chat") {
      return { outcome: "denied" as const, reason: "ordinary_failure_only_natural_chat", notice: null, failure };
    }
    if (failure.noticeState === "reconcile_only") {
      return {
        outcome: "state_only" as const, reason: "external_handoff_unknown_reconcile_only", notice: null, failure,
      };
    }
    if (failure.noticeState === "superseded") {
      return { outcome: "denied" as const, reason: "superseded_failure_version", notice: null, failure };
    }
    if (failure.noticeState !== "urgent_pending" && failure.noticeState !== "state_only") {
      return { outcome: "denied" as const, reason: "no_notice_due", notice: null, failure };
    }
    if (!entry.available || !entry.authorized) {
      tx.db.prepare("UPDATE w12_failure_notice SET notice_state = 'state_only', updated_at = ? WHERE failure_key = ? AND failure_version = ?")
        .run(now, failureKey, failureVersion);
      return {
        outcome: "state_only" as const,
        reason: entry.available ? "entry_not_authorized" : "entry_unavailable",
        notice: null, failure: recordFromRow(tx.db.prepare(
          "SELECT * FROM w12_failure_notice WHERE failure_key = ? AND failure_version = ?",
        ).get(failureKey, failureVersion) as Row),
      };
    }
    // Mark pending claim + endpoint before delivery; only confirmFailureNotice
    // turns it into noticed. Another endpoint cannot claim in between because
    // the pending state is no longer claimable for the same version.
    tx.db.prepare(`UPDATE w12_failure_notice SET notice_state = 'urgent_noticing', notice_endpoint = ?,
      updated_at = ? WHERE failure_key = ? AND failure_version = ?`)
      .run(entry.endpoint ?? "authorized_entry", now, failureKey, failureVersion);
    return {
      outcome: "deliver" as const, reason: null,
      notice: noticeFor(failure),
      failure: recordFromRow(tx.db.prepare(
        "SELECT * FROM w12_failure_notice WHERE failure_key = ? AND failure_version = ?",
      ).get(failureKey, failureVersion) as Row),
    };
  });
}

/** Record that an authorized entry actually delivered the notice. */
export function confirmFailureNotice(
  store: LayerStore, failureKey: string, failureVersion: string, endpoint: string, now = Date.now(),
): { readonly outcome: "applied" | "duplicate" | "denied"; readonly failure: FailureRecord | null } {
  return store.transaction((tx) => {
    ensure(tx.db);
    const row = tx.db.prepare(
      "SELECT * FROM w12_failure_notice WHERE failure_key = ? AND failure_version = ?",
    ).get(failureKey, failureVersion) as Row | undefined;
    if (!row) return { outcome: "denied" as const, failure: null };
    const failure = recordFromRow(row);
    if (failure.noticeState === "urgent_noticed") return { outcome: "duplicate" as const, failure };
    if (failure.noticeState !== "urgent_noticing" && failure.noticeState !== "urgent_pending") {
      return { outcome: "denied" as const, failure };
    }
    tx.db.prepare(`UPDATE w12_failure_notice SET notice_state = 'urgent_noticed', notice_endpoint = ?,
      noticed_at = ?, updated_at = ? WHERE failure_key = ? AND failure_version = ?`)
      .run(endpoint, now, now, failureKey, failureVersion);
    return {
      outcome: "applied" as const,
      failure: recordFromRow(tx.db.prepare(
        "SELECT * FROM w12_failure_notice WHERE failure_key = ? AND failure_version = ?",
      ).get(failureKey, failureVersion) as Row),
    };
  });
}

/** Release an in-flight claim when the chosen entry failed to deliver; the
 * failure stays owner-query-visible and may be claimed again by an authorized
 * entry later. */
export function releaseFailureNotice(
  store: LayerStore, failureKey: string, failureVersion: string, now = Date.now(),
): { readonly outcome: "applied" | "denied"; readonly failure: FailureRecord | null } {
  return store.transaction((tx) => {
    ensure(tx.db);
    const row = tx.db.prepare(
      "SELECT * FROM w12_failure_notice WHERE failure_key = ? AND failure_version = ?",
    ).get(failureKey, failureVersion) as Row | undefined;
    if (!row) return { outcome: "denied" as const, failure: null };
    if (String(row.notice_state) !== "urgent_noticing") {
      return { outcome: "denied" as const, failure: recordFromRow(row) };
    }
    tx.db.prepare(`UPDATE w12_failure_notice SET notice_state = 'urgent_pending', notice_endpoint = NULL,
      updated_at = ? WHERE failure_key = ? AND failure_version = ?`).run(now, failureKey, failureVersion);
    return {
      outcome: "applied" as const,
      failure: recordFromRow(tx.db.prepare(
        "SELECT * FROM w12_failure_notice WHERE failure_key = ? AND failure_version = ?",
      ).get(failureKey, failureVersion) as Row),
    };
  });
}
