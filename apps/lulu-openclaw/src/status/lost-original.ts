// W12: controlled lost-original repair and disposition (C12 / X10).
//
// `repairTrustedOriginalFromSnapshot` is the only repair entry and requires the
// trusted original fingerprint (text hash or the stored fingerprint) plus the
// expected event revision. It never calls the broad `resolveLostOriginal`.
//
// A lost original exposes the ACTUAL affected scope and a fingerprint of that
// snapshot. Only an explicit, matching owner disposition executes:
//  - `continue` applies one scoped grant and never revokes the rest;
//  - `stop` applies one scoped stop;
//  - `forget` forgets one target only;
//  - `global_revoke` is the ONLY branch that calls the broad
//    `ControlBook.resolveLostOriginal`, and only with the exact scope
//    fingerprint + confirmation and `scopeShown: true`.
// If the event revision or affected scope changed since the snapshot was
// shown, the call returns `stale` and changes nothing.

import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ControlBook } from "../../core/controls/index.ts";
import type { AppliedControlRecord, ControlPurpose } from "../../core/controls/index.ts";
import type { LayerStore } from "../../core/store/store.ts";
import { MIGRATION_SCHEMA } from "../migration/schema.ts";
import { requestForget, type ForgetResult } from "../migration/cleanup.ts";

type Row = Record<string, unknown>;

