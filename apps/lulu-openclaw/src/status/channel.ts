// W12: read-only channel readiness, pet freshness, failure and notification
// de-duplication view. It never switches a capability, claims, publishes,
// reconciles or mutates state; every statement is a SELECT.

import type { DatabaseSync } from "node:sqlite";
import type { LayerStore } from "../../core/store/store.ts";
import { failureNotices, type FailureRecord } from "./failure.ts";

type Row = Record<string, unknown>;

export const CHANNEL_STATUS_SCHEMA = "lulu.w12.channel-status.v1";
export const NOTIFICATION_DEDUPE_SCHEMA = "lulu.w12.notifications.v1";
export const DEFAULT_CHANNEL_FRESHNESS_MS = 60_000;

export interface ChannelReadinessView {
  readonly observedAt: number | null;
  readonly fresh: boolean;
  readonly permission: string | null;
  readonly capability: string | null;
  readonly eligibility: string | null;
  readonly availability: string | null;
  readonly listener: string | null;
  readonly inbound: string | null;
  readonly outbound: string | null;
  readonly muted: boolean | null;
  readonly bindingEpoch: string | null;
  readonly routeRef: string | null;
  readonly routeRevision: string | null;
  readonly channelBindingRef: string | null;
  readonly petState: string | null;
  readonly petObservedAt: number | null;
  readonly petFresh: boolean;
  readonly petFreshnessMs: number;
}

export interface ChannelDecisionView {
  readonly proposalId: string | null;
  readonly attemptId: string | null;
  readonly decision: string;
  readonly reason: string | null;
  readonly evaluatedAt: number;
  readonly observedAt: number | null;
  readonly recovery: boolean;
  readonly source: "w11_attempt" | "w10_attempt" | "w10_proposal";
}

export interface ChannelDeliveryView {
  readonly attemptId: string;
  readonly contentEventId: string | null;
  readonly effectiveVersion: string | null;
  readonly hostCall: string | null;
  readonly transcript: string | null;
  readonly channel: string | null;
  readonly phone: string | null;
  readonly visibility: string | null;
  readonly attribution: string | null;
  readonly routeSignal: string | null;
  readonly externalDecision: string | null;
  readonly externalReason: string | null;
  readonly suppressed: boolean | null;
  readonly recipientRef: string | null;
  readonly routeRef: string | null;
  readonly routeRevision: string | null;
  readonly normalPath: "first_send" | "revalidated_recovery" | "reconcile_only" | "none";
}

export interface NotificationDedupeVersion {
  readonly failureVersion: string;
  readonly noticeState: string;
  readonly urgency: string;
  readonly updatedAt: number;
}

export interface NotificationDedupeGroup {
  readonly failureKey: string;
  readonly versionCount: number;
  readonly latestVersion: string;
  readonly latestUpdatedAt: number;
  readonly urgentPending: number;
  readonly deduplicated: boolean;
  readonly versions: readonly NotificationDedupeVersion[];
}

export interface NotificationDedupe {
  readonly schema: string;
  readonly dedupeKey: "failure_key+failure_version";
  readonly total: number;
  readonly urgentPending: number;
  readonly redundantVersions: number;
  readonly groups: readonly NotificationDedupeGroup[];
}

export interface ChannelStatusSnapshot {
  readonly schema: string;
  readonly now: number;
  readonly readOnly: true;
  readonly readiness: ChannelReadinessView | null;
  readonly lastDecision: ChannelDecisionView | null;
  readonly decisions: readonly ChannelDecisionView[];
  readonly failures: readonly FailureRecord[];
  readonly notifications: NotificationDedupe;
  readonly deliveries: readonly ChannelDeliveryView[];
}

export interface ChannelStatusOptions {
  readonly now?: number;
  readonly maxAgeMs?: number;
  readonly petFreshnessMs?: number;
  readonly failureLimit?: number;
  readonly decisionLimit?: number;
  readonly deliveryLimit?: number;
}

function tableNames(db: DatabaseSync): Set<string> {
  try {
    return new Set((db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as { name: string }[])
      .map((row) => String(row.name)));
  } catch {
    return new Set();
  }
}

function columnNames(db: DatabaseSync, table: string): Set<string> {
  try {
    return new Set((db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Row[])
      .map((row) => String(row.name)));
  } catch {
    return new Set();
  }
}

