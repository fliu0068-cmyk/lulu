import type { DatabaseSync } from "node:sqlite";
import type { LayerStore } from "../../core/store/store.ts";
import type { CapabilityReadiness } from "../readiness.ts";

type Row = Record<string, unknown>;

export interface OwnerQueryOptions {
  readonly store: LayerStore;
  readonly now: number;
  /** Set only after the host authenticated the current owner. */
  readonly ownerVerified: boolean;
  readonly scopeRef?: string;
  readonly bindingEpoch?: string;
  /** The binding the host currently considers active (old binding -> nothing). */
  readonly currentBindingEpoch?: string;
  readonly capabilities?: readonly CapabilityReadiness[];
  readonly recentLimit?: number;
}

export interface OwnerTargetView {
  readonly target: string;
  readonly purposes: readonly string[];
  readonly reasons: readonly string[];
  readonly expiresAt: number | null;
  readonly evidence: {
    readonly state: "retrievable" | "expired" | "invalidated" | "unknown";
    readonly current: number;
    readonly linked: number;
  };
  readonly affectedPurposes: readonly string[];
  readonly corrections: readonly string[];
  readonly nextSteps: readonly string[];
}

export interface OwnerUsageMeter {
  readonly meter: string;
  readonly limit: number | null;
  readonly reserved: number;
  readonly started: number;
  readonly settled: number;
  readonly unknown: number;
  readonly released: number;
  readonly used: number;
  readonly remaining: number | null;
  readonly unknownCost: number;
}

export interface OwnerUsageView {
  readonly dayId: string | null;
  readonly timeZone: string | null;
  readonly meters: readonly OwnerUsageMeter[];
  readonly openingAttempts: { readonly used: number; readonly limit: number | null; readonly legacy: number | null };
  readonly source: "budget_ledger" | "unavailable";
}

export interface OwnerAttemptView {
  readonly attemptId: string;
  readonly state: string;
  readonly dayId: string;
  readonly claimedAt: number;
  readonly hostCall: string;
  readonly transcript: string;
  readonly channel: string;
  readonly phone: string;
  readonly attribution: string;
  readonly unknown: boolean;
  readonly receipts: readonly { readonly layer: string; readonly value: string; readonly source: string }[];
  readonly idempotencyKey: string;
  readonly routeSignal: string;
  readonly visibility: string;
  readonly provenance: readonly { readonly kind: string; readonly value: string; readonly segmentSeq: number | null }[];
  readonly segments: readonly { readonly seq: number; readonly state: string; readonly source: string }[];
}

export interface OwnerResearchView {
  readonly questionId: string;
  readonly status: string;
  readonly lastReason: string | null;
  readonly lastProgressAt: number | null;
  readonly nextDue: number | null;
  readonly stalled: number;
  readonly substantiveRounds: number;
  readonly rounds: number;
  readonly findings: number;
  readonly openGaps: number;
}

export interface OwnerNextStep {
  readonly reason: string;
  readonly capability?: string;
  readonly target?: string;
  readonly actions: readonly string[];
}

export interface OwnerCondition {
  readonly code:
    "unauthorized" | "waiting_verification" | "pending_confirmation" | "quota_exhausted"
    | "source_incomplete" | "active_silence" | "channel_unknown";
  readonly target?: string;
  readonly capability?: string;
  readonly reason: string | null;
  readonly nextCondition: string | null;
}

export interface OwnerFailureView {
  readonly failureKey: string;
  readonly failureVersion: string;
  readonly reason: string;
  readonly nextCondition: string | null;
  readonly deadlineRisk: string;
  readonly noticeState: string;
  readonly urgency: string;
}

