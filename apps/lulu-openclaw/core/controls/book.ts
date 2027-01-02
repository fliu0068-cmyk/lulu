// Layer-10 W03: purpose matrix, ordered controls, scoped holds, one-time
// clarification, withdrawal/correction/forgetting and unverified repair.
//
// All durable writes happen through the W01 `LayerStore` transaction. W03's
// tables live on the same SQLite connection and are created lazily; W01's
// schema and APIs are not modified. A missing/expired/revoked grant, an
// active hold, an unprocessed input and any explicit prohibition all deny an
// optional action until that specific blocker is resolved.
import { createHash } from "node:crypto";
import { ownerSpan } from "../owner-span.ts";
import type { LayerStore, LayerTx } from "../store/index.ts";
import type { DatabaseSync } from "node:sqlite";
import { controlsSchema } from "./schema.ts";
import { applyTargetForgetTx, rootHasCurrentW06Data } from "./forget-scope.ts";
import {
  CONTROL_PURPOSES, DELEGATION_PURPOSES, REMINDER_PURPOSE,
  type ControlAliasRecord, type ControlCatalog, type ControlLogRecord,
  type ControlProposalInput, type ControlPurpose, type ControlStatus, type ContentRecord, type GrantInput,
  type GrantRecord, type ObservationControlInput, type OpenQuestionInput, type PurposeCheckInput, type PurposeDecision,
  type QuestionAnswerInput, type QuestionContext, type QuestionRecord, type ReleaseHoldInput, type RepairLostInput,
  type RepairTrustedInput, type RestrictionRecord, type SkipRecord, type SubscriptionRecord,
  type UnresolvedInput, type ClarificationRequest, type AppliedControlRecord,
  type DelegationInput, type DelegationDecisionRecord, type DelegationReviewInput,
  type RegistrationRecord, type RegistrationClaimInput, type RegistrationClaimResult,
  type RegistrationSettleInput, type RegistrationResult, type RegistrationRequeueInput,
  type RegistrationConsumeInput, type RegistrationConsumeResult,
  type LostOriginalScopeRequest, type LostOriginalScopePreview, type RepairLostScopedInput,
  type AffectedScopeCounts,
} from "./types.ts";

type Row = Record<string, unknown>;

export function digest(...items: (string | number | null | undefined)[]): string {
  return createHash("sha256").update(JSON.stringify(items)).digest("hex");
}