const text = (value: unknown): string | null =>
  value === null || value === undefined || value === "" ? null : String(value);
const number = (value: unknown): number | null =>
  value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Number(value);
const bool = (value: unknown): boolean | null =>
  value === null || value === undefined ? null : Number(value) === 1;

function parseSnapshot(raw: unknown): Row | null {
  if (typeof raw !== "string" || raw === "") return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? parsed as Row : null;
  } catch {
    return null;
  }
}

function fresh(observedAt: number | null, now: number, maxAgeMs: number): boolean {
  return observedAt !== null && observedAt <= now + 60_000 && now - observedAt <= maxAgeMs;
}

function normalizeDecision(raw: unknown): string | null {
  const value = text(raw);
  return value && ["not_requested", "sync", "main_only_fallback", "deferred_pending_recheck", "blocked"].includes(value)
    ? value : null;
}

interface CandidateDecision {
  readonly view: ChannelDecisionView;
  readonly snapshot: Row | null;
}

function collectDecisions(db: DatabaseSync, tables: Set<string>, limit: number): CandidateDecision[] {
  const out: CandidateDecision[] = [];
  if (tables.has("publication_attempt_context")) {
    const columns = columnNames(db, "publication_attempt_context");
    if (columns.has("external_decision")) {
      const rows = db.prepare(`SELECT attempt_id, proposal_id, external_decision, external_reason,
        external_snapshot_json, external_checked_at, external_recovery, updated_at
        FROM publication_attempt_context WHERE external_decision IS NOT NULL
        ORDER BY COALESCE(external_checked_at, updated_at) DESC LIMIT ?`).all(limit) as Row[];
      for (const row of rows) {
        const decision = normalizeDecision(row.external_decision);
        if (!decision) continue;
        const observed = number(row.external_checked_at) ?? number(row.updated_at) ?? 0;
        out.push({
          view: {
            proposalId: text(row.proposal_id), attemptId: text(row.attempt_id), decision,
            reason: text(row.external_reason), evaluatedAt: observed,
            observedAt: parseSnapshot(row.external_snapshot_json)?.observedAt as number | undefined ?? null,
            recovery: Number(row.external_recovery ?? 0) === 1, source: "w11_attempt",
          },
          snapshot: parseSnapshot(row.external_snapshot_json),
        });
      }
    }
  }
  if (tables.has("opening_attempt_link")) {
    const columns = columnNames(db, "opening_attempt_link");
    if (columns.has("external_decision")) {
      const rows = db.prepare(`SELECT attempt_id, proposal_id, external_decision, external_reason,
        external_snapshot_json, external_evaluated_at, external_mode
        FROM opening_attempt_link WHERE external_decision IS NOT NULL
        ORDER BY external_evaluated_at DESC LIMIT ?`).all(limit) as Row[];
      for (const row of rows) {
        const decision = normalizeDecision(row.external_decision);
        if (!decision) continue;
        out.push({
          view: {
            proposalId: text(row.proposal_id), attemptId: text(row.attempt_id), decision,
            reason: text(row.external_reason), evaluatedAt: number(row.external_evaluated_at) ?? 0,
            observedAt: parseSnapshot(row.external_snapshot_json)?.observedAt as number | undefined ?? null,
            recovery: text(row.external_mode) === "recovery", source: "w10_attempt",
          },
          snapshot: parseSnapshot(row.external_snapshot_json),
        });
      }
    }
  }
  if (tables.has("opening_proposal")) {
    const columns = columnNames(db, "opening_proposal");
    if (columns.has("external_decision")) {
      const rows = db.prepare(`SELECT proposal_id, external_decision, external_reason,
        external_snapshot_json, external_evaluated_at, external_mode
        FROM opening_proposal WHERE external_decision IS NOT NULL
        ORDER BY external_evaluated_at DESC LIMIT ?`).all(limit) as Row[];
      for (const row of rows) {
        const decision = normalizeDecision(row.external_decision);
        if (!decision) continue;
        out.push({
          view: {
            proposalId: text(row.proposal_id), attemptId: null, decision,
            reason: text(row.external_reason), evaluatedAt: number(row.external_evaluated_at) ?? 0,
            observedAt: parseSnapshot(row.external_snapshot_json)?.observedAt as number | undefined ?? null,
            recovery: text(row.external_mode) === "recovery", source: "w10_proposal",
          },
          snapshot: parseSnapshot(row.external_snapshot_json),
        });
      }
    }
  }
  out.sort((a, b) => {
    if (b.view.evaluatedAt !== a.view.evaluatedAt) return b.view.evaluatedAt - a.view.evaluatedAt;
    // Prefer the W11 effective decision when timestamps tie.
    if (a.view.source === b.view.source) return 0;
    return a.view.source === "w11_attempt" ? -1 : 1;
  });
  return out.slice(0, limit);
}