export interface OwnerView {
  readonly capabilities: readonly CapabilityReadiness[];
  readonly targets: readonly OwnerTargetView[];
  readonly holds: readonly { target: string; purpose: string; reason: string; expiresAt: number | null }[];
  readonly restrictions: readonly { target: string; purpose: string; kind: string; reason: string; expiresAt: number | null }[];
  readonly grants: readonly { target: string; purpose: string; expiresAt: number | null }[];
  readonly research: readonly OwnerResearchView[];
  readonly usage: OwnerUsageView;
  readonly attempts: readonly OwnerAttemptView[];
  readonly unknown: { readonly attempts: readonly string[]; readonly submit: string | null };
  readonly pending: { readonly inputs: number; readonly unverified: number; readonly holds: number };
  readonly nextSteps: readonly OwnerNextStep[];
  /** Structured distinctions for the owner query (C12). */
  readonly conditions: readonly OwnerCondition[];
  readonly failures: readonly OwnerFailureView[];
  /** Explicit silence / pending-confirmation / source reasons for display. */
  readonly silence: { readonly active: boolean; readonly reasons: readonly string[] };
  readonly explanations: readonly string[];
  readonly generatedAt: number;
}

export interface OwnerQueryResult {
  readonly outcome: "applied" | "denied";
  readonly reason: string | null;
  readonly view: OwnerView | null;
}

const METERS = ["research_model", "opening_model", "planned_model", "external_read", "opening_attempt", "observation_model"] as const;
const UNKNOWN_LAYERS = new Set(["pending", "unknown"]);

function has(db: DatabaseSync, table: string): boolean {
  return !!db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
}

function rows(db: DatabaseSync, sql: string, params: readonly (string | number | bigint | null | Uint8Array)[] = []): Row[] {
  return db.prepare(sql).all(...params) as Row[];
}

function localDate(timeZone: string, at: number): string {
  const format = new Intl.DateTimeFormat("sv-SE", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  });
  return format.format(new Date(at));
}

function usageView(db: DatabaseSync, now: number): OwnerUsageView {
  if (!has(db, "budget_meta") || !has(db, "budget_entry") || !has(db, "budget_day")) {
    return {
      dayId: null, timeZone: null, meters: [], openingAttempts: { used: 0, limit: null, legacy: null }, source: "unavailable",
    };
  }
  const meta = db.prepare("SELECT * FROM budget_meta WHERE id = 1").get() as Row | undefined;
  if (!meta) {
    return {
      dayId: null, timeZone: null, meters: [], openingAttempts: { used: 0, limit: null, legacy: null }, source: "unavailable",
    };
  }
  let limits: Record<string, unknown> = {};
  try { limits = JSON.parse(String(meta.limits_json)) as Record<string, unknown>; } catch { limits = {}; }
  const timeZone = String(meta.time_zone);
  const date = localDate(timeZone, now);
  const open = db.prepare("SELECT day_id FROM budget_day WHERE state = 'open' ORDER BY starts_at DESC LIMIT 1").get() as Row | undefined;
  const dayId = open ? String(open.day_id) : date;
  const entries = rows(db, "SELECT meter, state, SUM(count) AS n FROM budget_entry WHERE day_id = ? GROUP BY meter, state", [dayId]);
  const bucket = new Map<string, { reserved: number; started: number; settled: number; unknown: number; released: number }>();
  for (const meter of METERS) bucket.set(meter, { reserved: 0, started: 0, settled: 0, unknown: 0, released: 0 });
  for (const row of entries) {
    const meter = String(row.meter);
    const state = String(row.state) as "reserved" | "started" | "settled" | "unknown" | "released";
    const target = bucket.get(meter);
    if (target && state in target) target[state] += Number(row.n);
  }
  const limitOf = (key: string): number | null => {
    const value = limits[key];
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
  };
  const attemptRows = has(db, "opening_attempt")
    ? Number((db.prepare("SELECT count(*) AS n FROM opening_attempt WHERE day_id = ?").get(dayId) as Row).n) : 0;
  const legacyRows = has(db, "legacy_preview_attempt")
    ? Number((db.prepare("SELECT count(*) AS n FROM legacy_preview_attempt WHERE localDay = ?").get(date) as Row).n) : 0;
  const meters: OwnerUsageMeter[] = [];
  for (const meter of METERS) {
    const b = bucket.get(meter)!;
    if (meter === "planned_model") {
      const research = bucket.get("research_model")!;
      const opening = bucket.get("opening_model")!;
      for (const state of ["reserved", "started", "settled", "unknown", "released"] as const) {
        b[state] = research[state] + opening[state];
      }
    }
    const extra = meter === "opening_attempt" ? attemptRows + legacyRows : 0;
    // Reserved/started/unknown all consume the quota until released; released
    // and settled are displayed separately so an uncertain step is never
    // "refunded" in the owner view.
    const used = b.reserved + b.started + b.settled + b.unknown + extra;
    const limitKey: Record<string, string> = {
      research_model: "researchModel", opening_model: "openingModel", planned_model: "plannedModel",
      external_read: "externalRead", opening_attempt: "openingAttempt", observation_model: "observationModel",
    };
    const limit = limitOf(limitKey[meter] ?? meter);
    meters.push({
      meter, limit, reserved: b.reserved, started: b.started, settled: b.settled, unknown: b.unknown,
      released: b.released, used, remaining: limit === null ? null : Math.max(0, limit - used),
      unknownCost: b.unknown,
    });
  }
  const attemptMeter = meters.find((meter) => meter.meter === "opening_attempt");
  return {
    dayId, timeZone, meters, source: "budget_ledger",
    openingAttempts: { used: attemptMeter?.used ?? 0, limit: attemptMeter?.limit ?? null, legacy: limitOf("legacyDailyAttempts") },
  };
}