function str(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function num(value: unknown): number {
  return Number(value ?? 0);
}

function maybeNum(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

export function isManagedPurpose(value: unknown): value is ControlPurpose {
  return typeof value === "string" && (CONTROL_PURPOSES as readonly string[]).includes(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function hasControlsSchema(db: DatabaseSync): boolean {
  try {
    return !!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='control_meta'").get();
  } catch {
    return false;
  }
}

function ensureSchema(db: DatabaseSync): void {
  db.exec(controlsSchema);
}

function hasTable(db: DatabaseSync, name: string): boolean {
  try {
    return !!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name = ?").get(name);
  } catch {
    return false;
  }
}

function literalQuote(text: string | undefined, quote: string): boolean {
  if (!nonEmpty(quote)) return false;
  if (text === undefined) return true;
  const start = text.indexOf(quote);
  if (start < 0 || start !== text.lastIndexOf(quote)) return false;
  return ownerSpan(text, [start, start + quote.length]);
}

function currentRevision(tx: LayerTx): number {
  const row = tx.db.prepare("SELECT revision FROM control_meta WHERE id = 1").get() as Row | undefined;
  return num(row?.revision);
}

function bumpRevision(tx: LayerTx): number {
  tx.db.prepare("UPDATE control_meta SET revision = revision + 1 WHERE id = 1").run();
  tx.bumpControlRevision();
  return currentRevision(tx);
}

function insertLog(
  tx: LayerTx, at: number, entry: {
    incidentId: string; eventId?: string | null; inputSeq?: number | null; ordinal?: number;
    action: string; targetId?: string | null; sourceTarget?: string | null; purpose?: string | null;
    effectiveVersion?: number; result: string; reason?: string | null; forgotten?: boolean;
  },
): void {
  tx.db.prepare(`INSERT INTO control_log
    (incident_id, event_id, input_seq, ordinal, action, target_id, source_target, purpose,
     effective_version, result, reason, created_at, forgotten)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    entry.incidentId, entry.eventId ?? null, entry.inputSeq ?? null, entry.ordinal ?? 0, entry.action,
    entry.targetId ?? null, entry.sourceTarget ?? null, entry.purpose ?? null,
    entry.effectiveVersion ?? currentRevision(tx), entry.result, entry.reason ?? null, at,
    entry.forgotten ? 1 : 0,
  );
}

function record(
  kind: string, target: string | null, purpose: string | null,
  result: AppliedControlRecord["result"], reason: string | null, effectiveVersion?: number,
): AppliedControlRecord {
  return { kind, target, purpose, result, reason, ...(effectiveVersion !== undefined ? { effectiveVersion } : {}) };
}

function knownCatalogTarget(catalog: ControlCatalog | undefined, target: string): boolean {
  if (!catalog) return true;
  return catalog.targets.some((entry) => entry.id === target)
    || catalog.globalTargets.includes(target) || catalog.newSlots.includes(target);
}

/** Global catalog targets and the explicit wildcard share the same hold scope. */
function scopeHoldTarget(raw: string, catalog: ControlCatalog | undefined): string {
  return raw === "*" || (catalog !== undefined && catalog.globalTargets.includes(raw)) ? "*" : raw;
}

type ResolvedTarget =
  | { ok: true; target: string }
  | { ok: false; reason: string; target?: string };

function resolveTarget(
  tx: LayerTx, raw: string, kind: string, newLabel: string | undefined,
  catalog: ControlCatalog | undefined, at: number, eventId: string,
): ResolvedTarget {
  if (!nonEmpty(raw)) return { ok: false, reason: "empty_target" };
  if (raw === "*") return { ok: true, target: "*" };
  if (!catalog) return { ok: true, target: raw };
  if (catalog.globalTargets.includes(raw)) return { ok: true, target: "*" };
  if (catalog.targets.some((entry) => entry.id === raw)) return { ok: true, target: raw };
  const existingTarget = tx.db.prepare(
    "SELECT to_target FROM control_target_map WHERE to_target = ? AND state = 'active' LIMIT 1",
  ).get(raw) as Row | undefined;
  if (existingTarget) return { ok: true, target: raw };
  if (catalog.newSlots.includes(raw)) {
    if (kind !== "watch" && kind !== "followup" && kind !== "delegate") {
      return { ok: false, reason: "new_slot_only_watch" };
    }
    if (!nonEmpty(newLabel)) return { ok: false, reason: "new_label_required" };
    // Event-local: the slot is bound to this scope/binding/event/slot/label and
    // never becomes a permanent alias for later messages.
    const mapped = "evt." + digest("lulu-event-slot-target-v1", tx.scopeRef, tx.bindingEpoch, eventId, raw, newLabel).slice(0, 24);
    const prior = tx.db.prepare(
      "SELECT * FROM control_event_slot WHERE scope_ref = ? AND binding_epoch = ? AND event_id = ? AND slot = ?",
    ).get(tx.scopeRef, tx.bindingEpoch, eventId, raw) as Row | undefined;
    if (prior) {
      if (String(prior.target_id) !== mapped) {
        return { ok: false, reason: "slot_already_used", target: String(prior.target_id) };
      }
      return { ok: true, target: mapped };
    }
    tx.db.prepare(`INSERT INTO control_event_slot
      (scope_ref, binding_epoch, event_id, slot, target_id, label, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(tx.scopeRef, tx.bindingEpoch, eventId, raw, mapped, newLabel, at);
    return { ok: true, target: mapped };
  }
  return { ok: false, reason: "unknown_target" };
}

function knownPreviousTarget(tx: LayerTx, raw: string, catalog: ControlCatalog | undefined): boolean {
  if (!nonEmpty(raw)) return false;
  if (!catalog) return true;
  if (catalog.targets.some((entry) => entry.id === raw)) return true;
  return !!tx.db.prepare(
    "SELECT 1 AS ok FROM control_target_map WHERE to_target = ? AND state = 'active' LIMIT 1",
  ).get(raw);
}

/** All explicit target relations that may carry a *restriction* (never a grant). */
function expandTargets(tx: LayerTx, target: string): string[] {
  const out = new Set<string>([target]);
  if (!hasControlsSchema(tx.db)) return [...out];
  for (let round = 0; round < 8; round++) {
    let changed = false;
    for (const row of tx.db.prepare(
      "SELECT from_target, to_target, kind FROM control_target_map WHERE state = 'active'",
    ).all() as Row[]) {
      const from = String(row.from_target);
      const to = String(row.to_target);
      const kind = String(row.kind);
      const add = (value: string) => { if (!out.has(value)) { out.add(value); changed = true; } };
      if (kind === "alias" || kind === "slot") {
        if (out.has(from)) add(to);
        if (out.has(to)) add(from);
      } else if (kind === "replace") {
        // A corrected target keeps the old target's restrictions; the old
        // target does not inherit the new target's later decisions.
        if (out.has(to)) add(from);
      }
    }
    if (!changed) break;
  }
  return [...out];
}

function linkEvidence(tx: LayerTx, target: string, eventId: string, purpose: string, at: number): void {
  if (!nonEmpty(eventId)) return;
  tx.db.prepare(`INSERT OR IGNORE INTO control_evidence_link(target_id, root_id, purpose, created_at)
    VALUES (?, ?, ?, ?)`).run(target, eventId, purpose, at);
}

function grantRow(row: Row): GrantRecord {
  return {
    targetId: String(row.target_id), purpose: String(row.purpose),
    state: row.state as GrantRecord["state"], version: num(row.version),
    eventId: str(row.event_id), quoteSpan: str(row.quote_span), grantedAt: num(row.granted_at),
    expiresAt: maybeNum(row.expires_at), revokedReason: str(row.revoked_reason),
    termKind: "legacy", termSource: "legacy", nextReviewAt: null,
    reviewIntervalMs: null, basis: null, decisionId: null,
  };
}

function grantRowWithTerm(db: DatabaseSync, row: Row): GrantRecord {
  const base = grantRow(row);
  if (!hasTable(db, "control_grant_term")) return base;
  const term = db.prepare("SELECT * FROM control_grant_term WHERE grant_id = ?").get(String(row.id)) as Row | undefined;
  if (!term) return base;
  return {
    ...base,
    termKind: term.term_kind === "until_cancelled" ? "until_cancelled" : "fixed",
    termSource: term.term_source === "until_cancelled" ? "until_cancelled"
      : term.term_source === "default_short" ? "default_short" : "explicit",
    nextReviewAt: maybeNum(term.next_review_at), reviewIntervalMs: maybeNum(term.review_interval_ms),
    basis: str(term.basis), decisionId: str(term.decision_id),
  };
}

function upsertGrantTerm(
  tx: LayerTx, grantId: string,
  term: {
    termKind: "fixed" | "until_cancelled"; termSource: "explicit" | "default_short" | "until_cancelled";
    nextReviewAt: number | null; reviewIntervalMs: number | null; basis: string | null; decisionId: string | null;
  },
  at: number,
): void {
  tx.db.prepare(`INSERT INTO control_grant_term
    (grant_id, term_kind, term_source, next_review_at, review_interval_ms, basis, decision_id, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(grant_id) DO UPDATE SET term_kind = excluded.term_kind, term_source = excluded.term_source,
      next_review_at = excluded.next_review_at, review_interval_ms = excluded.review_interval_ms,
      basis = excluded.basis, decision_id = excluded.decision_id, updated_at = excluded.updated_at`).run(
    grantId, term.termKind, term.termSource, term.nextReviewAt, term.reviewIntervalMs, term.basis,
    term.decisionId, at,
  );
}

function restrictionRow(row: Row): RestrictionRecord {
  return {
    id: String(row.id), incidentId: String(row.incident_id), eventId: str(row.event_id),
    inputSeq: maybeNum(row.input_seq), targetId: String(row.target_id), purpose: String(row.purpose),
    kind: row.kind as RestrictionRecord["kind"], state: row.state as RestrictionRecord["state"],
    reason: String(row.reason), version: num(row.version), effectiveAt: num(row.effective_at),
    expiresAt: maybeNum(row.expires_at),
  };
}

function subscriptionRow(row: Row): SubscriptionRecord {
  return {
    targetId: String(row.target_id), purpose: String(row.purpose), kind: row.kind as SubscriptionRecord["kind"],
    state: row.state as SubscriptionRecord["state"], label: str(row.label), eventId: str(row.event_id),
    expiresAt: maybeNum(row.expires_at), version: num(row.version),
  };
}

function skipRow(row: Row): SkipRecord {
  return {
    targetId: String(row.target_id), purpose: String(row.purpose), contentKey: String(row.content_key),
    eventId: str(row.event_id), state: row.state as SkipRecord["state"],
  };
}

function contentRow(row: Row): ContentRecord {
  return {
    targetId: String(row.target_id), purpose: String(row.purpose), contentKey: String(row.content_key),
    state: row.state as ContentRecord["state"], contentEventId: str(row.content_event_id),
    effectiveVersion: str(row.effective_version), version: num(row.version),
  };
}

function questionRow(row: Row): QuestionRecord {
  return {
    id: String(row.id), incidentId: String(row.incident_id), eventId: String(row.event_id),
    targetId: String(row.target_id), purpose: String(row.purpose), reason: String(row.reason),
    action: row.action as QuestionRecord["action"], yesMeaning: row.yes_meaning as QuestionRecord["yesMeaning"],
    noMeaning: row.no_meaning as QuestionRecord["noMeaning"], contentKey: str(row.content_key),
    questionVersion: num(row.question_version), state: row.state as QuestionRecord["state"],
    choice: str(row.choice), ownerEventId: str(row.owner_event_id), claimedAt: maybeNum(row.claimed_at),
    askedAt: maybeNum(row.asked_at), expiresAt: maybeNum(row.expires_at),
  };
}

function logRow(row: Row): ControlLogRecord {
  return {
    id: num(row.id), incidentId: String(row.incident_id), eventId: str(row.event_id),
    inputSeq: maybeNum(row.input_seq), ordinal: num(row.ordinal), action: String(row.action),
    targetId: str(row.target_id), sourceTarget: str(row.source_target), purpose: str(row.purpose),
    effectiveVersion: num(row.effective_version), result: String(row.result), reason: str(row.reason),
    createdAt: num(row.created_at), forgotten: num(row.forgotten) === 1,
  };
}

// ---- read-only evaluation (works on a read-only connection) -----------------

function grantStatus(
  db: DatabaseSync, target: string, purpose: string, now: number,
): { grant: GrantRecord | null; reason: string | null } {
  if (!hasControlsSchema(db)) return { grant: null, reason: "grant_missing" };
  const rows = db.prepare(
    "SELECT * FROM control_grant WHERE target_id = ? AND purpose IN (?, 'all') ORDER BY CASE purpose WHEN ? THEN 0 ELSE 1 END",
  ).all(target, purpose, purpose) as Row[];
  if (!rows.length) return { grant: null, reason: "grant_missing" };
  let sawExpired = false;
  let sawRevoked = false;
  let sawForgotten = false;
  for (const row of rows) {
    const grant = grantRowWithTerm(db, row);
    if (grant.state === "active") {
      if (grant.expiresAt !== null && now >= grant.expiresAt) { sawExpired = true; continue; }
      return { grant, reason: null };
    }
    if (grant.state === "revoked") sawRevoked = true;
    if (grant.state === "forgotten") sawForgotten = true;
  }
  return {
    grant: null,
    reason: sawExpired ? "grant_expired" : sawRevoked ? "grant_revoked" : sawForgotten ? "grant_forgotten" : "grant_missing",
  };
}

function holdBlocks(tx: { db: DatabaseSync }, hold: Row): boolean {
  const reason = String(hold.reason);
  if (reason.startsWith("verified_control:")) {
    const kind = reason.slice("verified_control:".length);
    if (["stop", "pause", "forget", "correct"].includes(kind) && hasControlsSchema(tx.db)) {
      const handled = tx.db.prepare(
        "SELECT 1 AS ok FROM control_log WHERE incident_id = ? AND action = ? AND result = 'applied' LIMIT 1",
      ).get(String(hold.incident_id), kind);
      if (handled) return false;
    }
  }
  return true;
}

function evaluateWithDb(
  db: DatabaseSync, input: PurposeCheckInput, now: number, scopeRef: string, bindingEpoch: string,
): PurposeDecision {
  const base: PurposeDecision = {
    allowed: false, outcome: "denied", reason: null, nextCondition: null,
    target: input.target, purpose: input.purpose, contentKey: input.contentKey ?? null,
    grant: null, holds: [], restrictions: [],
  };
  if (input.scopeRef !== undefined && input.scopeRef !== scopeRef) {
    return { ...base, reason: "identity_mismatch", nextCondition: "verified_owner_binding" };
  }
  if (input.bindingEpoch !== undefined && input.bindingEpoch !== bindingEpoch) {
    return { ...base, reason: "identity_mismatch", nextCondition: "verified_owner_binding" };
  }
  if (input.purpose === REMINDER_PURPOSE) {
    return { ...base, reason: "purpose_not_managed", nextCondition: "explicit_reminder_path" };
  }
  if (!isManagedPurpose(input.purpose)) {
    return { ...base, reason: "purpose_not_managed", nextCondition: null };
  }
  const purpose = input.purpose;
  const schema = hasControlsSchema(db);
  let expanded: string[] = [input.target];
  if (schema) {
    expanded = expandTargets({ db } as LayerTx, input.target);
  }

  // An insufficiently processed input could contain a withdrawal or a global
  // stop. Unless its verified scope proves otherwise, optional actions wait.
  const statuses = db.prepare("SELECT status, count(*) AS n FROM inbound_event GROUP BY status").all() as Row[];
  let pending = 0;
  let unverified = 0;
  for (const row of statuses) {
    if (row.status === "applied") continue;
    pending += num(row.n);
    if (row.status === "unverified") unverified += num(row.n);
  }
  if (unverified > 0) {
    return { ...base, reason: "unverified_input_pending", nextCondition: "repair_unverified" };
  }
  if (pending > 0) {
    return { ...base, reason: "pending_input", nextCondition: "observe_or_repair" };
  }

  const matchingHolds: PurposeDecision["holds"] = [];
  for (const row of db.prepare("SELECT * FROM hold WHERE state = 'active'").all() as Row[]) {
    const target = String(row.target_id);
    const holdPurpose = String(row.purpose);
    if (holdPurpose !== purpose && holdPurpose !== "all") continue;
    const targetMatch = target === "*" || expanded.includes(target)
      || (input.contentKey !== undefined && target === input.contentKey);
    if (!targetMatch) continue;
    if (!holdBlocks({ db }, row)) continue;
    matchingHolds.push({
      targetId: target, purpose: holdPurpose, reason: String(row.reason), incidentId: String(row.incident_id),
    });
  }
  if (matchingHolds.length) {
    return {
      ...base, reason: "hold:" + matchingHolds[0]!.reason, nextCondition: "clarify_or_resolve",
      holds: matchingHolds,
    };
  }

  const matchingRestrictions: RestrictionRecord[] = [];
  if (schema) {
    for (const row of db.prepare("SELECT * FROM control_restriction WHERE state = 'active'").all() as Row[]) {
      const restriction = restrictionRow(row);
      if (restriction.expiresAt !== null && now >= restriction.expiresAt) continue;
      if (restriction.purpose !== purpose && restriction.purpose !== "all") continue;
      if (restriction.targetId !== "*" && !expanded.includes(restriction.targetId)) continue;
      matchingRestrictions.push(restriction);
    }
  }
  if (matchingRestrictions.length) {
    const first = matchingRestrictions[0]!;
    return {
      ...base, reason: "restricted:" + first.kind,
      nextCondition: first.expiresAt !== null ? "recheck_after:" + first.expiresAt : "resume_or_new_grant",
      restrictions: matchingRestrictions,
    };
  }

  if (schema && input.contentKey !== undefined) {
    const skipped = db.prepare(
      "SELECT * FROM control_skip WHERE content_key = ? AND state = 'active'",
    ).all(input.contentKey) as Row[];
    for (const row of skipped) {
      const item = skipRow(row);
      if (item.purpose !== purpose && item.purpose !== "all") continue;
      if (!expanded.includes(item.targetId) && item.targetId !== "*") continue;
      return { ...base, reason: "skipped_once", nextCondition: "new_content_instance", grant: null };
    }
    const invalid = db.prepare(
      "SELECT 1 AS ok FROM control_content WHERE content_key = ? AND state = 'invalidated' LIMIT 1",
    ).get(input.contentKey);
    if (invalid) {
      return { ...base, reason: "content_invalidated", nextCondition: "new_content_instance" };
    }
  }

  const grant = grantStatus(db, input.target, purpose, now);
  if (!grant.grant) {
    const next = grant.reason === "grant_expired" ? "new_grant" : "new_grant";
    return { ...base, reason: grant.reason, nextCondition: next };
  }
  return {
    ...base, allowed: true, outcome: "applied", reason: "granted", nextCondition: null,
    grant: grant.grant, holds: matchingHolds, restrictions: matchingRestrictions,
  };
}

// ---- write primitives (inside a W01 transaction) ----------------------------

interface SingleContext {
  incidentId: string;
  eventId: string;
  inputSeq: number;
  receivedAt: number;
  now: number;
  ordinal: number;
  text?: string;
  catalog?: ControlCatalog;
  contentKey?: string;
  contentInstance?: (target: string, purpose: string) => string | undefined;
  beforeForgetCommit?: (forget: {
    readonly target: string; readonly purpose: string;
    readonly revokedRootIds: readonly string[]; readonly forgetTargets: readonly string[];
  }) => void;
}

function linkTarget(tx: LayerTx, target: string, ctx: SingleContext): void {
  linkEvidence(tx, target, ctx.eventId, "control", ctx.now);
}

function invalidateContent(
  tx: LayerTx, target: string, purpose: string, at: number, reason: string, contentKey?: string,
): void {
  const targets = expandTargets(tx, target);
  const rows = tx.db.prepare("SELECT * FROM control_content WHERE state = 'current'").all() as Row[];
  for (const row of rows) {
    const item = contentRow(row);
    if (contentKey !== undefined && item.contentKey !== contentKey) continue;
    if (contentKey === undefined) {
      if (purpose !== "all" && item.purpose !== purpose && item.purpose !== "all") continue;
      if (target !== "*" && !targets.includes(item.targetId) && item.targetId !== "*") continue;
    }
    tx.db.prepare("UPDATE control_content SET state = 'invalidated', version = version + 1, updated_at = ? WHERE id = ?")
      .run(at, String(row.id));
    const contentEventId = item.contentEventId ?? item.contentKey;
    tx.db.prepare(`UPDATE draft SET state = 'invalidated', reason = ?, revision = revision + 1, updated_at = ?
      WHERE state = 'open' AND content_event_id = ?`).run(reason, at, contentEventId);
  }
}

function revokeGrants(
  tx: LayerTx, target: string, purpose: string, reason: string, at: number,
): number {
  const rows = tx.db.prepare("SELECT * FROM control_grant WHERE state = 'active'").all() as Row[];
  let changed = 0;
  for (const row of rows) {
    const item = grantRow(row);
    if (target !== "*" && item.targetId !== target) continue;
    // Stopping one purpose revokes that purpose's grant. A broad "all"
    // grant stays intact for its other purposes; the active restriction
    // already blocks the stopped purpose.
    if (purpose !== "all" && item.purpose !== purpose) continue;
    tx.db.prepare(`UPDATE control_grant SET state = 'revoked', version = version + 1,
      revoked_at = ?, revoked_reason = ?, updated_at = ? WHERE id = ?`)
      .run(at, reason, at, String(row.id));
    changed++;
  }
  return changed;
}

function releaseHoldsFor(
  tx: LayerTx, target: string, purpose: string, at: number, reasonPrefix?: string,
): void {
  const rows = tx.db.prepare("SELECT * FROM hold WHERE state = 'active'").all() as Row[];
  for (const row of rows) {
    if (String(row.target_id) !== target) continue;
    if (purpose !== "all" && String(row.purpose) !== purpose && String(row.purpose) !== "all") continue;
    const reason = String(row.reason);
    if (reasonPrefix !== undefined && !reason.startsWith(reasonPrefix)) continue;
    tx.db.prepare("UPDATE hold SET state = 'released', updated_at = ? WHERE id = ?").run(at, String(row.id));
  }
}

/**
 * Release only the protective holds belonging to the answered question's own
 * observation: its original target placeholder (for an observation-generated
 * skip question W02 writes the ambiguity there), its exact hold target
 * (content key for skip) and no other event's hold on the same target.
 */
function releaseQuestionHolds(tx: LayerTx, question: QuestionRecord, at: number): void {
  const targets = new Set<string>([question.targetId]);
  if (question.contentKey) targets.add(question.contentKey);
  const rows = tx.db.prepare(
    "SELECT * FROM hold WHERE state = 'active' AND incident_id = ?",
  ).all(question.incidentId) as Row[];
  for (const row of rows) {
    if (!targets.has(String(row.target_id))) continue;
    if (String(row.purpose) !== question.purpose && String(row.purpose) !== "all") continue;
    const reason = String(row.reason);
    if (reason !== "clarification_pending" && reason !== question.reason) continue;
    tx.db.prepare("UPDATE hold SET state = 'released', updated_at = ? WHERE id = ?")
      .run(at, String(row.id));
  }
}

function upsertRestriction(
  tx: LayerTx, ctx: SingleContext & { target: string; purpose: string; kind: "stop" | "pause"; reason: string; expiresAt?: number },
): { outcome: "applied" | "duplicate"; version: number } {
  const existing = tx.db.prepare(
    "SELECT * FROM control_restriction WHERE incident_id = ? AND target_id = ? AND purpose = ? AND kind = ?",
  ).get(ctx.incidentId, ctx.target, ctx.purpose, ctx.kind) as Row | undefined;
  if (existing) {
    if (existing.state !== "active") {
      tx.db.prepare(`UPDATE control_restriction SET state = 'active', reason = ?, expires_at = ?, input_seq = ?,
        event_id = ?, version = version + 1, updated_at = ? WHERE id = ?`).run(
        ctx.reason, ctx.expiresAt ?? null, ctx.inputSeq, ctx.eventId, ctx.now, String(existing.id),
      );
      return { outcome: "applied", version: num(existing.version) + 1 };
    }
    tx.db.prepare("UPDATE control_restriction SET reason = ?, expires_at = ?, updated_at = ? WHERE id = ?")
      .run(ctx.reason, ctx.expiresAt ?? maybeNum(existing.expires_at), ctx.now, String(existing.id));
    return { outcome: "duplicate", version: num(existing.version) };
  }
  const id = digest("lulu-control-restriction-v1", tx.scopeRef, tx.bindingEpoch, ctx.incidentId, ctx.target, ctx.purpose, ctx.kind);
  const maxRow = tx.db.prepare(
    "SELECT max(version) AS n FROM control_restriction WHERE target_id = ? AND purpose = ? AND kind = ?",
  ).get(ctx.target, ctx.purpose, ctx.kind) as Row | undefined;
  const version = num(maxRow?.n) + 1;
  tx.db.prepare(`INSERT INTO control_restriction
    (id, incident_id, event_id, input_seq, target_id, purpose, kind, state, reason, version,
     created_at, updated_at, effective_at, expires_at)
    VALUES (?,?,?,?,?,?,?, 'active', ?, ?, ?, ?, ?, ?)`).run(
    id, ctx.incidentId, ctx.eventId, ctx.inputSeq, ctx.target, ctx.purpose, ctx.kind,
    ctx.reason, version, ctx.now, ctx.now, ctx.now, ctx.expiresAt ?? null,
  );
  return { outcome: "applied", version };
}

function skipContent(
  tx: LayerTx, ctx: SingleContext & { target: string; purpose: string }, contentKey: string, quote: string,
): boolean {
  const existing = tx.db.prepare(
    "SELECT * FROM control_skip WHERE target_id = ? AND purpose = ? AND content_key = ?",
  ).get(ctx.target, ctx.purpose, contentKey) as Row | undefined;
  if (existing) {
    if (existing.state === "active") return false;
    tx.db.prepare("UPDATE control_skip SET state = 'active', event_id = ?, incident_id = ?, quote_span = ?, updated_at = ? WHERE id = ?")
      .run(ctx.eventId, ctx.incidentId, quote, ctx.now, String(existing.id));
  } else {
    const id = digest("lulu-control-skip-v1", tx.scopeRef, tx.bindingEpoch, ctx.target, ctx.purpose, contentKey);
    tx.db.prepare(`INSERT INTO control_skip
      (id, target_id, purpose, content_key, incident_id, event_id, quote_span, state, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?, 'active', ?, ?)`).run(
      id, ctx.target, ctx.purpose, contentKey, ctx.incidentId, ctx.eventId, quote, ctx.now, ctx.now,
    );
  }
  invalidateContent(tx, ctx.target, ctx.purpose, ctx.now, "skip_once:" + ctx.incidentId, contentKey);
  return true;
}

function revokeRootsForTargets(tx: LayerTx, targets: string[], reason: string): void {
  if (!hasControlsSchema(tx.db)) return;
  const targetSet = new Set(targets);
  const roots = tx.db.prepare("SELECT DISTINCT root_id FROM control_evidence_link").all() as Row[];
  for (const row of roots) {
    const root = String(row.root_id);
    const links = tx.db.prepare("SELECT DISTINCT target_id FROM control_evidence_link WHERE root_id = ?").all(root) as Row[];
    const linked = links.map((entry) => String(entry.target_id));
    const touches = linked.some((target) => target === "*" || targetSet.has(target));
    if (!touches) continue;
    const shared = linked.some((target) => target !== "*" && !targetSet.has(target));
    if (shared || rootHasCurrentW06Data(tx.db, root)) {
      tx.enqueueTask("recompute", "control_target", targets[0]!, 0, reason + "_shared_root");
      continue;
    }
    tx.revoke({ targetType: "evidence_root", targetId: root, reason });
  }
}

function applySingleControl(
  tx: LayerTx, ctx: SingleContext, control: ControlProposalInput, sourceTargetRaw: string,
): AppliedControlRecord {
  const at = ctx.now;
  const purpose = control.purpose;
  if (!nonEmpty(control.quote) || !literalQuote(ctx.text, control.quote)) {
    // A control whose excerpt is not the owner's own unique literal text is
    // never authority. Keep the potentially affected scope protected.
    const failTarget = nonEmpty(control.target) ? scopeHoldTarget(control.target, ctx.catalog) : "*";
    tx.putHold({ incidentId: ctx.incidentId, targetId: failTarget, purpose: isManagedPurpose(purpose) ? purpose : "all", reason: "unverified_quote" });
    insertLog(tx, at, {
      incidentId: ctx.incidentId, eventId: ctx.eventId, inputSeq: ctx.inputSeq, ordinal: ctx.ordinal,
      action: control.kind, targetId: failTarget, sourceTarget: sourceTargetRaw, purpose,
      result: "invalid", reason: "quote_not_owner_literal",
    });
    return record(control.kind, failTarget, purpose, "invalid", "quote_not_owner_literal");
  }
  if (!isManagedPurpose(purpose)) {
    insertLog(tx, at, {
      incidentId: ctx.incidentId, eventId: ctx.eventId, inputSeq: ctx.inputSeq, ordinal: ctx.ordinal,
      action: control.kind, targetId: control.target, sourceTarget: sourceTargetRaw, purpose,
      result: "invalid", reason: "purpose_not_managed",
    });
    return record(control.kind, control.target, purpose, "invalid", "purpose_not_managed");
  }
  const resolved = resolveTarget(tx, control.target, control.kind, control.new_label, ctx.catalog, at, ctx.eventId);
  if (!resolved.ok) {
    // A technical target/slot conflict is local: never widen it to a global `*` stop.
    const failTarget = resolved.target ?? control.target;
    tx.putHold({ incidentId: ctx.incidentId, targetId: failTarget, purpose, reason: "control_target:" + resolved.reason });
    insertLog(tx, at, {
      incidentId: ctx.incidentId, eventId: ctx.eventId, inputSeq: ctx.inputSeq, ordinal: ctx.ordinal,
      action: control.kind, targetId: failTarget, sourceTarget: sourceTargetRaw, purpose,
      result: "denied", reason: resolved.reason,
    });
    return record(control.kind, failTarget, purpose, "denied", resolved.reason);
  }
  const target = resolved.target;
  linkTarget(tx, target, ctx);

  if (control.kind === "correct" && !knownPreviousTarget(tx, control.previous ?? "", ctx.catalog)) {
    tx.putHold({ incidentId: ctx.incidentId, targetId: target, purpose: "all", reason: "control_correct_unknown_previous" });
    insertLog(tx, at, {
      incidentId: ctx.incidentId, eventId: ctx.eventId, inputSeq: ctx.inputSeq, ordinal: ctx.ordinal,
      action: control.kind, targetId: target, sourceTarget: sourceTargetRaw, purpose,
      result: "denied", reason: "unknown_previous_target",
    });
    return record(control.kind, target, purpose, "denied", "unknown_previous_target");
  }

  if (control.kind === "watch" || control.kind === "followup") {
    const existing = tx.db.prepare(
      "SELECT * FROM control_subscription WHERE target_id = ? AND kind = ? AND purpose = ?",
    ).get(target, control.kind, purpose) as Row | undefined;
    const id = existing ? String(existing.id)
      : digest("lulu-control-subscription-v1", tx.scopeRef, tx.bindingEpoch, target, control.kind, purpose);
    const activeRestriction = tx.db.prepare(
      `SELECT 1 AS ok FROM control_restriction WHERE state = 'active' AND target_id = ?
        AND (purpose = ? OR purpose = 'all') AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`,
    ).get(target, purpose, at);
    const state = activeRestriction ? "stopped" : "active";
    if (existing) {
      tx.db.prepare(`UPDATE control_subscription SET state = ?, label = COALESCE(?, label), slot = COALESCE(?, slot),
        event_id = ?, incident_id = ?, quote_span = ?, version = version + 1, expires_at = ?, updated_at = ? WHERE id = ?`)
        .run(state, control.new_label ?? null, control.target, ctx.eventId, ctx.incidentId, control.quote,
          control.until ?? maybeNum(existing.expires_at), at, id);
    } else {
      tx.db.prepare(`INSERT INTO control_subscription
        (id, target_id, purpose, kind, state, label, slot, event_id, incident_id, quote_span, version, expires_at, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?,?)`).run(
        id, target, purpose, control.kind, state, control.new_label ?? null, control.target, ctx.eventId,
        ctx.incidentId, control.quote, control.until ?? null, at, at,
      );
    }
    const version = bumpRevision(tx);
    insertLog(tx, at, {
      incidentId: ctx.incidentId, eventId: ctx.eventId, inputSeq: ctx.inputSeq, ordinal: ctx.ordinal,
      action: control.kind, targetId: target, sourceTarget: sourceTargetRaw, purpose,
      effectiveVersion: version, result: "applied", reason: null,
    });
    return record(control.kind, target, purpose, "applied", null, version);
  }

  if (control.kind === "stop" || control.kind === "pause") {
    const expiresAt = control.until;
    if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= ctx.receivedAt)) {
      insertLog(tx, at, {
        incidentId: ctx.incidentId, eventId: ctx.eventId, inputSeq: ctx.inputSeq, ordinal: ctx.ordinal,
        action: control.kind, targetId: target, sourceTarget: sourceTargetRaw, purpose,
        result: "invalid", reason: "invalid_until",
      });
      return record(control.kind, target, purpose, "invalid", "invalid_until");
    }
    if (target === "*") {
      // A global request is never narrowed to a recent item.
    }
    const restriction = upsertRestriction(tx, {
      ...ctx, target, purpose, kind: control.kind, reason: "owner:" + control.kind, expiresAt,
    });
    if (control.kind === "stop" && expiresAt === undefined) {
      revokeGrants(tx, target, purpose, "stop", at);
    }
    invalidateContent(tx, target, purpose, at, "control:" + control.kind);
    if (control.kind === "stop") {
      const rows = tx.db.prepare("SELECT * FROM control_subscription WHERE state = 'active'").all() as Row[];
      for (const row of rows) {
        const item = subscriptionRow(row);
        if (target !== "*" && !expandTargets(tx, target).includes(item.targetId)) continue;
        if (purpose !== "all" && item.purpose !== purpose && item.purpose !== "all") continue;
        tx.db.prepare("UPDATE control_subscription SET state = 'stopped', version = version + 1, updated_at = ? WHERE id = ?")
          .run(at, String(row.id));
      }
      // Withdrawal/stop blocks handed-off registration work before any
      // recompute; W08 can no longer register or settle research.
      blockRegistrationsFor(tx, target, purpose, "control:stop:" + ctx.incidentId, at);
    }
    tx.enqueueTask("recompute", "control_target", target, 0, "control:" + control.kind + ":" + ctx.incidentId);
    const version = bumpRevision(tx);
    insertLog(tx, at, {
      incidentId: ctx.incidentId, eventId: ctx.eventId, inputSeq: ctx.inputSeq, ordinal: ctx.ordinal,
      action: control.kind, targetId: target, sourceTarget: sourceTargetRaw, purpose,
      effectiveVersion: version, result: restriction.outcome === "duplicate" ? "duplicate" : "applied", reason: null,
    });
    return record(control.kind, target, purpose, restriction.outcome, null, version);
  }

  if (control.kind === "skip_once") {
    let contentKey = ctx.contentKey;
    if (!contentKey && ctx.contentInstance) contentKey = ctx.contentInstance(target, purpose);
    if (!contentKey) {
      const current = tx.db.prepare(
        "SELECT content_key FROM control_content WHERE target_id = ? AND (purpose = ? OR purpose = 'all') AND state = 'current'",
      ).get(target, purpose) as Row | undefined;
      contentKey = str(current?.content_key) ?? undefined;
    }
    if (!contentKey) {
      tx.putHold({ incidentId: ctx.incidentId, targetId: target, purpose, reason: "skip_once_content_unknown" });
      insertLog(tx, at, {
        incidentId: ctx.incidentId, eventId: ctx.eventId, inputSeq: ctx.inputSeq, ordinal: ctx.ordinal,
        action: control.kind, targetId: target, sourceTarget: sourceTargetRaw, purpose,
        result: "held", reason: "skip_once_content_unknown",
      });
      return record(control.kind, target, purpose, "held", "skip_once_content_unknown");
    }
    const changed = skipContent(tx, { ...ctx, target, purpose }, contentKey, control.quote);
    if (changed) bumpRevision(tx);
    insertLog(tx, at, {
      incidentId: ctx.incidentId, eventId: ctx.eventId, inputSeq: ctx.inputSeq, ordinal: ctx.ordinal,
      action: control.kind, targetId: target, sourceTarget: sourceTargetRaw, purpose,
      result: changed ? "applied" : "duplicate", reason: null,
    });
    return record(control.kind, target, purpose, changed ? "applied" : "duplicate", null, currentRevision(tx));
  }

  if (control.kind === "resume") {
    const grant = grantStatus(tx.db, target, purpose, at);
    const resumeTargets = expandTargets(tx, target);
    const restrictions = (tx.db.prepare(
      "SELECT * FROM control_restriction WHERE state = 'active' AND purpose = ?",
    ).all(purpose) as Row[]).filter((row) => resumeTargets.includes(String(row.target_id)));
    if (!restrictions.length) {
      insertLog(tx, at, {
        incidentId: ctx.incidentId, eventId: ctx.eventId, inputSeq: ctx.inputSeq, ordinal: ctx.ordinal,
        action: control.kind, targetId: target, sourceTarget: sourceTargetRaw, purpose,
        result: "denied", reason: "no_active_restriction",
      });
      return record(control.kind, target, purpose, "denied", "no_active_restriction");
    }
    if (!grant.grant) {
      insertLog(tx, at, {
        incidentId: ctx.incidentId, eventId: ctx.eventId, inputSeq: ctx.inputSeq, ordinal: ctx.ordinal,
        action: control.kind, targetId: target, sourceTarget: sourceTargetRaw, purpose,
        result: "denied", reason: grant.reason ?? "grant_missing",
      });
      return record(control.kind, target, purpose, "denied", grant.reason ?? "grant_missing");
    }
    let changed = 0;
    for (const row of restrictions) {
      // A newer decision has a later input order; by construction it cannot be
      // present here for an older resume, so only active older restrictions
      // are lifted.
      tx.db.prepare(`UPDATE control_restriction SET state = 'released', released_at = ?, released_event_id = ?,
        version = version + 1, updated_at = ? WHERE id = ?`).run(at, ctx.eventId, at, String(row.id));
      changed++;
    }
    releaseHoldsFor(tx, target, purpose, at, "verified_control:");
    for (const row of tx.db.prepare(
      "SELECT * FROM control_subscription WHERE state = 'stopped' AND purpose = ? AND target_id = ?",
    ).all(purpose, target) as Row[]) {
      tx.db.prepare("UPDATE control_subscription SET state = 'active', version = version + 1, updated_at = ? WHERE id = ?")
        .run(at, String(row.id));
    }
    const version = bumpRevision(tx);
    insertLog(tx, at, {
      incidentId: ctx.incidentId, eventId: ctx.eventId, inputSeq: ctx.inputSeq, ordinal: ctx.ordinal,
      action: control.kind, targetId: target, sourceTarget: sourceTargetRaw, purpose,
      effectiveVersion: version, result: changed ? "applied" : "duplicate", reason: null,
    });
    return record(control.kind, target, purpose, changed ? "applied" : "duplicate", null, version);
  }

  if (control.kind === "forget") {
    if (target === "*") {
      // Whole-store/global forget has no defined deletion rule in C03/P03.
      // Never release the wildcard restriction or erase named-target data on
      // an unbounded request; hold the scope until the owner names targets.
      const reason = "forget_global_requires_explicit_targets";
      tx.putHold({ incidentId: ctx.incidentId, targetId: "*", purpose, reason });
      insertLog(tx, at, {
        incidentId: ctx.incidentId, eventId: ctx.eventId, inputSeq: ctx.inputSeq, ordinal: ctx.ordinal,
        action: control.kind, targetId: null, sourceTarget: sourceTargetRaw, purpose,
        result: "held", reason,
      });
      return record(control.kind, null, purpose, "held", reason);
    }
    const targets = expandTargets(tx, target);
    // Target/purpose-scoped W01/W06/W08/W09/W10 invalidation happens in the
    // same transaction that accepts the owner's forget. Whole roots are never
    // a generic solution: shared roots only lose this target's evidence.
    const scoped = applyTargetForgetTx(tx, {
      targets, purpose, now: at,
      currentControl: { eventId: ctx.eventId, action: control.kind, target, purpose },
    });
    if (scoped.revokedRoots > 0 || scoped.invalidatedDerived > 0) {
      tx.enqueueTask("recompute", "control_target", targets[0]!, 0, "forget:" + target);
    }
    // Control surface is removed for the whole target regardless of the
    // data-domain purpose; W06/W08/W09/W10 data remains purpose-scoped.
    for (const item of targets) {
      const loggedEvents = targetEvents(tx, item);
      tx.db.prepare("DELETE FROM control_grant WHERE target_id = ?").run(item);
      tx.db.prepare("DELETE FROM control_restriction WHERE target_id = ?").run(item);
      tx.db.prepare("DELETE FROM control_subscription WHERE target_id = ?").run(item);
      tx.db.prepare("DELETE FROM control_skip WHERE target_id = ?").run(item);
      tx.db.prepare("DELETE FROM control_question WHERE target_id = ?").run(item);
      tx.db.prepare("DELETE FROM control_content WHERE target_id = ?").run(item);
      tx.db.prepare("DELETE FROM control_registration WHERE target_id = ?").run(item);
      // Decisions also carry the quote attribution for delegation-request
      // evidence. On a scoped forget retain out-of-scope decisions as
      // tombstones until their purpose is forgotten; active authority (grants,
      // subscriptions, registrations) is still removed for the whole target.
      if (purpose === "all") {
        tx.db.prepare("DELETE FROM control_decision WHERE target_id = ?").run(item);
      } else {
        tx.db.prepare("DELETE FROM control_decision WHERE target_id = ? AND (purpose = ? OR purpose = 'all')")
          .run(item, purpose);
      }
      // Event-local slots may contain the owner's plaintext label. A target
      // forget removes those rows too, not only the subscription/decision.
      tx.db.prepare("DELETE FROM control_event_slot WHERE target_id = ?").run(item);
      tx.db.prepare("DELETE FROM control_target_map WHERE from_target = ? OR to_target = ?").run(item, item);
      // Evidence links carry a generic "control" purpose, not the control's
      // data domain. Keep them for scoped forgets as tombstone attribution so
      // a later forget of another purpose can still rediscover the inbound
      // root; only whole-target forget removes the links.
      if (purpose === "all") {
        tx.db.prepare("DELETE FROM control_evidence_link WHERE target_id = ?").run(item);
      }
      tx.db.prepare("UPDATE hold SET state = 'released', updated_at = ? WHERE state = 'active' AND target_id = ?").run(at, item);
      if (purpose === "all") {
        tx.db.prepare("UPDATE control_log SET target_id = NULL, source_target = NULL, forgotten = 1 WHERE target_id = ? OR source_target = ?").run(item, item);
      } else {
        tx.db.prepare(`UPDATE control_log SET target_id = NULL, source_target = NULL, forgotten = 1
          WHERE (target_id = ? OR source_target = ?) AND (purpose = ? OR purpose = 'all')`).run(item, item, purpose);
      }
      for (const itemEvent of loggedEvents) {
        tx.db.prepare(`INSERT OR IGNORE INTO control_replay(key, first_at, seq, reason) VALUES (?, ?, ?, ?)`)
          .run("control:forget:" + digest(item, itemEvent), at, currentRevision(tx), "forget");
      }
      tx.db.prepare(`INSERT OR IGNORE INTO control_replay(key, first_at, seq, reason) VALUES (?, ?, ?, ?)`)
        .run("control:forget-target:" + digest(item), at, currentRevision(tx), "forget");
    }
    if (target === "*" && purpose === "all") {
      tx.db.prepare("DELETE FROM control_registration").run();
      tx.db.prepare("DELETE FROM control_decision").run();
    }
    tx.db.prepare("DELETE FROM control_grant_term WHERE grant_id NOT IN (SELECT id FROM control_grant)").run();
    const version = bumpRevision(tx);
    insertLog(tx, at, {
      incidentId: ctx.incidentId, eventId: ctx.eventId, inputSeq: ctx.inputSeq, ordinal: ctx.ordinal,
      action: control.kind, targetId: target === "*" ? null : null, sourceTarget: null, purpose,
      effectiveVersion: version, result: "applied", reason: "forgotten", forgotten: true,
    });
    // Write-ahead: the host safety-journal record must succeed before this
    // transaction can commit. A journal failure rolls back the live forget.
    ctx.beforeForgetCommit?.({
      target, purpose, revokedRootIds: [...scoped.revokedRootIds], forgetTargets: [...targets],
    });
    return { ...record(control.kind, target === "*" ? null : target, purpose, "applied", "forgotten", version),
      revokedRootIds: [...scoped.revokedRootIds], forgetTargets: [...targets] };
  }

  if (control.kind === "correct") {
    const previous = control.previous ?? "";
    const oldTargets = expandTargets(tx, previous);
    const previousGrants = tx.db.prepare(
      "SELECT * FROM control_grant WHERE target_id = ? AND state = 'active'",
    ).all(previous) as Row[];
    const previousSubscriptions = tx.db.prepare(
      "SELECT * FROM control_subscription WHERE target_id = ? AND state = 'active'",
    ).all(previous) as Row[];
    const copyPurposeFor = (itemPurpose: string): string | null =>
      purpose === "all" ? itemPurpose
        : itemPurpose === purpose || itemPurpose === "all" ? purpose : null;
    const stillValid = (expiresAt: number | null): boolean =>
      expiresAt === null || expiresAt > at;
    const grantCopies = new Map<string, GrantRecord>();
    for (const row of previousGrants) {
      const item = grantRowWithTerm(tx.db, row);
      const copyPurpose = copyPurposeFor(item.purpose);
      if (!copyPurpose || !stillValid(item.expiresAt)) continue;
      const selected = grantCopies.get(copyPurpose);
      if (!selected || (item.expiresAt ?? Number.POSITIVE_INFINITY) > (selected.expiresAt ?? Number.POSITIVE_INFINITY)) {
        grantCopies.set(copyPurpose, item);
      }
    }
    const subscriptionCopies = new Map<string, { purpose: string; item: SubscriptionRecord }>();
    for (const row of previousSubscriptions) {
      const item = subscriptionRow(row);
      const copyPurpose = copyPurposeFor(item.purpose);
      if (!copyPurpose || !stillValid(item.expiresAt)) continue;
      const key = item.kind + "\n" + copyPurpose;
      const selected = subscriptionCopies.get(key);
      if (!selected || (item.expiresAt ?? Number.POSITIVE_INFINITY)
        > (selected.item.expiresAt ?? Number.POSITIVE_INFINITY)) {
        subscriptionCopies.set(key, { purpose: copyPurpose, item });
      }
    }
    // Reversible explicit replacement mapping: old restrictions continue to
    // apply to the corrected target; old grants are re-issued only when the
    // owner explicitly corrected the target and they were still valid.
    tx.db.prepare(`INSERT INTO control_target_map(from_target, to_target, kind, state, created_at, updated_at)
      VALUES (?, ?, 'replace', 'active', ?, ?)
      ON CONFLICT(from_target, to_target, kind) DO UPDATE SET state = 'active', updated_at = excluded.updated_at`)
      .run(previous, target, at, at);
    // A correction carries only its stated purpose (an old "all" grant is
    // narrowed to that purpose), never an unrelated or already-expired
    // authority. Existing independent target grants/subscriptions keep their
    // own evidence, version and expiry instead of being overwritten.
    for (const [copyPurpose, item] of grantCopies) {
      const existing = tx.db.prepare("SELECT 1 AS ok FROM control_grant WHERE target_id = ? AND purpose = ? LIMIT 1")
        .get(target, copyPurpose);
      const coveringAll = tx.db.prepare(`SELECT 1 AS ok FROM control_grant
        WHERE target_id = ? AND purpose = 'all' AND state = 'active'
          AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`).get(target, at);
      if (existing || coveringAll) continue;
      const newGrantId = digest("lulu-control-grant-v1", tx.scopeRef, tx.bindingEpoch, target, copyPurpose);
      tx.db.prepare(`INSERT INTO control_grant
        (id, target_id, purpose, state, version, incident_id, event_id, fact_id, quote_span,
         granted_at, expires_at, created_at, updated_at)
         VALUES (?,?,?, 'active', 1, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        newGrantId, target, copyPurpose,
        ctx.incidentId, ctx.eventId, null, item.quoteSpan, at, item.expiresAt, at, at,
      );
      if (item.termKind === "fixed" || item.termKind === "until_cancelled") {
        upsertGrantTerm(tx, newGrantId, {
          termKind: item.termKind,
          termSource: item.termSource === "default_short" || item.termSource === "until_cancelled"
            ? item.termSource : "explicit",
          nextReviewAt: item.nextReviewAt ?? null, reviewIntervalMs: item.reviewIntervalMs ?? null,
          basis: item.basis ?? null, decisionId: item.decisionId ?? null,
        }, at);
      }
    }
    for (const row of previousGrants) {
      tx.db.prepare("UPDATE control_grant SET state = 'revoked', version = version + 1, revoked_at = ?, revoked_reason = 'corrected', updated_at = ? WHERE id = ?")
        .run(at, at, String(row.id));
    }
    for (const { purpose: copyPurpose, item } of subscriptionCopies.values()) {
      const existing = tx.db.prepare(
        "SELECT 1 AS ok FROM control_subscription WHERE target_id = ? AND kind = ? AND (purpose = ? OR purpose = 'all') LIMIT 1",
      ).get(target, item.kind, copyPurpose);
      if (existing) continue;
      tx.db.prepare(`INSERT INTO control_subscription
        (id, target_id, purpose, kind, state, label, slot, event_id, incident_id, quote_span, version, expires_at, created_at, updated_at)
        VALUES (?,?,?,?, 'active', ?, NULL, ?, ?, ?, 1, ?, ?, ?)`).run(
        digest("lulu-control-subscription-v1", tx.scopeRef, tx.bindingEpoch, target, item.kind, copyPurpose),
        target, copyPurpose, item.kind, item.label, ctx.eventId, ctx.incidentId, control.quote, item.expiresAt, at, at,
      );
    }
    for (const row of previousSubscriptions) {
      tx.db.prepare("UPDATE control_subscription SET state = 'superseded', version = version + 1, updated_at = ? WHERE target_id = ? AND kind = ? AND purpose = ?")
        .run(at, previous, String(row.kind), String(row.purpose));
    }
    invalidateContent(tx, previous, purpose, at, "correct:" + ctx.incidentId);
    blockRegistrationsFor(tx, previous, "all", "control:correct:" + ctx.incidentId, at);
    for (const row of tx.db.prepare(
      "SELECT * FROM control_grant WHERE target_id = ? AND state = 'active' AND purpose IN ('research','all')",
    ).all(target) as Row[]) {
      const item = grantRowWithTerm(tx.db, row);
      const decisionId = "correct." + ctx.eventId;
      const existingDecision = tx.db.prepare("SELECT 1 AS ok FROM control_decision WHERE decision_id = ?")
        .get(decisionId);
      if (!existingDecision) {
        insertDelegationDecision(tx, {
          decisionId, decisionKey: "correct:" + ctx.eventId,
          eventId: ctx.eventId, incidentId: ctx.incidentId, inputSeq: ctx.inputSeq,
          target, purpose: "research", termKind: item.termKind ?? null, termSource: item.termSource ?? null,
          timeQuote: null, sourceQuote: null, quote: control.quote, expiresAt: item.expiresAt,
          nextReviewAt: item.nextReviewAt ?? null, basis: item.basis ?? null, meaning: "owner_correction",
          result: "applied", reason: "correct:" + previous, grantId: String(row.id),
          grantRevision: item.version, registrationId: null, receivedAt: ctx.receivedAt,
          effectiveVersion: tx.state().ledgerRevision, at,
        });
      }
      upsertResearchRegistration(tx, {
        target, decisionId, grantVersion: item.version,
        planRevision: undefined, now: at, nextDue: at,
      });
    }
    // Old derived results that depend exclusively on the old target's root
    // are invalidated through W01; shared roots are recomputed instead.
    revokeRootsForTargets(tx, oldTargets, "correct:" + previous);
    tx.enqueueTask("recompute", "control_target", target, 0, "correct:" + previous);
    const version = bumpRevision(tx);
    insertLog(tx, at, {
      incidentId: ctx.incidentId, eventId: ctx.eventId, inputSeq: ctx.inputSeq, ordinal: ctx.ordinal,
      action: control.kind, targetId: target, sourceTarget: sourceTargetRaw, purpose,
      effectiveVersion: version, result: "applied", reason: "replaced:" + previous,
    });
    return record(control.kind, target, purpose, "applied", "replaced:" + previous, version);
  }

  insertLog(tx, at, {
    incidentId: ctx.incidentId, eventId: ctx.eventId, inputSeq: ctx.inputSeq, ordinal: ctx.ordinal,
    action: String((control as { kind?: unknown }).kind), targetId: target, sourceTarget: sourceTargetRaw,
    purpose, result: "invalid", reason: "unknown_control_kind",
  });
  return record(String((control as { kind?: unknown }).kind), target, purpose, "invalid", "unknown_control_kind");
}

function targetEvents(tx: LayerTx, target: string): string[] {
  const rows = tx.db.prepare("SELECT DISTINCT event_id FROM control_log WHERE target_id = ? AND event_id IS NOT NULL")
    .all(target) as Row[];
  return rows.map((row) => String(row.event_id));
}

function ensureQuestion(
  tx: LayerTx, input: {
    incidentId: string; eventId: string; targetId: string; purpose: string; reason: string;
    question?: QuestionContext; at: number; contentKey?: string;
  },
): QuestionRecord {
  const existing = (tx.db.prepare(
    "SELECT * FROM control_question WHERE incident_id = ? AND target_id = ? AND purpose = ? ORDER BY created_at LIMIT 1",
  ).get(input.incidentId, input.targetId, input.purpose) as Row | undefined)
    ?? (tx.db.prepare(
      "SELECT * FROM control_question WHERE target_id = ? AND purpose = ? AND state IN ('pending','asked') ORDER BY created_at LIMIT 1",
    ).get(input.targetId, input.purpose) as Row | undefined);
  if (existing) return questionRow(existing);
  const question = input.question;
  const action = question?.action ?? "clarify";
  const yes = question?.yesMeaning ?? (action === "clarify" ? "clarify" : "apply");
  const no = question?.noMeaning ?? (action === "clarify" ? "clarify" : "keep");
  const id = digest("lulu-control-question-v1", tx.scopeRef, tx.bindingEpoch, input.incidentId, input.targetId, input.purpose);
  tx.db.prepare(`INSERT INTO control_question
    (id, incident_id, event_id, target_id, purpose, reason, action, yes_meaning, no_meaning,
     content_key, question_version, state, created_at, updated_at, expires_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?, 'pending', ?, ?, ?)`).run(
    id, input.incidentId, input.eventId, input.targetId, input.purpose, input.reason, action, yes, no,
    question?.contentKey ?? input.contentKey ?? null, question?.questionVersion ?? 1, input.at, input.at,
    question?.expiresAt ?? null,
  );
  const row = tx.db.prepare("SELECT * FROM control_question WHERE id = ?").get(id) as Row;
  return questionRow(row);
}

/** Mark an ambiguity locally while keeping the original observation ordered. */
function holdForAmbiguity(
  tx: LayerTx, ctx: { incidentId: string; eventId: string; inputSeq: number; ordinal: number; at: number;
    target: string; purpose: string; reason: string; question?: QuestionContext; contentKey?: string },
): AppliedControlRecord {
  const holdTarget = ctx.question?.action === "skip"
    ? (ctx.question.contentKey ?? ctx.contentKey ?? ctx.target) : ctx.target;
  const existing = tx.db.prepare(
    "SELECT * FROM hold WHERE state = 'active' AND target_id = ? AND purpose = ? AND reason LIKE 'unresolved:%' ORDER BY created_at LIMIT 1",
  ).get(holdTarget, ctx.purpose) as Row | undefined;
  const incidentId = existing ? String(existing.incident_id) : ctx.incidentId;
  if (!existing) {
    tx.putHold({ incidentId, targetId: holdTarget, purpose: ctx.purpose, reason: ctx.reason });
  }
  ensureQuestion(tx, {
    incidentId, eventId: ctx.eventId, targetId: ctx.target, purpose: ctx.purpose,
    reason: ctx.reason, question: ctx.question, at: ctx.at, contentKey: ctx.contentKey,
  });
  insertLog(tx, ctx.at, {
    incidentId: ctx.incidentId, eventId: ctx.eventId, inputSeq: ctx.inputSeq, ordinal: ctx.ordinal,
    action: "unresolved", targetId: ctx.target, sourceTarget: ctx.target, purpose: ctx.purpose,
    result: "held", reason: ctx.reason,
  });
  return record("unresolved", ctx.target, ctx.purpose, "held", ctx.reason);
}

function applyObservationControlsTx(
  tx: LayerTx, input: ObservationControlInput,
): AppliedControlRecord[] {
  ensureSchema(tx.db);
  const at = tx.now();
  const results: AppliedControlRecord[] = [];
  const seen = tx.db.prepare("SELECT * FROM control_applied_event WHERE event_id = ?").get(input.eventId) as Row | undefined;
  if (seen) {
    return [record("observation", null, null, "duplicate", "event_already_applied")];
  }
  // A late older result can never overtake a newer owner decision.
  const maxRow = tx.db.prepare("SELECT max(input_seq) AS n FROM control_applied_event").get() as Row | undefined;
  if (maxRow && maxRow.n !== null && maxRow.n !== undefined && num(maxRow.n) >= input.inputSeq) {
    insertLog(tx, at, {
      incidentId: input.incidentId, eventId: input.eventId, inputSeq: input.inputSeq,
      action: "observation", targetId: null, sourceTarget: null, purpose: null,
      result: "stale", reason: "older_than_applied",
    });
    return [record("observation", null, null, "stale", "older_than_applied")];
  }
  const base: SingleContext = {
    incidentId: input.incidentId, eventId: input.eventId, inputSeq: input.inputSeq,
    receivedAt: input.receivedAt, now: at, ordinal: 0, text: input.text, catalog: input.catalog,
    contentKey: input.contentKey, contentInstance: input.contentInstance,
    ...(input.beforeForgetCommit ? { beforeForgetCommit: input.beforeForgetCommit } : {}),
  };
  const controls = input.controls ?? [];
  const groups = new Map<string, ControlProposalInput[]>();
  for (const control of controls) {
    const key = scopeHoldTarget(String(control.target), input.catalog) + "\n" + String(control.purpose);
    const list = groups.get(key) ?? [];
    list.push(control);
    groups.set(key, list);
  }
  let ordinal = 0;
  for (const control of controls) {
    ordinal++;
    const groupTarget = scopeHoldTarget(String(control.target), input.catalog);
    const group = groups.get(groupTarget + "\n" + String(control.purpose)) ?? [];
    const kinds = new Set(group.map((entry) => entry.kind));
    if (kinds.size > 1) {
      tx.putHold({
        incidentId: input.incidentId, targetId: groupTarget, purpose: control.purpose,
        reason: "conflicting_control_proposals",
      });
      insertLog(tx, at, {
        incidentId: input.incidentId, eventId: input.eventId, inputSeq: input.inputSeq, ordinal,
        action: control.kind, targetId: groupTarget, sourceTarget: control.target, purpose: control.purpose,
        result: "held", reason: "conflicting_control_proposals",
      });
      results.push(record(control.kind, groupTarget, control.purpose, "held", "conflicting_control_proposals"));
      continue;
    }
    const outcome = applySingleControl(tx, { ...base, ordinal }, control, control.target);
    results.push(outcome);
  }
  for (const delegation of input.delegations ?? []) {
    results.push(delegateTx(tx, delegation, at, {
      eventId: input.eventId, incidentId: input.incidentId, text: input.text, catalog: input.catalog,
    }));
  }
  for (const answer of input.answers ?? []) {
    results.push(answerQuestionTx(tx, answer, at));
  }
  let contextualUnresolvedTarget = true;
  for (const unresolved of input.unresolved ?? []) {
    const targets = unresolved.targets.length ? unresolved.targets : ["*"];
    const purpose = isManagedPurpose(unresolved.purpose) ? unresolved.purpose : "all";
    for (const rawTarget of targets) {
      let mapped = rawTarget;
      if (rawTarget === "*" || (input.catalog && input.catalog.globalTargets.includes(rawTarget))) mapped = "*";
      else if (input.catalog && !input.catalog.targets.some((entry) => entry.id === rawTarget)) mapped = "*";
      const reason = "unresolved:" + String(unresolved.reason);
      // The host's ambiguity question context is issued for the first
      // unresolved target only. A skip content key or other question context
      // must not be copied to another target/item in the same observation.
      const question = contextualUnresolvedTarget ? input.question : undefined;
      const contentKey = contextualUnresolvedTarget ? input.contentKey : undefined;
      results.push(holdForAmbiguity(tx, {
        incidentId: input.incidentId, eventId: input.eventId, inputSeq: input.inputSeq,
        ordinal: ++ordinal, at, target: mapped, purpose, reason, question, contentKey,
      }));
      linkTarget(tx, mapped, { ...base, ordinal });
      contextualUnresolvedTarget = false;
    }
  }
  for (const amend of input.amends ?? []) {
    const target = scopeHoldTarget(amend.target || "*", input.catalog);
    tx.putHold({ incidentId: input.incidentId, targetId: target, purpose: "all", reason: "verified_control:amend" });
    insertLog(tx, at, {
      incidentId: input.incidentId, eventId: input.eventId, inputSeq: input.inputSeq, ordinal: ++ordinal,
      action: "amend", targetId: target, sourceTarget: target, purpose: "all",
      result: "held", reason: "verified_control:amend",
    });
    results.push(record("amend", target, "all", "held", "verified_control:amend"));
    linkTarget(tx, target, { ...base, ordinal });
  }
  tx.db.prepare(`INSERT INTO control_applied_event(event_id, input_seq, incident_id, applied_at) VALUES (?, ?, ?, ?)`)
    .run(input.eventId, input.inputSeq, input.incidentId, at);
  // Optional automatic clarification: only when the owner is not closing and
  // the ambiguity has material impact or was naturally re-mentioned.
  if (input.closing !== true && (input.materialImpact === true || input.naturalReminder === true)) {
    const question = tx.db.prepare(
      "SELECT * FROM control_question WHERE event_id = ? AND state = 'pending' LIMIT 1",
    ).get(input.eventId) as Row | undefined;
    if (question) {
      const claimed = claimClarificationTx(tx, {
        incidentId: String(question.incident_id), targetId: String(question.target_id),
        purpose: String(question.purpose), questionVersion: num(question.question_version),
        closing: input.closing, materialImpact: input.materialImpact, naturalReminder: input.naturalReminder,
        expiresAt: maybeNum(question.expires_at) ?? undefined,
      }, at);
      results.push(claimed.record);
    }
  }
  return results;
}

/** W02 integration entry point: called inside W01 `commitObservation.apply`. */
export function applyObservationControls(tx: LayerTx, input: ObservationControlInput): AppliedControlRecord[] {
  return applyObservationControlsTx(tx, input);
}

/** W02/W08 integration: apply one verified delegation in the caller's W01 transaction. */
export function applyDelegation(
  tx: LayerTx, input: DelegationInput,
  defaults?: { eventId?: string; incidentId?: string; text?: string; catalog?: ControlCatalog },
): AppliedControlRecord {
  return delegateTx(tx, input, tx.now(), defaults);
}

/** W08 integration: registration helpers safe to call inside an existing transaction. */
export function claimRegistrationInTransaction(tx: LayerTx, input: RegistrationClaimInput): RegistrationClaimResult {
  return claimRegistrationTx(tx, input, input.now ?? tx.now());
}

export function settleRegistrationInTransaction(tx: LayerTx, input: RegistrationSettleInput): RegistrationResult {
  return settleRegistrationTx(tx, input, input.now ?? tx.now());
}

export function requeueRegistrationInTransaction(tx: LayerTx, input: RegistrationRequeueInput): RegistrationResult {
  return requeueRegistrationTx(tx, input, input.now ?? tx.now());
}

export function processRegistrationInTransaction(
  tx: LayerTx, input: RegistrationConsumeInput,
): RegistrationConsumeResult {
  return processRegistrationTx(tx, input, input.now ?? tx.now());
}

function grantTx(tx: LayerTx, input: GrantInput, at: number): AppliedControlRecord {
  ensureSchema(tx.db);
  if (input.scopeRef !== undefined && input.scopeRef !== tx.scopeRef) {
    return record("grant", input.target, input.purpose, "denied", "identity_mismatch");
  }
  if (input.bindingEpoch !== undefined && input.bindingEpoch !== tx.bindingEpoch) {
    return record("grant", input.target, input.purpose, "denied", "identity_mismatch");
  }
  if (!isManagedPurpose(input.purpose)) {
    return record("grant", input.target, input.purpose, "invalid", "purpose_not_managed");
  }
  if (!nonEmpty(input.target) || input.target === "*") {
    return record("grant", input.target, input.purpose, "denied", "explicit_target_required");
  }
  if (!nonEmpty(input.evidence?.eventId) || !literalQuote(input.ownerText, input.evidence?.quote ?? "")) {
    return record("grant", input.target, input.purpose, "invalid", "owner_evidence_required");
  }
  if (input.expiresAt === undefined) {
    return record("grant", input.target, input.purpose, "invalid", "retention_required");
  }
  if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= at) {
    return record("grant", input.target, input.purpose, "invalid", "already_expired");
  }
  const target = input.target;
  // A fresh grant records authority only. It never releases a restriction
  // (global stop, later stop, or an older scoped pause): resume is the only
  // path that lifts a specific restriction, and only while the grant lives.
  const existing = tx.db.prepare("SELECT * FROM control_grant WHERE target_id = ? AND purpose = ?")
    .get(target, input.purpose) as Row | undefined;
  const grantId = existing ? String(existing.id)
    : digest("lulu-control-grant-v1", tx.scopeRef, tx.bindingEpoch, target, input.purpose);
  if (existing) {
    tx.db.prepare(`UPDATE control_grant SET state = 'active', version = version + 1, incident_id = ?, event_id = ?,
      fact_id = ?, quote_span = ?, granted_at = ?, expires_at = ?, revoked_at = NULL, revoked_reason = NULL,
      updated_at = ? WHERE id = ?`).run(
      input.incidentId ?? null, input.evidence.eventId, input.evidence.factId ?? null, input.evidence.quote,
      at, input.expiresAt ?? null, at, String(existing.id),
    );
  } else {
    tx.db.prepare(`INSERT INTO control_grant
      (id, target_id, purpose, state, version, incident_id, event_id, fact_id, quote_span,
       granted_at, expires_at, created_at, updated_at)
       VALUES (?,?,?, 'active', 1, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      grantId, target, input.purpose, input.incidentId ?? null, input.evidence.eventId, input.evidence.factId ?? null,
      input.evidence.quote, at, input.expiresAt ?? null, at, at,
    );
  }
  upsertGrantTerm(tx, grantId, {
    termKind: "fixed", termSource: "explicit", nextReviewAt: null, reviewIntervalMs: null,
    basis: null, decisionId: null,
  }, at);
  linkEvidence(tx, target, input.evidence.eventId, input.purpose, at);
  const version = bumpRevision(tx);
  insertLog(tx, at, {
    incidentId: input.incidentId ?? "grant." + input.evidence.eventId, eventId: input.evidence.eventId,
    action: "grant", targetId: target, sourceTarget: target, purpose: input.purpose,
    effectiveVersion: version, result: "applied", reason: null,
  });
  return record("grant", target, input.purpose, "applied", null, version);
}

function claimClarificationTx(
  tx: LayerTx, input: ClarificationRequest, at: number,
): { record: AppliedControlRecord; outcome: AppliedControlRecord["result"]; reason: string | null; question: QuestionRecord | null } {
  ensureSchema(tx.db);
  let questionRowData = tx.db.prepare(
    "SELECT * FROM control_question WHERE incident_id = ? AND target_id = ? AND purpose = ?",
  ).get(input.incidentId, input.targetId, input.purpose) as Row | undefined;
  if (!questionRowData) {
    // Reworded/re-mentioned ambiguity: attach to the still-open question for
    // the same target and purpose instead of earning another clarification.
    questionRowData = tx.db.prepare(
      "SELECT * FROM control_question WHERE target_id = ? AND purpose = ? AND state IN ('pending','asked') ORDER BY created_at LIMIT 1",
    ).get(input.targetId, input.purpose) as Row | undefined;
  }
  if (!questionRowData) {
    const result = record("clarify", input.targetId, input.purpose, "denied", "no_ambiguity");
    return { record: result, outcome: "denied", reason: "no_ambiguity", question: null };
  }
  const question = questionRow(questionRowData);
  if (question.state === "expired" || question.state === "closed") {
    const result = record("clarify", question.targetId, question.purpose, "denied", "question_closed");
    return { record: result, outcome: "denied", reason: "question_closed", question };
  }
  if (question.state === "asked" || question.claimedAt !== null) {
    const result = record("clarify", question.targetId, question.purpose, "denied", "clarification_already_claimed");
    return { record: result, outcome: "denied", reason: "clarification_already_claimed", question };
  }
  if (input.closing === true) {
    insertLog(tx, at, {
      incidentId: question.incidentId, eventId: question.eventId, action: "clarify",
      targetId: question.targetId, purpose: question.purpose, result: "denied", reason: "owner_closing",
    });
    return { record: record("clarify", question.targetId, question.purpose, "denied", "owner_closing"), outcome: "denied", reason: "owner_closing", question };
  }
  if (input.materialImpact !== true && input.naturalReminder !== true) {
    insertLog(tx, at, {
      incidentId: question.incidentId, eventId: question.eventId, action: "clarify",
      targetId: question.targetId, purpose: question.purpose, result: "denied", reason: "not_material",
    });
    return { record: record("clarify", question.targetId, question.purpose, "denied", "not_material"), outcome: "denied", reason: "not_material", question };
  }
  if (input.questionVersion !== undefined && input.questionVersion !== question.questionVersion) {
    insertLog(tx, at, {
      incidentId: question.incidentId, eventId: question.eventId, action: "clarify",
      targetId: question.targetId, purpose: question.purpose, result: "denied", reason: "question_version",
    });
    return { record: record("clarify", question.targetId, question.purpose, "denied", "question_version"), outcome: "denied", reason: "question_version", question };
  }
  const holdTarget = question.action === "skip" ? (question.contentKey ?? question.targetId) : question.targetId;
  const version = question.questionVersion;
  // Align an unclaimed hold's internal version with the question version; this
  // is not a new question or a second claim.
  const currentHold = tx.db.prepare("SELECT * FROM hold WHERE incident_id = ? AND target_id = ? AND purpose = ?")
    .get(question.incidentId, holdTarget, question.purpose) as Row | undefined;
  if (currentHold && currentHold.state === "active" && num(currentHold.clarification_claimed) === 0
    && num(currentHold.question_version) !== version) {
    tx.db.prepare("UPDATE hold SET question_version = ?, updated_at = ? WHERE id = ?")
      .run(version, at, String(currentHold.id));
  }
  let claim = tx.claimClarification({
    incidentId: question.incidentId, targetId: holdTarget, purpose: question.purpose, questionVersion: version,
  });
  if (claim.outcome !== "applied") {
    insertLog(tx, at, {
      incidentId: question.incidentId, eventId: question.eventId, action: "clarify",
      targetId: question.targetId, purpose: question.purpose, result: claim.outcome,
      reason: claim.reason ?? "claim_failed",
    });
    return { record: record("clarify", question.targetId, question.purpose, claim.outcome as AppliedControlRecord["result"], claim.reason ?? "claim_failed"), outcome: claim.outcome as AppliedControlRecord["result"], reason: claim.reason ?? "claim_failed", question };
  }
  tx.db.prepare(`UPDATE control_question SET state = 'asked', asked_at = ?, claimed_at = ?, question_version = ?,
    expires_at = COALESCE(?, expires_at), updated_at = ? WHERE id = ?`).run(
    at, at, version, input.expiresAt ?? null, at, question.id,
  );
  const updated = questionRow(tx.db.prepare("SELECT * FROM control_question WHERE id = ?").get(question.id) as Row);
  const effective = bumpRevision(tx);
  insertLog(tx, at, {
    incidentId: question.incidentId, eventId: question.eventId, action: "clarify",
    targetId: question.targetId, purpose: question.purpose, effectiveVersion: effective,
    result: "applied", reason: null,
  });
  return { record: record("clarify", question.targetId, question.purpose, "applied", null, effective), outcome: "applied", reason: null, question: updated };
}

function answerQuestionTx(tx: LayerTx, input: QuestionAnswerInput, at: number): AppliedControlRecord {
  ensureSchema(tx.db);
  if (input.scopeRef !== undefined && input.scopeRef !== tx.scopeRef) {
    return record("answer", input.targetId ?? null, input.purpose ?? null, "denied", "identity_mismatch");
  }
  if (input.bindingEpoch !== undefined && input.bindingEpoch !== tx.bindingEpoch) {
    return record("answer", input.targetId ?? null, input.purpose ?? null, "denied", "identity_mismatch");
  }
  let row: Row | undefined;
  if (input.questionId) {
    row = tx.db.prepare("SELECT * FROM control_question WHERE id = ?").get(input.questionId) as Row | undefined;
  } else if (input.incidentId && input.targetId && input.purpose) {
    row = tx.db.prepare(
      "SELECT * FROM control_question WHERE incident_id = ? AND target_id = ? AND purpose = ?",
    ).get(input.incidentId, input.targetId, input.purpose) as Row | undefined;
  }
  if (!row) {
    insertLog(tx, at, {
      incidentId: input.incidentId ?? "answer", eventId: input.ownerEventId, action: "answer",
      targetId: input.targetId ?? null, purpose: input.purpose ?? null, result: "invalid", reason: "no_open_question",
    });
    return record("answer", input.targetId ?? null, input.purpose ?? null, "invalid", "no_open_question");
  }
  const question = questionRow(row);
  if (input.questionId && question.id !== input.questionId) {
    return record("answer", question.targetId, question.purpose, "denied", "question_mismatch");
  }
  if (input.incidentId && question.incidentId !== input.incidentId) {
    return record("answer", question.targetId, question.purpose, "denied", "question_mismatch");
  }
  if (input.targetId && question.targetId !== input.targetId) {
    return record("answer", question.targetId, question.purpose, "denied", "question_mismatch");
  }
  if (input.purpose && question.purpose !== input.purpose) {
    return record("answer", question.targetId, question.purpose, "denied", "question_mismatch");
  }
  if (question.state === "answered") {
    return record("answer", question.targetId, question.purpose, "duplicate", "already_answered");
  }
  if (question.state === "expired" || question.state === "closed") {
    return record("answer", question.targetId, question.purpose, "denied", "question_expired");
  }
  if (question.state !== "asked") {
    return record("answer", question.targetId, question.purpose, "denied", "question_not_asked");
  }
  if (input.expectedVersion !== undefined && input.expectedVersion !== question.questionVersion) {
    insertLog(tx, at, {
      incidentId: question.incidentId, eventId: input.ownerEventId, action: "answer",
      targetId: question.targetId, purpose: question.purpose, result: "denied", reason: "question_version_mismatch",
    });
    return record("answer", question.targetId, question.purpose, "denied", "question_version_mismatch");
  }
  if (!nonEmpty(input.ownerEventId)) {
    return record("answer", question.targetId, question.purpose, "invalid", "owner_event_required");
  }
  if (input.inputSeq !== undefined) {
    const decisionSeq = tx.db.prepare(
      `SELECT max(input_seq) AS n FROM control_decision WHERE target_id = ? AND (purpose = ? OR purpose = 'all')`,
    ).get(question.targetId, question.purpose) as Row | undefined;
    const appliedSeq = tx.db.prepare(
      `SELECT max(input_seq) AS n FROM control_log WHERE target_id = ? AND (purpose = ? OR purpose = 'all')
       AND result IN ('applied','held') AND input_seq IS NOT NULL`,
    ).get(question.targetId, question.purpose) as Row | undefined;
    const latest = Math.max(
      decisionSeq?.n === null || decisionSeq?.n === undefined ? 0 : num(decisionSeq.n),
      appliedSeq?.n === null || appliedSeq?.n === undefined ? 0 : num(appliedSeq.n),
    );
    if (latest > input.inputSeq) {
      insertLog(tx, at, {
        incidentId: question.incidentId, eventId: input.ownerEventId, action: "answer",
        targetId: question.targetId, purpose: question.purpose, result: "stale", reason: "answer_overtaken",
      });
      return record("answer", question.targetId, question.purpose, "stale", "answer_overtaken");
    }
  }
  if (question.expiresAt !== null && at >= question.expiresAt) {
    tx.db.prepare("UPDATE control_question SET state = 'expired', updated_at = ? WHERE id = ?").run(at, question.id);
    insertLog(tx, at, {
      incidentId: question.incidentId, eventId: input.ownerEventId, action: "answer",
      targetId: question.targetId, purpose: question.purpose, result: "denied", reason: "question_expired",
    });
    return record("answer", question.targetId, question.purpose, "denied", "question_expired");
  }
  if (!nonEmpty(input.ownerText) || !literalQuote(input.ownerText, input.quote)) {
    insertLog(tx, at, {
      incidentId: question.incidentId, eventId: input.ownerEventId, action: "answer",
      targetId: question.targetId, purpose: question.purpose, result: "invalid", reason: "quote_not_owner_literal",
    });
    return record("answer", question.targetId, question.purpose, "invalid", "quote_not_owner_literal");
  }
  if (input.choice === "invalid") {
    return record("answer", question.targetId, question.purpose, "denied", "invalid_choice");
  }
  if (input.choice === "ambiguous") {
    // Direction is still unclear: keep the local hold rather than guessing.
    const holdTarget = question.action === "skip" ? (question.contentKey ?? question.targetId) : question.targetId;
    const existing = tx.db.prepare("SELECT state FROM hold WHERE incident_id = ? AND target_id = ? AND purpose = ?")
      .get(question.incidentId, holdTarget, question.purpose) as Row | undefined;
    if (existing && existing.state === "active") {
      // already held
    } else {
      tx.putHold({ incidentId: question.incidentId, targetId: holdTarget, purpose: question.purpose, reason: "clarification_pending" });
    }
    insertLog(tx, at, {
      incidentId: question.incidentId, eventId: input.ownerEventId, action: "answer",
      targetId: question.targetId, purpose: question.purpose, result: "held", reason: "ambiguous_direction",
    });
    return record("answer", question.targetId, question.purpose, "held", "ambiguous_direction");
  }
  const meaning = input.choice === "yes" ? question.yesMeaning : question.noMeaning;
  if (meaning === "keep") {
    tx.db.prepare(`UPDATE control_question SET state = 'answered', choice = ?, owner_event_id = ?, owner_quote = ?, updated_at = ? WHERE id = ?`)
      .run(input.choice, input.ownerEventId, input.quote, at, question.id);
    releaseQuestionHolds(tx, question, at);
    bumpRevision(tx);
    insertLog(tx, at, {
      incidentId: question.incidentId, eventId: input.ownerEventId, action: "answer",
      targetId: question.targetId, purpose: question.purpose, result: "applied", reason: "keep",
    });
    return record("answer", question.targetId, question.purpose, "applied", "keep", currentRevision(tx));
  }
  if (meaning === "clarify") {
    insertLog(tx, at, {
      incidentId: question.incidentId, eventId: input.ownerEventId, action: "answer",
      targetId: question.targetId, purpose: question.purpose, result: "denied", reason: "explicit_decision_required",
    });
    return record("answer", question.targetId, question.purpose, "denied", "explicit_decision_required");
  }
  // meaning === "apply"
  let result: AppliedControlRecord;
  if (question.action === "close") {
    result = applySingleControl(tx, {
      incidentId: question.incidentId, eventId: input.ownerEventId, inputSeq: 0, receivedAt: at,
      now: at, ordinal: 0, text: input.ownerText, contentKey: input.contentKey,
    }, {
      kind: "stop", target: question.targetId, purpose: question.purpose as ControlPurpose, quote: input.quote,
    }, question.targetId);
  } else if (question.action === "skip") {
    // The shown question is the authority for what is skipped. A reply-side
    // content key cannot redirect the decision to another issue.
    const contentKey = question.contentKey;
    if (!contentKey) {
      insertLog(tx, at, {
        incidentId: question.incidentId, eventId: input.ownerEventId, action: "answer",
        targetId: question.targetId, purpose: question.purpose, result: "held", reason: "skip_once_content_unknown",
      });
      return record("answer", question.targetId, question.purpose, "held", "skip_once_content_unknown");
    }
    const changed = skipContent(tx, {
      incidentId: question.incidentId, eventId: input.ownerEventId, inputSeq: 0, receivedAt: at,
      now: at, ordinal: 0, contentKey, target: question.targetId,
      purpose: question.purpose,
    }, contentKey, input.quote);
    if (changed) bumpRevision(tx);
    result = record("answer", question.targetId, question.purpose, changed ? "applied" : "duplicate", "skip_once", currentRevision(tx));
  } else {
    insertLog(tx, at, {
      incidentId: question.incidentId, eventId: input.ownerEventId, action: "answer",
      targetId: question.targetId, purpose: question.purpose, result: "denied", reason: "explicit_decision_required",
    });
    return record("answer", question.targetId, question.purpose, "denied", "explicit_decision_required");
  }
  tx.db.prepare(`UPDATE control_question SET state = 'answered', choice = ?, owner_event_id = ?, owner_quote = ?, updated_at = ? WHERE id = ?`)
    .run(input.choice, input.ownerEventId, input.quote, at, question.id);
  releaseQuestionHolds(tx, question, at);
  insertLog(tx, at, {
    incidentId: question.incidentId, eventId: input.ownerEventId, action: "answer",
    targetId: question.targetId, purpose: question.purpose, result: result.result, reason: result.reason,
  });
  return result;
}

function openQuestionTx(tx: LayerTx, input: OpenQuestionInput, at: number): AppliedControlRecord {
  ensureSchema(tx.db);
  const existing = tx.db.prepare(
    "SELECT * FROM control_question WHERE incident_id = ? AND target_id = ? AND purpose = ?",
  ).get(input.incidentId, input.targetId, input.purpose) as Row | undefined;
  if (existing) {
    return record("question", input.targetId, input.purpose, "duplicate", "question_exists");
  }
  const open = tx.db.prepare(
    "SELECT 1 AS ok FROM control_question WHERE target_id = ? AND purpose = ? AND state IN ('pending','asked') LIMIT 1",
  ).get(input.targetId, input.purpose);
  if (open) return record("question", input.targetId, input.purpose, "denied", "clarification_already_claimed");
  const action = input.action;
  const yes = input.yesMeaning ?? (action === "clarify" ? "clarify" : "apply");
  const no = input.noMeaning ?? (action === "clarify" ? "clarify" : "keep");
  const id = digest("lulu-control-question-v1", tx.scopeRef, tx.bindingEpoch, input.incidentId, input.targetId, input.purpose);
  const holdTarget = action === "skip" ? (input.contentKey ?? input.targetId) : input.targetId;
  const reason = input.reason ?? "clarification_pending";
  tx.putHold({ incidentId: input.incidentId, targetId: holdTarget, purpose: input.purpose, reason, questionVersion: input.questionVersion ?? 1 });
  const claim = tx.claimClarification({
    incidentId: input.incidentId, targetId: holdTarget, purpose: input.purpose, questionVersion: input.questionVersion ?? 1,
  });
  if (claim.outcome !== "applied") {
    return record("question", input.targetId, input.purpose, claim.outcome as AppliedControlRecord["result"], claim.reason ?? "claim_failed");
  }
  tx.db.prepare(`INSERT INTO control_question
    (id, incident_id, event_id, target_id, purpose, reason, action, yes_meaning, no_meaning,
     content_key, question_version, state, claimed_at, asked_at, expires_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?, 'asked', ?, ?, ?, ?, ?)`).run(
    id, input.incidentId, input.eventId, input.targetId, input.purpose, reason, action, yes, no,
    input.contentKey ?? null, input.questionVersion ?? 1, at, at, input.expiresAt ?? null, at, at,
  );
  const effective = bumpRevision(tx);
  insertLog(tx, at, {
    incidentId: input.incidentId, eventId: input.eventId, action: "question",
    targetId: input.targetId, purpose: input.purpose, effectiveVersion: effective, result: "applied",
    reason: "asked:" + action,
  });
  return record("question", input.targetId, input.purpose, "applied", "asked:" + action, effective);
}

// ---- C02/C03/C04 delegation, terms and registration todo --------------------

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const DEFAULT_SHORT_MS = 7 * DAY_MS;
const DEFAULT_REVIEW_MS = 30 * DAY_MS;
const MIN_REVIEW_MS = HOUR_MS;
const MAX_REVIEW_MS = 180 * DAY_MS;
const MAX_TERM_MS = 10 * 366 * DAY_MS;
const DEFAULT_CLAIM_TTL_MS = 5 * 60_000;
const MAX_CLAIM_TTL_MS = 24 * HOUR_MS;

const RESEARCH_INTENT = /(帮我|替我|给我|帮忙|麻烦|请你?|请)?\s*(查一下|查一查|查查|查|搜一下|搜搜|搜|搜索|研究|调研|跟进|跟踪|盯|盯着|留意|看看|看一下|了解|monitor|research|track|follow|check|look\s+into|keep\s+an\s+eye)/iu;
const OPENING_INTENT = /(告诉|通知|推送|发给|发我|跟我说|说一声|汇报|同步|发消息|主动发|主动告诉|主动通知|notify|tell\s+me|let\s+me\s+know|send\s+me|ping\s+me|alert\s+me|update\s+me)/iu;
const ONGOING_INTENT = /(一直|长期|持续|永久|以后都|之后都|往后都|直到.{0,12}?(?:取消|停止|说停|喊停|叫停|不用|不要)|别停|不停|不间断|长期有效|持续跟进|继续跟进|ongoing|indefinitely|until\s+(?:i\s+)?(?:cancel|stop)|keep\s+(?:checking|following|tracking|watching)|permanently)/iu;
const REPORTED_SPEECH_START = /^(听说|据说|朋友说|同事说|他说|她说|别人说|有人(?:说|让我|要我|告诉我)|对方(?:说|让我|要我)|转述|转告)/u;
const REPORTED_SPEECH_MID = /(朋友|同事|他|她|别人|有人|对方).{0,6}(?:说|问|让我|要我|叫我).{0,20}(?:帮|查|研究|跟进|告诉|通知|关注)/u;
const EXPLICIT_REMINDER = /(提醒我|叫我|闹钟|remind\s+me)/iu;
const REMINDER_TIME = /(明早|明天|后天|今晚|今天|周[一二三四五六日天]|星期[一二三四五六日天]|上午|下午|中午|晚上|[0-9一二两三四五六七八九十]+\s*点|[0-9]{1,2}:[0-9]{2})/u;
const WHOLE_SCOPE_DISPOSITION = /(全部|所有|整个|全库|全都|一律|全局|都停|都别|都不|全停|all|everything|whole|entire)/iu;
const EXPLICIT_DISPOSITION = /(继续|保留|留下|停止|停掉|停|不要|别|删|删除|取消|忘记|重来|可以|允许|查|研究|关注|停推|keep|continue|stop|cancel|delete|remove|forget|allow|resume)/iu;

const CN_NUMERALS: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

function parseCount(raw: string): number | null {
  if (/^\d+$/.test(raw)) {
    const value = Number(raw);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (raw === "半") return 0.5;
  if (raw.length === 1) return CN_NUMERALS[raw] ?? null;
  let total = 0;
  let current = 0;
  let seen = false;
  for (const char of raw) {
    if (char === "十") {
      current = (current || 1) * 10;
      total += current;
      current = 0;
      seen = true;
    } else if (char in CN_NUMERALS) {
      current = CN_NUMERALS[char]!;
      seen = true;
    } else {
      return null;
    }
  }
  return seen ? total + current : null;
}

function zoneParts(timestamp: number, timeZone: string): {
  year: number; month: number; day: number; hour: number; minute: number; second: number;
} {
  try {
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    const parts = formatter.formatToParts(new Date(timestamp));
    const value = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
    return {
      year: value("year"), month: value("month"), day: value("day"),
      hour: value("hour") % 24, minute: value("minute"), second: value("second"),
    };
  } catch {
    const date = new Date(timestamp);
    return {
      year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(),
      hour: date.getUTCHours(), minute: date.getUTCMinutes(), second: date.getUTCSeconds(),
    };
  }
}

function zoneToUtc(
  year: number, month: number, day: number, hour: number, minute: number, second: number, timeZone: string,
): number {
  const target = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = target;
  for (let round = 0; round < 3; round++) {
    const parts = zoneParts(guess, timeZone);
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const diff = target - asUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

function addCalendarMonths(timestamp: number, months: number, timeZone: string): number {
  const parts = zoneParts(timestamp, timeZone);
  const total = parts.year * 12 + (parts.month - 1) + months;
  const year = Math.floor(total / 12);
  const month = total - year * 12 + 1;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return zoneToUtc(year, month, Math.min(parts.day, lastDay), parts.hour, parts.minute, parts.second, timeZone);
}

/**
 * Program-side explicit-term computation from the trusted receive time and
 * the store's locked time zone. The model only supplies the owner's literal
 * phrase; a missing/unparseable/oversize phrase never becomes ongoing.
 */
export function resolveDelegationTime(
  phrase: string, receivedAt: number, timeZone = "Asia/Shanghai",
): { ok: true; expiresAt: number } | { ok: false; reason: string } {
  const text = String(phrase ?? "").trim();
  if (!text) return { ok: false, reason: "empty_time_quote" };
  let expiresAt: number | null = null;
  const absolute = text.match(/(\d{4})\s*[年\/\-.]\s*(\d{1,2})\s*[月\/\-.]\s*(\d{1,2})\s*[日号]?/u)
    ?? text.match(/(?:到|截至|截止|until|by)?\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/u);
  if (absolute) {
    const hasYear = absolute.length >= 4;
    const year = hasYear ? Number(absolute[1]) : zoneParts(receivedAt, timeZone).year;
    const month = hasYear ? Number(absolute[2]) : Number(absolute[1]);
    const day = hasYear ? Number(absolute[3]) : Number(absolute[2]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const probe = new Date(Date.UTC(year, month - 1, day));
      if (probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day) {
        let targetYear = year;
        // A bare month/day after that date in the current year means next year.
        if (!hasYear) {
          const candidateEnd = zoneToUtc(year, month, day, 0, 0, 0, timeZone) + DAY_MS;
          if (candidateEnd <= receivedAt) targetYear += 1;
        }
        const next = new Date(Date.UTC(targetYear, month - 1, day + 1));
        expiresAt = zoneToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, 0, timeZone);
      }
    }
  }
  if (expiresAt === null) {
    const relative = text.match(/([0-9]+|[零〇一二两三四五六七八九十]+|半)\s*(天|日|周|星期|礼拜|个?月|年)/u);
    if (relative) {
      const count = parseCount(relative[1]!);
      const unit = relative[2]!;
      if (count !== null) {
        if (unit === "天" || unit === "日") expiresAt = receivedAt + count * DAY_MS;
        else if (unit === "周" || unit === "星期" || unit === "礼拜") expiresAt = receivedAt + count * 7 * DAY_MS;
        else if (unit.endsWith("月")) {
          expiresAt = count === 0.5 ? receivedAt + 15 * DAY_MS : addCalendarMonths(receivedAt, count, timeZone);
        } else if (unit === "年") expiresAt = addCalendarMonths(receivedAt, count * 12, timeZone);
      }
    }
  }
  if (expiresAt === null) {
    const words: Record<string, number> = {
      a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
    };
    const english = text.match(/(\d+|one|two|three|four|five|six|seven|eight|nine|ten|a|an)\s*(day|days|week|weeks|month|months|year|years)/iu);
    if (english) {
      const count = /^\d+$/.test(english[1]!) ? Number(english[1]) : words[english[1]!.toLowerCase()] ?? null;
      const unit = english[2]!.toLowerCase();
      if (count !== null) {
        if (unit.startsWith("day")) expiresAt = receivedAt + count * DAY_MS;
        else if (unit.startsWith("week")) expiresAt = receivedAt + count * 7 * DAY_MS;
        else if (unit.startsWith("month")) expiresAt = addCalendarMonths(receivedAt, count, timeZone);
        else if (unit.startsWith("year")) expiresAt = addCalendarMonths(receivedAt, count * 12, timeZone);
      }
    }
  }
  if (expiresAt === null || !Number.isSafeInteger(expiresAt)) return { ok: false, reason: "unparsed" };
  if (expiresAt <= receivedAt) return { ok: false, reason: "already_expired" };
  if (expiresAt - receivedAt > MAX_TERM_MS) return { ok: false, reason: "term_too_large" };
  return { ok: true, expiresAt };
}

function normalizeDelegationTerm(raw: unknown): "fixed" | "short" | "until_cancelled" | "unclear" {
  if (raw === "fixed" || raw === "explicit") return "fixed";
  if (raw === "short" || raw === "default_short") return "short";
  if (raw === "until_cancelled" || raw === "until-cancelled" || raw === "ongoing") return "until_cancelled";
  return "unclear";
}

function ongoingMarker(text: string | undefined): string | null {
  if (!text) return null;
  const match = text.match(ONGOING_INTENT);
  return match ? match[0] : null;
}

function isReportedSpeech(quote: string): boolean {
  const text = quote.trim();
  return REPORTED_SPEECH_START.test(text) || REPORTED_SPEECH_MID.test(text);
}

function validReviewInterval(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return null;
  if (value < MIN_REVIEW_MS || value > MAX_REVIEW_MS) return null;
  return value;
}

function decisionRecord(row: Row): DelegationDecisionRecord {
  return {
    decisionId: String(row.decision_id), decisionKey: String(row.decision_key),
    eventId: String(row.event_id), incidentId: str(row.incident_id), targetId: String(row.target_id),
    purpose: String(row.purpose), action: String(row.action), termKind: str(row.term_kind),
    termSource: str(row.term_source), expiresAt: maybeNum(row.expires_at), nextReviewAt: maybeNum(row.next_review_at),
    basis: str(row.basis), timeQuote: str(row.time_quote), sourceQuote: str(row.source_quote),
    quoteSpan: str(row.quote_span), meaningFingerprint: String(row.meaning_fingerprint),
    result: String(row.result), reason: str(row.reason), grantId: str(row.grant_id),
    grantRevision: maybeNum(row.grant_revision), registrationId: str(row.registration_id),
    receivedAt: num(row.received_at), effectiveVersion: num(row.effective_version),
    createdAt: num(row.created_at), updatedAt: num(row.updated_at),
  };
}

function registrationRow(row: Row): RegistrationRecord {
  return {
    registrationId: String(row.registration_id), registrationKey: String(row.registration_key),
    scopeRef: String(row.scope_ref), bindingEpoch: String(row.binding_epoch),
    decisionId: String(row.decision_id), targetId: String(row.target_id), purpose: String(row.purpose),
    grantRevision: num(row.grant_revision), policyRevision: num(row.policy_revision),
    planRevision: String(row.plan_revision ?? "0"), questionId: str(row.question_id),
    state: row.state as RegistrationRecord["state"], claimEpoch: num(row.claim_epoch),
    claimedBy: str(row.claimed_by), claimExpiresAt: maybeNum(row.claim_expires_at),
    nextDue: num(row.next_due), attempts: num(row.attempts), reason: str(row.reason),
    createdAt: num(row.created_at), updatedAt: num(row.updated_at),
  };
}

function registrationById(tx: { db: DatabaseSync }, registrationId: string): RegistrationRecord | null {
  if (!hasTable(tx.db, "control_registration")) return null;
  const row = tx.db.prepare("SELECT * FROM control_registration WHERE registration_id = ?")
    .get(registrationId) as Row | undefined;
  return row ? registrationRow(row) : null;
}

function findRegistration(
  tx: { db: DatabaseSync }, input: { registrationId?: string; target?: string }, scopeRef: string, bindingEpoch: string,
): RegistrationRecord | null {
  if (!hasTable(tx.db, "control_registration")) return null;
  if (nonEmpty(input.registrationId)) return registrationById(tx, input.registrationId);
  if (nonEmpty(input.target)) {
    const row = tx.db.prepare(
      `SELECT * FROM control_registration WHERE scope_ref = ? AND binding_epoch = ? AND target_id = ?
       ORDER BY created_at, registration_id LIMIT 1`,
    ).get(scopeRef, bindingEpoch, input.target) as Row | undefined;
    return row ? registrationRow(row) : null;
  }
  return null;
}

function activeRestrictionFor(
  tx: { db: DatabaseSync }, target: string, purpose: string, now: number,
): RestrictionRecord | null {
  if (!hasControlsSchema(tx.db)) return null;
  const targets = expandTargets(tx as LayerTx, target);
  for (const row of tx.db.prepare("SELECT * FROM control_restriction WHERE state = 'active'").all() as Row[]) {
    const restriction = restrictionRow(row);
    if (restriction.expiresAt !== null && now >= restriction.expiresAt) continue;
    if (restriction.purpose !== purpose && restriction.purpose !== "all") continue;
    if (restriction.targetId !== "*" && !targets.includes(restriction.targetId)) continue;
    return restriction;
  }
  return null;
}

function activeHoldFor(
  tx: { db: DatabaseSync }, target: string, purpose: string,
): { incidentId: string; targetId: string; purpose: string; reason: string } | null {
  const targets = expandTargets(tx as LayerTx, target);
  for (const row of tx.db.prepare("SELECT * FROM hold WHERE state = 'active'").all() as Row[]) {
    const holdPurpose = String(row.purpose);
    if (holdPurpose !== purpose && holdPurpose !== "all") continue;
    const holdTarget = String(row.target_id);
    if (holdTarget !== "*" && !targets.includes(holdTarget)) continue;
    if (!holdBlocks(tx, row)) continue;
    return { incidentId: String(row.incident_id), targetId: holdTarget, purpose: holdPurpose, reason: String(row.reason) };
  }
  return null;
}

function releaseDelegationHolds(tx: LayerTx, target: string, purpose: string, at: number): void {
  const reasons = [
    "delegation_conflict", "delegation_term_unclear", "delegation_time_quote_required",
    "delegation_ongoing_intent_required", "delegation_evidence_unverified",
    "delegation_time_quote_unverified", "delegation_basis_not_owner_literal",
  ];
  for (const row of tx.db.prepare("SELECT * FROM hold WHERE state = 'active' AND target_id = ?").all(target) as Row[]) {
    if (String(row.purpose) !== purpose && String(row.purpose) !== "all") continue;
    if (reasons.includes(String(row.reason))) {
      tx.db.prepare("UPDATE hold SET state = 'released', updated_at = ? WHERE id = ?").run(at, String(row.id));
    }
  }
}

function blockRegistrationsFor(
  tx: LayerTx, target: string, purpose: string, reason: string, at: number,
): void {
  if (!hasTable(tx.db, "control_registration")) return;
  const targets = target === "*" ? null : new Set(expandTargets(tx, target));
  const rows = tx.db.prepare(
    "SELECT * FROM control_registration WHERE state IN ('pending','claimed','registered')",
  ).all() as Row[];
  for (const row of rows) {
    if (targets && !targets.has(String(row.target_id))) continue;
    if (purpose !== "all" && String(row.purpose) !== purpose) continue;
    tx.db.prepare(`UPDATE control_registration SET state = 'withdrawn', reason = ?,
      claim_epoch = claim_epoch + 1, claimed_by = NULL, claim_expires_at = NULL, updated_at = ?
      WHERE registration_id = ?`).run(reason, at, String(row.registration_id));
  }
}

function upsertResearchRegistration(
  tx: LayerTx,
  input: { target: string; decisionId: string; grantVersion: number; planRevision?: string; now: number; nextDue: number },
): RegistrationRecord {
  const key = digest("lulu-registration-key-v1", tx.scopeRef, tx.bindingEpoch, input.target, "research");
  const policyRevision = tx.state().policyRevision;
  const plan = nonEmpty(input.planRevision) ? input.planRevision.slice(0, 120) : null;
  const existing = tx.db.prepare("SELECT * FROM control_registration WHERE registration_key = ?").get(key) as Row | undefined;
  if (existing) {
    const id = String(existing.registration_id);
    if (String(existing.state) === "registered") {
      tx.db.prepare(`UPDATE control_registration SET decision_id = ?, grant_revision = ?, policy_revision = ?,
        plan_revision = COALESCE(?, plan_revision), updated_at = ? WHERE registration_id = ?`)
        .run(input.decisionId, input.grantVersion, policyRevision, plan, input.now, id);
    } else {
      // A newer delegation is a new verified decision: hand the single stable
      // todo back to pending and invalidate any old claim epoch.
      tx.db.prepare(`UPDATE control_registration SET decision_id = ?, grant_revision = ?, policy_revision = ?,
        plan_revision = ?, question_id = NULL, state = 'pending', claim_epoch = claim_epoch + 1,
        claimed_by = NULL, claim_expires_at = NULL, next_due = ?, attempts = 0, reason = NULL, updated_at = ?
        WHERE registration_id = ?`).run(
        input.decisionId, input.grantVersion, policyRevision, plan ?? String(existing.plan_revision ?? "0"),
        input.nextDue, input.now, id,
      );
    }
    return registrationById(tx, id)!;
  }
  const id = "reg." + key.slice(0, 40);
  tx.db.prepare(`INSERT INTO control_registration
    (registration_id, registration_key, scope_ref, binding_epoch, decision_id, target_id, purpose,
     grant_revision, policy_revision, plan_revision, question_id, state, claim_epoch, claimed_by,
     claim_expires_at, next_due, attempts, reason, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'research', ?, ?, ?, NULL, 'pending', 0, NULL, NULL, ?, 0, NULL, ?, ?)`).run(
    id, key, tx.scopeRef, tx.bindingEpoch, input.decisionId, input.target, input.grantVersion,
    policyRevision, plan ?? "0", input.nextDue, input.now, input.now,
  );
  return registrationById(tx, id)!;
}

function registrationRecheck(
  tx: LayerTx, registration: RegistrationRecord, now: number,
): { ok: true } | { ok: false; terminal: boolean; state?: RegistrationRecord["state"]; reason: string } {
  if (registration.scopeRef !== tx.scopeRef || registration.bindingEpoch !== tx.bindingEpoch) {
    return { ok: false, terminal: true, state: "withdrawn", reason: "identity_mismatch" };
  }
  if (registration.purpose !== "research") {
    return { ok: false, terminal: true, state: "withdrawn", reason: "purpose_not_research" };
  }
  const decision = tx.db.prepare("SELECT * FROM control_decision WHERE decision_id = ?")
    .get(registration.decisionId) as Row | undefined;
  if (!decision || String(decision.target_id) !== registration.targetId
    || String(decision.purpose) !== "research") {
    return { ok: false, terminal: true, state: "withdrawn", reason: "decision_missing" };
  }
  const current = grantStatus(tx.db, registration.targetId, "research", now);
  if (!current.grant) {
    const reason = current.reason ?? "grant_missing";
    if (reason === "grant_expired") return { ok: false, terminal: true, state: "expired", reason };
    return { ok: false, terminal: true, state: "withdrawn", reason };
  }
  if (current.grant.version !== registration.grantRevision && registration.state !== "registered") {
    return { ok: false, terminal: false, reason: "grant_revision_changed" };
  }
  const decisionResult = evaluateWithDb(
    tx.db, { target: registration.targetId, purpose: "research", now }, now, tx.scopeRef, tx.bindingEpoch,
  );
  if (!decisionResult.allowed) {
    const reason = decisionResult.reason ?? "not_allowed";
    if (reason === "grant_expired") return { ok: false, terminal: true, state: "expired", reason };
    if (reason === "grant_revoked" || reason === "grant_forgotten" || reason === "grant_missing") {
      return { ok: false, terminal: true, state: "withdrawn", reason };
    }
    return { ok: false, terminal: false, reason };
  }
  return { ok: true };
}

function claimRegistrationTx(
  tx: LayerTx, input: RegistrationClaimInput, now: number,
): RegistrationClaimResult {
  ensureSchema(tx.db);
  const registration = findRegistration(tx, input, tx.scopeRef, tx.bindingEpoch);
  if (!registration) return { outcome: "not_found", reason: "registration_not_found", registration: null };
  if (input.holder !== undefined && !nonEmpty(input.holder)) {
    return { outcome: "invalid", reason: "invalid_holder", registration };
  }
  if (registration.state === "registered") {
    return { outcome: "denied", reason: "already_registered", registration };
  }
  if (registration.state === "withdrawn" || registration.state === "expired"
    || registration.state === "blocked" || registration.state === "failed") {
    return { outcome: "denied", reason: registration.reason ?? registration.state, registration };
  }
  if (registration.state === "claimed" && registration.claimExpiresAt !== null && now < registration.claimExpiresAt) {
    return { outcome: "denied", reason: "already_claimed", registration };
  }
  const recheck = registrationRecheck(tx, registration, now);
  if (!recheck.ok) {
    if (recheck.terminal) {
      const bump = registration.state === "claimed" ? 1 : 0;
      tx.db.prepare(`UPDATE control_registration SET state = ?, reason = ?, claim_epoch = claim_epoch + ?,
        claimed_by = NULL, claim_expires_at = NULL, updated_at = ? WHERE registration_id = ?`)
        .run(recheck.state ?? "withdrawn", recheck.reason, bump, now, registration.registrationId);
      return { outcome: "denied", reason: recheck.reason, registration: registrationById(tx, registration.registrationId) };
    }
    return { outcome: "blocked", reason: recheck.reason, registration };
  }
  let ttl = DEFAULT_CLAIM_TTL_MS;
  if (input.claimTtlMs !== undefined) {
    if (!Number.isSafeInteger(input.claimTtlMs) || input.claimTtlMs <= 0 || input.claimTtlMs > MAX_CLAIM_TTL_MS) {
      return { outcome: "invalid", reason: "invalid_claim_ttl", registration };
    }
    ttl = input.claimTtlMs;
  }
  const epoch = registration.claimEpoch + 1;
  const holder = nonEmpty(input.holder) ? input.holder.slice(0, 120) : "w08";
  tx.db.prepare(`UPDATE control_registration SET state = 'claimed', claim_epoch = ?, claimed_by = ?,
    claim_expires_at = ?, attempts = attempts + 1, next_due = ?, policy_revision = ?, reason = NULL,
    updated_at = ? WHERE registration_id = ?`).run(
    epoch, holder, now + ttl, now, tx.state().policyRevision, now, registration.registrationId,
  );
  return { outcome: "claimed", reason: null, registration: registrationById(tx, registration.registrationId) };
}

function settleRegistrationTx(
  tx: LayerTx, input: RegistrationSettleInput, now: number,
): RegistrationResult {
  ensureSchema(tx.db);
  const registration = registrationById(tx, input.registrationId);
  if (!registration) return { outcome: "invalid", reason: "registration_not_found", registration: null };
  if (registration.state === "registered") {
    if (input.state === "registered"
      && (!nonEmpty(input.questionId) || input.questionId === registration.questionId)
      && (input.planRevision === undefined || input.planRevision === registration.planRevision)) {
      return { outcome: "duplicate", reason: "already_registered", registration };
    }
    const conflictReason = input.planRevision !== undefined && input.planRevision !== registration.planRevision
      ? "plan_conflict" : "question_conflict";
    return { outcome: "denied", reason: conflictReason, registration };
  }
  if (registration.state !== "claimed") {
    return { outcome: "denied", reason: "not_claimed", registration };
  }
  if (input.claimEpoch !== registration.claimEpoch) {
    return { outcome: "denied", reason: "stale_claim_epoch", registration };
  }
  if (registration.claimExpiresAt !== null && now >= registration.claimExpiresAt) {
    return { outcome: "denied", reason: "claim_expired", registration };
  }
  if (input.state === "registered") {
    if (!nonEmpty(input.questionId)) return { outcome: "invalid", reason: "question_required", registration };
    const recheck = registrationRecheck(tx, registration, now);
    if (!recheck.ok) {
      if (recheck.terminal) {
        tx.db.prepare(`UPDATE control_registration SET state = ?, reason = ?, claim_epoch = claim_epoch + 1,
          claimed_by = NULL, claim_expires_at = NULL, updated_at = ? WHERE registration_id = ?`)
          .run(recheck.state ?? "withdrawn", recheck.reason, now, registration.registrationId);
      } else {
        tx.db.prepare(`UPDATE control_registration SET state = 'pending', reason = ?,
          claimed_by = NULL, claim_expires_at = NULL, updated_at = ? WHERE registration_id = ?`)
          .run(recheck.reason, now, registration.registrationId);
      }
      return { outcome: "denied", reason: recheck.reason, registration: registrationById(tx, registration.registrationId) };
    }
    if (input.planRevision !== undefined && registration.planRevision !== "0"
      && input.planRevision !== registration.planRevision) {
      return { outcome: "denied", reason: "plan_conflict", registration };
    }
    const plan = nonEmpty(input.planRevision) ? input.planRevision.slice(0, 120) : registration.planRevision;
    tx.db.prepare(`UPDATE control_registration SET state = 'registered', question_id = ?, plan_revision = ?,
      claimed_by = NULL, claim_expires_at = NULL, next_due = COALESCE(?, next_due), reason = NULL,
      updated_at = ? WHERE registration_id = ?`).run(
      input.questionId!.slice(0, 200), plan, input.nextDue ?? null, now, registration.registrationId,
    );
    return { outcome: "settled", reason: null, registration: registrationById(tx, registration.registrationId) };
  }
  if (input.state !== "failed" && input.state !== "blocked" && input.state !== "withdrawn" && input.state !== "expired") {
    return { outcome: "invalid", reason: "invalid_settle_state", registration };
  }
  tx.db.prepare(`UPDATE control_registration SET state = ?, reason = ?,
    claimed_by = NULL, claim_expires_at = NULL, next_due = COALESCE(?, next_due), updated_at = ?
    WHERE registration_id = ?`).run(
    input.state, input.reason ?? input.state, input.nextDue ?? null, now, registration.registrationId,
  );
  return { outcome: "settled", reason: null, registration: registrationById(tx, registration.registrationId) };
}

function requeueRegistrationTx(
  tx: LayerTx, input: RegistrationRequeueInput, now: number,
): RegistrationResult {
  ensureSchema(tx.db);
  const registration = registrationById(tx, input.registrationId);
  if (!registration) return { outcome: "invalid", reason: "registration_not_found", registration: null };
  if (registration.state === "claimed") {
    if (input.claimEpoch !== registration.claimEpoch) {
      return { outcome: "denied", reason: "stale_claim_epoch", registration };
    }
    if (registration.claimExpiresAt !== null && now >= registration.claimExpiresAt) {
      return { outcome: "denied", reason: "claim_expired", registration };
    }
  } else if (registration.state === "blocked" || registration.state === "failed") {
    if (input.claimEpoch !== registration.claimEpoch) {
      return { outcome: "denied", reason: "stale_claim_epoch", registration };
    }
  } else {
    return { outcome: "denied", reason: "not_retryable", registration };
  }
  tx.db.prepare(`UPDATE control_registration SET state = 'pending', claimed_by = NULL, claim_expires_at = NULL,
    next_due = COALESCE(?, next_due), reason = ?, updated_at = ? WHERE registration_id = ?`).run(
    input.nextDue ?? null, input.reason ?? "requeued", now, registration.registrationId,
  );
  return { outcome: "settled", reason: "requeued", registration: registrationById(tx, registration.registrationId) };
}

function processRegistrationTx(
  tx: LayerTx, input: RegistrationConsumeInput, now: number,
): RegistrationConsumeResult {
  ensureSchema(tx.db);
  const claimed = claimRegistrationTx(tx, {
    registrationId: input.registrationId, target: input.target, holder: input.holder,
    claimTtlMs: input.claimTtlMs, now,
  }, now);
  if (claimed.outcome !== "claimed" || !claimed.registration) {
    const outcome: RegistrationConsumeResult["outcome"] = claimed.outcome === "blocked" ? "blocked"
      : claimed.outcome === "not_found" ? "not_found"
        : claimed.outcome === "invalid" ? "invalid" : "denied";
    return { outcome, reason: claimed.reason, registration: claimed.registration };
  }
  const registration = claimed.registration;
  const result = input.register(tx, registration);
  if (result && result.ok === true && nonEmpty(result.questionId)) {
    const settled = settleRegistrationTx(tx, {
      registrationId: registration.registrationId, claimEpoch: registration.claimEpoch,
      state: "registered", questionId: result.questionId, planRevision: result.planRevision,
      nextDue: result.nextDue, now,
    }, now);
    return {
      outcome: settled.outcome === "settled" || settled.outcome === "duplicate" ? "registered" : "denied",
      reason: settled.reason, registration: settled.registration, registerResult: result,
    };
  }
  const reason = result?.reason ?? (result?.ok === true ? "question_required" : "register_failed");
  const settled = settleRegistrationTx(tx, {
    registrationId: registration.registrationId, claimEpoch: registration.claimEpoch,
    state: "failed", reason, nextDue: result?.nextDue, now,
  }, now);
  return {
    outcome: "failed", reason: settled.reason ?? reason, registration: settled.registration, registerResult: result,
  };
}

function insertDelegationDecision(
  tx: LayerTx, entry: {
    decisionId: string; decisionKey: string; eventId: string; incidentId: string; inputSeq: number;
    target: string; purpose: string; termKind: string | null; termSource: string | null;
    timeQuote: string | null; sourceQuote: string | null; quote: string; expiresAt: number | null;
    nextReviewAt: number | null; basis: string | null; meaning: string; result: string;
    reason: string | null; grantId: string | null; grantRevision: number | null;
    registrationId: string | null; receivedAt: number; effectiveVersion: number; at: number;
  },
): void {
  tx.db.prepare(`INSERT INTO control_decision
    (decision_id, decision_key, scope_ref, binding_epoch, event_id, incident_id, input_seq, target_id,
     purpose, action, term_kind, term_source, time_quote, source_quote, quote_span, expires_at,
     next_review_at, basis, meaning_fingerprint, result, reason, grant_id, grant_revision,
     registration_id, received_at, effective_version, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    entry.decisionId, entry.decisionKey, tx.scopeRef, tx.bindingEpoch, entry.eventId, entry.incidentId,
    entry.inputSeq, entry.target, entry.purpose, "delegate", entry.termKind, entry.termSource,
    entry.timeQuote, entry.sourceQuote, entry.quote, entry.expiresAt, entry.nextReviewAt, entry.basis,
    entry.meaning, entry.result, entry.reason, entry.grantId, entry.grantRevision, entry.registrationId,
    entry.receivedAt, entry.effectiveVersion, entry.at, entry.at,
  );
}

function delegateTx(
  tx: LayerTx, input: DelegationInput, at: number,
  defaults?: { eventId?: string; incidentId?: string; text?: string; catalog?: ControlCatalog },
): AppliedControlRecord {
  ensureSchema(tx.db);
  const targetRaw = nonEmpty(input.target) ? input.target : "";
  const purposeRaw = String(input.purpose ?? "");
  const baseRecord = (
    result: AppliedControlRecord["result"], reason: string | null, target: string | null = targetRaw || null,
    extra: Partial<AppliedControlRecord> = {},
  ): AppliedControlRecord => ({
    kind: "delegate", target, purpose: purposeRaw || null, result, reason, ...extra,
  });
  if (input.kind !== undefined && input.kind !== "delegate") return baseRecord("invalid", "invalid_kind");
  if (input.scopeRef !== undefined && input.scopeRef !== tx.scopeRef) {
    return baseRecord("denied", "identity_mismatch");
  }
  if (input.bindingEpoch !== undefined && input.bindingEpoch !== tx.bindingEpoch) {
    return baseRecord("denied", "identity_mismatch");
  }
  const eventId = input.eventId ?? defaults?.eventId;
  if (!nonEmpty(eventId)) return baseRecord("invalid", "verified_event_required");
  const event = tx.db.prepare("SELECT * FROM inbound_event WHERE id = ?").get(eventId) as Row | undefined;
  if (!event) return baseRecord("invalid", "trusted_event_required");
  const incidentId = nonEmpty(input.incidentId ?? defaults?.incidentId)
    ? String(input.incidentId ?? defaults?.incidentId) : "delegate." + eventId;
  const inputSeq = num(event.input_seq);
  const receivedAt = num(event.received_at);
  const log = (
    target: string | null, result: string, reason: string | null, effectiveVersion?: number,
  ) => insertLog(tx, at, {
    incidentId, eventId, inputSeq, action: "delegate", targetId: target, sourceTarget: targetRaw || null,
    purpose: purposeRaw || null, result, reason, ...(effectiveVersion !== undefined ? { effectiveVersion } : {}),
  });
  if (!(DELEGATION_PURPOSES as readonly string[]).includes(purposeRaw)) {
    log(targetRaw || null, "invalid", "purpose_not_delegable");
    return baseRecord("invalid", "purpose_not_delegable");
  }
  const text = input.text ?? defaults?.text;
  const catalog = input.catalog ?? defaults?.catalog;
  if (!nonEmpty(text)) return baseRecord("invalid", "owner_text_required");
  if (!nonEmpty(input.quote) || !literalQuote(text, input.quote)) {
    const holdTarget = targetRaw || "unresolved.delegation";
    tx.putHold({
      incidentId, targetId: holdTarget === "*" ? "unresolved.delegation" : holdTarget,
      purpose: purposeRaw, reason: "delegation_evidence_unverified",
    });
    log(holdTarget, "invalid", "quote_not_owner_literal");
    return baseRecord("invalid", "quote_not_owner_literal", holdTarget);
  }
  if (isReportedSpeech(input.quote)) {
    log(targetRaw || null, "invalid", "reported_speech_not_owner_request");
    return baseRecord("invalid", "reported_speech_not_owner_request");
  }
  if (input.evidenceTrusted === false) {
    log(targetRaw || null, "invalid", "evidence_not_trusted");
    return baseRecord("invalid", "evidence_not_trusted");
  }
  const hasResearch = RESEARCH_INTENT.test(input.quote);
  const hasOpening = OPENING_INTENT.test(input.quote);
  const reminderOnly = EXPLICIT_REMINDER.test(input.quote) && REMINDER_TIME.test(input.quote)
    && !hasResearch && !ongoingMarker(input.quote);
  if (reminderOnly) {
    log(targetRaw || null, "invalid", "explicit_reminder_path");
    return baseRecord("invalid", "explicit_reminder_path");
  }
  if (purposeRaw === "research" && !hasResearch) {
    log(targetRaw || null, "invalid", "explicit_owner_delegation_required");
    return baseRecord("invalid", "explicit_owner_delegation_required");
  }
  if (purposeRaw === "opening" && !hasOpening) {
    log(targetRaw || null, "invalid", "explicit_owner_delegation_required");
    return baseRecord("invalid", "explicit_owner_delegation_required");
  }
  if (input.policyAllowed === false) {
    log(targetRaw || null, "denied", "policy_not_allowed");
    return baseRecord("denied", "policy_not_allowed");
  }
  if (!catalog) {
    log(targetRaw || null, "invalid", "catalog_required");
    return baseRecord("invalid", "catalog_required");
  }
  const resolved = resolveTarget(tx, targetRaw, "delegate", input.new_label, catalog, at, eventId);
  if (!resolved.ok) {
    const holdTarget = (resolved.target ?? targetRaw) || "unresolved.delegation";
    tx.putHold({
      incidentId, targetId: holdTarget, purpose: purposeRaw,
      reason: "delegation_target:" + resolved.reason,
    });
    log(holdTarget, "denied", resolved.reason);
    return baseRecord("denied", resolved.reason, holdTarget);
  }
  const target = resolved.target;
  let timeQuote: string | null = null;
  if (input.time_quote !== undefined && input.time_quote !== null && String(input.time_quote).length > 0) {
    const candidate = String(input.time_quote);
    if (!literalQuote(text, candidate)) {
      tx.putHold({ incidentId, targetId: target, purpose: purposeRaw, reason: "delegation_time_quote_unverified" });
      log(target, "invalid", "time_quote_not_owner_literal");
      return baseRecord("invalid", "time_quote_not_owner_literal", target);
    }
    timeQuote = candidate;
  }
  let sourceQuote: string | null = null;
  if (input.source_quote !== undefined && input.source_quote !== null && String(input.source_quote).length > 0) {
    const candidate = String(input.source_quote);
    if (!literalQuote(text, candidate)) {
      tx.putHold({ incidentId, targetId: target, purpose: purposeRaw, reason: "delegation_source_quote_unverified" });
      log(target, "invalid", "source_quote_not_owner_literal");
      return baseRecord("invalid", "source_quote_not_owner_literal", target);
    }
    sourceQuote = candidate;
  }

  const proposed = normalizeDelegationTerm(input.term);
  const timeZone = tx.state().timeZone;
  let termKind: "fixed" | "until_cancelled" | null = null;
  let termSource: "explicit" | "default_short" | "until_cancelled" | null = null;
  let expiresAt: number | null = null;
  let nextReviewAt: number | null = null;
  let reviewIntervalMs: number | null = null;
  let basis: string | null = null;
  let unclearReason: string | null = null;
  if (proposed === "fixed") {
    if (!timeQuote) {
      unclearReason = "delegation_time_quote_required";
    } else {
      const parsed = resolveDelegationTime(timeQuote, receivedAt, timeZone);
      if (!parsed.ok) unclearReason = "delegation_term_unclear";
      else {
        termKind = "fixed"; termSource = "explicit"; expiresAt = parsed.expiresAt;
      }
    }
  } else if (proposed === "short") {
    if (timeQuote) {
      // A specified time wins over the short default (decision 04).
      const parsed = resolveDelegationTime(timeQuote, receivedAt, timeZone);
      if (!parsed.ok) unclearReason = "delegation_term_unclear";
      else {
        termKind = "fixed"; termSource = "explicit"; expiresAt = parsed.expiresAt;
      }
    } else {
      termKind = "fixed"; termSource = "default_short"; expiresAt = receivedAt + DEFAULT_SHORT_MS;
    }
  } else if (proposed === "until_cancelled") {
    if (timeQuote) {
      const parsed = resolveDelegationTime(timeQuote, receivedAt, timeZone);
      if (!parsed.ok) unclearReason = "delegation_term_unclear";
      else {
        // An explicit finite time is never widened to an ongoing grant.
        termKind = "fixed"; termSource = "explicit"; expiresAt = parsed.expiresAt;
      }
    } else {
      const marker = ongoingMarker(input.quote) ?? ongoingMarker(text);
      if (!marker) {
        unclearReason = "delegation_ongoing_intent_required";
      } else if (input.basis !== undefined && String(input.basis).length > 0 && !literalQuote(text, String(input.basis))) {
        unclearReason = "delegation_basis_not_owner_literal";
      } else {
        basis = input.basis !== undefined && String(input.basis).length > 0 ? String(input.basis) : marker;
        const interval = input.review_interval_ms === undefined
          ? DEFAULT_REVIEW_MS : validReviewInterval(input.review_interval_ms);
        if (interval === null) {
          unclearReason = "invalid_review_interval";
        } else {
          termKind = "until_cancelled"; termSource = "until_cancelled"; expiresAt = null;
          reviewIntervalMs = interval; nextReviewAt = receivedAt + interval;
        }
      }
    }
  } else {
    unclearReason = "delegation_term_unclear";
  }

  const meaning = termKind === null
    ? digest("lulu-delegation-meaning-v1", target, purposeRaw, "unclear", String(input.term ?? ""), timeQuote ?? "", 0, 0)
    : digest("lulu-delegation-meaning-v1", target, purposeRaw, termKind, termSource, expiresAt, nextReviewAt);
  const decisionKey = digest(
    "lulu-delegation-decision-v1", tx.scopeRef, tx.bindingEpoch, eventId, target, purposeRaw, "delegate",
  );
  const existingDecision = tx.db.prepare("SELECT * FROM control_decision WHERE decision_key = ?")
    .get(decisionKey) as Row | undefined;
  if (existingDecision) {
    if (String(existingDecision.meaning_fingerprint) === meaning) {
      const original = String(existingDecision.result);
      const result = (original === "applied" ? "duplicate" : original) as AppliedControlRecord["result"];
      return baseRecord(result, original === "applied" ? "same_decision" : (str(existingDecision.reason) ?? "same_decision"), target, {
        effectiveVersion: num(existingDecision.effective_version),
        decisionId: String(existingDecision.decision_id), termKind: str(existingDecision.term_kind) ?? undefined,
        expiresAt: maybeNum(existingDecision.expires_at), nextReviewAt: maybeNum(existingDecision.next_review_at),
        registrationId: str(existingDecision.registration_id),
      });
    }
    // Same business key, different meaning: protect the current decision and
    // wait for a trusted original/new explicit owner event instead of guessing.
    tx.putHold({ incidentId, targetId: target, purpose: purposeRaw, reason: "delegation_conflict" });
    log(target, "held", "delegation_conflict");
    return baseRecord("held", "delegation_conflict", target);
  }
  // A late proposal for an already-superseded input can never override a newer
  // decision (stop/pause/term) that has already been applied.
  const maxAppliedRow = tx.db.prepare("SELECT max(input_seq) AS n FROM control_applied_event").get() as Row | undefined;
  if (maxAppliedRow && maxAppliedRow.n !== null && maxAppliedRow.n !== undefined && inputSeq < num(maxAppliedRow.n)) {
    log(target, "stale", "older_than_applied");
    return baseRecord("stale", "older_than_applied", target);
  }
  if (termKind === null) {
    const reason = unclearReason ?? "delegation_term_unclear";
    tx.putHold({ incidentId, targetId: target, purpose: purposeRaw, reason });
    insertDelegationDecision(tx, {
      decisionId: decisionKey, decisionKey, eventId, incidentId, inputSeq, target, purpose: purposeRaw,
      termKind: "unclear", termSource: null, timeQuote, sourceQuote, quote: input.quote, expiresAt: null,
      nextReviewAt: null, basis: null, meaning, result: "held", reason, grantId: null, grantRevision: null,
      registrationId: null, receivedAt, effectiveVersion: currentRevision(tx), at,
    });
    log(target, "held", reason);
    return baseRecord("held", reason, target, { decisionId: decisionKey, termKind: "unclear" });
  }
  if (expiresAt !== null && expiresAt <= at) {
    insertDelegationDecision(tx, {
      decisionId: decisionKey, decisionKey, eventId, incidentId, inputSeq, target, purpose: purposeRaw,
      termKind, termSource, timeQuote, sourceQuote, quote: input.quote, expiresAt, nextReviewAt: null,
      basis: null, meaning, result: "invalid", reason: "already_expired", grantId: null, grantRevision: null,
      registrationId: null, receivedAt, effectiveVersion: currentRevision(tx), at,
    });
    log(target, "invalid", "already_expired");
    return baseRecord("invalid", "already_expired", target, { decisionId: decisionKey, termKind, expiresAt });
  }

  // Valid explicit owner decision: write grant version, subscription, release
  // only delegation-specific holds, and create the research registration todo.
  releaseDelegationHolds(tx, target, purposeRaw, at);
  const existingGrant = tx.db.prepare(
    "SELECT * FROM control_grant WHERE target_id = ? AND purpose = ?",
  ).get(target, purposeRaw) as Row | undefined;
  const grantId = existingGrant ? String(existingGrant.id)
    : digest("lulu-control-grant-v1", tx.scopeRef, tx.bindingEpoch, target, purposeRaw);
  const grantVersion = existingGrant ? num(existingGrant.version) + 1 : 1;
  if (existingGrant) {
    tx.db.prepare(`UPDATE control_grant SET state = 'active', version = ?, incident_id = ?, event_id = ?,
      fact_id = NULL, quote_span = ?, granted_at = ?, expires_at = ?, revoked_at = NULL, revoked_reason = NULL,
      updated_at = ? WHERE id = ?`).run(
      grantVersion, incidentId, eventId, input.quote, at, expiresAt, at, grantId,
    );
  } else {
    tx.db.prepare(`INSERT INTO control_grant
      (id, target_id, purpose, state, version, incident_id, event_id, fact_id, quote_span,
       granted_at, expires_at, created_at, updated_at)
      VALUES (?, ?, ?, 'active', 1, ?, ?, NULL, ?, ?, ?, ?, ?)`).run(
      grantId, target, purposeRaw, incidentId, eventId, input.quote, at, expiresAt, at, at,
    );
  }
  upsertGrantTerm(tx, grantId, {
    termKind, termSource: termSource ?? "explicit", nextReviewAt, reviewIntervalMs, basis, decisionId: decisionKey,
  }, at);
  const restriction = activeRestrictionFor(tx, target, purposeRaw, at);
  const subState = restriction ? "stopped" : "active";
  const existingSub = tx.db.prepare(
    "SELECT * FROM control_subscription WHERE target_id = ? AND kind = 'watch' AND purpose = ?",
  ).get(target, purposeRaw) as Row | undefined;
  if (existingSub) {
    tx.db.prepare(`UPDATE control_subscription SET state = ?, label = COALESCE(?, label), slot = ?,
      event_id = ?, incident_id = ?, quote_span = ?, version = version + 1, expires_at = ?, updated_at = ?
      WHERE id = ?`).run(
      subState, input.new_label ?? null, targetRaw, eventId, incidentId, input.quote, expiresAt, at,
      String(existingSub.id),
    );
  } else {
    tx.db.prepare(`INSERT INTO control_subscription
      (id, target_id, purpose, kind, state, label, slot, event_id, incident_id, quote_span, version,
       expires_at, created_at, updated_at)
      VALUES (?, ?, ?, 'watch', ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`).run(
      digest("lulu-control-subscription-v1", tx.scopeRef, tx.bindingEpoch, target, "watch", purposeRaw),
      target, purposeRaw, subState, input.new_label ?? null, targetRaw, eventId, incidentId, input.quote,
      expiresAt, at, at,
    );
  }
  linkEvidence(tx, target, eventId, purposeRaw, at);
  let registrationId: string | null = null;
  if (purposeRaw === "research") {
    const registration = upsertResearchRegistration(tx, {
      target, decisionId: decisionKey, grantVersion, planRevision: input.planRevision,
      now: at, nextDue: at,
    });
    registrationId = registration.registrationId;
  }
  const blockingHold = restriction ? null : activeHoldFor(tx, target, purposeRaw);
  const result: AppliedControlRecord["result"] = restriction || blockingHold ? "held" : "applied";
  const reason = restriction ? "restricted:" + restriction.kind
    : blockingHold ? "hold:" + blockingHold.reason : null;
  const effectiveVersion = bumpRevision(tx);
  insertDelegationDecision(tx, {
    decisionId: decisionKey, decisionKey, eventId, incidentId, inputSeq, target, purpose: purposeRaw,
    termKind, termSource, timeQuote, sourceQuote, quote: input.quote, expiresAt, nextReviewAt, basis,
    meaning, result, reason, grantId, grantRevision: grantVersion, registrationId, receivedAt,
    effectiveVersion, at,
  });
  log(target, result, reason, effectiveVersion);
  return baseRecord(result, reason, target, {
    effectiveVersion, decisionId: decisionKey, registrationId, termKind,
    expiresAt, nextReviewAt,
  });
}

function reviewDelegationTx(tx: LayerTx, input: DelegationReviewInput, at: number): AppliedControlRecord {
  ensureSchema(tx.db);
  const row = tx.db.prepare("SELECT * FROM control_grant WHERE target_id = ? AND purpose = ?")
    .get(input.target, input.purpose) as Row | undefined;
  if (!row || String(row.state) !== "active") {
    return record("review", input.target, input.purpose, "denied", "grant_missing");
  }
  const grant = grantRowWithTerm(tx.db, row);
  if (grant.termKind !== "until_cancelled") {
    return record("review", input.target, input.purpose, "denied", "not_ongoing");
  }
  if (grant.expiresAt !== null && at >= grant.expiresAt) {
    return record("review", input.target, input.purpose, "denied", "grant_expired");
  }
  if (grant.nextReviewAt !== null && at < grant.nextReviewAt) {
    return record("review", input.target, input.purpose, "denied", "review_not_due");
  }
  const currentInterval = grant.reviewIntervalMs ?? DEFAULT_REVIEW_MS;
  let interval = currentInterval;
  if (input.action === "downgrade") {
    const requested = validReviewInterval(input.review_interval_ms);
    if (requested === null) return record("review", input.target, input.purpose, "invalid", "invalid_review_interval");
    if (requested <= currentInterval) {
      return record("review", input.target, input.purpose, "denied", "not_a_downgrade");
    }
    interval = requested;
  } else if (input.action !== "continue") {
    return record("review", input.target, input.purpose, "invalid", "invalid_review_action");
  }
  const nextReviewAt = at + interval;
  // Review only moves the independent review date; it never changes expiry,
  // grant state/version or creates a new permission.
  tx.db.prepare("UPDATE control_grant SET updated_at = ? WHERE id = ?").run(at, String(row.id));
  upsertGrantTerm(tx, String(row.id), {
    termKind: "until_cancelled", termSource: "until_cancelled", nextReviewAt,
    reviewIntervalMs: interval, basis: grant.basis, decisionId: grant.decisionId,
  }, at);
  const effectiveVersion = bumpRevision(tx);
  insertLog(tx, at, {
    incidentId: "review." + input.target, action: "review", targetId: input.target, sourceTarget: input.target,
    purpose: input.purpose, effectiveVersion, result: "applied", reason: input.action,
  });
  return {
    ...record("review", input.target, input.purpose, "applied", input.action, effectiveVersion),
    nextReviewAt, expiresAt: null, termKind: "until_cancelled",
  };
}

function lostScopeTargets(input: LostOriginalScopeRequest): { targets: string[]; purposes: string[]; wholeStore: boolean } {
  const targets = [...new Set((input.targets ?? []).map((item) => String(item).trim()).filter(Boolean))];
  const purposes = [...new Set((input.purposes ?? []).map((item) => String(item).trim()).filter(Boolean))];
  return {
    targets: targets.length ? targets : ["*"],
    purposes: purposes.length ? purposes : ["all"],
    wholeStore: targets.length === 0 || targets.includes("*"),
  };
}

function computeLostScope(
  tx: { db: DatabaseSync }, input: LostOriginalScopeRequest, now: number,
): LostOriginalScopePreview {
  const empty: LostOriginalScopePreview = {
    ok: false, reason: null, eventId: null, revision: null, targets: [], purposes: [],
    wholeStore: false, grants: [], subscriptions: [], registrationIds: [],
    counts: { grants: 0, subscriptions: 0, registrations: 0 }, scopeVersion: "",
  };
  const event = tx.db.prepare("SELECT * FROM inbound_event WHERE id = ?").get(input.eventId) as Row | undefined;
  if (!event) return { ...empty, reason: "unknown_inbound" };
  if (String(event.status) !== "unverified") return { ...empty, reason: "not_unverified", eventId: input.eventId };
  if (input.expectedRevision !== undefined && num(event.revision) !== input.expectedRevision) {
    return { ...empty, reason: "inbound_revision", eventId: input.eventId, revision: num(event.revision) };
  }
  const { targets, purposes, wholeStore } = lostScopeTargets(input);
  const expanded = new Set<string>();
  if (!wholeStore) {
    for (const target of targets) for (const item of expandTargets(tx as LayerTx, target)) expanded.add(item);
  }
  const targetMatches = (target: string) => wholeStore || expanded.has(target);
  const purposeMatches = (purpose: string) => purposes.includes("all") || purposes.includes(purpose);
  const grants: GrantRecord[] = [];
  const subscriptions: SubscriptionRecord[] = [];
  const registrationIds: string[] = [];
  if (hasControlsSchema(tx.db)) {
    for (const row of tx.db.prepare("SELECT * FROM control_grant WHERE state = 'active' ORDER BY id").all() as Row[]) {
      const grant = grantRowWithTerm(tx.db, row);
      if (!targetMatches(grant.targetId) || !purposeMatches(grant.purpose)) continue;
      if (grant.expiresAt !== null && now >= grant.expiresAt) continue;
      grants.push(grant);
    }
    for (const row of tx.db.prepare("SELECT * FROM control_subscription WHERE state = 'active' ORDER BY id").all() as Row[]) {
      const sub = subscriptionRow(row);
      if (!targetMatches(sub.targetId) || !purposeMatches(sub.purpose)) continue;
      subscriptions.push(sub);
    }
    if (hasTable(tx.db, "control_registration")) {
      for (const row of tx.db.prepare(
        "SELECT * FROM control_registration WHERE state IN ('pending','claimed','registered') ORDER BY registration_id",
      ).all() as Row[]) {
        if (!targetMatches(String(row.target_id))) continue;
        if (!purposeMatches(String(row.purpose))) continue;
        registrationIds.push(String(row.registration_id));
      }
    }
  }
  const scopeVersion = digest(
    "lulu-lost-original-scope-v1", input.eventId, num(event.revision), String(event.content_fingerprint),
    targets.join(","), purposes.join(","),
    JSON.stringify(grants.map((grant) => [grant.targetId, grant.purpose, grant.version, grant.expiresAt])),
    JSON.stringify(subscriptions.map((sub) => [sub.targetId, sub.purpose, sub.kind, sub.version])),
    JSON.stringify(registrationIds),
  );
  return {
    ok: true, reason: null, eventId: input.eventId, revision: num(event.revision), targets, purposes, wholeStore,
    grants, subscriptions, registrationIds,
    counts: { grants: grants.length, subscriptions: subscriptions.length, registrations: registrationIds.length },
    scopeVersion,
  };
}

function resolveLostOriginalScopedTx(tx: LayerTx, input: RepairLostScopedInput, at: number): AppliedControlRecord {
  ensureSchema(tx.db);
  const now = input.now ?? at;
  const preview = computeLostScope(tx, input, now);
  if (!preview.ok) {
    const result = preview.reason === "inbound_revision" ? "stale" : "denied";
    return record("repair", null, null, result, preview.reason);
  }
  if (input.scopeShown !== true) return record("repair", null, null, "denied", "scope_not_shown");
  if (input.expectedRevision !== undefined && preview.revision !== input.expectedRevision) {
    return record("repair", null, null, "stale", "inbound_revision");
  }
  if (!nonEmpty(input.ownerEventId) || !nonEmpty(input.ownerText) || !literalQuote(input.ownerText, input.quote)) {
    return record("repair", null, null, "invalid", "owner_explicit_decision_required");
  }
  if (input.scopeVersion !== preview.scopeVersion) {
    return record("repair", null, null, "stale", "scope_changed");
  }
  const disposition = input.quote + " " + (input.ownerText ?? "");
  if (!EXPLICIT_DISPOSITION.test(disposition)) {
    return record("repair", null, null, "denied", "explicit_disposition_required");
  }
  if (preview.wholeStore && !WHOLE_SCOPE_DISPOSITION.test(disposition)) {
    return record("repair", null, null, "denied", "whole_scope_disposition_required");
  }
  if (input.decision) {
    const decisionTarget = input.decision.target;
    const decisionPurpose = input.decision.purpose;
    if (!(preview.targets.includes("*") || preview.targets.includes(decisionTarget))
      || !(preview.purposes.includes("all") || preview.purposes.includes(decisionPurpose))) {
      return {
        ...record("repair", null, null, "denied", "decision_outside_scope"),
        affected: preview.counts,
      };
    }
  }
  for (const grant of preview.grants) {
    tx.db.prepare(`UPDATE control_grant SET state = 'revoked', version = version + 1,
      revoked_at = ?, revoked_reason = 'lost_original_scope', updated_at = ? WHERE id = ?`)
      .run(now, now, digest("lulu-control-grant-v1", tx.scopeRef, tx.bindingEpoch, grant.targetId, grant.purpose));
  }
  for (const sub of preview.subscriptions) {
    tx.db.prepare(`UPDATE control_subscription SET state = 'stopped', version = version + 1, updated_at = ?
      WHERE target_id = ? AND purpose = ? AND kind = ?`).run(now, sub.targetId, sub.purpose, sub.kind);
  }
  for (const registrationId of preview.registrationIds) {
    tx.db.prepare(`UPDATE control_registration SET state = 'withdrawn', reason = 'lost_original_scope',
      claim_epoch = claim_epoch + 1, claimed_by = NULL, claim_expires_at = NULL, updated_at = ?
      WHERE registration_id = ?`).run(now, registrationId);
  }
  const holdTargets = new Set<string>();
  for (const target of preview.targets) {
    if (target === "*") continue;
    for (const item of expandTargets(tx, target)) holdTargets.add(item);
  }
  for (const row of tx.db.prepare("SELECT * FROM hold WHERE state = 'active'").all() as Row[]) {
    const holdTarget = String(row.target_id);
    const holdPurpose = String(row.purpose);
    const targetInScope = preview.wholeStore || holdTargets.has(holdTarget);
    const purposeInScope = preview.purposes.includes("all") || preview.purposes.includes(holdPurpose) || holdPurpose === "all";
    const reason = String(row.reason);
    if (targetInScope && purposeInScope && (reason.startsWith("context_lost") || reason.startsWith("unverified"))) {
      tx.db.prepare("UPDATE hold SET state = 'released', updated_at = ? WHERE id = ?").run(now, String(row.id));
    }
  }
  const ready = tx.setInboundStatus(String(preview.eventId), preview.revision ?? 0, "ready", "lost_original_explicit_repair");
  if (ready.outcome !== "applied" && ready.outcome !== "duplicate") {
    return record("repair", null, null, ready.outcome, ready.reason);
  }
  const commit = tx.commitObservation({
    incidentId: "repair.lost.scoped." + String(preview.eventId), inboundIds: [String(preview.eventId)],
  });
  if (commit.outcome !== "applied") return record("repair", null, null, commit.outcome, commit.reason);
  bumpRevision(tx);
  insertLog(tx, now, {
    incidentId: "repair.lost.scoped." + String(preview.eventId), eventId: String(preview.eventId),
    inputSeq: num(tx.db.prepare("SELECT input_seq FROM inbound_event WHERE id = ?").get(preview.eventId)?.input_seq),
    action: "repair_lost_scoped", targetId: null, purpose: null, result: "applied",
    reason: "scoped_old_authority_invalidated",
  });
  let applied: AppliedControlRecord = {
    ...record("repair", null, null, "applied", "scoped_old_authority_invalidated", currentRevision(tx)),
    affected: preview.counts,
  };
  if (input.decision) {
    const next = grantTx(tx, { ...input.decision, ownerText: input.decision.ownerText ?? input.ownerText }, now);
    applied = { ...next, affected: preview.counts };
  }
  return applied;
}

// ---- public facade -----------------------------------------------------------

export interface ControlBookOptions {
  now?: () => number;
  scopeRef?: string;
  bindingEpoch?: string;
}

export class ControlBook {
  readonly store: LayerStore;
  readonly #now: () => number;

  constructor(store: LayerStore, options: ControlBookOptions = {}) {
    this.store = store;
    this.#now = options.now ?? (() => Date.now());
  }

  /** Purpose matrix check (C03). Safe on a read-only connection. */
  evaluate(input: PurposeCheckInput): PurposeDecision {
    return evaluateWithDb(
      this.store.db, input, input.now ?? this.#now(), this.store.scopeRef, this.store.bindingEpoch,
    );
  }

  grant(input: GrantInput): AppliedControlRecord {
    return this.store.transaction((tx) => grantTx(tx, input, tx.now()));
  }

  /** C02/C03 delegation: one owner request -> decision, grant version, subscription and research todo. */
  delegate(input: DelegationInput): AppliedControlRecord {
    return this.store.transaction((tx) => delegateTx(tx, input, tx.now()));
  }

  /** W02 tool path: apply inside the same transaction as the verified event. */
  applyDelegation(tx: LayerTx, input: DelegationInput): AppliedControlRecord {
    return delegateTx(tx, input, tx.now());
  }

  /** Independent review of an ongoing delegation (never extends a finite term or creates a right). */
  reviewDelegation(input: DelegationReviewInput): AppliedControlRecord {
    return this.store.transaction((tx) => reviewDelegationTx(tx, input, input.now ?? tx.now()));
  }

  registrations(filter: { targetId?: string; state?: string } = {}): RegistrationRecord[] {
    if (!hasTable(this.store.db, "control_registration")) return [];
    const rows = this.store.db.prepare("SELECT * FROM control_registration ORDER BY created_at, registration_id").all() as Row[];
    return rows.map(registrationRow).filter((row) =>
      (filter.targetId === undefined || row.targetId === filter.targetId)
      && (filter.state === undefined || row.state === filter.state));
  }

  registration(registrationId: string): RegistrationRecord | null {
    return registrationById(this.store, registrationId);
  }

  registrationForTarget(target: string): RegistrationRecord | null {
    return findRegistration(this.store, { target }, this.store.scopeRef, this.store.bindingEpoch);
  }

  /** W08: claim the single research registration todo with a bounded lease. */
  claimRegistration(input: RegistrationClaimInput): RegistrationClaimResult {
    return this.store.transaction((tx) => claimRegistrationTx(tx, input, input.now ?? tx.now()));
  }

  /** W08: settle only with the current unexpired claim epoch. */
  settleRegistration(input: RegistrationSettleInput): RegistrationResult {
    return this.store.transaction((tx) => settleRegistrationTx(tx, input, input.now ?? tx.now()));
  }

  /** W08: release a claimed/blocked/failed attempt back to pending. */
  requeueRegistration(input: RegistrationRequeueInput): RegistrationResult {
    return this.store.transaction((tx) => requeueRegistrationTx(tx, input, input.now ?? tx.now()));
  }

  /**
   * W08: claim + recheck + `registerQuestion` + settle in ONE transaction.
   * A throw from `register` rolls back the claim and every write with it.
   */
  processRegistration(input: RegistrationConsumeInput): RegistrationConsumeResult {
    return this.store.transaction((tx) => processRegistrationTx(tx, input, input.now ?? tx.now()));
  }

  /** C02/C03 decisions traceability (read-only, never renews). */
  delegationDecisions(filter: { targetId?: string; purpose?: string; eventId?: string } = {}): DelegationDecisionRecord[] {
    if (!hasTable(this.store.db, "control_decision")) return [];
    return (this.store.db.prepare("SELECT * FROM control_decision ORDER BY created_at, decision_id").all() as Row[])
      .map(decisionRecord)
      .filter((row) =>
        (filter.targetId === undefined || row.targetId === filter.targetId)
        && (filter.purpose === undefined || row.purpose === filter.purpose)
        && (filter.eventId === undefined || row.eventId === filter.eventId));
  }

  /** Owner-query core: one read-only trace of everything that concerns a target. */
  traceTarget(target: string): {
    target: string;
    grants: GrantRecord[];
    subscriptions: SubscriptionRecord[];
    restrictions: RestrictionRecord[];
    decisions: DelegationDecisionRecord[];
    registrations: RegistrationRecord[];
    holds: { incidentId: string; targetId: string; purpose: string; reason: string; state: string }[];
  } {
    const holds = this.store.holds()
      .filter((hold) => hold.targetId === target || hold.targetId === "*")
      .map((hold) => ({
        incidentId: hold.incidentId, targetId: hold.targetId, purpose: hold.purpose,
        reason: hold.reason, state: hold.state,
      }));
    return {
      target,
      grants: this.grants().filter((row) => row.targetId === target),
      subscriptions: this.subscriptions().filter((row) => row.targetId === target),
      restrictions: this.restrictions().filter((row) => row.targetId === target || row.targetId === "*"),
      decisions: this.delegationDecisions({ targetId: target }),
      registrations: this.registrations({ targetId: target }),
      holds,
    };
  }

  /** Read-only lost-original scope snapshot; pass its scopeVersion to the scoped disposition. */
  previewLostOriginalScope(input: LostOriginalScopeRequest): LostOriginalScopePreview {
    return computeLostScope(this.store, input, input.now ?? this.#now());
  }

  /** C12: dispose only the shown scope/counts, never the whole store from a single "continue". */
  resolveLostOriginalScoped(input: RepairLostScopedInput): AppliedControlRecord {
    return this.store.transaction((tx) => resolveLostOriginalScopedTx(tx, input, tx.now()));
  }

  /** Apply one verified observation's controls inside an existing W01 B transaction. */
  applyInTransaction(tx: LayerTx, input: ObservationControlInput): AppliedControlRecord[] {
    return applyObservationControlsTx(tx, input);
  }

  /** Register, complete and apply one synthetic observation event (core tests). */
  observe(input: {
    sourceNamespace: string; sourceMessageId: string; contentFingerprint: string; receivedAt: number;
    text?: string; incidentId: string; controls?: readonly ControlProposalInput[];
    delegations?: readonly DelegationInput[]; answers?: readonly QuestionAnswerInput[];
    unresolved?: readonly UnresolvedInput[]; amends?: readonly { prior_event: string; target: string; quote: string }[];
    contentKey?: string; catalog?: ControlCatalog; question?: QuestionContext;
    closing?: boolean; materialImpact?: boolean; naturalReminder?: boolean;
  }): { outcome: string; reason: string | null; eventId: string | null; inputSeq: number | null; results: AppliedControlRecord[] } {
    return this.store.transaction((tx) => {
      ensureSchema(tx.db);
      const registered = tx.registerInbound({
        sourceNamespace: input.sourceNamespace, sourceMessageId: input.sourceMessageId,
        contentFingerprint: input.contentFingerprint, receivedAt: input.receivedAt,
      });
      if (registered.outcome === "invalid" || !registered.event) {
        return { outcome: registered.outcome, reason: registered.reason, eventId: null, inputSeq: null, results: [] };
      }
      let event = registered.event;
      if (event.status === "registered") {
        const ready = tx.setInboundStatus(event.id, event.revision, "ready");
        if (ready.event) event = ready.event;
      }
      if (event.status === "applied") {
        return { outcome: "duplicate", reason: null, eventId: event.id, inputSeq: event.inputSeq, results: [] };
      }
      const results: AppliedControlRecord[] = [];
      const committed = tx.commitObservation({
        incidentId: input.incidentId, inboundIds: [event.id],
        apply: (inner) => {
          results.push(...applyObservationControlsTx(inner, {
            incidentId: input.incidentId, eventId: event!.id, inputSeq: event!.inputSeq,
            receivedAt: event!.receivedAt, text: input.text, catalog: input.catalog,
            controls: input.controls, delegations: input.delegations, answers: input.answers,
            unresolved: input.unresolved, amends: input.amends,
            contentKey: input.contentKey, question: input.question,
            closing: input.closing, materialImpact: input.materialImpact, naturalReminder: input.naturalReminder,
          }));
        },
      });
      return { outcome: committed.outcome, reason: committed.reason, eventId: event.id, inputSeq: event.inputSeq, results };
    });
  }

  applyControls(input: ObservationControlInput): AppliedControlRecord[] {
    return this.store.transaction((tx) => applyObservationControlsTx(tx, input));
  }

  /**
   * Queue a verified observation result. Results may complete in any order;
   * only the contiguous input-order head is committed, and the rest wait in
   * W03's pending table across restarts.
   */
  submitResult(input: {
    incidentId: string; eventId: string; controls?: readonly ControlProposalInput[];
    delegations?: readonly DelegationInput[]; answers?: readonly QuestionAnswerInput[];
    unresolved?: readonly UnresolvedInput[]; amends?: readonly { prior_event: string; target: string; quote: string }[];
    contentKey?: string; catalog?: ControlCatalog; question?: QuestionContext;
    closing?: boolean; materialImpact?: boolean; naturalReminder?: boolean;
  }): { outcome: string; reason: string | null; applied: string[] } {
    return this.store.transaction((tx) => {
      ensureSchema(tx.db);
      const event = tx.db.prepare("SELECT * FROM inbound_event WHERE id = ?").get(input.eventId) as Row | undefined;
      if (!event) return { outcome: "invalid", reason: "unknown_inbound", applied: [] };
      if (event.status === "applied") return { outcome: "duplicate", reason: "already_applied", applied: [] };
      const existing = tx.db.prepare("SELECT * FROM control_pending_result WHERE event_id = ?").get(input.eventId) as Row | undefined;
      const payload = JSON.stringify({
        controls: input.controls ?? [], unresolved: input.unresolved ?? [], amends: input.amends ?? [],
        delegations: input.delegations ?? [], answers: input.answers ?? [],
        contentKey: input.contentKey, catalog: input.catalog, question: input.question,
        closing: input.closing, materialImpact: input.materialImpact, naturalReminder: input.naturalReminder,
      });
      if (existing) {
        if (existing.state === "applied") return { outcome: "duplicate", reason: "already_applied", applied: [] };
        if (String(existing.payload) === payload) {
          const drained = drainPending(tx);
          return { outcome: drained.length ? "applied" : "duplicate", reason: null, applied: drained };
        }
        return { outcome: "invalid", reason: "result_conflict", applied: [] };
      }
      const at = tx.now();
      tx.db.prepare(`INSERT INTO control_pending_result
        (event_id, incident_id, input_seq, payload, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)`)
        .run(input.eventId, input.incidentId, num(event.input_seq), payload, at, at);
      const drained = drainPending(tx);
      const applied = drained.includes(input.eventId);
      return {
        outcome: applied ? "applied" : drained.length ? "applied_earlier" : "held",
        reason: applied ? null : drained.length ? null : "awaiting_earlier_input",
        applied: drained,
      };
    });
  }

  drainPending(): string[] {
    return this.store.transaction((tx) => drainPending(tx));
  }

  requestClarification(input: ClarificationRequest): AppliedControlRecord {
    return this.store.transaction((tx) => claimClarificationTx(tx, input, tx.now()).record);
  }

  openQuestion(input: OpenQuestionInput): AppliedControlRecord {
    return this.store.transaction((tx) => openQuestionTx(tx, input, tx.now()));
  }

  answerQuestion(input: QuestionAnswerInput): AppliedControlRecord {
    return this.store.transaction((tx) => answerQuestionTx(tx, input, tx.now()));
  }

  registerContent(input: {
    target: string; purpose: string; contentKey: string; contentEventId?: string; effectiveVersion?: string;
  }): AppliedControlRecord {
    return this.store.transaction((tx) => {
      ensureSchema(tx.db);
      const existing = tx.db.prepare(
        "SELECT * FROM control_content WHERE target_id = ? AND (purpose = ? OR purpose = 'all')",
      ).get(input.target, input.purpose) as Row | undefined;
      const at = tx.now();
      if (existing) {
        tx.db.prepare(`UPDATE control_content SET purpose = ?, content_key = ?, state = 'current',
          content_event_id = ?, effective_version = ?, version = version + 1, updated_at = ? WHERE id = ?`)
          .run(input.purpose, input.contentKey, input.contentEventId ?? input.contentKey,
            input.effectiveVersion ?? null, at, String(existing.id));
      } else {
        tx.db.prepare(`INSERT INTO control_content
          (id, target_id, purpose, content_key, state, content_event_id, effective_version, version, created_at, updated_at)
          VALUES (?,?,?,?, 'current', ?, ?, 1, ?, ?)`).run(
          digest("lulu-control-content-v1", tx.scopeRef, tx.bindingEpoch, input.target, input.purpose),
          input.target, input.purpose, input.contentKey, input.contentEventId ?? input.contentKey,
          input.effectiveVersion ?? null, at, at,
        );
      }
      bumpRevision(tx);
      return record("content", input.target, input.purpose, "applied", "registered", currentRevision(tx));
    });
  }

  addAlias(fromTarget: string, toTarget: string, kind: "alias" | "replace" = "alias"): AppliedControlRecord {
    return this.store.transaction((tx) => {
      ensureSchema(tx.db);
      if (!nonEmpty(fromTarget) || !nonEmpty(toTarget) || fromTarget === toTarget) {
        return record("alias", fromTarget, null, "invalid", "invalid_alias");
      }
      // Reject indirect cycles for aliases/replacements.
      const graph = new Map<string, string[]>();
      for (const row of tx.db.prepare("SELECT from_target, to_target FROM control_target_map WHERE state = 'active' AND kind IN ('alias','replace')").all() as Row[]) {
        const from = String(row.from_target);
        const list = graph.get(from) ?? [];
        list.push(String(row.to_target));
        graph.set(from, list);
      }
      const stack = [toTarget];
      const seen = new Set<string>();
      while (stack.length) {
        const current = stack.pop()!;
        if (current === fromTarget) return record("alias", fromTarget, null, "invalid", "alias_cycle");
        if (seen.has(current)) continue;
        seen.add(current);
        for (const next of graph.get(current) ?? []) {
          if (kind === "alias") {
            // aliases are reversible/bidirectional; check both directions
            for (const back of graph.get(next) ?? []) if (back === fromTarget) return record("alias", fromTarget, null, "invalid", "alias_cycle");
          }
          stack.push(next);
        }
      }
      const at = tx.now();
      tx.db.prepare(`INSERT INTO control_target_map(from_target, to_target, kind, state, created_at, updated_at)
        VALUES (?, ?, ?, 'active', ?, ?)
        ON CONFLICT(from_target, to_target, kind) DO UPDATE SET state = 'active', updated_at = excluded.updated_at`)
        .run(fromTarget, toTarget, kind, at, at);
      const effective = bumpRevision(tx);
      insertLog(tx, at, {
        incidentId: "alias." + fromTarget, action: "alias", targetId: fromTarget, sourceTarget: toTarget,
        effectiveVersion: effective, result: "applied", reason: kind,
      });
      return record("alias", fromTarget, null, "applied", kind, effective);
    });
  }

  removeAlias(fromTarget: string, toTarget: string): AppliedControlRecord {
    return this.store.transaction((tx) => {
      ensureSchema(tx.db);
      const result = tx.db.prepare(
        "UPDATE control_target_map SET state = 'revoked', updated_at = ? WHERE from_target = ? AND to_target = ? AND state = 'active'",
      ).run(tx.now(), fromTarget, toTarget);
      if (!result.changes) return record("alias", fromTarget, null, "duplicate", "alias_missing");
      const effective = bumpRevision(tx);
      insertLog(tx, tx.now(), {
        incidentId: "alias.remove." + fromTarget, action: "alias", targetId: fromTarget, sourceTarget: toTarget,
        effectiveVersion: effective, result: "applied", reason: "removed",
      });
      return record("alias", fromTarget, null, "applied", "removed", effective);
    });
  }

  forget(input: {
    target: string; incidentId?: string; eventId?: string; inputSeq?: number; quote?: string; ownerText?: string;
  }): AppliedControlRecord {
    return this.store.transaction((tx) => {
      ensureSchema(tx.db);
      const now = tx.now();
      return applySingleControl(tx, {
        incidentId: input.incidentId ?? "forget." + input.target, eventId: input.eventId ?? "forget." + input.target,
        inputSeq: input.inputSeq ?? 0, receivedAt: now, now, ordinal: 0, text: input.ownerText,
      }, {
        kind: "forget", target: input.target, purpose: "all", quote: input.quote ?? "忘记这项",
      }, input.target);
    });
  }

  /** Restore an unverified input only from a trusted original matching its fingerprint. */
  repairTrustedOriginal(input: RepairTrustedInput): AppliedControlRecord {
    return this.store.transaction((tx) => {
      ensureSchema(tx.db);
      const event = tx.db.prepare("SELECT * FROM inbound_event WHERE id = ?").get(input.eventId) as Row | undefined;
      if (!event) return record("repair", null, null, "invalid", "unknown_inbound");
      if (event.status !== "unverified") return record("repair", null, null, "denied", "not_unverified");
      if (input.expectedRevision !== undefined && num(event.revision) !== input.expectedRevision) {
        return record("repair", null, null, "stale", "inbound_revision");
      }
      if (!nonEmpty(input.source)) return record("repair", null, null, "invalid", "trusted_source_required");
      const hash = createHash("sha256").update(input.text).digest("hex");
      const matches = hash === String(event.content_fingerprint)
        || (input.fingerprint !== undefined && input.fingerprint === String(event.content_fingerprint));
      if (!matches) return record("repair", null, null, "denied", "original_fingerprint_mismatch");
      const changed = tx.setInboundStatus(String(event.id), num(event.revision), "ready", "trusted_original_restored");
      if (changed.outcome !== "applied" && changed.outcome !== "duplicate") {
        return record("repair", null, null, changed.outcome, changed.reason);
      }
      const now = tx.now();
      insertLog(tx, now, {
        incidentId: "repair." + String(event.id), eventId: String(event.id), inputSeq: num(event.input_seq),
        action: "repair_trusted", targetId: null, purpose: null, result: "applied", reason: input.source,
      });
      return record("repair", null, null, "applied", "trusted_original_restored", currentRevision(tx));
    });
  }

  /**
   * Close an unverified event when its original is lost. Old authority across
   * the unprovable scope is invalidated first; nothing is inferred from the
   * lost message. The owner's explicit new decision can then be applied.
   */
  resolveLostOriginal(input: RepairLostInput): AppliedControlRecord {
    return this.store.transaction((tx) => {
      ensureSchema(tx.db);
      const now = input.now ?? tx.now();
      const event = tx.db.prepare("SELECT * FROM inbound_event WHERE id = ?").get(input.eventId) as Row | undefined;
      if (!event) return record("repair", null, null, "invalid", "unknown_inbound");
      if (event.status !== "unverified") return record("repair", null, null, "denied", "not_unverified");
      if (input.expectedRevision !== undefined && num(event.revision) !== input.expectedRevision) {
        return record("repair", null, null, "stale", "inbound_revision");
      }
      if (input.scopeShown !== true) return record("repair", null, null, "denied", "scope_not_shown");
      if (!nonEmpty(input.ownerEventId) || !literalQuote(input.ownerText, input.quote)) {
        return record("repair", null, null, "invalid", "owner_explicit_decision_required");
      }
      // Check input-order eligibility before any grant/hold/status mutation.
      // The single-event commit below rejects an event that is not the oldest
      // unresolved input; returning early keeps a rejected repair retryable.
      const firstUnresolved = tx.db.prepare(
        "SELECT min(input_seq) AS seq FROM inbound_event WHERE status != 'applied'",
      ).get() as Row | undefined;
      if (Number(firstUnresolved?.seq) !== num(event.input_seq)) {
        return record("repair", null, null, "stale", "earlier_unprocessed");
      }
      // This legacy API revokes every active grant in the store. A bare
      // "continue"/"继续" must never trigger that; the disposition must
      // explicitly name the whole-store effect. Prefer resolveLostOriginalScoped.
      const disposition = input.quote + " " + (input.ownerText ?? "");
      if (!WHOLE_SCOPE_DISPOSITION.test(disposition)) {
        return record("repair", null, null, "denied", "whole_scope_disposition_required");
      }
      // Invalidate old authority across the unprovable scope before closing
      // the gap; old instructions are never replayed.
      const grants = tx.db.prepare("SELECT * FROM control_grant WHERE state = 'active'").all() as Row[];
      for (const row of grants) {
        tx.db.prepare(`UPDATE control_grant SET state = 'revoked', version = version + 1,
          revoked_at = ?, revoked_reason = 'lost_original_scope', updated_at = ? WHERE id = ?`).run(now, now, String(row.id));
      }
      const subs = tx.db.prepare("SELECT * FROM control_subscription WHERE state = 'active'").all() as Row[];
      for (const row of subs) {
        tx.db.prepare("UPDATE control_subscription SET state = 'stopped', version = version + 1, updated_at = ? WHERE id = ?")
          .run(now, String(row.id));
      }
      const activeRegistrations = hasTable(tx.db, "control_registration")
        ? num((tx.db.prepare("SELECT count(*) AS n FROM control_registration WHERE state IN ('pending','claimed','registered')").get() as Row | undefined)?.n)
        : 0;
      blockRegistrationsFor(tx, "*", "all", "lost_original_scope", now);
      const affected: AffectedScopeCounts = {
        grants: grants.length, subscriptions: subs.length, registrations: activeRegistrations,
      };
      const ready = tx.setInboundStatus(String(event.id), num(event.revision), "ready", "lost_original_explicit_repair");
      if (ready.outcome !== "applied" && ready.outcome !== "duplicate") {
        return record("repair", null, null, ready.outcome, ready.reason);
      }
      // The owner saw the affected scope and made an explicit new decision;
      // that is the only path that can close an unbounded global-risk hold.
      tx.db.prepare(
        "UPDATE hold SET state = 'released', updated_at = ? WHERE state = 'active' AND target_id = '*' AND purpose = 'all'",
      ).run(now);
      // Commit the old event without inferring a single control from it.
      const commit = tx.commitObservation({
        incidentId: "repair.lost." + String(event.id), inboundIds: [String(event.id)],
      });
      if (commit.outcome !== "applied") {
        return record("repair", null, null, commit.outcome, commit.reason);
      }
      bumpRevision(tx);
      insertLog(tx, now, {
        incidentId: "repair.lost." + String(event.id), eventId: String(event.id), inputSeq: num(event.input_seq),
        action: "repair_lost", targetId: null, purpose: null, result: "applied",
        reason: "old_authority_invalidated",
      });
      let applied: AppliedControlRecord = {
        ...record("repair", null, null, "applied", "old_authority_invalidated", currentRevision(tx)),
        affected,
      };
      if (input.decision) {
        applied = {
          ...grantTx(tx, { ...input.decision, ownerText: input.decision.ownerText ?? input.ownerText }, now),
          affected,
        };
      }
      return applied;
    });
  }

  /** Release an explicit hold only after the affected scope was shown and the owner decided. */
  releaseHold(input: ReleaseHoldInput): AppliedControlRecord {
    return this.store.transaction((tx) => {
      ensureSchema(tx.db);
      const now = input.now ?? tx.now();
      if (input.scopeShown !== true) return record("hold", input.targetId, input.purpose, "denied", "scope_not_shown");
      if (!nonEmpty(input.ownerEventId) || !literalQuote(input.ownerText, input.quote)) {
        return record("hold", input.targetId, input.purpose, "invalid", "owner_explicit_decision_required");
      }
      const hold = tx.db.prepare(
        "SELECT * FROM hold WHERE incident_id = ? AND target_id = ? AND purpose = ? AND state = 'active'",
      ).get(input.incidentId, input.targetId, input.purpose) as Row | undefined;
      if (!hold) return record("hold", input.targetId, input.purpose, "duplicate", "no_active_hold");
      tx.db.prepare("UPDATE hold SET state = 'released', updated_at = ? WHERE id = ?").run(now, String(hold.id));
      const effective = bumpRevision(tx);
      insertLog(tx, now, {
        incidentId: input.incidentId, eventId: input.ownerEventId, action: "hold_release",
        targetId: input.targetId, purpose: input.purpose, effectiveVersion: effective,
        result: "applied", reason: "explicit_owner_decision",
      });
      return record("hold", input.targetId, input.purpose, "applied", "released", effective);
    });
  }

  status(): ControlStatus {
    try {
      const events = this.store.inboundEvents();
      const holds = this.store.holds().filter((hold) => hold.state === "active");
      return {
        unverified: events.filter((event) => event.status === "unverified")
          .map((event) => ({ eventId: event.id, inputSeq: event.inputSeq, failureReason: event.failureReason })),
        activeHolds: holds.map((hold) => ({
          incidentId: hold.incidentId, targetId: hold.targetId, purpose: hold.purpose,
          reason: hold.reason, clarificationClaimed: hold.clarificationClaimed,
        })),
        pendingInputs: this.store.pendingInputCount(),
      };
    } catch {
      return { unverified: [], activeHolds: [], pendingInputs: 0 };
    }
  }

  grants(): GrantRecord[] {
    if (!hasControlsSchema(this.store.db)) return [];
    return (this.store.db.prepare("SELECT * FROM control_grant ORDER BY target_id, purpose").all() as Row[])
      .map((row) => grantRowWithTerm(this.store.db, row));
  }

  restrictions(): RestrictionRecord[] {
    if (!hasControlsSchema(this.store.db)) return [];
    return (this.store.db.prepare("SELECT * FROM control_restriction ORDER BY created_at, id").all() as Row[]).map(restrictionRow);
  }

  subscriptions(): SubscriptionRecord[] {
    if (!hasControlsSchema(this.store.db)) return [];
    return (this.store.db.prepare("SELECT * FROM control_subscription ORDER BY target_id, purpose, kind").all() as Row[]).map(subscriptionRow);
  }

  skips(): SkipRecord[] {
    if (!hasControlsSchema(this.store.db)) return [];
    return (this.store.db.prepare("SELECT * FROM control_skip ORDER BY target_id, purpose, content_key").all() as Row[]).map(skipRow);
  }

  content(): ContentRecord[] {
    if (!hasControlsSchema(this.store.db)) return [];
    return (this.store.db.prepare("SELECT * FROM control_content ORDER BY target_id, purpose").all() as Row[]).map(contentRow);
  }

  questions(): QuestionRecord[] {
    if (!hasControlsSchema(this.store.db)) return [];
    return (this.store.db.prepare("SELECT * FROM control_question ORDER BY created_at, id").all() as Row[]).map(questionRow);
  }

  aliases(): ControlAliasRecord[] {
    if (!hasControlsSchema(this.store.db)) return [];
    return (this.store.db.prepare("SELECT * FROM control_target_map ORDER BY id").all() as Row[]).map((row) => ({
      fromTarget: String(row.from_target), toTarget: String(row.to_target),
      kind: row.kind as ControlAliasRecord["kind"], state: row.state as ControlAliasRecord["state"],
    }));
  }

  log(): ControlLogRecord[] {
    if (!hasControlsSchema(this.store.db)) return [];
    return (this.store.db.prepare("SELECT * FROM control_log ORDER BY id").all() as Row[]).map(logRow);
  }

  pendingResults(): { eventId: string; incidentId: string; inputSeq: number; state: string }[] {
    if (!hasControlsSchema(this.store.db)) return [];
    return (this.store.db.prepare("SELECT * FROM control_pending_result ORDER BY input_seq").all() as Row[]).map((row) => ({
      eventId: String(row.event_id), incidentId: String(row.incident_id), inputSeq: num(row.input_seq), state: String(row.state),
    }));
  }
}

function drainPending(tx: LayerTx): string[] {
  const applied: string[] = [];
  for (let guard = 0; guard < 64; guard++) {
    const head = tx.db.prepare(
      "SELECT * FROM inbound_event WHERE status != 'applied' ORDER BY input_seq LIMIT 1",
    ).get() as Row | undefined;
    if (!head) break;
    if (head.status === "unverified") break;
    const pending = tx.db.prepare(
      "SELECT * FROM control_pending_result WHERE event_id = ? AND state = 'pending'",
    ).get(String(head.id)) as Row | undefined;
    if (!pending) break;
    const payload = JSON.parse(String(pending.payload)) as {
      controls?: ControlProposalInput[]; delegations?: DelegationInput[]; answers?: QuestionAnswerInput[];
      unresolved?: UnresolvedInput[];
      amends?: { prior_event: string; target: string; quote: string }[];
      contentKey?: string; catalog?: ControlCatalog; question?: QuestionContext;
      closing?: boolean; materialImpact?: boolean; naturalReminder?: boolean;
    };
    const results: AppliedControlRecord[] = [];
    const commit = tx.commitObservation({
      incidentId: String(pending.incident_id), inboundIds: [String(head.id)],
      apply: (inner) => {
        results.push(...applyObservationControlsTx(inner, {
          incidentId: String(pending.incident_id), eventId: String(head.id),
          inputSeq: num(head.input_seq), receivedAt: num(head.received_at),
          catalog: payload.catalog, controls: payload.controls, delegations: payload.delegations,
          answers: payload.answers, unresolved: payload.unresolved,
          amends: payload.amends, contentKey: payload.contentKey, question: payload.question,
          closing: payload.closing, materialImpact: payload.materialImpact, naturalReminder: payload.naturalReminder,
        }));
      },
    });
    if (commit.outcome !== "applied") {
      tx.db.prepare("UPDATE control_pending_result SET reason = ?, updated_at = ? WHERE event_id = ?")
        .run(commit.reason ?? commit.outcome, tx.now(), String(head.id));
      break;
    }
    tx.db.prepare("UPDATE control_pending_result SET state = 'applied', reason = NULL, updated_at = ? WHERE event_id = ?")
      .run(tx.now(), String(head.id));
    applied.push(String(head.id));
  }
  return applied;
}