function readinessOf(snapshot: Row | null, now: number, maxAgeMs: number, petFreshnessMs: number): ChannelReadinessView | null {
  if (!snapshot) return null;
  const observedAt = number(snapshot.observedAt);
  const binding = snapshot.binding && typeof snapshot.binding === "object" ? snapshot.binding as Row : null;
  const pet = snapshot.pet && typeof snapshot.pet === "object" ? snapshot.pet as Row : null;
  const petObservedAt = pet ? number(pet.observedAt) : null;
  return {
    observedAt,
    fresh: fresh(observedAt, now, maxAgeMs),
    permission: text(snapshot.permission),
    capability: text(snapshot.capability),
    eligibility: text(snapshot.eligibility),
    availability: text(snapshot.availability),
    listener: text(snapshot.listener),
    inbound: text(snapshot.inbound),
    outbound: text(snapshot.outbound),
    muted: snapshot.muted === true ? true : snapshot.muted === false ? false : null,
    bindingEpoch: binding ? text(binding.bindingEpoch) : null,
    routeRef: binding ? text(binding.routeRef) : null,
    routeRevision: binding ? text(binding.routeRevision) : null,
    channelBindingRef: binding ? text(binding.channelBindingRef) : null,
    petState: pet ? text(pet.state) : null,
    petObservedAt,
    petFresh: fresh(petObservedAt, now, petFreshnessMs),
    petFreshnessMs,
  };
}

function deliveriesOf(db: DatabaseSync, tables: Set<string>, limit: number): ChannelDeliveryView[] {
  if (!tables.has("publication_attempt_context") || !tables.has("opening_attempt")) return [];
  const columns = columnNames(db, "publication_attempt_context");
  const external = columns.has("external_decision");
  const suppressed = columns.has("suppressed");
  const recipient = columns.has("recipient_ref");
  const rows = db.prepare(`SELECT c.attempt_id, c.content_event_id, c.effective_version, c.route_signal,
      c.visibility, c.route_ref, c.route_revision, ${recipient ? "c.recipient_ref" : "NULL AS recipient_ref"},
      ${external ? "c.external_decision, c.external_reason" : "NULL AS external_decision, NULL AS external_reason"},
      ${suppressed ? "c.suppressed" : "NULL AS suppressed"},
      a.host_call, a.transcript, a.channel, a.phone, a.attribution, a.state
    FROM publication_attempt_context c LEFT JOIN opening_attempt a ON a.attempt_id = c.attempt_id
    ORDER BY c.updated_at DESC LIMIT ?`).all(limit) as Row[];
  return rows.map((row) => {
    const state = text(row.state);
    const hostCall = text(row.host_call);
    const unknownAttempt = state !== "cancelled_before_call" && state !== null
      && (["pending", "unknown"].includes(hostCall ?? "")
        || ["pending", "unknown"].includes(text(row.transcript) ?? "")
        || ["pending", "unknown"].includes(text(row.channel) ?? ""));
    const normalPath: ChannelDeliveryView["normalPath"] = state === "claimed" ? "first_send"
      : state === "handed_off" && hostCall === "pending" ? "revalidated_recovery"
        : unknownAttempt ? "reconcile_only" : "none";
    return {
      attemptId: String(row.attempt_id),
      contentEventId: text(row.content_event_id),
      effectiveVersion: text(row.effective_version),
      hostCall, transcript: text(row.transcript), channel: text(row.channel), phone: text(row.phone),
      visibility: text(row.visibility), attribution: text(row.attribution), routeSignal: text(row.route_signal),
      externalDecision: text(row.external_decision), externalReason: text(row.external_reason),
      suppressed: bool(row.suppressed), recipientRef: text(row.recipient_ref),
      routeRef: text(row.route_ref), routeRevision: text(row.route_revision), normalPath,
    };
  });
}