function attemptsView(db: DatabaseSync, limit: number): OwnerAttemptView[] {
  if (!has(db, "opening_attempt")) return [];
  const rowsList = rows(db, "SELECT * FROM opening_attempt ORDER BY claimed_at DESC, attempt_id DESC LIMIT ?", [limit]);
  const receipts = has(db, "publication_receipt")
    ? rows(db, "SELECT attempt_id, layer, value, source FROM publication_receipt ORDER BY id") : [];
  const contexts = has(db, "publication_attempt_context")
    ? new Map(rows(db, "SELECT * FROM publication_attempt_context").map((row) => [String(row.attempt_id), row]))
    : new Map<string, Row>();
  const provenance = has(db, "publication_provenance")
    ? rows(db, "SELECT attempt_id, kind, value, segment_seq FROM publication_provenance ORDER BY id") : [];
  const segments = has(db, "publication_segment")
    ? rows(db, "SELECT attempt_id, segment_seq, state, source FROM publication_segment ORDER BY segment_seq") : [];
  return rowsList.map((row) => {
    const attemptId = String(row.attempt_id);
    const own = receipts.filter((receipt) => String(receipt.attempt_id) === attemptId)
      .map((receipt) => ({ layer: String(receipt.layer), value: String(receipt.value), source: String(receipt.source) }));
    const state = String(row.state);
    const layered = [row.host_call, row.transcript, row.channel, row.phone].map(String);
    const context = contexts.get(attemptId);
    return {
      attemptId, state, dayId: String(row.day_id), claimedAt: Number(row.claimed_at),
      hostCall: String(row.host_call), transcript: String(row.transcript), channel: String(row.channel),
      phone: String(row.phone), attribution: String(row.attribution),
      unknown: ["claimed", "handed_off"].includes(state) || layered.some((layer) => layer === "pending" || layer === "unknown")
        || own.some((receipt) => UNKNOWN_LAYERS.has(receipt.value)),
      receipts: own,
      idempotencyKey: String(row.idempotency_key ?? ""),
      routeSignal: context ? String(context.route_signal ?? "unknown") : "unknown",
      visibility: context ? String(context.visibility ?? "unknown") : "unknown",
      provenance: provenance.filter((item) => String(item.attempt_id) === attemptId).map((item) => ({
        kind: String(item.kind), value: String(item.value),
        segmentSeq: item.segment_seq === null || item.segment_seq === undefined ? null : Number(item.segment_seq),
      })),
      segments: segments.filter((item) => String(item.attempt_id) === attemptId).map((item) => ({
        seq: Number(item.segment_seq), state: String(item.state), source: String(item.source),
      })),
    };
  });
}