function has(db: DatabaseSync, table: string): boolean {
  return !!db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function safeTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export interface LostOriginalGrant {
  readonly id: string; readonly target: string; readonly purpose: string; readonly expiresAt: number | null;
}
export interface LostOriginalSubscription {
  readonly id: string; readonly target: string; readonly purpose: string; readonly kind: string;
}
export interface LostOriginalHold {
  readonly incidentId: string; readonly target: string; readonly purpose: string; readonly reason: string;
}

export interface LostOriginalScope {
  readonly eventId: string;
  readonly status: string;
  readonly revision: number;
  readonly inputSeq: number;
  readonly fingerprint: string | null;
  readonly grants: readonly LostOriginalGrant[];
  readonly subscriptions: readonly LostOriginalSubscription[];
  readonly holds: readonly LostOriginalHold[];
  readonly affectedTargets: readonly string[];
  readonly affectedPurposes: readonly string[];
  readonly counts: {
    readonly grants: number; readonly subscriptions: number; readonly holds: number;
    readonly targets: number; readonly purposes: number;
  };
  /** Hash of the EXACT affected set, revision and event identity. */
  readonly scopeFingerprint: string;
}

export interface LostOriginalScopeResult {
  readonly outcome: "applied" | "invalid";
  readonly reason: string | null;
  readonly scope: LostOriginalScope | null;
}

/** Read-only snapshot of what a lost original currently affects. */
export function lostOriginalScope(store: LayerStore, eventId: string): LostOriginalScopeResult {
  const db = store.db;
  if (!has(db, "inbound_event")) return { outcome: "invalid", reason: "inbound_unavailable", scope: null };
  const event = db.prepare("SELECT id, status, revision, input_seq, content_fingerprint FROM inbound_event WHERE id = ?")
    .get(eventId) as Row | undefined;
  if (!event) return { outcome: "invalid", reason: "unknown_inbound", scope: null };
  const grants: LostOriginalGrant[] = has(db, "control_grant")
    ? (db.prepare("SELECT id, target_id, purpose, expires_at FROM control_grant WHERE state = 'active' ORDER BY target_id, purpose, id")
      .all() as Row[]).map((row) => ({
      id: String(row.id), target: String(row.target_id), purpose: String(row.purpose),
      expiresAt: row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
    })) : [];
  const subscriptions: LostOriginalSubscription[] = has(db, "control_subscription")
    ? (db.prepare("SELECT id, target_id, purpose, kind FROM control_subscription WHERE state = 'active' ORDER BY target_id, purpose, id")
      .all() as Row[]).map((row) => ({
      id: String(row.id), target: String(row.target_id), purpose: String(row.purpose), kind: String(row.kind),
    })) : [];
  const holds: LostOriginalHold[] = has(db, "hold")
    ? (db.prepare("SELECT incident_id, target_id, purpose, reason FROM hold WHERE state = 'active' ORDER BY target_id, purpose, incident_id")
      .all() as Row[]).map((row) => ({
      incidentId: String(row.incident_id), target: String(row.target_id), purpose: String(row.purpose), reason: String(row.reason),
    })) : [];
  const targets = [...new Set([
    ...grants.map((item) => item.target), ...subscriptions.map((item) => item.target), ...holds.map((item) => item.target),
  ])].sort();
  const purposes = [...new Set([
    ...grants.map((item) => item.purpose), ...subscriptions.map((item) => item.purpose), ...holds.map((item) => item.purpose),
  ])].sort();
  const base = {
    eventId, status: String(event.status), revision: Number(event.revision), inputSeq: Number(event.input_seq),
    fingerprint: event.content_fingerprint === null || event.content_fingerprint === undefined ? null : String(event.content_fingerprint),
    grants, subscriptions, holds, affectedTargets: targets, affectedPurposes: purposes,
    counts: { grants: grants.length, subscriptions: subscriptions.length, holds: holds.length, targets: targets.length, purposes: purposes.length },
  };
  const scope: LostOriginalScope = { ...base, scopeFingerprint: sha256(JSON.stringify(base)) };
  return { outcome: "applied", reason: null, scope };
}

export interface RepairTrustedFromSnapshotInput {
  readonly store: LayerStore;
  readonly eventId: string;
  readonly expectedRevision?: number;
  /** Trusted original text; its hash must match the stored fingerprint. */
  readonly text: string;
  readonly source: string;
  readonly fingerprint?: string;
  readonly now?: number;
}

export interface LostOriginalCoreResult {
  readonly outcome: "applied" | "duplicate" | "denied" | "invalid" | "stale";
  readonly reason: string | null;
  readonly affected: LostOriginalScope["counts"] | null;
  readonly revision: number | null;
  readonly action: "repair_trusted" | "continue" | "stop" | "forget" | "global_revoke";
}

function coreOutcome(record: AppliedControlRecord): LostOriginalCoreResult["outcome"] {
  if (record.result === "applied" || record.result === "duplicate" || record.result === "denied"
    || record.result === "invalid" || record.result === "stale") return record.result;
  return "denied";
}

/** Trusted fingerprint repair only. A missing/mismatched fingerprint or a
 * changed event revision is denied before any W03 call. */
export function repairTrustedOriginalFromSnapshot(input: RepairTrustedFromSnapshotInput): LostOriginalCoreResult {
  const now = input.now ?? Date.now();
  const store = input.store;
  if (!input.eventId?.trim() || !input.source?.trim() || typeof input.text !== "string" || input.text.length === 0) {
    return { outcome: "invalid", reason: "trusted_original_required", affected: null, revision: null, action: "repair_trusted" };
  }
  const event = store.db.prepare(
    "SELECT id, status, revision, content_fingerprint FROM inbound_event WHERE id = ?",
  ).get(input.eventId) as Row | undefined;
  if (!event) return { outcome: "invalid", reason: "unknown_inbound", affected: null, revision: null, action: "repair_trusted" };
  if (String(event.status) !== "unverified") {
    return { outcome: "denied", reason: "not_unverified", affected: null, revision: Number(event.revision), action: "repair_trusted" };
  }
  if (input.expectedRevision !== undefined && Number(event.revision) !== input.expectedRevision) {
    return { outcome: "stale", reason: "inbound_revision", affected: null, revision: Number(event.revision), action: "repair_trusted" };
  }
  const stored = String(event.content_fingerprint);
  const textHash = sha256(input.text);
  const matches = textHash === stored || (input.fingerprint !== undefined && input.fingerprint === stored);
  if (!matches) {
    return { outcome: "denied", reason: "original_fingerprint_mismatch", affected: null, revision: Number(event.revision), action: "repair_trusted" };
  }
  const book = new ControlBook(store, { now: () => now });
  const record = book.repairTrustedOriginal({
    eventId: input.eventId, text: input.text, source: input.source,
    ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
    ...(input.fingerprint !== undefined ? { fingerprint: input.fingerprint } : {}),
  });
  return {
    outcome: coreOutcome(record), reason: record.reason, affected: null,
    revision: record.effectiveVersion ?? null, action: "repair_trusted",
  };
}

export type LostOriginalDisposition =
  | {
    readonly kind: "continue";
    readonly target: string;
    readonly purpose: "research" | "opening";
    readonly expiresAt: number;
  }
  | {
    readonly kind: "stop";
    readonly target: string;
    readonly purpose?: ControlPurpose;
  }
  | {
    readonly kind: "forget";
    readonly target: string;
  }
  | {
    readonly kind: "global_revoke";
    /** Must equal the exact `expectedScopeFingerprint` (or "confirm:<fingerprint>"). */
    readonly confirmation: string;
    readonly scopeShown: true;
  };

export interface DisposeLostOriginalInput {
  readonly store: LayerStore;
  readonly eventId: string;
  readonly expectedRevision?: number;
  /** Exact scope fingerprint the owner was shown. */
  readonly expectedScopeFingerprint: string;
  /** The owner's new explicit message and literal excerpt. */
  readonly ownerEventId: string;
  readonly quote: string;
  readonly ownerText: string;
  readonly disposition: LostOriginalDisposition;
  readonly now?: number;
}

function audit(store: LayerStore, input: DisposeLostOriginalInput, scope: LostOriginalScope, result: string, at: number, target: string | null): void {
  store.transaction((tx) => {
    tx.db.exec(MIGRATION_SCHEMA);
    tx.db.prepare(`INSERT OR REPLACE INTO w12_lost_disposition
      (disposition_id, event_id, event_revision, scope_fingerprint, kind, target, result, at)
      VALUES (?,?,?,?,?,?,?,?)`).run(
      sha256(`${input.eventId}|${scope.revision}|${scope.scopeFingerprint}|${input.disposition.kind}|${target ?? ""}`),
      input.eventId, scope.revision, scope.scopeFingerprint, input.disposition.kind, target, result, at,
    );
  });
}

/**
 * Execute one explicit owner disposition against the exact scope snapshot.
 * Scope/version change since `lostOriginalScope` => stale with no mutation.
 */
export function disposeLostOriginal(input: DisposeLostOriginalInput): LostOriginalCoreResult & { readonly forget?: ForgetResult } {
  const now = input.now ?? Date.now();
  const store = input.store;
  const disposition = input.disposition;
  const action = disposition.kind;
  const current = lostOriginalScope(store, input.eventId);
  if (current.outcome !== "applied" || !current.scope) {
    return { outcome: "invalid", reason: current.reason ?? "unknown_inbound", affected: null, revision: null, action };
  }
  const scope = current.scope;
  if (scope.status !== "unverified") {
    return { outcome: "denied", reason: "not_unverified", affected: scope.counts, revision: scope.revision, action };
  }
  if (input.expectedRevision !== undefined && scope.revision !== input.expectedRevision) {
    return { outcome: "stale", reason: "inbound_revision", affected: scope.counts, revision: scope.revision, action };
  }
  if (!input.expectedScopeFingerprint || scope.scopeFingerprint !== input.expectedScopeFingerprint) {
    return { outcome: "stale", reason: "scope_changed", affected: scope.counts, revision: scope.revision, action };
  }
  if (!input.ownerEventId?.trim() || typeof input.quote !== "string" || input.quote.length === 0
    || typeof input.ownerText !== "string" || !input.ownerText.includes(input.quote)) {
    return { outcome: "invalid", reason: "owner_explicit_evidence_required", affected: scope.counts, revision: scope.revision, action };
  }
  if (disposition.kind !== "global_revoke" && disposition.target?.trim() && scope.affectedTargets.length > 0
    && !scope.affectedTargets.includes(disposition.target)) {
    return { outcome: "denied", reason: "target_not_in_scope", affected: scope.counts, revision: scope.revision, action };
  }
  const book = new ControlBook(store, { now: () => now });

  if (disposition.kind === "global_revoke") {
    if (disposition.scopeShown !== true) {
      return { outcome: "denied", reason: "scope_not_shown", affected: scope.counts, revision: scope.revision, action };
    }
    const confirmation = disposition.confirmation;
    if (confirmation !== scope.scopeFingerprint && confirmation !== "confirm:" + scope.scopeFingerprint) {
      return { outcome: "denied", reason: "scope_confirmation_mismatch", affected: scope.counts, revision: scope.revision, action };
    }
    // The ONLY broad path, reached only with an exact matching snapshot.
    const record = book.resolveLostOriginal({
      eventId: input.eventId, expectedRevision: scope.revision, ownerEventId: input.ownerEventId,
      quote: input.quote, ownerText: input.ownerText, scopeShown: true, now,
    });
    audit(store, input, scope, record.result, now, null);
    return { outcome: coreOutcome(record), reason: record.reason, affected: scope.counts, revision: record.effectiveVersion ?? null, action };
  }

  if (disposition.kind === "continue") {
    if (!disposition.target?.trim() || (disposition.purpose !== "research" && disposition.purpose !== "opening")) {
      return { outcome: "invalid", reason: "scoped_target_required", affected: scope.counts, revision: scope.revision, action };
    }
    if (!safeTime(disposition.expiresAt) || disposition.expiresAt <= now) {
      return { outcome: "invalid", reason: "fresh_explicit_expiry_required", affected: scope.counts, revision: scope.revision, action };
    }
    // Scoped grant only: no whole-store revoke, no lost-original resolution.
    const record = book.grant({
      target: disposition.target, purpose: disposition.purpose,
      evidence: { eventId: input.ownerEventId, quote: input.quote },
      ownerText: input.ownerText, expiresAt: disposition.expiresAt, incidentId: "lost_original:" + input.eventId,
    });
    audit(store, input, scope, record.result, now, disposition.target);
    return { outcome: coreOutcome(record), reason: record.reason, affected: scope.counts, revision: record.effectiveVersion ?? null, action };
  }

  if (disposition.kind === "stop") {
    if (!disposition.target?.trim()) {
      return { outcome: "invalid", reason: "scoped_target_required", affected: scope.counts, revision: scope.revision, action };
    }
    const ownerEvent = store.db.prepare("SELECT id, input_seq, received_at FROM inbound_event WHERE id = ?")
      .get(input.ownerEventId) as Row | undefined;
    if (!ownerEvent) {
      return { outcome: "invalid", reason: "owner_event_required", affected: scope.counts, revision: scope.revision, action };
    }
    const results = book.applyControls({
      incidentId: "lost_original:" + input.eventId, eventId: input.ownerEventId,
      inputSeq: Number(ownerEvent.input_seq), receivedAt: Number(ownerEvent.received_at), text: input.ownerText,
      controls: [{ kind: "stop", target: disposition.target, purpose: disposition.purpose ?? "all", quote: input.quote }],
    });
    const record = results[0] ?? { result: "invalid" as const, reason: "stop_not_applied", kind: "stop", target: disposition.target, purpose: null };
    audit(store, input, scope, record.result, now, disposition.target);
    return { outcome: coreOutcome(record), reason: record.reason, affected: scope.counts, revision: null, action };
  }

  if (disposition.kind === "forget") {
    if (!disposition.target?.trim()) {
      return { outcome: "invalid", reason: "scoped_target_required", affected: scope.counts, revision: scope.revision, action };
    }
    const forget = requestForget({
      store, now, targetId: disposition.target, reason: "lost_original_disposition",
    });
    audit(store, input, scope, "applied", now, disposition.target);
    return { outcome: "applied", reason: null, affected: scope.counts, revision: null, action, forget };
  }

  return { outcome: "invalid", reason: "unknown_disposition", affected: scope.counts, revision: scope.revision, action };
}

/** Alias for callers/tests that say "impact". */
export const lostOriginalImpact = lostOriginalScope;