/** Notification de-duplication view: one group per failure key, versions kept separate. */
export function notificationDedupeQuery(store: LayerStore): NotificationDedupe {
  const records = failureNotices(store);
  const groups = new Map<string, NotificationDedupeVersion[]>();
  for (const record of records) {
    const list = groups.get(record.failureKey) ?? [];
    list.push({
      failureVersion: record.failureVersion, noticeState: record.noticeState,
      urgency: record.urgency, updatedAt: record.updatedAt,
    });
    groups.set(record.failureKey, list);
  }
  const out: NotificationDedupeGroup[] = [...groups.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([failureKey, versions]) => {
      const sorted = [...versions].sort((a, b) => b.updatedAt - a.updatedAt || a.failureVersion.localeCompare(b.failureVersion));
      // A newer version marks older pending/waiting rows `superseded` (and may
      // bump their updated_at), so the current version is the newest row that
      // is not explicitly superseded/state_only/recovered.
      const current = sorted.find((item) => !["superseded", "state_only", "recovered"].includes(item.noticeState))
        ?? sorted[0]!;
      return {
        failureKey,
        versionCount: sorted.length,
        latestVersion: current.failureVersion,
        latestUpdatedAt: sorted.reduce((max, item) => Math.max(max, item.updatedAt), current.updatedAt),
        urgentPending: sorted.filter((item) => item.noticeState === "urgent_pending").length,
        deduplicated: sorted.length > 1,
        versions: sorted,
      };
    });
  const urgentPending = records.filter((record) => record.noticeState === "urgent_pending").length;
  return {
    schema: NOTIFICATION_DEDUPE_SCHEMA,
    dedupeKey: "failure_key+failure_version",
    total: records.length,
    urgentPending,
    redundantVersions: records.length - out.length,
    groups: out,
  };
}

/**
 * Read-only capability/readiness/health/pet/failure view for host callers and
 * the owner status tool. Capability, permission, eligibility, listener,
 * inbound, outbound, availability and pet are reported separately; a missing
 * value is `null`, never `true`/`ready`.
 */
export function channelStatusQuery(
  store: LayerStore, options: ChannelStatusOptions = {},
): ChannelStatusSnapshot {
  const now = options.now ?? Date.now();
  const maxAgeMs = Number.isSafeInteger(options.maxAgeMs) && (options.maxAgeMs ?? 0) > 0
    ? options.maxAgeMs! : DEFAULT_CHANNEL_FRESHNESS_MS;
  const petFreshnessMs = Number.isSafeInteger(options.petFreshnessMs) && (options.petFreshnessMs ?? 0) > 0
    ? options.petFreshnessMs! : DEFAULT_CHANNEL_FRESHNESS_MS;
  const failureLimit = Number.isSafeInteger(options.failureLimit) && (options.failureLimit ?? 0) > 0
    ? options.failureLimit! : 20;
  const decisionLimit = Number.isSafeInteger(options.decisionLimit) && (options.decisionLimit ?? 0) > 0
    ? options.decisionLimit! : 20;
  const deliveryLimit = Number.isSafeInteger(options.deliveryLimit) && (options.deliveryLimit ?? 0) > 0
    ? options.deliveryLimit! : 20;
  const db = store.db;
  const tables = tableNames(db);
  const decisions = collectDecisions(db, tables, decisionLimit);
  const newest = decisions[0] ?? null;
  // The newest decision is authoritative even when its snapshot is absent
  // (for example deferred_pending_recheck/policy_unknown). Readiness may use
  // the newest decision that still carries a historical snapshot separately.
  const snapshotDecision = newest?.snapshot !== null && newest?.snapshot !== undefined
    ? newest : (decisions.find((item) => item.snapshot !== null) ?? null);
  const failures = failureNotices(store).slice(0, failureLimit);
  return {
    schema: CHANNEL_STATUS_SCHEMA,
    now,
    readOnly: true,
    readiness: snapshotDecision ? readinessOf(snapshotDecision.snapshot, now, maxAgeMs, petFreshnessMs) : null,
    lastDecision: newest ? newest.view : null,
    decisions: decisions.map((item) => item.view),
    failures,
    notifications: notificationDedupeQuery(store),
    deliveries: deliveriesOf(db, tables, deliveryLimit),
  };
}