function targetViews(db: DatabaseSync, now: number): {
  targets: OwnerTargetView[];
  holds: OwnerView["holds"];
  restrictions: OwnerView["restrictions"];
  grants: OwnerView["grants"];
} {
  const holds: { target: string; purpose: string; reason: string; expiresAt: number | null }[] = [];
  const restrictions: { target: string; purpose: string; kind: string; reason: string; expiresAt: number | null }[] = [];
  const grants: { target: string; purpose: string; expiresAt: number | null }[] = [];
  if (has(db, "hold")) {
    for (const row of rows(db, "SELECT target_id, purpose, reason, expires_at FROM hold WHERE state = 'active' ORDER BY target_id, purpose")) {
      holds.push({
        target: String(row.target_id), purpose: String(row.purpose), reason: String(row.reason),
        expiresAt: row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
      });
    }
  }
  if (has(db, "control_restriction")) {
    for (const row of rows(db, "SELECT target_id, purpose, kind, reason, expires_at FROM control_restriction WHERE state = 'active' ORDER BY target_id, purpose, kind")) {
      restrictions.push({
        target: String(row.target_id), purpose: String(row.purpose), kind: String(row.kind), reason: String(row.reason),
        expiresAt: row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
      });
    }
  }
  if (has(db, "control_grant")) {
    for (const row of rows(db, "SELECT target_id, purpose, expires_at FROM control_grant WHERE state = 'active' ORDER BY target_id, purpose")) {
      const expiresAt = row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at);
      if (expiresAt !== null && expiresAt <= now) continue;
      grants.push({ target: String(row.target_id), purpose: String(row.purpose), expiresAt });
    }
  }
  const testTargets = new Map<string, Set<string>>();
  const add = (target: string, purpose: string) => {
    const set = testTargets.get(target) ?? new Set<string>();
    set.add(purpose);
    testTargets.set(target, set);
  };
  for (const item of holds) add(item.target, item.purpose);
  for (const item of restrictions) add(item.target, item.purpose);
  for (const item of grants) add(item.target, item.purpose);
  const targets: OwnerTargetView[] = [];
  for (const [target, purposeSet] of [...testTargets.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const targetHolds = holds.filter((item) => item.target === target);
    const targetRestrictions = restrictions.filter((item) => item.target === target);
    const targetGrants = grants.filter((item) => item.target === target);
    const purposes = [...purposeSet].sort();
    const reasons = [...new Set([
      ...targetHolds.map((item) => `held:${item.reason}`),
      ...targetRestrictions.map((item) => `restricted:${item.kind}:${item.reason}`),
    ])];
    const expiries = [...targetHolds, ...targetRestrictions, ...targetGrants]
      .map((item) => item.expiresAt).filter((value): value is number => value !== null);
    const expiresAt = expiries.length > 0 ? Math.min(...expiries) : null;
    let current = 0;
    let linked = 0;
    if (has(db, "control_evidence_link") && has(db, "evidence_use")) {
      for (const link of rows(db, "SELECT DISTINCT root_id FROM control_evidence_link WHERE target_id = ?", [target])) {
        const root = String(link.root_id);
        const counts = db.prepare(`SELECT sum(CASE WHEN state = 'current' AND (expires_at IS NULL OR expires_at > ?) THEN 1 ELSE 0 END) AS current,
          count(*) AS total, max(CASE WHEN expires_at IS NOT NULL AND expires_at <= ? THEN 1 ELSE 0 END) AS expired
          FROM evidence_use WHERE root_id = ?`).get(now, now, root) as Row | undefined;
        current += Number(counts?.current ?? 0);
        linked += Number(counts?.total ?? 0);
      }
    }
    let evidenceState: OwnerTargetView["evidence"]["state"];
    if (linked === 0) evidenceState = "unknown";
    else if (current > 0) evidenceState = "retrievable";
    else {
      let anyExpired = false;
      if (has(db, "control_evidence_link") && has(db, "evidence_use")) {
        for (const link of rows(db, "SELECT DISTINCT root_id FROM control_evidence_link WHERE target_id = ?", [target])) {
          const expired = db.prepare("SELECT 1 AS ok FROM evidence_use WHERE root_id = ? AND expires_at IS NOT NULL AND expires_at <= ? LIMIT 1")
            .get(String(link.root_id), now);
          if (expired) anyExpired = true;
        }
      }
      evidenceState = anyExpired ? "expired" : "invalidated";
    }
    const affectedPurposes = [...new Set([...targetHolds.map((item) => item.purpose), ...targetRestrictions.map((item) => item.purpose)])].sort();
    const corrections: string[] = [];
    const nextSteps: string[] = [];
    if (targetHolds.length > 0) {
      corrections.push("answer_clarification", "repair_original", "pause", "stop", "forget");
      nextSteps.push("answer_pending_clarification", "review_held_target");
    }
    if (targetRestrictions.length > 0) {
      corrections.push("resume_if_grant_valid", "stop", "forget");
      nextSteps.push("wait_for_restriction_expiry_or_resume");
    }
    if (targetGrants.length === 0) {
      corrections.push("grant_scope", "forget");
      nextSteps.push("grant_missing_or_expired");
    }
    for (const item of targetGrants) {
      corrections.push("pause", "stop", "forget");
      if (item.expiresAt !== null) nextSteps.push("grant_expires_at_" + item.expiresAt);
    }
    targets.push({
      target, purposes, reasons, expiresAt, evidence: { state: evidenceState, current, linked },
      affectedPurposes, corrections: [...new Set(corrections)], nextSteps: [...new Set(nextSteps)],
    });
  }
  return { targets, holds, restrictions, grants };
}

function researchView(db: DatabaseSync, limit: number): OwnerResearchView[] {
  if (!has(db, "research_question")) return [];
  const questions = rows(db, "SELECT * FROM research_question ORDER BY updated_at DESC LIMIT ?", [limit]);
  const rounds = has(db, "research_round") ? rows(db, "SELECT question_id, count(*) AS n FROM research_round GROUP BY question_id") : [];
  const findings = has(db, "research_finding") ? rows(db, "SELECT question_id, count(*) AS n FROM research_finding GROUP BY question_id") : [];
  const gaps = has(db, "research_gap") ? rows(db, "SELECT question_id, count(*) AS n FROM research_gap WHERE state = 'open' GROUP BY question_id") : [];
  const countOf = (list: Row[], id: string) => Number(list.find((row) => String(row.question_id) === id)?.n ?? 0);
  return questions.map((row) => {
    const id = String(row.question_id);
    return {
      questionId: id, status: String(row.status),
      lastReason: row.last_reason === null || row.last_reason === undefined ? null : String(row.last_reason),
      lastProgressAt: row.last_progress_at === null || row.last_progress_at === undefined ? null : Number(row.last_progress_at),
      nextDue: row.next_due === null || row.next_due === undefined ? null : Number(row.next_due),
      stalled: Number(row.stall_count ?? 0), substantiveRounds: Number(row.substantive_rounds ?? 0),
      rounds: countOf(rounds, id), findings: countOf(findings, id), openGaps: countOf(gaps, id),
    };
  });
}

function nextStepsFor(
  capabilities: readonly CapabilityReadiness[], holds: OwnerView["holds"], restrictions: OwnerView["restrictions"],
  attempts: readonly OwnerAttemptView[], usage: OwnerUsageView, research: readonly OwnerResearchView[],
  pending: OwnerView["pending"],
): OwnerNextStep[] {
  const steps: OwnerNextStep[] = [];
  for (const capability of capabilities) {
    if (capability.state === "disabled") {
      steps.push({ reason: "capability_switch_off", capability: capability.capability, actions: ["enable_in_config"] });
    } else if (capability.state === "blocked" || capability.state === "degraded") {
      steps.push({
        reason: capability.reason ?? "blocked", capability: capability.capability,
        actions: capability.nextCondition ? [capability.nextCondition] : ["review_readiness"],
      });
    }
  }
  for (const hold of holds) {
    if (hold.reason.startsWith("verified_control:")) continue;
    steps.push({ reason: "held:" + hold.reason, target: hold.target, actions: ["answer_clarification", "repair_original", "pause", "stop", "forget"] });
  }
  for (const item of restrictions) {
    steps.push({ reason: "restricted:" + item.kind, target: item.target, actions: ["resume_if_grant_valid", "stop", "forget"] });
  }
  for (const attempt of attempts.filter((item) => item.unknown)) {
    steps.push({ reason: "attempt_unknown", actions: ["reconcile_attempt", "wait_for_receipt"], target: attempt.attemptId });
  }
  if (pending.inputs > 0) steps.push({ reason: "pending_input", actions: ["repair_original", "answer_clarification"] });
  if (pending.unverified > 0) steps.push({ reason: "unverified_input", actions: ["repair_original"] });
  for (const meter of usage.meters) {
    if (meter.limit !== null && meter.remaining === 0) {
      steps.push({ reason: "limit_" + meter.meter, capability: "budget", actions: ["wait_next_day", "adjust_limits"] });
    }
  }
  for (const item of research) {
    if (item.lastReason && /source|fetch|read|http|unavailable|timeout|not_found/iu.test(item.lastReason)) {
      steps.push({ reason: "source_failure:" + item.lastReason, target: item.questionId, actions: ["retry_when_source_available", "change_source_plan"] });
    }
  }
  return steps;
}

function failureViews(db: DatabaseSync): OwnerFailureView[] {
  if (!has(db, "w12_failure_notice")) return [];
  return rows(db, "SELECT * FROM w12_failure_notice ORDER BY updated_at DESC, failure_key, failure_version").map((row) => ({
    failureKey: String(row.failure_key), failureVersion: String(row.failure_version),
    reason: String(row.reason),
    nextCondition: row.next_condition === null || row.next_condition === undefined ? null : String(row.next_condition),
    deadlineRisk: String(row.deadline_risk), noticeState: String(row.notice_state), urgency: String(row.urgency),
  }));
}

function conditionViews(
  db: DatabaseSync, now: number, targets: readonly OwnerTargetView[], holds: OwnerView["holds"],
  attempts: readonly OwnerAttemptView[], usage: OwnerUsageView, research: readonly OwnerResearchView[],
  pending: OwnerView["pending"], grants: OwnerView["grants"],
): { conditions: OwnerCondition[]; silence: { active: boolean; reasons: string[] } } {
  const conditions: OwnerCondition[] = [];
  for (const target of targets) {
    if (!grants.some((grant) => grant.target === target.target)) {
      conditions.push({
        code: "unauthorized", target: target.target, reason: "grant_missing_or_expired",
        nextCondition: "explicit_owner_grant",
      });
    }
  }
  if (pending.unverified > 0) {
    conditions.push({
      code: "waiting_verification", reason: "unverified_input", nextCondition: "trusted_original_or_clarification",
    });
  }
  if (has(db, "control_question")) {
    for (const row of rows(db, "SELECT target_id FROM control_question WHERE state IN ('asked','pending') ORDER BY target_id")) {
      conditions.push({
        code: "pending_confirmation", target: String(row.target_id), reason: "clarification_pending",
        nextCondition: "owner_answer",
      });
    }
  }
  for (const hold of holds) {
    if (hold.reason.startsWith("unresolved:") || hold.reason.includes("ambiguous") || hold.reason.includes("clarif")) {
      conditions.push({
        code: "pending_confirmation", target: hold.target, reason: hold.reason, nextCondition: "owner_answer",
      });
    }
  }
  for (const meter of usage.meters) {
    if (meter.limit !== null && meter.remaining === 0) {
      conditions.push({
        code: "quota_exhausted", capability: meter.meter, reason: "limit_" + meter.meter,
        nextCondition: "wait_next_day_or_adjust_limits",
      });
    }
  }
  for (const item of research) {
    if (item.openGaps > 0) {
      conditions.push({
        code: "source_incomplete", target: item.questionId, reason: "open_research_gaps",
        nextCondition: "complete_source_read",
      });
    }
  }
  if (has(db, "research_document")) {
    const incomplete = Number((db.prepare(
      "SELECT count(*) AS n FROM research_document WHERE state IN ('incomplete','partial')",
    ).get() as Row).n);
    if (incomplete > 0) {
      conditions.push({
        code: "source_incomplete", reason: "research_document_incomplete", nextCondition: "read_full_source",
      });
    }
  }
  const silenceReasons: string[] = [];
  if (has(db, "opening_cooldown")) {
    for (const row of rows(db, "SELECT kind, key, until, reason FROM opening_cooldown WHERE until > ? ORDER BY kind, key", [now])) {
      silenceReasons.push(`cooldown:${String(row.kind)}:${String(row.key)}:${String(row.reason)}`);
    }
  }
  for (const hold of holds) {
    if (/quiet|silence|cooldown|busy/iu.test(hold.reason)) silenceReasons.push(`held:${hold.reason}`);
  }
  if (silenceReasons.length > 0) {
    conditions.push({
      code: "active_silence", reason: silenceReasons[0] ?? "active_silence",
      nextCondition: "quiet_or_cooldown_ends",
    });
  }
  for (const attempt of attempts.filter((item) => item.unknown)) {
    conditions.push({
      code: "channel_unknown", target: attempt.attemptId, reason: "attempt_result_unknown",
      nextCondition: "reconcile_with_original_attempt",
    });
  }
  return { conditions, silence: { active: silenceReasons.length > 0, reasons: silenceReasons } };
}

/**
 * Owner-only, read-only explanation view. The host must authenticate the
 * current owner and binding first; a non-owner, old binding or unknown source
 * receives nothing. This function only SELECTs; it never re-reads sources,
 * sends, extends, unlocks or clears limits.
 */
export function ownerQuery(options: OwnerQueryOptions): OwnerQueryResult {
  if (options.ownerVerified !== true) return { outcome: "denied", reason: "owner_unverified", view: null };
  const store = options.store;
  if (options.scopeRef !== undefined && options.scopeRef !== store.scopeRef) {
    return { outcome: "denied", reason: "owner_scope_mismatch", view: null };
  }
  if (options.bindingEpoch !== undefined && options.bindingEpoch !== store.bindingEpoch) {
    return { outcome: "denied", reason: "binding_mismatch", view: null };
  }
  if (options.currentBindingEpoch !== undefined && options.currentBindingEpoch !== store.bindingEpoch) {
    return { outcome: "denied", reason: "old_binding", view: null };
  }
  const db = store.db;
  const limit = options.recentLimit ?? 10;
  const targets = targetViews(db, options.now);
  const attempts = attemptsView(db, limit);
  const research = researchView(db, limit);
  const usage = usageView(db, options.now);
  let pendingInputs = 0;
  let unverified = 0;
  if (has(db, "inbound_event")) {
    for (const row of rows(db, "SELECT status, count(*) AS n FROM inbound_event WHERE status != 'applied' GROUP BY status")) {
      pendingInputs += Number(row.n);
      if (String(row.status) === "unverified") unverified += Number(row.n);
    }
  }
  const pending = { inputs: pendingInputs, unverified, holds: targets.holds.length };
  const capabilities = options.capabilities ?? [];
  const conditionResult = conditionViews(
    db, options.now, targets.targets, targets.holds, attempts, usage, research, pending, targets.grants,
  );
  const view: OwnerView = {
    capabilities,
    targets: targets.targets, holds: targets.holds, restrictions: targets.restrictions, grants: targets.grants,
    research, usage, attempts,
    unknown: { attempts: attempts.filter((attempt) => attempt.unknown).map((attempt) => attempt.attemptId), submit: attempts.some((attempt) => attempt.unknown) ? "unknown" : null },
    pending,
    nextSteps: nextStepsFor(capabilities, targets.holds, targets.restrictions, attempts, usage, research, pending),
    conditions: conditionResult.conditions,
    failures: failureViews(db),
    silence: conditionResult.silence,
    explanations: [
      "conversation_and_reminders_independent",
      "host_notes_and_sent_messages_have_their_own_deletion_controls",
      "query_has_no_side_effects",
      "conditions_distinguish_unauthorized_waiting_pending_quota_source_silence_and_channel_unknown",
    ],
    generatedAt: options.now,
  };
  return { outcome: "applied", reason: null, view };
}
