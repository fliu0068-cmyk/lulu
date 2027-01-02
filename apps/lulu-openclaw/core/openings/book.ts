// Layer-10 W10: qualified candidate competition, timing learning, feedback
// correction and disposable expiring W11 proposals (C10).
//
// The module uses the W01 single-writer SQLite connection and creates only
// its own opening_* tables lazily. It never publishes, never claims a W01
// attempt, never writes a draft or a W06/W03/W04/W08/W09 record, and never
// calls a provider, network, channel or timer by itself. Model calls go
// through an injected port and are metered with W04 `opening_model`.

import type { AttemptRecord, LayerStore, LayerTx, Outcome, ScopeState } from "../store/index.ts";
import { ControlBook } from "../controls/index.ts";
import type { InterestBook } from "../interests/index.ts";
import type { ResearchBook } from "../research/index.ts";
import type { ReflectionBook } from "../reflection/index.ts";
import {
  DAY_MS, addLocalDays, ensureBudget, localDateInZone, release, reserve, settle, start,
  startOfLocalDate, usage as budgetUsage,
  type BudgetUsage, type StepKey,
} from "../budget/index.ts";
import { digest, safeText, time } from "../policy.ts";
import {
  OPENINGS_SCHEMA, OPENINGS_RULE_VERSION, OPENINGS_SCHEMA_VERSION, OPENING_INVITATION_COLUMN_MIGRATIONS,
  OPENING_EXTERNAL_COLUMN_MIGRATIONS,
} from "./schema.ts";
import { evaluateOpeningExternalSync } from "./external.ts";
import {
  DEFAULT_CANDIDATE_VALUE, DEFAULT_OPENING_RULES, OPENING_ORIGINS,
  OPENING_VISIBILITY_EVIDENCE_SOURCES, OPENING_VISIBILITY_EVIDENCE_TRUSTS, openingRules,
  type OpeningAcceptanceStat,
  type OpeningActivityInput, type OpeningActivityOutcome, type OpeningActivityRecord,
  type OpeningAppliedExperience, type OpeningAttemptInput, type OpeningAttemptOutcome,
  type OpeningAttemptRecord, type OpeningBudgetRef, type OpeningCandidateInput,
  type OpeningCandidateRecord, type OpeningCandidateState, type OpeningCandidateValue,
  type OpeningCooldownReport,
  type OpeningCompareInput, type OpeningCompareResult, type OpeningComparisonView,
  type OpeningDeferResult, type OpeningEligibilityExclusion, type OpeningExperienceMode,
  type OpeningExternalDecision, type OpeningExternalPolicySnapshot, type OpeningExternalPolicyPort,
  type OpeningExternalRefreshInput, type OpeningExternalSyncInput, type OpeningExternalSyncResult,
  type OpeningExternalSyncState,
  type OpeningFeedbackInput, type OpeningFeedbackOutcome, type OpeningFeedbackRecord,
  type OpeningHostPorts, type OpeningImportOutcome, type OpeningImportResult,
  type OpeningInvitationDiagnostic, type OpeningInvitationEvidenceDisposition,
  type OpeningInvitationEvidenceOutcome, type OpeningInvitationEvidenceRecord,
  type OpeningInvitationObservationInput, type OpeningInvitationOutcome,
  type OpeningInvitationRecord, type OpeningInvitationResponseInput, type OpeningInvitationState,
  type OpeningInvitationWithdrawalInput, type OpeningInvitationWithdrawalOutcome,
  type OpeningModelDecision, type OpeningModelPort, type OpeningModelReply, type OpeningOrigin,
  type OpeningProposal, type OpeningProposalSnapshot, type OpeningRankedCandidate,
  type OpeningReadRef, type OpeningRequiredGrant, type OpeningRouteSnapshot, type OpeningRules,
  type OpeningStatus, type OpeningSupportRef, type OpeningTimingInput, type OpeningTimingSnapshot,
  type OpeningVerificationCheck, type OpeningVerificationOptions, type OpeningVerificationPlan,
  type OpeningVisibilityEvidenceInput, type OpeningVisibilityEvidenceSource,
  type OpeningVisibilityEvidenceTrust,
} from "./types.ts";

export const OPENING_EXPERIENCE_GOAL = "opening.competition";
export const OPENING_EXPERIENCE_DOMAIN = "openings";

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const TIME_WINDOWS = ["morning", "afternoon", "evening", "night"] as const;
type TimeWindow = (typeof TIME_WINDOWS)[number];

type Row = Record<string, unknown>;

const num = (value: unknown): number => (typeof value === "number" ? value : Number(value ?? 0));
const str = (value: unknown): string => (value === null || value === undefined ? "" : String(value));
const nstr = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const nnum = (value: unknown): number | null =>
  (value === null || value === undefined ? null : Number(value));

function wholeMs(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function json(value: unknown): string {
  return JSON.stringify(value);
}

function nonEmpty(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && value === value.trim();
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function wholeUnits(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function localHourAt(zone: string, at: number): number {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone, calendar: "gregory", numberingSystem: "latn",
      hourCycle: "h23", hour: "2-digit",
    });
    formatters.set(zone, formatter);
  }
  for (const part of formatter.formatToParts(new Date(at))) {
    if (part.type === "hour") return Number(part.value);
  }
  return 0;
}

function isQuietAt(zone: string, at: number, quietStart: number, quietEnd: number): boolean {
  if (quietStart === quietEnd) return false;
  const hour = localHourAt(zone, at);
  return quietStart <= quietEnd
    ? hour >= quietStart && hour < quietEnd
    : hour >= quietStart || hour < quietEnd;
}

function windowOfHour(hour: number): TimeWindow {
  if (hour >= 6 && hour < 12) return "morning";
  if (hour < 18) return "afternoon";
  if (hour < 22) return "evening";
  return "night";
}

function nextQuietEnd(zone: string, at: number, quietStart: number, quietEnd: number): number {
  if (quietStart === quietEnd || !isQuietAt(zone, at, quietStart, quietEnd)) return at;
  const hour = localHourAt(zone, at);
  const date = localDateInZone(zone, at);
  const nextDate = quietStart > quietEnd && hour >= quietStart ? addLocalDays(date, 1)
    : quietStart <= quietEnd && hour >= quietStart ? addLocalDays(date, 1) : date;
  return startOfLocalDate(zone, nextDate) + quietEnd * HOUR_MS;
}

interface InvitationDerivation {
  readonly baseState: "pending" | "unknown";
  readonly respondedState: "replied" | "refused" | null;
  readonly ineligibleReason: string | null;
  readonly visible: boolean;
  readonly windowEnded: boolean;
  readonly visibleAt: number | null;
  readonly windowEndedAt: number | null;
  readonly busyAt: number | null;
  readonly unknownAt: number | null;
  readonly invisibleAt: number | null;
  readonly windowStart: number | null;
  readonly windowEnd: number | null;
}

/**
 * Derive the one current invitation state from reliable evidence facts.
 *
 * - A reply/refusal is the current response; a later valid response may
 *   correct the outcome once, and visibility evidence never regresses it.
 * - `busy` and `invisible` are sticky negative facts: they can never be
 *   promoted into an unanswered miss.
 * - `unknown` blocks a miss only while it is newer than the newest visible /
 *   window-ended evidence.
 * - Only a valid window with both host-confirmed visibility and a
 *   host-confirmed ended window is a valid unanswered miss.
 */
function deriveInvitationState(input: InvitationDerivation): OpeningInvitationState {
  if (input.respondedState !== null) return input.respondedState;
  if (input.ineligibleReason === "withdrawn") return "withdrawn";
  if (input.ineligibleReason === "expired") return "expired";
  if (input.ineligibleReason === "skip_once") return "skipped";
  if (input.busyAt !== null || input.invisibleAt !== null) {
    if (input.busyAt !== null && input.invisibleAt !== null) {
      return input.busyAt >= input.invisibleAt ? "busy" : "invisible";
    }
    return input.busyAt !== null ? "busy" : "invisible";
  }
  const confirmAt = Math.max(input.visibleAt ?? -Infinity, input.windowEndedAt ?? -Infinity);
  const unknownBlocks = input.unknownAt !== null && input.unknownAt > confirmAt;
  const windowValid = input.windowStart !== null && input.windowEnd !== null && input.windowEnd > input.windowStart;
  if (windowValid && input.visible && input.windowEnded && !unknownBlocks) return "unanswered";
  if (unknownBlocks) return "unknown";
  if (input.visible && windowValid) return "visible";
  return input.baseState === "unknown" ? "unknown" : "pending";
}

function nextHourStart(zone: string, at: number): number {
  const date = localDateInZone(zone, at);
  const hour = localHourAt(zone, at);
  if (hour >= 23) return startOfLocalDate(zone, addLocalDays(date, 1));
  return startOfLocalDate(zone, date) + (hour + 1) * HOUR_MS;
}

function nextDayQuietEnd(zone: string, at: number, quietEnd: number): number {
  return startOfLocalDate(zone, addLocalDays(localDateInZone(zone, at), 1)) + quietEnd * HOUR_MS;
}

// ------------------------------- public options -----------------------------

export interface OpeningsOptions {
  readonly store: LayerStore;
  readonly now?: () => number;
  readonly controls?: Pick<ControlBook, "evaluate" | "subscriptions">;
  readonly interests?: Pick<InterestBook, "currentOwnIdeas" | "feedbackSummary">;
  readonly research?: Pick<ResearchBook, "findings" | "question" | "claims" | "evidence">;
  readonly reflection?: Pick<ReflectionBook, "currentExperiences" | "applyExperience" | "attribution">;
  readonly rules?: Partial<OpeningRules>;
  readonly timeZone?: string;
  readonly socialEnabled?: boolean;
  readonly experienceMode?: OpeningExperienceMode;
  readonly host?: OpeningHostPorts;
  /**
   * Explicit host/test policy port. Absent => no external-sync evaluation is
   * requested by W10 and nothing is queued for WeChat. There is no live switch.
   */
  readonly externalPolicy?: OpeningExternalPolicyPort;
  /** Freshness limit for a policy snapshot (default 60 s). */
  readonly externalPolicyMaxAgeMs?: number;
  /** Freshness limit for the trusted pet online/offline observation (default 60 s). */
  readonly petFreshnessMs?: number;
}

// ------------------------------- internal shapes ----------------------------

interface Ctx {
  readonly tx: LayerTx;
  readonly now: number;
  readonly zone: string;
  readonly todayId: string;
  readonly localHour: number;
  readonly quiet: boolean;
  readonly state: ScopeState;
  readonly usage: BudgetUsage;
  readonly route: OpeningRouteSnapshot | null;
  readonly attemptLinks: readonly Row[];
  readonly w01Attempts: readonly AttemptRecord[];
  readonly lastAttemptAt: number | null;
  readonly dailyLimit: number;
  readonly usedToday: number;
  readonly attemptsByDay: ReadonlyMap<string, number>;
  readonly busyHours: ReadonlyMap<number, number>;
  readonly avoidWindows: readonly string[];
  readonly preferWindows: readonly string[];
  readonly classCooldowns: ReadonlyMap<string, number>;
  readonly globalCooldownUntil: number | null;
  readonly lastSocialAttemptAt: number | null;
  readonly socialAttemptsToday: number;
  readonly socialByDay: ReadonlyMap<string, number>;
  readonly appliedExperiences: readonly OpeningAppliedExperience[];
  readonly classFeedback: ReadonlyMap<string, number>;
  readonly modelAvailable: boolean;
}

interface Evaluated {
  readonly row: Row;
  readonly seq: number;
  readonly candidate: OpeningCandidateRecord;
  readonly score: number;
  readonly feedbackAdjustment: number;
  readonly experienceAdjustment: number;
  readonly ranked: OpeningRankedCandidate;
}

interface PreflightBase {
  readonly ctx: Ctx;
  readonly timing: OpeningTimingSnapshot;
  readonly excluded: readonly OpeningEligibilityExclusion[];
  readonly ranked: readonly OpeningRankedCandidate[];
  readonly evaluated: readonly Evaluated[];
  readonly stepKey: OpeningBudgetRef;
  readonly poolDigest: string;
}

type Preflight =
  | { readonly status: "blocked"; readonly result: OpeningCompareResult }
  | { readonly status: "silent"; readonly result: OpeningCompareResult }
  | { readonly status: "duplicate"; readonly result: OpeningCompareResult }
  | { readonly status: "ready"; readonly base: PreflightBase };

type NormalizedReply =
  | { readonly action: "skip" }
  | { readonly action: "defer"; readonly candidateId: string; readonly until: number }
  | { readonly action: "say"; readonly candidateId: string; readonly text: string }
  | { readonly action: "invalid"; readonly reason: string };

function normalizeModelReply(raw: unknown): NormalizedReply {
  if (!raw || typeof raw !== "object") return { action: "invalid", reason: "not_object" };
  const record = raw as Record<string, unknown>;
  const action = record.action;
  if (action === "skip") return { action: "skip" };
  if (action === "defer") {
    const id = record.candidateId ?? record.candidate_id;
    if (!nonEmpty(id, 512)) return { action: "invalid", reason: "missing_candidate_id" };
    if (!time(record.until)) return { action: "invalid", reason: "invalid_until" };
    return { action: "defer", candidateId: id, until: record.until };
  }
  if (action === "say") {
    const id = record.candidateId ?? record.candidate_id;
    if (!nonEmpty(id, 512)) return { action: "invalid", reason: "missing_candidate_id" };
    if (!safeText(record.text, 1_000)) return { action: "invalid", reason: "invalid_text" };
    return { action: "say", candidateId: id, text: record.text };
  }
  return { action: "invalid", reason: "unknown_action" };
}

function resultBase(
  now: number,
  timing: OpeningTimingSnapshot | null,
  expMode: OpeningExperienceMode,
  overrides: Partial<OpeningCompareResult> & Pick<OpeningCompareResult, "outcome" | "reason">,
): OpeningCompareResult {
  return {
    outcome: overrides.outcome,
    reason: overrides.reason,
    now,
    decisionId: overrides.decisionId ?? null,
    proposal: overrides.proposal ?? null,
    defer: overrides.defer ?? null,
    ranking: overrides.ranking ?? [],
    excluded: overrides.excluded ?? [],
    modelCalls: overrides.modelCalls ?? 0,
    openingModelUsed: overrides.openingModelUsed ?? 0,
    duplicate: overrides.duplicate ?? false,
    experienceMode: overrides.experienceMode ?? expMode,
    appliedExperiences: overrides.appliedExperiences ?? [],
    budgetRef: overrides.budgetRef ?? null,
    timing,
  };
}

function emptyImport(): OpeningImportResult {
  return { imported: 0, duplicates: 0, skipped: 0, reasons: [] };
}

export class OpeningBook {
  readonly #store: LayerStore;
  readonly #now: () => number;
  readonly #controls: Pick<ControlBook, "evaluate" | "subscriptions">;
  readonly #interests?: Pick<InterestBook, "currentOwnIdeas" | "feedbackSummary">;
  readonly #research?: Pick<ResearchBook, "findings" | "question" | "claims" | "evidence">;
  readonly #reflection?: Pick<ReflectionBook, "currentExperiences" | "applyExperience" | "attribution">;
  readonly #rules: Readonly<OpeningRules>;
  readonly #experienceMode: OpeningExperienceMode;
  readonly #host?: OpeningHostPorts;
  readonly #externalPolicy?: OpeningExternalPolicyPort;
  readonly #externalPolicyMaxAgeMs: number;
  readonly #petFreshnessMs: number;

  constructor(options: OpeningsOptions) {
    this.#store = options.store;
    this.#now = options.now ?? (() => Date.now());
    this.#controls = options.controls ?? new ControlBook(options.store, { now: this.#now });
    this.#interests = options.interests;
    this.#research = options.research;
    this.#reflection = options.reflection;
    this.#experienceMode = options.experienceMode ?? "enabled";
    this.#host = options.host;
    this.#externalPolicy = options.externalPolicy;
    this.#externalPolicyMaxAgeMs = wholeMs(options.externalPolicyMaxAgeMs, 60_000);
    this.#petFreshnessMs = wholeMs(options.petFreshnessMs, 60_000);
    const state = options.store.state();
    const base = openingRules(options.rules);
    this.#rules = Object.freeze({
      ...base,
      timeZone: options.timeZone ?? options.rules?.timeZone ?? state.timeZone ?? base.timeZone,
      socialEnabled: options.socialEnabled ?? base.socialEnabled,
    });
  }

  get rules(): Readonly<OpeningRules> {
    return this.#rules;
  }

  get store(): LayerStore {
    return this.#store;
  }

  get experienceMode(): OpeningExperienceMode {
    return this.#experienceMode;
  }

  get host(): OpeningHostPorts | undefined {
    return this.#host;
  }

  // ------------------------------ schema helpers ----------------------------

  #ensure(tx: LayerTx): void {
    tx.db.exec(OPENINGS_SCHEMA);
    const columns = new Set(
      (tx.db.prepare("PRAGMA table_info(opening_invitation)").all() as Row[]).map((row) => str(row.name)),
    );
    let addedBaseState = false;
    for (const [name, ddl] of Object.entries(OPENING_INVITATION_COLUMN_MIGRATIONS)) {
      if (!columns.has(name)) {
        tx.db.exec(`ALTER TABLE opening_invitation ADD COLUMN ${name} ${ddl}`);
        if (name === "base_state") addedBaseState = true;
      }
    }
    if (addedBaseState) {
      // Old rows created from an unknown receipt keep their base state.
      tx.db.prepare("UPDATE opening_invitation SET base_state = 'unknown' WHERE response_state = 'unknown'").run();
    }
    for (const [table, migrations] of Object.entries(OPENING_EXTERNAL_COLUMN_MIGRATIONS)) {
      const existing = new Set(
        (tx.db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((row) => str(row.name)),
      );
      for (const [name, ddl] of Object.entries(migrations)) {
        if (!existing.has(name)) tx.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
      }
    }
  }

  #ensureMeta(tx: LayerTx, at: number): void {
    tx.db.prepare(`INSERT INTO opening_meta (id, rule_version, schema_version, revision, created_at, updated_at)
      VALUES (1, ?, ?, 0, ?, ?) ON CONFLICT(id) DO NOTHING`)
      .run(this.#rules.version, OPENINGS_SCHEMA_VERSION, at, at);
  }

  #bump(tx: LayerTx, at: number): void {
    tx.db.prepare("UPDATE opening_meta SET revision = revision + 1, updated_at = ? WHERE id = 1").run(at);
  }

  #hasSchema(): boolean {
    try {
      return !!this.#store.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'opening_meta'").get();
    } catch {
      return false;
    }
  }

  #hasTable(name: string): boolean {
    try {
      return !!this.#store.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
    } catch {
      return false;
    }
  }

  // ------------------------------ row mapping --------------------------------

  #candidateFromRow(row: Row): OpeningCandidateRecord {
    return {
      candidateId: str(row.candidate_id),
      version: str(row.version),
      contentEventId: str(row.content_event_id),
      contentKey: str(row.content_key),
      origin: str(row.origin) as OpeningOrigin,
      purpose: str(row.purpose),
      target: str(row.target),
      classId: str(row.class_id),
      social: num(row.social) === 1,
      factual: num(row.factual) === 1,
      validUntil: num(row.valid_until),
      sourceVersions: parseJson<Record<string, string>>(row.source_versions, {}),
      supportGroups: parseJson<OpeningSupportRef[][]>(row.support_groups, []),
      requiredGrants: parseJson<OpeningRequiredGrant[]>(row.required_grants, []),
      requiredReads: parseJson<OpeningReadRef[]>(row.required_reads, []),
      routeRef: nstr(row.route_ref),
      recipientRef: nstr(row.recipient_ref),
      title: nstr(row.title),
      body: nstr(row.body),
      value: parseJson<OpeningCandidateValue>(row.value, { ...DEFAULT_CANDIDATE_VALUE }),
      bindingEpoch: str(row.binding_epoch),
      sessionEpoch: str(row.session_epoch),
      state: str(row.state) as OpeningCandidateState,
      registeredAt: num(row.registered_at),
      updatedAt: num(row.updated_at),
      processedAt: row.processed_at === null || row.processed_at === undefined ? null : num(row.processed_at),
    };
  }

  #proposalFromRow(row: Row): OpeningProposal {
    const snapshot = parseJson<OpeningProposalSnapshot>(row.snapshot_json, {
      candidate: this.#candidateFromRow({}),
      timing: this.#emptyTiming(num(row.created_at)),
      route: null,
      experienceMode: "enabled",
      appliedExperiences: [],
      comparison: { jobId: "", stepId: "", meter: "opening_model" },
      verification: { openingModelUnits: 1, externalReadUnits: 0, openingAttemptUnits: 1, requiredReads: [] },
    });
    return {
      proposalId: str(row.proposal_id),
      decisionId: str(row.decision_id),
      candidateId: str(row.candidate_id),
      contentEventId: str(row.content_event_id),
      version: str(row.version),
      contentKey: str(row.content_key),
      origin: str(row.origin) as OpeningOrigin,
      classId: str(row.class_id),
      purpose: snapshot.candidate.purpose,
      target: snapshot.candidate.target,
      text: str(row.text),
      createdAt: num(row.created_at),
      expiresAt: num(row.expires_at),
      state: str(row.state) as OpeningProposal["state"],
      revision: num(row.revision),
      snapshot,
      bindingEpoch: snapshot.candidate.bindingEpoch,
      sessionEpoch: snapshot.candidate.sessionEpoch,
    };
  }

  #attemptFromRow(row: Row): OpeningAttemptRecord {
    return {
      attemptId: str(row.attempt_id),
      proposalId: str(row.proposal_id),
      candidateId: nstr(row.candidate_id),
      contentEventId: str(row.content_event_id),
      version: str(row.version),
      contentKey: str(row.content_key),
      classId: str(row.class_id),
      origin: str(row.origin) as OpeningOrigin,
      social: num(row.social) === 1,
      attemptedAt: num(row.attempted_at),
      dayId: str(row.day_id),
      budgetRef: nstr(row.budget_ref),
      routeRef: nstr(row.route_ref),
      routeRevision: nstr(row.route_revision),
      channelBindingRef: nstr(row.channel_binding_ref),
      state: str(row.state),
      createdAt: num(row.created_at),
      updatedAt: num(row.updated_at),
    };
  }

  #invitationFromRow(row: Row): OpeningInvitationRecord {
    return {
      invitationId: str(row.invitation_id),
      attemptId: str(row.attempt_id),
      proposalId: nstr(row.proposal_id),
      classId: str(row.class_id),
      origin: str(row.origin) as OpeningOrigin,
      contentKey: str(row.content_key),
      invitedAt: num(row.invited_at),
      baseState: str(row.base_state) === "unknown" ? "unknown" : "pending",
      visible: num(row.visible) === 1,
      visibleAt: nnum(row.visible_at),
      windowEnded: num(row.window_ended) === 1,
      windowEndedAt: nnum(row.window_ended_at),
      windowStart: nnum(row.window_start),
      windowEnd: nnum(row.window_end),
      missedAt: row.missed_at === null || row.missed_at === undefined ? null : num(row.missed_at),
      responseState: str(row.response_state) as OpeningInvitationState,
      responseRootId: nstr(row.response_root_id),
      attributed: num(row.attributed) === 1,
      busyAt: nnum(row.busy_at),
      unknownAt: nnum(row.unknown_at),
      invisibleAt: nnum(row.invisible_at),
      lastEvidenceKind: nstr(row.last_evidence_kind) as OpeningVisibilityEvidenceSource | null,
      lastEvidenceId: nstr(row.last_evidence_id),
      evidenceRef: nstr(row.last_evidence_ref),
      responseSource: nstr(row.response_source) as OpeningVisibilityEvidenceSource | null,
      responseEvidenceRef: nstr(row.response_evidence_ref),
      responseObservedAt: nnum(row.response_observed_at),
      ineligibleReason: nstr(row.ineligible_reason),
      ineligibleAt: nnum(row.ineligible_at),
      createdAt: num(row.created_at),
      updatedAt: num(row.updated_at),
    };
  }

  #evidenceFromRow(row: Row): OpeningInvitationEvidenceRecord {
    return {
      evidenceId: str(row.evidence_id),
      attemptId: str(row.attempt_id),
      invitationId: str(row.invitation_id),
      proposalId: nstr(row.proposal_id),
      source: str(row.source) as OpeningVisibilityEvidenceSource,
      trust: str(row.trust) as OpeningVisibilityEvidenceTrust,
      observedAt: num(row.observed_at),
      windowStart: nnum(row.window_start),
      windowEnd: nnum(row.window_end),
      evidenceRef: str(row.evidence_ref),
      rootId: nstr(row.root_id),
      attributed: num(row.attributed) === 1,
      disposition: str(row.disposition) as OpeningInvitationEvidenceDisposition,
      reason: nstr(row.reason),
      stateChanged: num(row.state_changed) === 1,
      detail: nstr(row.detail),
      recordedAt: num(row.recorded_at),
      updatedAt: num(row.updated_at),
    };
  }

  #feedbackFromRow(row: Row): OpeningFeedbackRecord {
    return {
      invitationId: str(row.invitation_id),
      axis: str(row.axis),
      rootId: str(row.root_id),
      value: str(row.value),
      window: nstr(row.window),
      attributed: num(row.attributed) === 1,
      taskId: nstr(row.task_id),
      recordedAt: num(row.recorded_at),
      revision: num(row.revision),
    };
  }

  #activityFromRow(row: Row): OpeningActivityRecord {
    return {
      id: num(row.id),
      kind: str(row.kind),
      at: num(row.at),
      localDay: str(row.local_day),
      hour: num(row.hour),
      busy: num(row.busy) === 1,
      ownerInitiated: num(row.owner_initiated) === 1,
      sourceEventId: nstr(row.source_event_id),
      createdAt: num(row.created_at),
    };
  }

  #emptyTiming(now: number): OpeningTimingSnapshot {
    return {
      now,
      timeZone: this.#rules.timeZone,
      quiet: false,
      recentOwnerActivityAt: null,
      activeHours: [],
      busyHours: [],
      busyPatternBlocked: false,
      avoidWindows: [],
      preferWindows: [],
      availability: { quietStart: this.#rules.quietStart, quietEnd: this.#rules.quietEnd, nextAvailableAt: null },
      cooldowns: { globalUntil: null, classUntil: {} },
      lastAttemptAt: null,
      attemptsToday: 0,
      remainingToday: 0,
      dailyLimit: this.#rules.dailyAttempts,
      acceptance: [],
      unanswered: [],
      nextReviewAt: null,
    };
  }

  // ------------------------------ candidate API ------------------------------

  registerCandidate(input: OpeningCandidateInput): {
    outcome: Outcome;
    reason: string | null;
    candidate: OpeningCandidateRecord | null;
  } {
    const at = this.#now();
    return this.#store.transaction((tx) => this.#registerCandidateTx(tx, input, at));
  }

  #registerCandidateTx(tx: LayerTx, input: OpeningCandidateInput, at: number): {
    outcome: Outcome;
    reason: string | null;
    candidate: OpeningCandidateRecord | null;
  } {
    this.#ensure(tx);
    this.#ensureMeta(tx, at);
    const bad = (reason: string) => ({ outcome: "invalid" as Outcome, reason, candidate: null });
    if (!input || typeof input !== "object") return bad("invalid_candidate");
    if (!OPENING_ORIGINS.includes(input.origin)) return bad("invalid_origin");
    if (!nonEmpty(input.contentEventId, 512)) return bad("invalid_content_event_id");
    if (!nonEmpty(input.version, 256)) return bad("invalid_version");
    if (!nonEmpty(input.target, 512)) return bad("invalid_target");
    const purpose = input.purpose ?? "opening";
    if (purpose !== "opening") return bad("invalid_purpose");
    if (!time(input.validUntil)) return bad("invalid_valid_until");
    const contentKey = input.contentKey ?? input.contentEventId;
    if (!nonEmpty(contentKey, 512)) return bad("invalid_content_key");
    const classId = input.classId ?? (input.origin === "social" ? "social" : input.origin);
    if (!nonEmpty(classId, 128)) return bad("invalid_class_id");

    const sourceVersions: Record<string, string> = {};
    for (const [key, value] of Object.entries(input.sourceVersions ?? {})) {
      if (!nonEmpty(key, 512) || !nonEmpty(value, 512)) return bad("invalid_source_versions");
      sourceVersions[key] = value;
    }

    const supportGroups: OpeningSupportRef[][] = [];
    for (const group of input.supportGroups ?? []) {
      if (!Array.isArray(group) || group.length === 0 || group.length > 32) return bad("invalid_support_groups");
      const members: OpeningSupportRef[] = [];
      for (const member of group) {
        if (!member || (member.kind !== "evidence" && member.kind !== "derived") ||
            !nonEmpty(member.id, 512) ||
            (member.revision !== undefined && !time(member.revision)) ||
            (member.type !== undefined && !nonEmpty(member.type, 128))) {
          return bad("invalid_support_groups");
        }
        members.push(member);
      }
      supportGroups.push(members);
    }
    if (supportGroups.length > 32) return bad("invalid_support_groups");

    const requiredGrantsInput = input.requiredGrants ?? [{ target: input.target, purpose: "opening" }];
    if (!Array.isArray(requiredGrantsInput) || requiredGrantsInput.length === 0 || requiredGrantsInput.length > 16) {
      return bad("invalid_required_grants");
    }
    const requiredGrants: OpeningRequiredGrant[] = [];
    for (const grant of requiredGrantsInput) {
      if (!grant || !nonEmpty(grant.target, 512) || !nonEmpty(grant.purpose, 64)) return bad("invalid_required_grants");
      requiredGrants.push({ target: grant.target, purpose: grant.purpose });
    }
    if (!requiredGrants.some((grant) => grant.purpose === "opening")) return bad("opening_grant_required");

    const requiredReads: OpeningReadRef[] = [];
    for (const read of input.requiredReads ?? []) {
      if (!read || !nonEmpty(read.sourceId, 512) || !nonEmpty(read.version, 512)) return bad("invalid_required_reads");
      if (sourceVersions[read.sourceId] !== read.version) return bad("source_version_missing");
      requiredReads.push({ sourceId: read.sourceId, version: read.version });
    }
    if (requiredReads.length > 32) return bad("invalid_required_reads");

    const routeRef = input.routeRef === undefined ? null : input.routeRef;
    if (routeRef !== null && !nonEmpty(routeRef, 512)) return bad("invalid_route_ref");
    const recipientRef = input.recipientRef === undefined ? null : input.recipientRef;
    if (recipientRef !== null && !nonEmpty(recipientRef, 512)) return bad("invalid_recipient_ref");
    let title: string | null = null;
    if (input.title !== undefined) {
      if (!safeText(input.title, 500)) return bad("invalid_title");
      title = input.title;
    }
    let body: string | null = null;
    if (input.body !== undefined) {
      if (!safeText(input.body, 4_000)) return bad("invalid_body");
      body = input.body;
    }

    const value: { -readonly [K in keyof OpeningCandidateValue]: OpeningCandidateValue[K] } = { ...DEFAULT_CANDIDATE_VALUE };
    if (input.value) {
      for (const key of Object.keys(DEFAULT_CANDIDATE_VALUE) as (keyof OpeningCandidateValue)[]) {
        const candidate = input.value[key];
        if (candidate === undefined) continue;
        if (typeof candidate !== "number" || !Number.isFinite(candidate) || candidate < 0 || candidate > 1) {
          return bad("invalid_value");
        }
        value[key] = candidate;
      }
    }

    const social = input.social === true || input.origin === "social" || classId === "social";
    const impliedFactual = supportGroups.length > 0 || requiredReads.length > 0;
    // A candidate that carries evidence/re-reads is factual even if a caller
    // labels it as pure chat; it cannot drop the re-read requirement.
    const factual = impliedFactual || input.factual === true;
    if (input.factual !== undefined && typeof input.factual !== "boolean") return bad("invalid_factual");
    if (factual && requiredReads.length === 0) return bad("original_required");
    if (factual && supportGroups.length === 0) return bad("support_required");

    const candidateId = input.candidateId ?? digest("opening.candidate", input.contentEventId);
    if (!nonEmpty(candidateId, 512)) return bad("invalid_candidate_id");
    const state = tx.state();
    const existing = tx.db.prepare(
      "SELECT * FROM opening_candidate WHERE candidate_id = ? AND version = ?",
    ).get(candidateId, input.version) as Row | undefined;
    if (existing) {
      const current = this.#candidateFromRow(existing);
      const same = current.contentEventId === input.contentEventId &&
        current.contentKey === contentKey && current.origin === input.origin &&
        current.purpose === purpose && current.target === input.target &&
        current.classId === classId && current.social === social && current.factual === factual &&
        current.validUntil === input.validUntil && json(current.sourceVersions) === json(sourceVersions) &&
        json(current.supportGroups) === json(supportGroups) &&
        json(current.requiredGrants) === json(requiredGrants) &&
        json(current.requiredReads) === json(requiredReads) &&
        current.routeRef === routeRef && current.recipientRef === recipientRef &&
        current.title === title && current.body === body && json(current.value) === json(value);
      return same
        ? { outcome: "duplicate", reason: null, candidate: current }
        : { outcome: "invalid", reason: "version_conflict", candidate: null };
    }

    tx.db.prepare(`INSERT INTO opening_candidate
      (candidate_id, version, content_event_id, content_key, origin, purpose, target, class_id,
       social, factual, valid_until, source_versions, support_groups, required_grants, required_reads,
       route_ref, recipient_ref, title, body, value, binding_epoch, session_epoch, state,
       registered_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'current', ?, ?)`).run(
      candidateId, input.version, input.contentEventId, contentKey, input.origin, purpose, input.target, classId,
      social ? 1 : 0, factual ? 1 : 0, input.validUntil, json(sourceVersions), json(supportGroups),
      json(requiredGrants), json(requiredReads), routeRef, recipientRef, title, body, json(value),
      state.bindingEpoch, state.sessionEpoch, at, at,
    );
    this.#bump(tx, at);
    const row = tx.db.prepare(
      "SELECT * FROM opening_candidate WHERE candidate_id = ? AND version = ?",
    ).get(candidateId, input.version) as Row;
    return { outcome: "applied", reason: null, candidate: this.#candidateFromRow(row) };
  }

  candidates(filter: { state?: OpeningCandidateState } = {}): OpeningCandidateRecord[] {
    if (!this.#hasSchema()) return [];
    return this.#store.transaction((tx) => {
      const rows = filter.state
        ? tx.db.prepare("SELECT * FROM opening_candidate WHERE state = ? ORDER BY seq").all(filter.state) as Row[]
        : tx.db.prepare("SELECT * FROM opening_candidate ORDER BY seq").all() as Row[];
      return rows.map((row) => this.#candidateFromRow(row));
    });
  }

  markProcessed(input: { candidateId?: string; contentEventId?: string; version?: string }): {
    outcome: Outcome; reason: string | null; updated: number;
  } {
    return this.#markCandidate(input, "processed");
  }

  withdrawCandidate(input: { candidateId?: string; contentEventId?: string; version?: string }): {
    outcome: Outcome; reason: string | null; updated: number;
  } {
    return this.#markCandidate(input, "withdrawn");
  }

  #markCandidate(input: { candidateId?: string; contentEventId?: string; version?: string }, state: "processed" | "withdrawn") {
    const at = this.#now();
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      const clauses: string[] = ["state = 'current'"];
      const params: (string | number)[] = [];
      if (input.candidateId !== undefined) {
        if (!nonEmpty(input.candidateId, 512)) return { outcome: "invalid" as Outcome, reason: "invalid_candidate_id", updated: 0 };
        clauses.push("candidate_id = ?");
        params.push(input.candidateId);
      }
      if (input.contentEventId !== undefined) {
        if (!nonEmpty(input.contentEventId, 512)) return { outcome: "invalid" as Outcome, reason: "invalid_content_event_id", updated: 0 };
        clauses.push("content_event_id = ?");
        params.push(input.contentEventId);
      }
      if (input.version !== undefined) {
        if (!nonEmpty(input.version, 256)) return { outcome: "invalid" as Outcome, reason: "invalid_version", updated: 0 };
        clauses.push("version = ?");
        params.push(input.version);
      }
      if (params.length === 0) return { outcome: "invalid" as Outcome, reason: "candidate_selector_required", updated: 0 };
      const info = tx.db.prepare(
        `UPDATE opening_candidate SET state = ?, processed_at = ?, updated_at = ? WHERE ${clauses.join(" AND ")}`,
      ).run(state, at, at, ...params);
      const updated = Number(info.changes);
      if (updated > 0) this.#bump(tx, at);
      return { outcome: updated > 0 ? "applied" as Outcome : "duplicate" as Outcome, reason: updated > 0 ? null : "no_candidate", updated };
    });
  }

  // ------------------------------ imports ------------------------------------

  importResearchFindings(): OpeningImportResult {
    const out = { imported: 0, duplicates: 0, skipped: 0, reasons: [] as string[] };
    if (!this.#research) return out;
    const at = this.#now();
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      this.#ensureMeta(tx, at);
      const findings = this.#research!.findings(undefined, { currentOnly: true });
      for (const finding of findings) {
        const question = this.#research!.question(finding.questionId);
        if (!question) {
          out.skipped++;
          out.reasons.push("question_missing");
          continue;
        }
        let origin: OpeningOrigin = question.subjectKind === "lulu_own" ? "lulu_finding"
          : question.subjectKind === "owner_watch" ? "owner_update" : "owner_update";
        if (question.subjectKind === "owner_watch") {
          const subscriptions = this.#controls.subscriptions();
          const followup = subscriptions.find((item) =>
            item.targetId === question.subjectRef && item.state === "active" && item.kind === "followup");
          if (followup) origin = "unfinished_topic";
        }
        const claims = this.#research!.claims(finding.questionId);
        const supportGroups: OpeningSupportRef[][] = [];
        for (const claim of claims) {
          if (!claim.derivedId) continue;
          supportGroups.push([{
            kind: "derived", id: claim.derivedId, type: "research_claim",
            ...(claim.derivedRevision !== null && claim.derivedRevision !== undefined ? { revision: claim.derivedRevision } : {}),
          }]);
        }
        const evidenceLinks = this.#research!.evidence(finding.questionId, { currentOnly: true })
          .filter((link) => link.evidenceId !== null && link.evidenceId !== undefined);
        if (supportGroups.length === 0 || evidenceLinks.length === 0) {
          out.skipped++;
          out.reasons.push("finding_without_support");
          continue;
        }
        const sourceVersions: Record<string, string> = {};
        const requiredReads: OpeningReadRef[] = [];
        const seen = new Set<string>();
        for (const link of evidenceLinks) {
          const sourceId = link.sourceId ?? link.canonicalUrl;
          if (!nonEmpty(sourceId, 512) || !nonEmpty(link.version, 512)) continue;
          const key = sourceId + "\n" + link.version;
          if (seen.has(key)) continue;
          seen.add(key);
          sourceVersions[sourceId] = link.version;
          requiredReads.push({ sourceId, version: link.version });
        }
        if (requiredReads.length === 0) {
          out.skipped++;
          out.reasons.push("finding_without_readable_source");
          continue;
        }
        const target = question.grantTarget || question.subjectRef;
        const validUntil = finding.updatedAt + this.#rules.researchFindingTtlMs;
        const result = this.#registerCandidateTx(tx, {
          contentEventId: `research:${finding.questionId}:${finding.findingId}`,
          version: `finding:${finding.version}`,
          origin,
          target,
          contentKey: `research:${finding.questionId}`,
          classId: origin,
          factual: true,
          validUntil,
          sourceVersions,
          supportGroups,
          requiredGrants: [{ target, purpose: "opening" }],
          requiredReads,
          title: question.label,
          body: finding.summary,
          value: {
            deferralLoss: clamp(Number(question.importance) || 0.3, 0, 1),
            concreteValue: 0.6, novelty: 0.5, comprehensibility: 0.6,
            duplication: 0, interruptionCost: 0.3,
          },
        }, at);
        if (result.outcome === "applied") out.imported++;
        else if (result.outcome === "duplicate") out.duplicates++;
        else {
          out.skipped++;
          out.reasons.push(result.reason ?? "invalid");
        }
      }
      if (out.imported > 0) this.#bump(tx, at);
      return out;
    });
  }

  importOwnIdeas(): OpeningImportResult {
    const out = { imported: 0, duplicates: 0, skipped: 0, reasons: [] as string[] };
    if (!this.#interests) return out;
    const at = this.#now();
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      this.#ensureMeta(tx, at);
      for (const idea of this.#interests!.currentOwnIdeas({ now: at })) {
        const target = idea.topicId ?? `idea:${idea.ideaId}`;
        const result = this.#registerCandidateTx(tx, {
          contentEventId: `idea:${idea.ideaId}`,
          version: `idea:${idea.version}`,
          origin: "lulu_finding",
          target,
          contentKey: `idea:${idea.ideaId}`,
          classId: "lulu_finding",
          factual: false,
          validUntil: idea.expiresAt,
          title: "Lulu 自己的想法",
          body: idea.label,
          requiredGrants: [{ target, purpose: "opening" }],
          value: {
            deferralLoss: 0.2, concreteValue: 0.45, novelty: clamp(idea.novelty, 0, 1),
            comprehensibility: 0.6, duplication: 0, interruptionCost: 0.25,
          },
        }, at);
        if (result.outcome === "applied") out.imported++;
        else if (result.outcome === "duplicate") out.duplicates++;
        else {
          out.skipped++;
          out.reasons.push(result.reason ?? "invalid");
        }
      }
      if (out.imported > 0) this.#bump(tx, at);
      return out;
    });
  }

  importSubscriptions(): OpeningImportResult {
    const out = { imported: 0, duplicates: 0, skipped: 0, reasons: [] as string[] };
    const at = this.#now();
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      this.#ensureMeta(tx, at);
      for (const subscription of this.#controls.subscriptions()) {
        if (subscription.state !== "active" || subscription.kind !== "followup") continue;
        if (subscription.expiresAt !== null && at >= subscription.expiresAt) continue;
        const target = subscription.targetId;
        const validUntil = subscription.expiresAt ?? at + this.#rules.unfinishedTopicTtlMs;
        const result = this.#registerCandidateTx(tx, {
          contentEventId: `followup:${target}`,
          version: `subscription:${subscription.version}`,
          origin: "unfinished_topic",
          target,
          contentKey: `followup:${target}`,
          classId: "unfinished_topic",
          factual: false,
          validUntil,
          title: "未完话题",
          body: subscription.label ? `接着聊「${subscription.label}」吗？` : "接着上次的话题吗？",
          requiredGrants: [{ target, purpose: "opening" }],
          value: {
            deferralLoss: 0.2, concreteValue: 0.4, novelty: 0.3,
            comprehensibility: 0.7, duplication: 0, interruptionCost: 0.2,
          },
        }, at);
        if (result.outcome === "applied") out.imported++;
        else if (result.outcome === "duplicate") out.duplicates++;
        else {
          out.skipped++;
          out.reasons.push(result.reason ?? "invalid");
        }
      }
      if (out.imported > 0) this.#bump(tx, at);
      return out;
    });
  }

  importAll(): OpeningImportOutcome {
    return {
      research: this.importResearchFindings(),
      ideas: this.importOwnIdeas(),
      subscriptions: this.importSubscriptions(),
    };
  }

  // ------------------------------ context ------------------------------------

  #inboundCounts(tx: LayerTx): { pending: number; unverified: number } {
    const rows = tx.db.prepare("SELECT status, count(*) AS n FROM inbound_event GROUP BY status").all() as Row[];
    let pending = 0;
    let unverified = 0;
    for (const row of rows) {
      if (str(row.status) === "applied") continue;
      pending += num(row.n);
      if (str(row.status) === "unverified") unverified += num(row.n);
    }
    return { pending, unverified };
  }

  #rootCurrent(tx: LayerTx, rootId: string, now: number): boolean {
    if (!nonEmpty(rootId, 512)) return false;
    const direct = tx.db.prepare(
      `SELECT 1 AS ok FROM evidence_use WHERE id = ? AND state = 'current'
       AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`,
    ).get(rootId, now);
    if (direct) return true;
    return !!tx.db.prepare(
      `SELECT 1 AS ok FROM evidence_use WHERE root_id = ? AND state = 'current'
       AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`,
    ).get(rootId, now);
  }

  #validFeedbackRows(tx: LayerTx, now: number): Row[] {
    const rows = tx.db.prepare(`SELECT f.*, i.class_id AS invitation_class_id
      FROM opening_feedback f LEFT JOIN opening_invitation i ON i.invitation_id = f.invitation_id
      ORDER BY f.recorded_at, f.invitation_id, f.axis`).all() as Row[];
    const out: Row[] = [];
    for (const row of rows) {
      if (num(row.attributed) !== 1) continue;
      if (!this.#rootCurrent(tx, str(row.root_id), now)) continue;
      out.push(row);
    }
    return out;
  }

  #appliedExperiences(tx: LayerTx, now: number): OpeningAppliedExperience[] {
    if (this.#experienceMode === "disabled" || !this.#reflection) return [];
    let applied: OpeningAppliedExperience[] = [];
    try {
      const list = this.#reflection.currentExperiences({
        goal: OPENING_EXPERIENCE_GOAL, domain: OPENING_EXPERIENCE_DOMAIN, now, mode: this.#experienceMode,
      });
      for (const experience of list) {
        if (!experience.influence.includes("candidate_ranking")) continue;
        const result = this.#reflection.applyExperience({
          experienceId: experience.experienceId, goal: OPENING_EXPERIENCE_GOAL,
          domain: OPENING_EXPERIENCE_DOMAIN, requestedInfluence: "candidate_ranking",
          now, mode: this.#experienceMode,
        });
        if (result.applied) {
          applied.push({
            experienceId: experience.experienceId,
            chosenAction: experience.chosenAction,
            stage: experience.stage,
            influence: result.influence,
          });
        }
      }
    } catch {
      applied = [];
    }
    return applied;
  }

  #buildContext(tx: LayerTx, now: number, timing: OpeningTimingInput, route: OpeningRouteSnapshot | undefined): Ctx {
    this.#ensure(tx);
    this.#ensureMeta(tx, now);
    ensureBudget(tx, { timeZone: this.#rules.timeZone });
    const usageView = budgetUsage(tx);
    const state = tx.state();
    const zone = this.#rules.timeZone;
    const localDate = localDateInZone(zone, now);
    const todayId = usageView.activeDayId ?? usageView.dayId ?? localDate;
    const localHour = localHourAt(zone, now);
    const quiet = isQuietAt(zone, now, this.#rules.quietStart, this.#rules.quietEnd);

    const links = tx.db.prepare("SELECT * FROM opening_attempt_link ORDER BY attempted_at, attempt_id").all() as Row[];
    const w01Attempts = tx.attempts();
    let lastAttemptAt: number | null = null;
    let lastSocialAttemptAt: number | null = null;
    let socialAttemptsToday = 0;
    const attemptsByDay = new Map<string, number>();
    const socialByDay = new Map<string, number>();
    for (const row of links) {
      const at = num(row.attempted_at);
      if (lastAttemptAt === null || at > lastAttemptAt) lastAttemptAt = at;
      const day = str(row.day_id);
      attemptsByDay.set(day, (attemptsByDay.get(day) ?? 0) + 1);
      if (num(row.social) === 1) {
        if (lastSocialAttemptAt === null || at > lastSocialAttemptAt) lastSocialAttemptAt = at;
        socialByDay.set(day, (socialByDay.get(day) ?? 0) + 1);
        if (day === todayId) socialAttemptsToday++;
      }
    }
    const w01ByDay = new Map<string, number>();
    for (const attempt of w01Attempts) {
      if (lastAttemptAt === null || attempt.claimedAt > lastAttemptAt) lastAttemptAt = attempt.claimedAt;
      w01ByDay.set(attempt.dayId, (w01ByDay.get(attempt.dayId) ?? 0) + 1);
    }
    for (const [day, count] of w01ByDay) {
      attemptsByDay.set(day, Math.max(attemptsByDay.get(day) ?? 0, count));
    }
    const dailyLimit = Math.min(this.#rules.dailyAttempts, usageView.byMeter.opening_attempt.limit ?? this.#rules.dailyAttempts);
    const usedToday = Math.max(
      usageView.byMeter.opening_attempt.used,
      attemptsByDay.get(todayId) ?? 0,
    );

    const busyRows = tx.db.prepare(
      "SELECT hour, count(*) AS n FROM opening_activity WHERE busy = 1 AND at > ? GROUP BY hour",
    ).all(now - this.#rules.busyPatternWindowMs) as Row[];
    const busyHours = new Map<number, number>();
    for (const row of busyRows) busyHours.set(num(row.hour), num(row.n));

    const feedbackRows = this.#validFeedbackRows(tx, now);
    const avoidWindows = new Set<string>();
    const preferWindows = new Set<string>();
    const classFeedbackRaw = new Map<string, number>();
    for (const row of feedbackRows) {
      const recordedAt = num(row.recorded_at);
      if (recordedAt < now - this.#rules.feedbackWindowMs) continue;
      const axis = str(row.axis);
      const value = str(row.value);
      const window = nstr(row.window);
      if (axis === "timing" && window !== null && (TIME_WINDOWS as readonly string[]).includes(window)) {
        if (value === "avoid") avoidWindows.add(window);
        else if (value === "prefer") preferWindows.add(window);
      } else if (axis === "content") {
        const cls = str(row.invitation_class_id);
        if (!cls) continue;
        const delta = value === "useful" ? 1 : value === "not_useful" ? -1 : 0;
        classFeedbackRaw.set(cls, (classFeedbackRaw.get(cls) ?? 0) + delta);
      }
    }
    const classFeedback = new Map<string, number>();
    for (const [cls, delta] of classFeedbackRaw) {
      classFeedback.set(cls, clamp(0.05 * delta, -0.15, 0.15));
    }

    // Keep unanswered-streak cooldowns synchronized with current evidence,
    // late replies/refutations and W03 skip_once before reading them.
    this.#recomputeCooldowns(tx, now);
    const cooldownRows = tx.db.prepare("SELECT * FROM opening_cooldown WHERE kind IN ('global', 'class')").all() as Row[];
    let globalCooldownUntil: number | null = null;
    const classCooldowns = new Map<string, number>();
    for (const row of cooldownRows) {
      const until = num(row.until);
      if (until <= now) continue;
      if (str(row.kind) === "global") {
        if (globalCooldownUntil === null || until > globalCooldownUntil) globalCooldownUntil = until;
      } else {
        const key = str(row.key);
        classCooldowns.set(key, Math.max(classCooldowns.get(key) ?? 0, until));
      }
    }

    return {
      tx, now, zone, todayId, localHour, quiet, state, usage: usageView,
      route: route ?? null,
      attemptLinks: links, w01Attempts,
      lastAttemptAt, dailyLimit, usedToday,
      attemptsByDay, busyHours,
      avoidWindows: [...avoidWindows].sort(), preferWindows: [...preferWindows].sort(),
      classCooldowns, globalCooldownUntil,
      lastSocialAttemptAt, socialAttemptsToday, socialByDay,
      appliedExperiences: this.#appliedExperiences(tx, now),
      classFeedback,
      modelAvailable: true,
    };
  }

  #timingSnapshot(ctx: Ctx): OpeningTimingSnapshot {
    const activityRows = ctx.tx.db.prepare(
      `SELECT hour, count(*) AS n, max(at) AS last_at FROM opening_activity
       WHERE at > ? GROUP BY hour ORDER BY hour`,
    ).all(ctx.now - this.#rules.activityWindowMs) as Row[];
    const activeHours = activityRows.map((row) => ({
      hour: num(row.hour), count: num(row.n), lastAt: num(row.last_at),
    }));
    const busyHours = [...ctx.busyHours.entries()].sort((a, b) => a[0] - b[0]).map(([hour, count]) => {
      const row = ctx.tx.db.prepare(
        "SELECT max(at) AS last_at FROM opening_activity WHERE busy = 1 AND hour = ? AND at > ?",
      ).get(hour, ctx.now - this.#rules.busyPatternWindowMs) as Row | undefined;
      return { hour, count, lastAt: row ? num(row.last_at) : 0 };
    });
    const recent = ctx.tx.db.prepare("SELECT max(at) AS last_at FROM opening_activity").get() as Row | undefined;
    const recentOwnerActivityAt = recent && recent.last_at !== null && recent.last_at !== undefined ? num(recent.last_at) : null;

    const feedbackRows = this.#validFeedbackRows(ctx.tx, ctx.now);
    const acceptanceMap = new Map<string, { accepted: number; declined: number; lastAt: number | null }>();
    const unansweredMap = new Map<string, number>();
    for (const row of feedbackRows) {
      if (str(row.axis) !== "acceptance") continue;
      if (num(row.recorded_at) < ctx.now - this.#rules.feedbackWindowMs) continue;
      const cls = str(row.invitation_class_id);
      if (!cls) continue;
      const entry = acceptanceMap.get(cls) ?? { accepted: 0, declined: 0, lastAt: null };
      if (str(row.value) === "accepted") entry.accepted++;
      else if (str(row.value) === "declined") entry.declined++;
      const recordedAt = num(row.recorded_at);
      entry.lastAt = entry.lastAt === null ? recordedAt : Math.max(entry.lastAt, recordedAt);
      acceptanceMap.set(cls, entry);
    }
    for (const row of ctx.tx.db.prepare(
      "SELECT * FROM opening_invitation WHERE response_state = 'unanswered'",
    ).all() as Row[]) {
      if (this.#invitationIneligible(ctx.tx, row, ctx.now).ineligible) continue;
      const cls = str(row.class_id);
      unansweredMap.set(cls, (unansweredMap.get(cls) ?? 0) + 1);
    }
    const classUntil: Record<string, number> = {};
    for (const [key, until] of [...ctx.classCooldowns.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (until > ctx.now) classUntil[key] = until;
    }
    const nextAvailableAt = this.#nextFeasibleOpportunity(ctx, ctx.now + 1, ctx.now + 14 * DAY_MS, "*", false);
    const nextReviewAt = this.#nextReviewAt(ctx.zone, ctx.now, activeHours);

    return {
      now: ctx.now,
      timeZone: ctx.zone,
      quiet: ctx.quiet,
      recentOwnerActivityAt,
      activeHours,
      busyHours,
      busyPatternBlocked: (ctx.busyHours.get(ctx.localHour) ?? 0) >= this.#rules.busyPatternThreshold,
      avoidWindows: ctx.avoidWindows,
      preferWindows: ctx.preferWindows,
      availability: {
        quietStart: this.#rules.quietStart, quietEnd: this.#rules.quietEnd, nextAvailableAt,
      },
      cooldowns: { globalUntil: ctx.globalCooldownUntil, classUntil },
      lastAttemptAt: ctx.lastAttemptAt,
      attemptsToday: ctx.usedToday,
      remainingToday: Math.max(0, ctx.dailyLimit - ctx.usedToday),
      dailyLimit: ctx.dailyLimit,
      acceptance: [...acceptanceMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))
        .map(([classId, entry]) => ({ classId, ...entry })),
      unanswered: [...unansweredMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))
        .map(([classId, count]) => ({ classId, count })),
      nextReviewAt,
    };
  }

  #nextReviewAt(zone: string, now: number, activeHours: readonly { hour: number; count: number }[]): number | null {
    const hours = new Set(activeHours.filter((item) => item.count > 0).map((item) => item.hour));
    if (hours.size === 0) return null;
    let t = now + 1;
    const date = localDateInZone(zone, t);
    t = startOfLocalDate(zone, date) + (localHourAt(zone, t) + 1) * HOUR_MS;
    for (let i = 0; i < 24 * 7; i++) {
      if (hours.has(localHourAt(zone, t))) return t;
      t += HOUR_MS;
    }
    return null;
  }

  #globalBlock(ctx: Ctx, timing: OpeningTimingInput, preCall = false): string | null {
    if (timing.attention !== "idle") return timing.attention === "busy" ? "attention_busy" : "attention_unknown";
    if (!time(timing.lastOwnerActivityAt)) return "activity_unknown";
    if (timing.lastOwnerActivityAt > ctx.now) return "activity_unknown";
    if (ctx.now - timing.lastOwnerActivityAt < this.#rules.idleMs) return "owner_active";
    if (ctx.quiet) return "quiet_hours";
    const inbound = this.#inboundCounts(ctx.tx);
    if (inbound.unverified > 0) return "unverified_input_pending";
    if (inbound.pending > 0) return "pending_input";
    if (ctx.route?.sessionEpoch !== undefined && ctx.route.sessionEpoch !== ctx.state.sessionEpoch) return "wrong_session";
    const window = windowOfHour(ctx.localHour);
    if (ctx.avoidWindows.includes(window)) return `timing_avoid:${window}`;
    if ((ctx.busyHours.get(ctx.localHour) ?? 0) >= this.#rules.busyPatternThreshold) return "busy_pattern";
    if (ctx.globalCooldownUntil !== null && ctx.now < ctx.globalCooldownUntil) return "cooldown_global";
    if (ctx.dailyLimit <= 0) return "openings_disabled";
    // `daily_attempts`, `cooldown_interval` and the social counters include
    // the attempt W11 has just claimed. The pre-call gate skips only those
    // self-counting allowances (the atomic claim recheck already enforced
    // them) and still re-evaluates every host timing condition.
    if (!preCall) {
      if (ctx.usedToday >= ctx.dailyLimit) return "daily_attempts";
      if (ctx.lastAttemptAt !== null && ctx.now < ctx.lastAttemptAt + this.#rules.intervalMs) {
        return "cooldown_interval";
      }
    }
    return null;
  }

  #evaluateCandidate(ctx: Ctx, candidate: OpeningCandidateRecord): {
    ok: true; feedbackAdjustment: number; experienceAdjustment: number; score: number;
  } | { ok: false; reason: string } {
    if (candidate.state !== "current") {
      return { ok: false, reason: candidate.state === "processed" ? "processed" : "withdrawn" };
    }
    if (candidate.bindingEpoch !== ctx.state.bindingEpoch) return { ok: false, reason: "wrong_binding" };
    if (candidate.sessionEpoch !== ctx.state.sessionEpoch) return { ok: false, reason: "wrong_session" };
    if (ctx.now >= candidate.validUntil) return { ok: false, reason: "expired" };
    if (candidate.purpose !== "opening") return { ok: false, reason: "invalid_purpose" };

    const existingProposal = ctx.tx.db.prepare(
      `SELECT 1 AS ok FROM opening_proposal WHERE content_key = ? AND state = 'proposed'
       AND expires_at > ? LIMIT 1`,
    ).get(candidate.contentKey, ctx.now);
    if (existingProposal) return { ok: false, reason: "proposal_pending" };

    const deferral = ctx.tx.db.prepare(
      "SELECT until FROM opening_cooldown WHERE kind = 'defer' AND key = ?",
    ).get(candidate.contentKey) as Row | undefined;
    if (deferral && num(deferral.until) > ctx.now) return { ok: false, reason: "deferred" };

    for (const row of ctx.attemptLinks) {
      if (str(row.content_key) === candidate.contentKey ||
          (str(row.content_event_id) === candidate.contentEventId && str(row.version) === candidate.version)) {
        return { ok: false, reason: "already_attempted" };
      }
    }
    for (const attempt of ctx.w01Attempts) {
      if (attempt.contentEventId === candidate.contentEventId && attempt.effectiveVersion === candidate.version) {
        return { ok: false, reason: "processed" };
      }
    }

    if (candidate.social) {
      if (!this.#rules.socialEnabled) return { ok: false, reason: "social_disabled" };
      if (ctx.socialAttemptsToday >= this.#rules.socialDailyLimit) return { ok: false, reason: "social_daily_limit" };
      if (ctx.lastSocialAttemptAt !== null && ctx.now < ctx.lastSocialAttemptAt + this.#rules.socialCooldownMs) {
        return { ok: false, reason: "social_cooldown" };
      }
    }
    const classUntil = ctx.classCooldowns.get(candidate.classId);
    if (classUntil !== undefined && ctx.now < classUntil) return { ok: false, reason: "cooldown_class" };

    let openingGrant = false;
    for (const grant of candidate.requiredGrants) {
      if (grant.purpose === "opening") openingGrant = true;
      const decision = this.#controls.evaluate({
        target: grant.target, purpose: grant.purpose, contentKey: candidate.contentKey, now: ctx.now,
      });
      if (!decision.allowed) return { ok: false, reason: decision.reason ?? "grant_denied" };
    }
    if (!openingGrant) return { ok: false, reason: "opening_grant_required" };

    if (candidate.factual) {
      if (candidate.requiredReads.length === 0) return { ok: false, reason: "original_required" };
      if (candidate.supportGroups.length === 0) return { ok: false, reason: "support_required" };
    }
    if (candidate.supportGroups.length > 0) {
      let complete = false;
      let expired = false;
      for (const group of candidate.supportGroups) {
        let groupComplete = true;
        for (const member of group) {
          if (member.kind === "evidence") {
            const row = ctx.tx.db.prepare("SELECT * FROM evidence_use WHERE id = ?").get(member.id) as Row | undefined;
            if (!row) { groupComplete = false; continue; }
            if (str(row.state) !== "current") { groupComplete = false; continue; }
            if (member.revision !== undefined && num(row.revision) !== member.revision) { groupComplete = false; continue; }
            if (row.expires_at !== null && row.expires_at !== undefined && ctx.now >= num(row.expires_at)) {
              expired = true;
              groupComplete = false;
            }
          } else {
            const typed = member.type !== undefined;
            const rows = typed
              ? ctx.tx.db.prepare("SELECT * FROM derived_object WHERE type = ? AND id = ?").all(member.type!, member.id) as Row[]
              : ctx.tx.db.prepare("SELECT * FROM derived_object WHERE id = ?").all(member.id) as Row[];
            const preferred = rows.filter((row) => member.revision === undefined
              ? str(row.state) === "current"
              : num(row.revision) === member.revision && str(row.state) === "current");
            if (preferred.length === 0) groupComplete = false;
          }
        }
        if (groupComplete) { complete = true; break; }
      }
      if (!complete) return { ok: false, reason: expired ? "evidence_expired" : "evidence_invalid" };
    }

    for (const read of candidate.requiredReads) {
      if (candidate.sourceVersions[read.sourceId] !== read.version) {
        return { ok: false, reason: "source_version_mismatch" };
      }
    }
    const uniqueReads = new Set(candidate.requiredReads.map((read) => read.sourceId + "\n" + read.version)).size;
    const remainingReads = ctx.usage.byMeter.external_read.remaining ?? 0;
    if (uniqueReads > remainingReads) return { ok: false, reason: "insufficient_external_read" };

    if (candidate.routeRef !== null) {
      if (!ctx.route) return { ok: false, reason: "route_unknown" };
      if (ctx.route.routeRef !== candidate.routeRef) return { ok: false, reason: "wrong_route" };
    }
    if (candidate.recipientRef !== null && ctx.route && ctx.route.recipientRef !== candidate.recipientRef) {
      return { ok: false, reason: "wrong_recipient" };
    }

    let feedbackAdjustment = ctx.classFeedback.get(candidate.classId) ?? 0;
    if (this.#interests) {
      try {
        const summary = this.#interests.feedbackSummary({ subject: "owner", target: candidate.target, now: ctx.now });
        let positive = 0;
        let negative = 0;
        for (const item of summary) {
          if (item.axis === "content") {
            if (item.value === "positive") positive += item.count;
            else if (item.value === "negative") negative += item.count;
          }
        }
        feedbackAdjustment += clamp(0.03 * (positive - negative), -0.09, 0.09);
      } catch {
        /* W06 feedback is optional advice. */
      }
    }
    feedbackAdjustment = Math.round(clamp(feedbackAdjustment, -0.24, 0.24) * 1_000_000) / 1_000_000;

    let experienceAdjustment = 0;
    for (const experience of ctx.appliedExperiences) {
      const action = experience.chosenAction;
      if (action.startsWith("prefer_origin:") && action.slice("prefer_origin:".length) === candidate.origin) {
        experienceAdjustment += this.#rules.experienceBonus;
      } else if (action.startsWith("prefer_class:") && action.slice("prefer_class:".length) === candidate.classId) {
        experienceAdjustment += this.#rules.experienceBonus;
      } else if (action === "penalize_interruption") {
        experienceAdjustment -= this.#rules.experienceBonus * candidate.value.interruptionCost;
      }
    }
    experienceAdjustment = Math.round(experienceAdjustment * 1_000_000) / 1_000_000;

    const w = this.#rules.weights;
    const rawScore = candidate.value.deferralLoss * w.deferralLoss +
      candidate.value.concreteValue * w.concreteValue +
      candidate.value.novelty * w.novelty +
      candidate.value.comprehensibility * w.comprehensibility -
      candidate.value.duplication * w.duplication -
      candidate.value.interruptionCost * w.interruptionCost +
      feedbackAdjustment + experienceAdjustment;
    const score = Math.round(rawScore * 1_000_000) / 1_000_000;
    return { ok: true, feedbackAdjustment, experienceAdjustment, score };
  }

  #rankedCandidate(candidate: OpeningCandidateRecord, score: number, feedbackAdjustment: number, experienceAdjustment: number): OpeningRankedCandidate {
    return {
      candidateId: candidate.candidateId, contentEventId: candidate.contentEventId,
      version: candidate.version, contentKey: candidate.contentKey, origin: candidate.origin,
      classId: candidate.classId, purpose: candidate.purpose, target: candidate.target,
      validUntil: candidate.validUntil, title: candidate.title, body: candidate.body,
      value: candidate.value, score, feedbackAdjustment, experienceAdjustment,
      requiredReads: candidate.requiredReads, sourceVersions: candidate.sourceVersions,
    };
  }

  #nextFeasibleOpportunity(ctx: Ctx, from: number, validUntil: number, classId: string, social: boolean): number | null {
    if (social && !this.#rules.socialEnabled) return null;
    let t = Math.max(from, 0);
    for (let guard = 0; guard < 200_000 && t < validUntil; guard++) {
      if (this.#rules.quietStart !== this.#rules.quietEnd && isQuietAt(ctx.zone, t, this.#rules.quietStart, this.#rules.quietEnd)) {
        const next = nextQuietEnd(ctx.zone, t, this.#rules.quietStart, this.#rules.quietEnd);
        t = next > t ? next : t + MINUTE_MS;
        continue;
      }
      const hour = localHourAt(ctx.zone, t);
      if (ctx.avoidWindows.includes(windowOfHour(hour))) {
        const next = nextHourStart(ctx.zone, t);
        t = next > t ? next : t + MINUTE_MS;
        continue;
      }
      if ((ctx.busyHours.get(hour) ?? 0) >= this.#rules.busyPatternThreshold) {
        const next = nextHourStart(ctx.zone, t);
        t = next > t ? next : t + MINUTE_MS;
        continue;
      }
      if (ctx.globalCooldownUntil !== null && t < ctx.globalCooldownUntil) {
        t = ctx.globalCooldownUntil;
        continue;
      }
      if (classId !== "*") {
        const until = ctx.classCooldowns.get(classId);
        if (until !== undefined && t < until) {
          t = until;
          continue;
        }
      }
      if (ctx.lastAttemptAt !== null && t < ctx.lastAttemptAt + this.#rules.intervalMs) {
        t = ctx.lastAttemptAt + this.#rules.intervalMs;
        continue;
      }
      const localDate = localDateInZone(ctx.zone, t);
      if (social) {
        const usedSocial = localDate === ctx.todayId
          ? Math.max(ctx.socialAttemptsToday, ctx.socialByDay.get(localDate) ?? 0)
          : ctx.socialByDay.get(localDate) ?? 0;
        if (usedSocial >= this.#rules.socialDailyLimit) {
          t = nextDayQuietEnd(ctx.zone, t, this.#rules.quietEnd);
          continue;
        }
        if (ctx.lastSocialAttemptAt !== null && t < ctx.lastSocialAttemptAt + this.#rules.socialCooldownMs) {
          t = ctx.lastSocialAttemptAt + this.#rules.socialCooldownMs;
          continue;
        }
      }
      const used = localDate === ctx.todayId
        ? Math.max(ctx.usedToday, ctx.attemptsByDay.get(localDate) ?? 0)
        : ctx.attemptsByDay.get(localDate) ?? 0;
      if (used >= ctx.dailyLimit) {
        t = nextDayQuietEnd(ctx.zone, t, this.#rules.quietEnd);
        continue;
      }
      return t;
    }
    return null;
  }

  #preflight(tx: LayerTx, now: number, timing: OpeningTimingInput, route: OpeningRouteSnapshot | undefined, modelAvailable: boolean): Preflight {
    this.#ensure(tx);

    // One comparison per instant. A repeated scan at the same clock returns
    // the stored decision without another model call or a second proposal.
    const existingDecision = tx.db.prepare(
      "SELECT * FROM opening_decision WHERE at = ? ORDER BY created_at, decision_id LIMIT 1",
    ).get(now) as Row | undefined;
    if (existingDecision) {
      const stored = parseJson<OpeningCompareResult>(existingDecision.result_json, resultBase(now, null, this.#experienceMode, {
        outcome: "skip", reason: "duplicate_decision",
      }));
      let proposal: OpeningProposal | null = null;
      const proposalId = nstr(existingDecision.proposal_id);
      if (proposalId !== null) {
        const row = tx.db.prepare("SELECT * FROM opening_proposal WHERE proposal_id = ?").get(proposalId) as Row | undefined;
        if (row) proposal = this.#proposalFromRow(row);
      }
      return {
        status: "duplicate",
        result: {
          ...stored, outcome: "duplicate", now, proposal, duplicate: true, modelCalls: 0,
          openingModelUsed: 0, experienceMode: this.#experienceMode,
        },
      };
    }

    const ctx = { ...this.#buildContext(tx, now, timing, route), modelAvailable };
    const snapshot = this.#timingSnapshot(ctx);
    const block = this.#globalBlock(ctx, timing);
    if (block !== null) {
      return {
        status: "blocked",
        result: resultBase(now, snapshot, this.#experienceMode, {
          outcome: "blocked", reason: block, experienceMode: this.#experienceMode,
          appliedExperiences: ctx.appliedExperiences,
        }),
      };
    }

    const rows = tx.db.prepare("SELECT * FROM opening_candidate ORDER BY seq").all() as Row[];
    const excluded: OpeningEligibilityExclusion[] = [];
    const byContent = new Map<string, Evaluated>();
    for (const row of rows) {
      const candidate = this.#candidateFromRow(row);
      const evaluated = this.#evaluateCandidate(ctx, candidate);
      if (!evaluated.ok) {
        excluded.push({
          candidateId: candidate.candidateId, version: candidate.version,
          contentKey: candidate.contentKey, origin: candidate.origin, reason: evaluated.reason,
        });
        continue;
      }
      const entry: Evaluated = {
        row, seq: num(row.seq), candidate,
        score: evaluated.score, feedbackAdjustment: evaluated.feedbackAdjustment,
        experienceAdjustment: evaluated.experienceAdjustment,
        ranked: this.#rankedCandidate(candidate, evaluated.score, evaluated.feedbackAdjustment, evaluated.experienceAdjustment),
      };
      const existing = byContent.get(candidate.contentKey);
      if (!existing || entry.seq > existing.seq) byContent.set(candidate.contentKey, entry);
    }

    const evaluatedList = [...byContent.values()];
    evaluatedList.sort((left, right) => {
      if (left.score !== right.score) return right.score - left.score;
      if (left.candidate.validUntil !== right.candidate.validUntil) {
        return left.candidate.validUntil - right.candidate.validUntil;
      }
      if (left.candidate.contentEventId !== right.candidate.contentEventId) {
        return left.candidate.contentEventId < right.candidate.contentEventId ? -1 : 1;
      }
      if (left.candidate.candidateId !== right.candidate.candidateId) {
        return left.candidate.candidateId < right.candidate.candidateId ? -1 : 1;
      }
      if (left.candidate.version !== right.candidate.version) {
        return left.candidate.version < right.candidate.version ? -1 : 1;
      }
      return 0;
    });
    const capped = evaluatedList.slice(0, this.#rules.maxCandidatesInView);
    const ranked = capped.map((entry) => entry.ranked);

    if (ranked.length === 0) {
      return {
        status: "silent",
        result: resultBase(now, snapshot, this.#experienceMode, {
          outcome: "silent", reason: "no_eligible_candidates", excluded,
          experienceMode: this.#experienceMode,
          appliedExperiences: ctx.appliedExperiences,
        }),
      };
    }
    if (!modelAvailable) {
      return {
        status: "blocked",
        result: resultBase(now, snapshot, this.#experienceMode, {
          outcome: "blocked", reason: "model_unavailable", ranking: ranked, excluded,
          experienceMode: this.#experienceMode,
          appliedExperiences: ctx.appliedExperiences,
        }),
      };
    }
    const remainingModel = ctx.usage.byMeter.opening_model.remaining ?? 0;
    if (remainingModel < 1 + this.#rules.verifyModelUnits) {
      return {
        status: "blocked",
        result: resultBase(now, snapshot, this.#experienceMode, {
          outcome: "blocked", reason: "insufficient_opening_model", ranking: ranked, excluded,
          experienceMode: this.#experienceMode,
          appliedExperiences: ctx.appliedExperiences,
        }),
      };
    }

    const stepKey: OpeningBudgetRef = {
      jobId: "opening-compare:" + digest(this.#store.scopeRef, this.#store.bindingEpoch, String(now)),
      stepId: "compare",
      meter: "opening_model",
    };
    const poolDigest = digest(
      "opening.pool", this.#store.scopeRef, this.#store.bindingEpoch, String(now),
      ...ranked.map((item) => [item.candidateId, item.version, item.contentKey, String(item.score)].join("|")),
    );
    return {
      status: "ready",
      base: { ctx, timing: snapshot, excluded, ranked, evaluated: capped, stepKey, poolDigest },
    };
  }

  // ------------------------------ comparison ---------------------------------

  async compare(input: OpeningCompareInput = {}): Promise<OpeningCompareResult> {
    const host = this.#host;
    const signal = input.signal;
    if (signal?.aborted) {
      return resultBase(this.#now(), null, this.#experienceMode, { outcome: "blocked", reason: "cancelled" });
    }
    let timing = input.timing;
    if (!timing && host) {
      try {
        timing = await host.timing(signal);
      } catch {
        timing = undefined;
      }
    }
    if (signal?.aborted) {
      return resultBase(this.#now(), null, this.#experienceMode, { outcome: "blocked", reason: "cancelled" });
    }
    if (!timing) {
      return resultBase(input.now ?? this.#now(), null, this.#experienceMode, {
        outcome: "blocked", reason: "attention_unknown",
      });
    }
    let route = input.route;
    if (!route && host?.route) {
      try {
        route = await host.route(signal);
      } catch {
        route = undefined;
      }
    }
    const now = input.now ?? timing.now ?? this.#now();
    if (!time(now)) {
      return resultBase(this.#now(), null, this.#experienceMode, { outcome: "blocked", reason: "invalid_now" });
    }
    const model = input.model ?? host?.model;

    let preflight: Preflight;
    try {
      preflight = this.#store.transaction((tx) => this.#preflight(tx, now, timing!, route, !!model));
    } catch (error) {
      return resultBase(now, null, this.#experienceMode, {
        outcome: "blocked", reason: "store_or_budget_unavailable",
      });
    }
    if (preflight.status !== "ready") return preflight.result;
    const base = preflight.base;

    let reserved = false;
    try {
      reserved = this.#store.transaction((tx) => {
        this.#ensure(tx);
        const step: StepKey = { ...base.stepKey };
        const reserveResult = reserve(tx, {
          jobId: step.jobId, stepId: step.stepId, meter: step.meter, kind: "opening_compare",
        });
        if (reserveResult.outcome !== "applied") return false;
        const started = start(tx, step);
        if (started.outcome !== "applied") {
          release(tx, { ...step, reason: "compare_start_failed" });
          return false;
        }
        return true;
      });
    } catch {
      reserved = false;
    }
    if (!reserved) {
      return resultBase(now, base.timing, this.#experienceMode, {
        outcome: "blocked", reason: "opening_model_reserve_failed",
        ranking: base.ranked, excluded: base.excluded,
        experienceMode: this.#experienceMode, appliedExperiences: base.ctx.appliedExperiences,
        budgetRef: base.stepKey,
      });
    }

    const view: OpeningComparisonView = {
      now, timeZone: this.#rules.timeZone, attention: "idle",
      candidates: base.ranked, timing: base.timing,
      experienceMode: this.#experienceMode, appliedExperiences: base.ctx.appliedExperiences,
    };
    let reply: OpeningModelReply | undefined;
    let modelFailed = false;
    try {
      reply = await model!(view, signal);
    } catch {
      modelFailed = true;
    }
    const aborted = !!signal?.aborted;

    let finalize: OpeningCompareResult;
    try {
      finalize = this.#store.transaction((tx) => {
        this.#ensure(tx);
        settle(tx, {
          jobId: base.stepKey.jobId, stepId: base.stepKey.stepId, meter: base.stepKey.meter,
          outcome: aborted ? "stale" : modelFailed ? "failed" : "accepted",
        });
        if (aborted) {
          return resultBase(now, base.timing, this.#experienceMode, {
            outcome: "blocked", reason: "cancelled", ranking: base.ranked, excluded: base.excluded,
            experienceMode: this.#experienceMode, appliedExperiences: base.ctx.appliedExperiences,
            budgetRef: base.stepKey, openingModelUsed: 1, modelCalls: 1,
          });
        }
        if (modelFailed || reply === undefined) {
          return this.#recordDecision(tx, {
            now, timing: base.timing, ctx: base.ctx, ranking: base.ranked, excluded: base.excluded,
            stepKey: base.stepKey, poolDigest: base.poolDigest,
            outcome: "blocked", reason: "model_failed", modelCalls: 1, openingModelUsed: 1,
          });
        }
        const normalized = normalizeModelReply(reply);
        if (normalized.action === "invalid") {
          return this.#recordDecision(tx, {
            now, timing: base.timing, ctx: base.ctx, ranking: base.ranked, excluded: base.excluded,
            stepKey: base.stepKey, poolDigest: base.poolDigest,
            outcome: "silent", reason: "invalid_model_decision:" + normalized.reason,
            modelCalls: 1, openingModelUsed: 1,
          });
        }
        if (normalized.action === "skip") {
          return this.#recordDecision(tx, {
            now, timing: base.timing, ctx: base.ctx, ranking: base.ranked, excluded: base.excluded,
            stepKey: base.stepKey, poolDigest: base.poolDigest,
            outcome: "skip", reason: null, modelCalls: 1, openingModelUsed: 1,
          });
        }
        const supplied = new Set(base.ranked.map((item) => item.candidateId));
        if (!supplied.has(normalized.candidateId)) {
          return this.#recordDecision(tx, {
            now, timing: base.timing, ctx: base.ctx, ranking: base.ranked, excluded: base.excluded,
            stepKey: base.stepKey, poolDigest: base.poolDigest,
            outcome: "silent", reason: "invalid_model_decision:unknown_candidate",
            modelCalls: 1, openingModelUsed: 1,
          });
        }
        const freshCtx = this.#buildContext(tx, now, { attention: "idle" }, base.ctx.route ?? undefined);
        // Preserve the host's considered timing snapshot; only re-validate state.
        const chosen = base.ranked.find((item) => item.candidateId === normalized.candidateId)!;
        const row = tx.db.prepare(
          "SELECT * FROM opening_candidate WHERE candidate_id = ? AND version = ?",
        ).get(chosen.candidateId, chosen.version) as Row | undefined;
        const freshCandidate = row ? this.#candidateFromRow(row) : null;
        const evaluated = freshCandidate ? this.#evaluateCandidate(freshCtx, freshCandidate) : null;

        if (normalized.action === "defer") {
          if (!freshCandidate || !evaluated || !evaluated.ok) {
            return this.#recordDecision(tx, {
              now, timing: base.timing, ctx: base.ctx, ranking: base.ranked, excluded: base.excluded,
              stepKey: base.stepKey, poolDigest: base.poolDigest,
              outcome: "skip", reason: "defer_dropped:" + (evaluated && !evaluated.ok ? evaluated.reason : "candidate_missing"),
              modelCalls: 1, openingModelUsed: 1,
            });
          }
          if (normalized.until <= now || normalized.until >= freshCandidate.validUntil) {
            return this.#recordDecision(tx, {
              now, timing: base.timing, ctx: base.ctx, ranking: base.ranked, excluded: base.excluded,
              stepKey: base.stepKey, poolDigest: base.poolDigest,
              outcome: "skip", reason: "defer_dropped:until_out_of_range",
              modelCalls: 1, openingModelUsed: 1,
            });
          }
          const opportunity = this.#nextFeasibleOpportunity(
            freshCtx, normalized.until, freshCandidate.validUntil, freshCandidate.classId, freshCandidate.social,
          );
          if (opportunity === null || opportunity >= freshCandidate.validUntil) {
            return this.#recordDecision(tx, {
              now, timing: base.timing, ctx: base.ctx, ranking: base.ranked, excluded: base.excluded,
              stepKey: base.stepKey, poolDigest: base.poolDigest,
              outcome: "skip", reason: "defer_dropped:no_feasible_opportunity",
              modelCalls: 1, openingModelUsed: 1,
            });
          }
          tx.db.prepare(`INSERT INTO opening_cooldown (kind, key, until, reason, source_json, revision, updated_at)
            VALUES ('defer', ?, ?, 'deferred', ?, 1, ?)
            ON CONFLICT(kind, key) DO UPDATE SET until = excluded.until, reason = 'deferred',
              source_json = excluded.source_json, revision = opening_cooldown.revision + 1, updated_at = excluded.updated_at`)
            .run(freshCandidate.contentKey, normalized.until, json({ at: now, candidateId: freshCandidate.candidateId }), now);
          const defer: OpeningDeferResult = { candidateId: freshCandidate.candidateId, until: normalized.until };
          return this.#recordDecision(tx, {
            now, timing: base.timing, ctx: base.ctx, ranking: base.ranked, excluded: base.excluded,
            stepKey: base.stepKey, poolDigest: base.poolDigest,
            outcome: "defer", reason: null, defer,
            candidate: freshCandidate, until: normalized.until,
            modelCalls: 1, openingModelUsed: 1,
          });
        }

        // say
        if (!freshCandidate || !evaluated || !evaluated.ok) {
          return this.#recordDecision(tx, {
            now, timing: base.timing, ctx: base.ctx, ranking: base.ranked, excluded: base.excluded,
            stepKey: base.stepKey, poolDigest: base.poolDigest,
            outcome: "skip", reason: "candidate_ineligible:" + (evaluated && !evaluated.ok ? evaluated.reason : "candidate_missing"),
            modelCalls: 1, openingModelUsed: 1,
          });
        }
        const usageAfter = budgetUsage(tx);
        const verifyModel = usageAfter.byMeter.opening_model.remaining ?? 0;
        const remainingReads = usageAfter.byMeter.external_read.remaining ?? 0;
        const uniqueReads = new Set(freshCandidate.requiredReads.map((read) => read.sourceId + "\n" + read.version)).size;
        const remainingAttempts = Math.max(0, freshCtx.dailyLimit - freshCtx.usedToday);
        let verificationReason: string | null = null;
        if (verifyModel < this.#rules.verifyModelUnits) verificationReason = "limit_opening_model";
        else if (remainingReads < uniqueReads) verificationReason = "limit_external_read";
        else if (remainingAttempts <= 0) verificationReason = "limit_opening_attempt";
        if (verificationReason !== null) {
          return this.#recordDecision(tx, {
            now, timing: base.timing, ctx: base.ctx, ranking: base.ranked, excluded: base.excluded,
            stepKey: base.stepKey, poolDigest: base.poolDigest,
            outcome: "blocked", reason: "verification_unavailable:" + verificationReason,
            candidate: freshCandidate, modelCalls: 1, openingModelUsed: 1,
          });
        }
        const expiresAt = Math.min(freshCandidate.validUntil, now + this.#rules.proposalTtlMs);
        if (expiresAt <= now) {
          return this.#recordDecision(tx, {
            now, timing: base.timing, ctx: base.ctx, ranking: base.ranked, excluded: base.excluded,
            stepKey: base.stepKey, poolDigest: base.poolDigest,
            outcome: "skip", reason: "candidate_expired",
            candidate: freshCandidate, modelCalls: 1, openingModelUsed: 1,
          });
        }
        const decisionId = digest("opening.decision", this.#store.scopeRef, this.#store.bindingEpoch, String(now));
        const proposalId = digest("opening.proposal", decisionId, freshCandidate.candidateId, freshCandidate.version);
        const verification: OpeningVerificationPlan = {
          openingModelUnits: this.#rules.verifyModelUnits,
          externalReadUnits: uniqueReads,
          openingAttemptUnits: 1,
          requiredReads: freshCandidate.requiredReads,
        };
        const proposalSnapshot: OpeningProposalSnapshot = {
          candidate: freshCandidate,
          timing: base.timing,
          route: freshCtx.route,
          experienceMode: this.#experienceMode,
          appliedExperiences: freshCtx.appliedExperiences,
          comparison: base.stepKey,
          verification,
        };
        tx.db.prepare(`INSERT INTO opening_proposal
          (proposal_id, decision_id, candidate_id, content_event_id, version, content_key, origin, class_id,
           text, created_at, expires_at, state, revision, snapshot_json, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?, 'proposed', 1, ?, ?)`).run(
          proposalId, decisionId, freshCandidate.candidateId, freshCandidate.contentEventId,
          freshCandidate.version, freshCandidate.contentKey, freshCandidate.origin, freshCandidate.classId,
          normalized.text, now, expiresAt, json(proposalSnapshot), now,
        );
        return this.#recordDecision(tx, {
          now, timing: base.timing, ctx: base.ctx, ranking: base.ranked, excluded: base.excluded,
          stepKey: base.stepKey, poolDigest: base.poolDigest,
          outcome: "say", reason: null, candidate: freshCandidate, text: normalized.text,
          proposalId, proposal: {
            proposalId, decisionId, candidateId: freshCandidate.candidateId,
            contentEventId: freshCandidate.contentEventId, version: freshCandidate.version,
            contentKey: freshCandidate.contentKey, origin: freshCandidate.origin,
            classId: freshCandidate.classId, purpose: freshCandidate.purpose, target: freshCandidate.target,
            text: normalized.text, createdAt: now, expiresAt, state: "proposed", revision: 1,
            snapshot: proposalSnapshot, bindingEpoch: freshCandidate.bindingEpoch,
            sessionEpoch: freshCandidate.sessionEpoch,
          },
          modelCalls: 1, openingModelUsed: 1,
        });
      });
    } catch {
      return resultBase(now, base.timing, this.#experienceMode, {
        outcome: "blocked", reason: "finalize_failed", ranking: base.ranked, excluded: base.excluded,
        experienceMode: this.#experienceMode, appliedExperiences: base.ctx.appliedExperiences,
        budgetRef: base.stepKey, openingModelUsed: 1, modelCalls: 1,
      });
    }
    return finalize;
  }

  #recordDecision(tx: LayerTx, input: {
    now: number;
    timing: OpeningTimingSnapshot;
    ctx: Ctx;
    ranking: readonly OpeningRankedCandidate[];
    excluded: readonly OpeningEligibilityExclusion[];
    stepKey: OpeningBudgetRef;
    poolDigest: string;
    outcome: OpeningCompareResult["outcome"];
    reason: string | null;
    candidate?: OpeningCandidateRecord;
    until?: number;
    text?: string;
    proposalId?: string;
    proposal?: OpeningProposal;
    defer?: OpeningDeferResult;
    modelCalls: number;
    openingModelUsed: number;
  }): OpeningCompareResult {
    const decisionId = digest("opening.decision", this.#store.scopeRef, this.#store.bindingEpoch, String(input.now));
    const result = resultBase(input.now, input.timing, this.#experienceMode, {
      outcome: input.outcome, reason: input.reason, decisionId,
      proposal: input.proposal ?? null, defer: input.defer ?? null,
      ranking: input.ranking, excluded: input.excluded,
      modelCalls: input.modelCalls, openingModelUsed: input.openingModelUsed,
      experienceMode: this.#experienceMode, appliedExperiences: input.ctx.appliedExperiences,
      budgetRef: input.stepKey,
    });
    const stored: OpeningCompareResult = { ...result, proposal: null };
    tx.db.prepare(`INSERT INTO opening_decision
      (decision_id, at, outcome, reason, candidate_id, content_event_id, version, content_key, class_id,
       origin, until, text, proposal_id, pool_digest, ranking_json, result_json, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      decisionId, input.now, input.outcome, input.reason,
      input.candidate?.candidateId ?? null, input.candidate?.contentEventId ?? null,
      input.candidate?.version ?? null, input.candidate?.contentKey ?? null, input.candidate?.classId ?? null,
      input.candidate?.origin ?? null, input.until ?? null, input.text ?? null,
      input.proposalId ?? null, input.poolDigest, json(input.ranking), json(stored), input.now,
    );
    this.#bump(tx, input.now);
    return result;
  }

  // ------------------------------ proposals ----------------------------------

  #proposalRow(proposalId: string): Row | undefined {
    return this.#store.db.prepare("SELECT * FROM opening_proposal WHERE proposal_id = ?").get(proposalId) as Row | undefined;
  }

  proposal(proposalId: string, at = this.#now()): OpeningProposal | null {
    if (!this.#hasSchema()) return null;
    return this.#store.transaction((tx) => {
      const row = tx.db.prepare("SELECT * FROM opening_proposal WHERE proposal_id = ?").get(proposalId) as Row | undefined;
      if (!row) return null;
      if (str(row.state) !== "proposed" || at >= num(row.expires_at)) return null;
      return this.#proposalFromRow(row);
    });
  }

  proposals(): OpeningProposal[] {
    if (!this.#hasSchema()) return [];
    return this.#store.transaction((tx) =>
      (tx.db.prepare("SELECT * FROM opening_proposal ORDER BY created_at, proposal_id").all() as Row[])
        .map((row) => this.#proposalFromRow(row)));
  }

  withdrawProposal(proposalId: string, reason = "withdrawn"): { outcome: Outcome; reason: string | null; proposal: OpeningProposal | null } {
    const at = this.#now();
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      const row = tx.db.prepare("SELECT * FROM opening_proposal WHERE proposal_id = ?").get(proposalId) as Row | undefined;
      if (!row) return { outcome: "invalid" as Outcome, reason: "proposal_not_found", proposal: null };
      if (str(row.state) === "withdrawn") return { outcome: "duplicate" as Outcome, reason: null, proposal: this.#proposalFromRow(row) };
      tx.db.prepare("UPDATE opening_proposal SET state = 'withdrawn', revision = revision + 1, updated_at = ? WHERE proposal_id = ?")
        .run(at, proposalId);
      this.#bump(tx, at);
      const next = tx.db.prepare("SELECT * FROM opening_proposal WHERE proposal_id = ?").get(proposalId) as Row;
      return { outcome: "applied" as Outcome, reason, proposal: this.#proposalFromRow(next) };
    });
  }

  sweepExpired(now = this.#now()): { proposalsExpired: number; defersRemoved: number } {
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      const info = tx.db.prepare(
        "UPDATE opening_proposal SET state = 'expired', revision = revision + 1, updated_at = ? WHERE state = 'proposed' AND expires_at <= ?",
      ).run(now, now);
      let defersRemoved = 0;
      const defers = tx.db.prepare("SELECT key, until FROM opening_cooldown WHERE kind = 'defer'").all() as Row[];
      for (const row of defers) {
        const key = str(row.key);
        const until = num(row.until);
        const candidates = tx.db.prepare(
          "SELECT max(valid_until) AS max_valid FROM opening_candidate WHERE content_key = ? AND state = 'current'",
        ).get(key) as Row | undefined;
        const maxValid = candidates && candidates.max_valid !== null && candidates.max_valid !== undefined
          ? num(candidates.max_valid) : null;
        if (maxValid === null || maxValid <= now || maxValid <= until) {
          tx.db.prepare("DELETE FROM opening_cooldown WHERE kind = 'defer' AND key = ?").run(key);
          defersRemoved++;
        }
      }
      if (Number(info.changes) > 0 || defersRemoved > 0) this.#bump(tx, now);
      return { proposalsExpired: Number(info.changes), defersRemoved };
    });
  }

  /**
   * W11 pre-placeholder verification helper. With a host timing snapshot it
   * also re-checks quiet/busy/idle/cooldown/attempt timing, class/social
   * limits and the still-current W03 grants; without one it checks proposal
   * state, session binding, expiry and W04 quota only.
   */
  checkVerification(
    proposalId: string, at = this.#now(), timing?: OpeningTimingInput,
    options?: OpeningVerificationOptions,
  ): OpeningVerificationCheck {
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      ensureBudget(tx, { timeZone: this.#rules.timeZone });
      const row = tx.db.prepare("SELECT * FROM opening_proposal WHERE proposal_id = ?").get(proposalId) as Row | undefined;
      const usageView = budgetUsage(tx);
      const remaining = {
        openingModel: usageView.byMeter.opening_model.remaining,
        externalRead: usageView.byMeter.external_read.remaining,
        openingAttempt: usageView.byMeter.opening_attempt.remaining,
      };
      if (!row) {
        return { allowed: false, reason: "proposal_not_found", proposalId, required: null, remaining, expiresAt: null };
      }
      const proposal = this.#proposalFromRow(row);
      const required = proposal.snapshot.verification;
      // A post-spend recheck for the same attempt must not demand the model
      // and re-read units it already started/settled. The option only ever
      // reduces the demand by at most the plan's own requirement; without it
      // the general check is unchanged and strict.
      const consumedModel = Math.min(
        wholeUnits(options?.consumed?.openingModelUnits), required.openingModelUnits,
      );
      const consumedReads = Math.min(
        wholeUnits(options?.consumed?.externalReadUnits), required.externalReadUnits,
      );
      const neededModel = required.openingModelUnits - consumedModel;
      const neededReads = required.externalReadUnits - consumedReads;
      const denied = (reason: string): OpeningVerificationCheck => ({
        allowed: false, reason, proposalId, required, remaining, expiresAt: proposal.expiresAt,
      });
      if (proposal.state !== "proposed") return denied("proposal_" + proposal.state);
      if (at >= proposal.expiresAt) return denied("proposal_expired");
      const state = tx.state();
      if (proposal.snapshot.candidate.bindingEpoch !== state.bindingEpoch) return denied("wrong_binding");
      if (proposal.snapshot.candidate.sessionEpoch !== state.sessionEpoch) return denied("wrong_session");
      if (at >= proposal.snapshot.candidate.validUntil) return denied("expired");
      for (const grant of proposal.snapshot.candidate.requiredGrants) {
        const decision = this.#controls.evaluate({
          target: grant.target, purpose: grant.purpose, contentKey: proposal.contentKey, now: at,
        });
        if (!decision.allowed) return denied(decision.reason ?? "grant_denied");
      }
      if (timing !== undefined) {
        const ctx = {
          ...this.#buildContext(tx, at, timing, proposal.snapshot.route ?? undefined),
          modelAvailable: true,
        };
        const block = this.#globalBlock(ctx, timing);
        if (block !== null) return denied(block);
        const classUntil = ctx.classCooldowns.get(proposal.classId);
        if (classUntil !== undefined && at < classUntil) return denied("cooldown_class");
        if (proposal.origin === "social") {
          if (!this.#rules.socialEnabled) return denied("social_disabled");
          if (ctx.socialAttemptsToday >= this.#rules.socialDailyLimit) return denied("social_daily_limit");
          if (ctx.lastSocialAttemptAt !== null && at < ctx.lastSocialAttemptAt + this.#rules.socialCooldownMs) {
            return denied("social_cooldown");
          }
        }
      }
      if ((remaining.openingModel ?? 0) < neededModel) return denied("limit_opening_model");
      if ((remaining.externalRead ?? 0) < neededReads) return denied("limit_external_read");
      const usedToday = Math.max(
        usageView.byMeter.opening_attempt.used,
        Number((tx.db.prepare("SELECT count(*) AS n FROM opening_attempt_link WHERE day_id = ?")
          .get(usageView.activeDayId ?? usageView.dayId ?? localDateInZone(this.#rules.timeZone, at)) as Row).n),
      );
      const dailyLimit = Math.min(this.#rules.dailyAttempts, usageView.byMeter.opening_attempt.limit ?? this.#rules.dailyAttempts);
      if ((remaining.openingAttempt ?? 0) < required.openingAttemptUnits || usedToday >= dailyLimit) {
        return denied("limit_opening_attempt");
      }
      return { allowed: true, reason: null, proposalId, required, remaining, expiresAt: proposal.expiresAt };
    });
  }

  /**
   * W11 final pre-call timing gate. Re-evaluates the host-observed timing
   * conditions (attention, owner activity/idle, quiet hours, avoid windows,
   * busy pattern, global/class cooldowns, pending/unverified input, session
   * epoch) against a fresh snapshot immediately before the irreversible host
   * call. The proposal is normally already `consumed` and the opening_attempt
   * already claimed, so this method deliberately does not re-check proposal
   * state, grants, budget or the self-counting daily/interval/social
   * allowances. Missing timing fails closed (`attention_unknown`).
   */
  checkPreCallTiming(
    proposalId: string, at = this.#now(), timing?: OpeningTimingInput,
  ): OpeningVerificationCheck {
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      ensureBudget(tx, { timeZone: this.#rules.timeZone });
      const row = tx.db.prepare("SELECT * FROM opening_proposal WHERE proposal_id = ?").get(proposalId) as Row | undefined;
      const usageView = budgetUsage(tx);
      const remaining = {
        openingModel: usageView.byMeter.opening_model.remaining,
        externalRead: usageView.byMeter.external_read.remaining,
        openingAttempt: usageView.byMeter.opening_attempt.remaining,
      };
      if (!row) {
        return { allowed: false, reason: "proposal_not_found", proposalId, required: null, remaining, expiresAt: null };
      }
      const proposal = this.#proposalFromRow(row);
      const required = proposal.snapshot.verification;
      const denied = (reason: string): OpeningVerificationCheck => ({
        allowed: false, reason, proposalId, required, remaining, expiresAt: proposal.expiresAt,
      });
      if (timing === undefined) return denied("attention_unknown");
      const ctx = {
        ...this.#buildContext(tx, at, timing, proposal.snapshot.route ?? undefined),
        modelAvailable: true,
      };
      const block = this.#globalBlock(ctx, timing, true);
      if (block !== null) return denied(block);
      const classUntil = ctx.classCooldowns.get(proposal.classId);
      if (classUntil !== undefined && at < classUntil) return denied("cooldown_class");
      return { allowed: true, reason: null, proposalId, required, remaining, expiresAt: proposal.expiresAt };
    });
  }

  // ---------------- external sync (decisions 08 / 09, C10@2.0) ---------------

  /**
   * Pure evaluation of the external-sync state machine against a host-proven
   * policy snapshot. It reads current W10/W01 state only and never claims,
   * counts, calls a channel or changes any row.
   *
   * The recovery order is explicit in `checks`: withdrawal, pending/
   * unverified input, rebind, route/version, expiry, mute, then permission,
   * capability, eligibility, unique listener, inbound/outbound health,
   * availability and pet freshness.
   */
  evaluateExternalSync(input: OpeningExternalSyncInput): OpeningExternalSyncResult {
    const at = input.at ?? this.#now();
    const snapshot = input.snapshot ?? null;
    const recovery = input.mode === "recovery";
    const base = (decision: OpeningExternalDecision, reason: string | null, checks: Record<string, string>): OpeningExternalSyncResult => ({
      decision, reason, proposalId: input.proposalId, attemptId: input.attemptId ?? null,
      evaluatedAt: at, observedAt: snapshot && typeof snapshot.observedAt === "number" ? snapshot.observedAt : null,
      recovery, checks, snapshot,
    });
    try {
      if (!this.#hasSchema()) return base("blocked", "store_unavailable", { store: "missing" });
      const row = this.#proposalRow(input.proposalId);
      if (!row) return base("blocked", "proposal_missing", { proposal: "missing" });
      const proposal = this.#proposalFromRow(row);
      let attempt: { routeRevision: string | null; channelBindingRef: string | null } | null = null;
      if (input.attemptId !== undefined) {
        const link = this.#store.db.prepare("SELECT * FROM opening_attempt_link WHERE attempt_id = ?")
          .get(input.attemptId) as Row | undefined;
        if (!link) return base("blocked", "attempt_missing", { attempt: "missing" });
        attempt = {
          routeRevision: nstr(link.route_revision),
          channelBindingRef: nstr(link.channel_binding_ref),
        };
      }
      const invitationRow = input.attemptId !== undefined
        ? this.#store.db.prepare("SELECT * FROM opening_invitation WHERE attempt_id = ?").get(input.attemptId) as Row | undefined
        : undefined;
      const invitation = invitationRow ? this.#invitationFromRow(invitationRow) : null;
      const pendingInputs = this.#store.pendingInputCount();
      const unverifiedInputs = this.#store.inboundEvents().filter((event) => event.status === "unverified").length;
      if (!snapshot) return base("deferred_pending_recheck", "policy_unknown", { policy: "missing" });
      const evaluated = evaluateOpeningExternalSync({
        proposal, attempt, invitation, state: this.#store.state(), pendingInputs, unverifiedInputs,
        snapshot, at, maxAgeMs: this.#externalPolicyMaxAgeMs, petMaxAgeMs: this.#petFreshnessMs,
      });
      return base(evaluated.decision, evaluated.reason, { ...evaluated.checks });
    } catch {
      return base("blocked", "store_unavailable", { store: "unavailable" });
    }
  }

  /**
   * Evaluate and persist the latest external-sync decision on the proposal
   * (and, when claimed, the attempt link) so host callers and W12 can observe
   * the final state. It never creates an attempt, placeholder or count.
   */
  recordExternalSync(input: OpeningExternalSyncInput): OpeningExternalSyncResult {
    const at = input.at ?? this.#now();
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      const result = this.evaluateExternalSync({ ...input, at });
      if (["proposal_missing", "attempt_missing", "store_unavailable"].includes(result.reason ?? "")) return result;
      const snapshotJson = result.snapshot ? json(result.snapshot) : null;
      const checksJson = json(result.checks);
      const mode = input.mode ?? "initial";
      tx.db.prepare(`UPDATE opening_proposal SET external_decision = ?, external_reason = ?,
        external_evaluated_at = ?, external_mode = ?, external_snapshot_json = ?, external_checks_json = ?,
        updated_at = ? WHERE proposal_id = ?`).run(
        result.decision, result.reason, result.evaluatedAt, mode, snapshotJson, checksJson, at, input.proposalId,
      );
      if (input.attemptId !== undefined) {
        tx.db.prepare(`UPDATE opening_attempt_link SET external_decision = ?, external_reason = ?,
          external_evaluated_at = ?, external_mode = ?, external_snapshot_json = ?, external_checks_json = ?,
          updated_at = ? WHERE attempt_id = ?`).run(
          result.decision, result.reason, result.evaluatedAt, mode, snapshotJson, checksJson, at, input.attemptId,
        );
      }
      return result;
    });
  }

  /**
   * Pull a fresh snapshot from the explicitly injected policy port, evaluate
   * and persist it. Without a port (the production default) the result is a
   * conservative deferral: nothing is queued, published or switched on.
   */
  async refreshExternalSync(input: OpeningExternalRefreshInput): Promise<OpeningExternalSyncResult> {
    const at = input.at ?? this.#now();
    const blocked = (decision: OpeningExternalDecision, reason: string): OpeningExternalSyncResult => ({
      decision, reason, proposalId: input.proposalId, attemptId: input.attemptId ?? null,
      evaluatedAt: at, observedAt: null, recovery: input.mode === "recovery", checks: { policy: "unavailable" },
      snapshot: null,
    });
    if (!this.#externalPolicy) return blocked("deferred_pending_recheck", "policy_port_unavailable");
    let snapshot: OpeningExternalPolicySnapshot | null = null;
    try {
      snapshot = await this.#externalPolicy({
        proposalId: input.proposalId, attemptId: input.attemptId ?? null,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch {
      snapshot = null;
    }
    if (!snapshot) return blocked("deferred_pending_recheck", "policy_unknown");
    return this.recordExternalSync({
      proposalId: input.proposalId, ...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
      snapshot, at, mode: input.mode ?? "initial",
    });
  }

  #externalStateFromRow(
    row: Row | undefined, proposalId: string | null, attemptId: string | null,
  ): OpeningExternalSyncState | null {
    if (!row || str(row.external_decision) === "") return null;
    const decision = str(row.external_decision) as OpeningExternalDecision;
    if (!["not_requested", "sync", "main_only_fallback", "deferred_pending_recheck", "blocked"].includes(decision)) return null;
    const snapshot = parseJson<OpeningExternalPolicySnapshot | null>(row.external_snapshot_json, null);
    const checks = parseJson<Record<string, string>>(row.external_checks_json, {});
    return {
      proposalId: proposalId ?? str(row.proposal_id), attemptId,
      decision, reason: nstr(row.external_reason), evaluatedAt: num(row.external_evaluated_at),
      observedAt: snapshot && typeof snapshot.observedAt === "number" ? snapshot.observedAt : null,
      recovery: str(row.external_mode) === "recovery", checks, snapshot,
    };
  }

  /** Latest persisted external-sync state for one proposal or attempt. */
  externalSyncState(input: { readonly proposalId?: string; readonly attemptId?: string }): OpeningExternalSyncState | null {
    try {
      if (!this.#hasSchema()) return null;
      if (input.attemptId !== undefined) {
        const link = this.#store.db.prepare("SELECT * FROM opening_attempt_link WHERE attempt_id = ?")
          .get(input.attemptId) as Row | undefined;
        const state = this.#externalStateFromRow(link, link ? str(link.proposal_id) : null, input.attemptId);
        if (state) return state;
        if (link) {
          const proposal = this.#proposalRow(str(link.proposal_id));
          return this.#externalStateFromRow(proposal, str(link.proposal_id), null);
        }
        return null;
      }
      if (input.proposalId !== undefined) {
        return this.#externalStateFromRow(this.#proposalRow(input.proposalId), input.proposalId, null);
      }
      return null;
    } catch {
      return null;
    }
  }

  /** Recent persisted states, attempt rows first (most recently evaluated). */
  externalSyncStates(limit = 50): OpeningExternalSyncState[] {
    const max = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 500) : 50;
    try {
      if (!this.#hasSchema()) return [];
      const links = this.#store.db.prepare(`SELECT * FROM opening_attempt_link
        WHERE external_decision IS NOT NULL ORDER BY external_evaluated_at DESC, attempt_id LIMIT ?`)
        .all(max) as Row[];
      const out: OpeningExternalSyncState[] = [];
      for (const link of links) {
        const state = this.#externalStateFromRow(link, str(link.proposal_id), str(link.attempt_id));
        if (state) out.push(state);
      }
      if (out.length < max) {
        const proposals = this.#store.db.prepare(`SELECT * FROM opening_proposal
          WHERE external_decision IS NOT NULL ORDER BY external_evaluated_at DESC, proposal_id LIMIT ?`)
          .all(max) as Row[];
        for (const row of proposals) {
          const state = this.#externalStateFromRow(row, str(row.proposal_id), null);
          if (state) out.push(state);
        }
      }
      return out.slice(0, max);
    } catch {
      return [];
    }
  }

  // ------------------------------ attempts / invitations ---------------------

  recordAttempt(input: OpeningAttemptInput): OpeningAttemptOutcome {
    const at = input.at ?? this.#now();
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      this.#ensureMeta(tx, at);
      const existing = tx.db.prepare("SELECT * FROM opening_attempt_link WHERE attempt_id = ?").get(input.attemptId) as Row | undefined;
      if (existing) {
        if (str(existing.proposal_id) !== input.proposalId) {
          return { outcome: "invalid" as Outcome, reason: "attempt_conflict", attempt: null, invitationId: null };
        }
        const invitation = tx.db.prepare("SELECT invitation_id FROM opening_invitation WHERE attempt_id = ?").get(input.attemptId) as Row | undefined;
        return {
          outcome: "duplicate" as Outcome, reason: null, attempt: this.#attemptFromRow(existing),
          invitationId: invitation ? str(invitation.invitation_id) : null,
        };
      }
      if (!nonEmpty(input.attemptId, 512) || !nonEmpty(input.proposalId, 512)) {
        return { outcome: "invalid" as Outcome, reason: "invalid_attempt", attempt: null, invitationId: null };
      }
      const row = tx.db.prepare("SELECT * FROM opening_proposal WHERE proposal_id = ?").get(input.proposalId) as Row | undefined;
      if (!row) return { outcome: "invalid" as Outcome, reason: "proposal_not_found", attempt: null, invitationId: null };
      const proposal = this.#proposalFromRow(row);
      if (proposal.state !== "proposed") {
        return { outcome: "invalid" as Outcome, reason: "proposal_" + proposal.state, attempt: null, invitationId: null };
      }
      if (at >= proposal.expiresAt) {
        tx.db.prepare("UPDATE opening_proposal SET state = 'expired', revision = revision + 1, updated_at = ? WHERE proposal_id = ?")
          .run(at, input.proposalId);
        return { outcome: "invalid" as Outcome, reason: "proposal_expired", attempt: null, invitationId: null };
      }
      const state = input.state ?? "claimed";
      const dayId = localDateInZone(this.#rules.timeZone, at);
      tx.db.prepare(`INSERT INTO opening_attempt_link
        (attempt_id, proposal_id, candidate_id, content_event_id, version, content_key, class_id, origin, social,
         attempted_at, day_id, budget_ref, route_ref, route_revision, channel_binding_ref, state, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        input.attemptId, input.proposalId, proposal.candidateId, proposal.contentEventId, proposal.version,
        proposal.contentKey, proposal.classId, proposal.origin, proposal.snapshot.candidate.social ? 1 : 0,
        at, dayId, input.budgetRef ?? null, proposal.snapshot.route?.routeRef ?? null,
        input.routeRevision ?? null, input.channelBindingRef ?? null, state, at, at,
      );
      tx.db.prepare("UPDATE opening_proposal SET state = 'consumed', revision = revision + 1, updated_at = ? WHERE proposal_id = ?")
        .run(at, input.proposalId);
      tx.db.prepare("UPDATE opening_candidate SET state = 'processed', processed_at = ?, updated_at = ? WHERE content_event_id = ? AND version = ? AND state = 'current'")
        .run(at, at, proposal.contentEventId, proposal.version);
      let invitationId: string | null = null;
      if (state !== "cancelled_before_call") {
        invitationId = "inv:" + input.attemptId;
        const responseState = state === "unknown" ? "unknown" : "pending";
        tx.db.prepare(`INSERT INTO opening_invitation
          (invitation_id, attempt_id, proposal_id, class_id, origin, content_key, invited_at, visible, window_ended,
           missed_at, response_state, response_root_id, attributed, base_state, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,0,0,NULL,?,NULL,0,?,?,?) ON CONFLICT(attempt_id) DO NOTHING`).run(
          invitationId, input.attemptId, input.proposalId, proposal.classId, proposal.origin,
          proposal.contentKey, at, responseState, responseState, at, at,
        );
      }
      this.#bump(tx, at);
      const link = tx.db.prepare("SELECT * FROM opening_attempt_link WHERE attempt_id = ?").get(input.attemptId) as Row;
      return { outcome: "applied" as Outcome, reason: null, attempt: this.#attemptFromRow(link), invitationId };
    });
  }

  // ------------------------- invitation evidence -----------------------------

  /**
   * Record one explicit, host-supplied visibility / response evidence item.
   * This is the only path that can advance an invitation to `visible` or
   * `unanswered`; no text, absence, receipt or unverified report is guessed.
   */
  recordInvitationEvidence(input: OpeningVisibilityEvidenceInput): OpeningInvitationEvidenceOutcome {
    const at = input?.at ?? this.#now();
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      this.#ensureMeta(tx, at);
      return this.#recordEvidenceTx(tx, input, at);
    });
  }

  #recordEvidenceTx(
    tx: LayerTx, input: OpeningVisibilityEvidenceInput, at: number,
  ): OpeningInvitationEvidenceOutcome {
    const staticReject = (
      outcome: Outcome, reason: string,
    ): OpeningInvitationEvidenceOutcome => ({
      outcome, reason, invitation: null, evidence: null, stateChanged: false,
    });
    if (!input || typeof input !== "object") return staticReject("invalid", "invalid_evidence");
    if (!nonEmpty(input.evidenceId, 512)) return staticReject("invalid", "invalid_evidence_id");
    if (!nonEmpty(input.attemptId, 512)) return staticReject("invalid", "invalid_attempt_id");
    if (!nonEmpty(input.proposalId, 512)) return staticReject("invalid", "invalid_proposal_id");
    if (!(OPENING_VISIBILITY_EVIDENCE_SOURCES as readonly string[]).includes(input.source)) {
      return staticReject("invalid", "invalid_evidence_source");
    }
    if (!(OPENING_VISIBILITY_EVIDENCE_TRUSTS as readonly string[]).includes(input.trust)) {
      return staticReject("invalid", "invalid_evidence_trust");
    }
    if (!time(input.observedAt)) return staticReject("invalid", "invalid_observed_at");
    if (!nonEmpty(input.evidenceRef, 1024)) return staticReject("invalid", "invalid_evidence_ref");
    if (!time(at)) return staticReject("invalid", "invalid_at");
    if (input.invitationId !== undefined && !nonEmpty(input.invitationId, 512)) {
      return staticReject("invalid", "invalid_invitation_id");
    }
    if (input.rootId !== undefined && !nonEmpty(input.rootId, 512)) {
      return staticReject("invalid", "invalid_root_id");
    }
    if (input.detail !== undefined && (typeof input.detail !== "string" || input.detail.length > 512)) {
      return staticReject("invalid", "invalid_detail");
    }
    const wantsWindow = input.source === "host_confirmed_visible"
      || input.source === "host_confirmed_window_ended";
    const windowStart = input.windowStart ?? null;
    const windowEnd = input.windowEnd ?? null;
    if (windowStart !== null || windowEnd !== null) {
      if (windowStart === null || windowEnd === null) return staticReject("invalid", "incomplete_window");
      if (!time(windowStart) || !time(windowEnd)) return staticReject("invalid", "invalid_window");
      if (windowEnd <= windowStart) return staticReject("invalid", "invalid_window");
    } else if (wantsWindow) {
      return staticReject("invalid", "incomplete_window");
    }

    const row = tx.db.prepare("SELECT * FROM opening_invitation WHERE attempt_id = ?")
      .get(input.attemptId) as Row | undefined;
    if (!row) return staticReject("invalid", "invitation_not_found");
    let invitation = this.#invitationFromRow(row);
    const same = (value: unknown, expected: number | null): boolean =>
      value === null || value === undefined ? expected === null : expected !== null && num(value) === expected;
    const existing = tx.db.prepare("SELECT * FROM opening_invitation_evidence WHERE evidence_id = ?")
      .get(input.evidenceId) as Row | undefined;
    if (existing) {
      const identical = str(existing.attempt_id) === input.attemptId
        && str(existing.invitation_id) === invitation.invitationId
        && nstr(existing.proposal_id) === input.proposalId
        && str(existing.source) === input.source
        && str(existing.trust) === input.trust
        && num(existing.observed_at) === input.observedAt
        && same(existing.window_start, windowStart)
        && same(existing.window_end, windowEnd)
        && str(existing.evidence_ref) === input.evidenceRef
        && nstr(existing.root_id) === (input.rootId ?? null)
        && (num(existing.attributed) === 1) === (input.attributed === true)
        && nstr(existing.detail) === (input.detail ?? null);
      const evidence = this.#evidenceFromRow(existing);
      if (identical) {
        return { outcome: "duplicate", reason: "evidence_replay", invitation, evidence, stateChanged: false };
      }
      return { outcome: "invalid", reason: "evidence_conflict", invitation, evidence, stateChanged: false };
    }
    if (input.invitationId !== undefined && input.invitationId !== invitation.invitationId) {
      return { outcome: "denied", reason: "invitation_mismatch", invitation, evidence: null, stateChanged: false };
    }
    if (input.proposalId !== invitation.proposalId) {
      return { outcome: "denied", reason: "proposal_mismatch", invitation, evidence: null, stateChanged: false };
    }

    const persist = (
      disposition: OpeningInvitationEvidenceDisposition, reason: string | null, stateChanged: boolean,
    ): OpeningInvitationEvidenceRecord => {
      tx.db.prepare(`INSERT INTO opening_invitation_evidence
        (evidence_id, attempt_id, invitation_id, proposal_id, source, trust, observed_at, window_start, window_end,
         evidence_ref, root_id, attributed, disposition, reason, state_changed, detail, recorded_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        input.evidenceId, input.attemptId, invitation.invitationId, input.proposalId, input.source, input.trust,
        input.observedAt, windowStart, windowEnd, input.evidenceRef, input.rootId ?? null,
        input.attributed === true ? 1 : 0, disposition, reason, stateChanged ? 1 : 0,
        input.detail ?? null, at, at,
      );
      const saved = tx.db.prepare("SELECT * FROM opening_invitation_evidence WHERE evidence_id = ?")
        .get(input.evidenceId) as Row;
      return this.#evidenceFromRow(saved);
    };
    const finish = (
      outcome: Outcome, reason: string | null, disposition: OpeningInvitationEvidenceDisposition,
      stateChanged: boolean,
    ): OpeningInvitationEvidenceOutcome => ({
      outcome, reason, invitation, evidence: persist(disposition, reason, stateChanged), stateChanged,
    });

    if (input.observedAt < invitation.invitedAt) {
      return finish("denied", "evidence_before_invitation", "rejected", false);
    }
    if (input.observedAt > at) {
      return finish("invalid", "evidence_from_future", "rejected", false);
    }
    if (windowStart !== null) {
      if (windowStart < invitation.invitedAt) return finish("denied", "window_not_current", "rejected", false);
      if (invitation.windowStart !== null && invitation.windowEnd !== null
        && (invitation.windowStart !== windowStart || invitation.windowEnd !== windowEnd)) {
        return finish("denied", "window_mismatch", "rejected", false);
      }
    }
    if (windowStart !== null && input.observedAt < windowStart) {
      return finish("denied", "window_not_started", "rejected", false);
    }
    if (input.source === "host_confirmed_window_ended" && input.observedAt < windowEnd!) {
      return finish("denied", "window_not_ended", "rejected", false);
    }
    if (input.trust !== "reliable") {
      return finish(
        "denied", input.trust === "unverified" ? "evidence_unverified" : "evidence_trust_unknown",
        "ignored", false,
      );
    }

    const priorState = invitation.responseState;
    const responseSource = input.source === "attributed_reply" || input.source === "explicit_refusal";
    if (responseSource) {
      if (input.rootId === undefined || !nonEmpty(input.rootId, 512)) {
        return finish("invalid", "invalid_root_id", "rejected", false);
      }
      if (input.attributed !== true) return finish("denied", "unattributed_response", "rejected", false);
      if (!this.#rootCurrent(tx, input.rootId, at)) return finish("denied", "root_invalid", "rejected", false);
      const nextState: OpeningInvitationState = input.source === "attributed_reply" ? "replied" : "refused";
      if (priorState === nextState && invitation.responseRootId === input.rootId) {
        return finish("duplicate", "no_change", "duplicate", false);
      }
      if ((priorState === "replied" || priorState === "refused")
        && invitation.responseObservedAt !== null && input.observedAt < invitation.responseObservedAt) {
        return finish("stale", "evidence_stale", "rejected", false);
      }
      tx.db.prepare(`UPDATE opening_invitation SET response_state = ?, response_root_id = ?, attributed = 1,
        response_source = ?, response_evidence_ref = ?, response_observed_at = ?, updated_at = ?
        WHERE invitation_id = ?`).run(
        nextState, input.rootId, input.source, input.evidenceRef, input.observedAt, at, invitation.invitationId,
      );
      if (priorState === "unanswered") this.#recomputeCooldowns(tx, at);
      this.#bump(tx, at);
      const updated = tx.db.prepare("SELECT * FROM opening_invitation WHERE invitation_id = ?")
        .get(invitation.invitationId) as Row;
      invitation = this.#invitationFromRow(updated);
      return finish("applied", null, "applied", true);
    }

    // Visibility-class evidence.
    if (priorState === "replied" || priorState === "refused") {
      return finish("duplicate", "already_answered", "ignored", false);
    }
    if (invitation.ineligibleReason !== null) {
      return finish("denied", "invitation_" + invitation.ineligibleReason, "ignored", false);
    }
    const controlSkip = this.#invitationControlReason(tx, input.attemptId, invitation.contentKey, at);
    if (controlSkip !== null) {
      this.#markSkipped(tx, invitation.invitationId, at);
      if (priorState === "unanswered") this.#recomputeCooldowns(tx, at);
      this.#bump(tx, at);
      const updated = tx.db.prepare("SELECT * FROM opening_invitation WHERE invitation_id = ?")
        .get(invitation.invitationId) as Row;
      invitation = this.#invitationFromRow(updated);
      return finish("denied", "invitation_skipped_once", "ignored", priorState !== "skipped");
    }

    const kind = input.source;
    const timestamps: Record<string, number | null> = {
      host_confirmed_visible: invitation.visibleAt,
      host_confirmed_window_ended: invitation.windowEndedAt,
      busy: invitation.busyAt,
      unknown: invitation.unknownAt,
      invisible: invitation.invisibleAt,
    };
    const complementary = (a: string, b: string): boolean =>
      (a === "host_confirmed_visible" && b === "host_confirmed_window_ended")
      || (a === "host_confirmed_window_ended" && b === "host_confirmed_visible");
    for (const [other, atOther] of Object.entries(timestamps)) {
      if (other === kind || atOther === null) continue;
      if (atOther === input.observedAt && !complementary(kind, other)) {
        return finish("denied", "evidence_conflict", "rejected", false);
      }
    }
    const sameAt = timestamps[kind] ?? null;
    if (sameAt !== null && input.observedAt <= sameAt) {
      const equal = input.observedAt === sameAt;
      return finish(
        equal ? "duplicate" : "stale", equal ? "no_change" : "evidence_stale",
        equal ? "duplicate" : "ignored", false,
      );
    }

    const nextVisible = kind === "host_confirmed_visible" ? true : invitation.visible;
    const nextWindowEnded = kind === "host_confirmed_window_ended" ? true : invitation.windowEnded;
    const nextVisibleAt = kind === "host_confirmed_visible" ? input.observedAt : invitation.visibleAt;
    const nextWindowEndedAt = kind === "host_confirmed_window_ended" ? input.observedAt : invitation.windowEndedAt;
    const nextBusyAt = kind === "busy" ? input.observedAt : invitation.busyAt;
    const nextUnknownAt = kind === "unknown" ? input.observedAt : invitation.unknownAt;
    const nextInvisibleAt = kind === "invisible" ? input.observedAt : invitation.invisibleAt;
    const nextWindowStart = windowStart ?? invitation.windowStart;
    const nextWindowEnd = windowEnd ?? invitation.windowEnd;
    const nextState = deriveInvitationState({
      baseState: invitation.baseState,
      respondedState: null,
      ineligibleReason: invitation.ineligibleReason,
      visible: nextVisible,
      windowEnded: nextWindowEnded,
      visibleAt: nextVisibleAt,
      windowEndedAt: nextWindowEndedAt,
      busyAt: nextBusyAt,
      unknownAt: nextUnknownAt,
      invisibleAt: nextInvisibleAt,
      windowStart: nextWindowStart,
      windowEnd: nextWindowEnd,
    });
    const nextMissedAt = nextState === "unanswered" ? nextWindowEnd : invitation.missedAt;
    const latestAt = Math.max(
      nextVisibleAt ?? -Infinity, nextWindowEndedAt ?? -Infinity,
      nextBusyAt ?? -Infinity, nextUnknownAt ?? -Infinity, nextInvisibleAt ?? -Infinity,
    );
    const isLatest = input.observedAt >= latestAt;
    tx.db.prepare(`UPDATE opening_invitation SET visible = ?, window_ended = ?, visible_at = ?, window_ended_at = ?,
      busy_at = ?, unknown_at = ?, invisible_at = ?, window_start = ?, window_end = ?,
      last_evidence_kind = ?, last_evidence_id = ?, last_evidence_ref = ?,
      response_state = ?, missed_at = ?, updated_at = ? WHERE invitation_id = ?`).run(
      nextVisible ? 1 : 0, nextWindowEnded ? 1 : 0, nextVisibleAt, nextWindowEndedAt,
      nextBusyAt, nextUnknownAt, nextInvisibleAt, nextWindowStart, nextWindowEnd,
      isLatest ? kind : invitation.lastEvidenceKind,
      isLatest ? input.evidenceId : invitation.lastEvidenceId,
      isLatest ? input.evidenceRef : invitation.evidenceRef,
      nextState, nextMissedAt, at, invitation.invitationId,
    );
    const stateChanged = nextState !== priorState;
    if ((priorState === "unanswered" || nextState === "unanswered") && priorState !== nextState) {
      this.#recomputeCooldowns(tx, at);
    }
    this.#bump(tx, at);
    const updated = tx.db.prepare("SELECT * FROM opening_invitation WHERE invitation_id = ?")
      .get(invitation.invitationId) as Row;
    invitation = this.#invitationFromRow(updated);
    return finish("applied", null, "applied", stateChanged);
  }

  /**
   * Mark an already recorded evidence item unverified/unknown. Diagnostics
   * only: the invitation state never regresses, and no cooldown is recomputed.
   */
  markInvitationEvidenceUnverified(input: {
    readonly evidenceId: string;
    readonly trust?: "unverified" | "unknown";
    readonly at?: number;
  }): OpeningInvitationEvidenceOutcome {
    const at = input?.at ?? this.#now();
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      this.#ensureMeta(tx, at);
      const reject = (
        outcome: Outcome, reason: string, invitation: OpeningInvitationRecord | null = null,
      ): OpeningInvitationEvidenceOutcome => ({
        outcome, reason, invitation, evidence: null, stateChanged: false,
      });
      if (!input || typeof input !== "object" || !nonEmpty(input.evidenceId, 512)) {
        return reject("invalid", "invalid_evidence_id");
      }
      const trust = input.trust ?? "unverified";
      if (trust !== "unverified" && trust !== "unknown") return reject("invalid", "invalid_evidence_trust");
      const row = tx.db.prepare("SELECT * FROM opening_invitation_evidence WHERE evidence_id = ?")
        .get(input.evidenceId) as Row | undefined;
      if (!row) return reject("invalid", "evidence_not_found");
      const invitationRow = tx.db.prepare("SELECT * FROM opening_invitation WHERE invitation_id = ?")
        .get(str(row.invitation_id)) as Row | undefined;
      const invitation = invitationRow ? this.#invitationFromRow(invitationRow) : null;
      if (str(row.trust) === trust) {
        return {
          outcome: "duplicate", reason: "no_change", invitation,
          evidence: this.#evidenceFromRow(row), stateChanged: false,
        };
      }
      const reason = trust === "unverified" ? "marked_unverified" : "marked_unknown";
      tx.db.prepare(`UPDATE opening_invitation_evidence SET trust = ?, disposition = 'ignored', reason = ?,
        updated_at = ? WHERE evidence_id = ?`).run(trust, reason, at, input.evidenceId);
      const updated = tx.db.prepare("SELECT * FROM opening_invitation_evidence WHERE evidence_id = ?")
        .get(input.evidenceId) as Row;
      return { outcome: "applied", reason, invitation, evidence: this.#evidenceFromRow(updated), stateChanged: false };
    });
  }

  /**
   * Make an invitation permanently ineligible for unanswered counting.
   * A stale unanswered state is recomputed away; answered invitations keep
   * their response. Windows/evidence for an ineligible invitation never count.
   */
  withdrawInvitation(input: OpeningInvitationWithdrawalInput): OpeningInvitationWithdrawalOutcome {
    const at = input?.at ?? this.#now();
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      this.#ensureMeta(tx, at);
      const invalid = (reason: string): OpeningInvitationWithdrawalOutcome =>
        ({ outcome: "invalid", reason, invitation: null });
      if (!input || typeof input !== "object" || !nonEmpty(input.attemptId, 512)) {
        return invalid("invalid_attempt");
      }
      const reason = input.reason ?? "withdrawn";
      if (reason !== "withdrawn" && reason !== "expired" && reason !== "skip_once") {
        return invalid("invalid_withdrawal_reason");
      }
      if (input.invitationId !== undefined && !nonEmpty(input.invitationId, 512)) {
        return invalid("invalid_invitation_id");
      }
      if (!time(at)) return invalid("invalid_at");
      const row = tx.db.prepare("SELECT * FROM opening_invitation WHERE attempt_id = ?")
        .get(input.attemptId) as Row | undefined;
      if (!row) return { outcome: "invalid", reason: "invitation_not_found", invitation: null };
      let invitation = this.#invitationFromRow(row);
      if (input.invitationId !== undefined && input.invitationId !== invitation.invitationId) {
        return { outcome: "denied", reason: "invitation_mismatch", invitation };
      }
      if (invitation.responseState === "replied" || invitation.responseState === "refused") {
        return { outcome: "denied", reason: "already_answered", invitation };
      }
      if (invitation.ineligibleReason === reason) {
        return { outcome: "duplicate", reason: "no_change", invitation };
      }
      const priorState = invitation.responseState;
      const nextState: OpeningInvitationState = reason === "withdrawn" ? "withdrawn"
        : reason === "expired" ? "expired" : "skipped";
      tx.db.prepare(`UPDATE opening_invitation SET response_state = ?, ineligible_reason = ?,
        ineligible_at = ?, updated_at = ? WHERE invitation_id = ?`).run(
        nextState, reason, at, at, invitation.invitationId,
      );
      if (priorState === "unanswered") this.#recomputeCooldowns(tx, at);
      this.#bump(tx, at);
      const updated = tx.db.prepare("SELECT * FROM opening_invitation WHERE invitation_id = ?")
        .get(invitation.invitationId) as Row;
      invitation = this.#invitationFromRow(updated);
      return { outcome: "applied", reason: null, invitation };
    });
  }

  #markSkipped(tx: LayerTx, invitationId: string, at: number): void {
    tx.db.prepare(`UPDATE opening_invitation SET response_state = 'skipped', ineligible_reason = 'skip_once',
      ineligible_at = ?, updated_at = ? WHERE invitation_id = ?`).run(at, at, invitationId);
  }

  /**
   * Automatic W03 skip_once / content invalidation: the person ended this
   * content instance, so the invitation can no longer count as a miss.
   */
  #invitationControlReason(tx: LayerTx, attemptId: string, contentKey: string, at: number): string | null {
    const row = tx.db.prepare(`SELECT p.snapshot_json AS snapshot_json FROM opening_attempt_link l
      JOIN opening_proposal p ON p.proposal_id = l.proposal_id WHERE l.attempt_id = ?`)
      .get(attemptId) as Row | undefined;
    if (!row) return null;
    const snapshot = parseJson<OpeningProposalSnapshot | null>(row.snapshot_json, null);
    const target = snapshot?.candidate?.target;
    if (typeof target !== "string" || target.length === 0) return null;
    try {
      const decision = this.#controls.evaluate({ target, purpose: "opening", contentKey, now: at });
      if (!decision.allowed && (decision.reason === "skipped_once" || decision.reason === "content_invalidated")) {
        return decision.reason;
      }
    } catch {
      /* Controls unavailable: not ineligible, never guess a skip. */
    }
    return null;
  }

  #invitationIneligible(
    tx: LayerTx, row: Row, at: number,
  ): { readonly ineligible: boolean; readonly reason: string | null } {
    const state = str(row.response_state);
    if (state === "replied" || state === "refused") return { ineligible: false, reason: null };
    const explicit = nstr(row.ineligible_reason);
    if (explicit !== null) return { ineligible: true, reason: explicit };
    if (state === "withdrawn" || state === "expired" || state === "skipped") {
      return { ineligible: true, reason: state === "skipped" ? "skip_once" : state };
    }
    if (state !== "unanswered") return { ineligible: false, reason: null };
    if (this.#invitationControlReason(tx, str(row.attempt_id), str(row.content_key), at) !== null) {
      return { ineligible: true, reason: "skip_once" };
    }
    return { ineligible: false, reason: null };
  }

  /**
   * Legacy explicit host assertion adapter. It constructs reliable evidence
   * with a synthetic window `[invitedAt, at]` and uses the same state machine;
   * it never guesses visibility from text or absence.
   */
  observeInvitation(input: OpeningInvitationObservationInput): OpeningInvitationOutcome {
    const at = input?.at ?? this.#now();
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      this.#ensureMeta(tx, at);
      const row = tx.db.prepare("SELECT * FROM opening_invitation WHERE attempt_id = ?")
        .get(input?.attemptId) as Row | undefined;
      if (!row) return { outcome: "invalid", reason: "invitation_not_found", invitation: null };
      let invitation = this.#invitationFromRow(row);
      if (invitation.responseState === "replied" || invitation.responseState === "refused") {
        return { outcome: "duplicate", reason: "already_answered", invitation };
      }
      if (input?.observation !== "visible" && input?.observation !== "not_visible"
        && input?.observation !== "unknown" && input?.observation !== "busy") {
        return { outcome: "invalid", reason: "invalid_observation", invitation };
      }
      if (invitation.ineligibleReason !== null) {
        return { outcome: "denied", reason: "invitation_" + invitation.ineligibleReason, invitation };
      }
      if (!nonEmpty(invitation.proposalId ?? "", 512)) {
        return { outcome: "invalid", reason: "proposal_missing", invitation };
      }
      const proposalId = invitation.proposalId!;
      const baseId = `legacy:observe:${input.attemptId}:${at}`;
      if (input.observation === "visible") {
        if (input.windowEnded === true && invitation.visible && invitation.windowEnded) {
          return { outcome: "duplicate", reason: "no_change", invitation };
        }
        if (input.windowEnded !== true && invitation.visible) {
          return { outcome: "duplicate", reason: "no_change", invitation };
        }
        const windowStart = invitation.windowStart ?? invitation.invitedAt;
        const windowEnd = invitation.windowEnd ?? Math.max(at, windowStart + 1);
        const visible = this.#recordEvidenceTx(tx, {
          evidenceId: baseId + ":visible", attemptId: input.attemptId, proposalId,
          source: "host_confirmed_visible", trust: "reliable", observedAt: at,
          windowStart, windowEnd, evidenceRef: "host:visible:" + input.attemptId, at,
        }, at);
        if (visible.outcome === "applied" && input.windowEnded === true) {
          const ended = this.#recordEvidenceTx(tx, {
            evidenceId: baseId + ":window_ended", attemptId: input.attemptId, proposalId,
            source: "host_confirmed_window_ended", trust: "reliable", observedAt: at,
            windowStart, windowEnd, evidenceRef: "host:window-ended:" + input.attemptId, at,
          }, at);
          return { outcome: ended.outcome, reason: ended.reason, invitation: ended.invitation };
        }
        return { outcome: visible.outcome, reason: visible.reason, invitation: visible.invitation };
      }
      const source: OpeningVisibilityEvidenceSource = input.observation === "not_visible"
        ? "invisible" : input.observation;
      const result = this.#recordEvidenceTx(tx, {
        evidenceId: baseId + ":" + source, attemptId: input.attemptId, proposalId,
        source, trust: "reliable", observedAt: at,
        evidenceRef: `host:${source}:${input.attemptId}`, at,
      }, at);
      return { outcome: result.outcome, reason: result.reason, invitation: result.invitation ?? invitation };
    });
  }

  /**
   * Legacy attributed response adapter. It is an explicit trusted assertion
   * and delegates to the same evidence state machine; replay is duplicate and
   * a later valid root/status is a one-time correction.
   */
  recordInvitationResponse(input: OpeningInvitationResponseInput): OpeningInvitationOutcome {
    const at = input?.at ?? this.#now();
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      this.#ensureMeta(tx, at);
      const row = tx.db.prepare("SELECT * FROM opening_invitation WHERE attempt_id = ?")
        .get(input?.attemptId) as Row | undefined;
      if (!row) return { outcome: "invalid", reason: "invitation_not_found", invitation: null };
      const invitation = this.#invitationFromRow(row);
      if (input.status !== "replied" && input.status !== "refused") {
        return { outcome: "invalid", reason: "invalid_response_status", invitation };
      }
      if (input.attributed !== true) {
        return { outcome: "denied", reason: "unattributed_response", invitation };
      }
      if (!this.#rootCurrent(tx, input.rootId, at)) {
        return { outcome: "denied", reason: "root_invalid", invitation };
      }
      if (invitation.responseState === input.status && invitation.responseRootId === input.rootId) {
        return { outcome: "duplicate", reason: null, invitation };
      }
      if (!nonEmpty(invitation.proposalId ?? "", 512)) {
        return { outcome: "invalid", reason: "proposal_missing", invitation };
      }
      const source: OpeningVisibilityEvidenceSource = input.status === "replied"
        ? "attributed_reply" : "explicit_refusal";
      const result = this.#recordEvidenceTx(tx, {
        evidenceId: `legacy:response:${input.attemptId}:${input.status}:${input.rootId}:${at}`,
        attemptId: input.attemptId, proposalId: invitation.proposalId!, source, trust: "reliable",
        observedAt: at, evidenceRef: "root:" + input.rootId, rootId: input.rootId, attributed: true, at,
      }, at);
      return { outcome: result.outcome, reason: result.reason, invitation: result.invitation ?? invitation };
    });
  }

  #recomputeCooldowns(tx: LayerTx, at: number): void {
    const rows = tx.db.prepare("SELECT * FROM opening_invitation ORDER BY invited_at, invitation_id").all() as Row[];
    let mutated = false;
    let globalConsecutive = 0;
    const classConsecutive = new Map<string, number>();
    const triggers = new Map<string, { kind: string; key: string; until: number; source: string }>();
    const addTrigger = (kind: string, key: string, until: number, source: string) => {
      const id = kind + "\n" + key;
      const existing = triggers.get(id);
      if (existing) {
        if (until > existing.until) existing.until = until;
      } else {
        triggers.set(id, { kind, key, until, source });
      }
    };
    for (const row of rows) {
      const state = str(row.response_state);
      const cls = str(row.class_id);
      if (state === "replied" || state === "refused") {
        globalConsecutive = 0;
        classConsecutive.set(cls, 0);
        continue;
      }
      if (state !== "unanswered") continue;
      if (this.#invitationIneligible(tx, row, at).ineligible) {
        if (nstr(row.ineligible_reason) === null) {
          this.#markSkipped(tx, str(row.invitation_id), at);
          mutated = true;
        }
        continue;
      }
      const missedRaw = row.missed_at === null || row.missed_at === undefined ? row.window_end : row.missed_at;
      const missedAt = missedRaw === null || missedRaw === undefined ? num(row.updated_at) : num(missedRaw);
      globalConsecutive++;
      if (globalConsecutive >= this.#rules.unansweredThreshold) {
        addTrigger("global", "*", missedAt + this.#rules.unansweredGlobalCooldownMs, str(row.attempt_id));
        globalConsecutive = 0;
      }
      const classCount = (classConsecutive.get(cls) ?? 0) + 1;
      if (classCount >= this.#rules.unansweredThreshold) {
        addTrigger("class", cls, missedAt + this.#rules.unansweredClassCooldownMs, str(row.attempt_id));
        classConsecutive.set(cls, 0);
      } else {
        classConsecutive.set(cls, classCount);
      }
    }
    if (mutated) this.#bump(tx, at);
    const existingRows = tx.db.prepare(
      "SELECT * FROM opening_cooldown WHERE reason = 'unanswered_streak' ORDER BY kind, key",
    ).all() as Row[];
    const existing = new Map<string, { until: number; source: string }>();
    for (const row of existingRows) {
      const source = parseJson<{ attemptId?: unknown }>(row.source_json, {});
      existing.set(str(row.kind) + "\n" + str(row.key), {
        until: num(row.until), source: typeof source.attemptId === "string" ? source.attemptId : "",
      });
    }
    let changed = existingRows.length !== triggers.size;
    if (!changed) {
      for (const [id, trigger] of triggers) {
        const current = existing.get(id);
        if (!current || current.until !== trigger.until || current.source !== trigger.source) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return;
    tx.db.prepare("DELETE FROM opening_cooldown WHERE reason = 'unanswered_streak'").run();
    for (const trigger of triggers.values()) {
      tx.db.prepare(`INSERT INTO opening_cooldown (kind, key, until, reason, source_json, revision, updated_at)
        VALUES (?,?,?,'unanswered_streak',?,1,?) ON CONFLICT(kind, key) DO UPDATE SET
        until = excluded.until, reason = 'unanswered_streak', source_json = excluded.source_json,
        revision = opening_cooldown.revision + 1, updated_at = excluded.updated_at`).run(
        trigger.kind, trigger.key, trigger.until,
        json({ attemptId: trigger.source, recomputedAt: at }), at,
      );
    }
  }

  // ------------------------------ feedback / activity ------------------------

  recordFeedback(input: OpeningFeedbackInput): OpeningFeedbackOutcome {
    const at = input.at ?? this.#now();
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      this.#ensureMeta(tx, at);
      let row: Row | undefined;
      if (input.invitationId !== undefined) {
        row = tx.db.prepare("SELECT * FROM opening_invitation WHERE invitation_id = ?").get(input.invitationId) as Row | undefined;
      } else if (input.attemptId !== undefined) {
        row = tx.db.prepare("SELECT * FROM opening_invitation WHERE attempt_id = ?").get(input.attemptId) as Row | undefined;
      }
      if (!row) return { outcome: "invalid" as Outcome, reason: "invitation_not_found", applied: [], invitation: null };
      const invitation = this.#invitationFromRow(row);
      if (input.attributed !== true) {
        return { outcome: "denied" as Outcome, reason: "unattributed_feedback", applied: [], invitation };
      }
      if (!nonEmpty(input.rootId, 512) || !this.#rootCurrent(tx, input.rootId, at)) {
        return { outcome: "denied" as Outcome, reason: "root_invalid", applied: [], invitation };
      }
      if (input.taskId !== undefined) {
        if (!nonEmpty(input.taskId, 512)) {
          return { outcome: "invalid" as Outcome, reason: "invalid_task_id", applied: [], invitation };
        }
        if (this.#reflection) {
          try {
            const attributed = this.#reflection.attribution(input.taskId);
            if (attributed.attribution.length === 0) {
              return { outcome: "denied" as Outcome, reason: "attribution_missing", applied: [], invitation };
            }
          } catch {
            return { outcome: "denied" as Outcome, reason: "attribution_missing", applied: [], invitation };
          }
        }
      }
      const axes: { axis: string; value: string; window: string | null }[] = [];
      if (input.content !== undefined) {
        if (!["useful", "not_useful", "neutral"].includes(input.content)) {
          return { outcome: "invalid" as Outcome, reason: "invalid_content_feedback", applied: [], invitation };
        }
        axes.push({ axis: "content", value: input.content, window: null });
      }
      if (input.timing !== undefined) {
        if (!TIME_WINDOWS.includes(input.timing.window) ||
            (input.timing.value !== "avoid" && input.timing.value !== "prefer")) {
          return { outcome: "invalid" as Outcome, reason: "invalid_timing_feedback", applied: [], invitation };
        }
        axes.push({ axis: "timing", value: input.timing.value, window: input.timing.window });
      }
      if (input.acceptance !== undefined) {
        if (input.acceptance !== "accepted" && input.acceptance !== "declined") {
          return { outcome: "invalid" as Outcome, reason: "invalid_acceptance_feedback", applied: [], invitation };
        }
        axes.push({ axis: "acceptance", value: input.acceptance, window: null });
      }
      if (axes.length === 0) {
        return { outcome: "invalid" as Outcome, reason: "no_feedback_axis", applied: [], invitation };
      }
      const applied: string[] = [];
      for (const axis of axes) {
        const existing = tx.db.prepare(
          "SELECT * FROM opening_feedback WHERE invitation_id = ? AND axis = ?",
        ).get(invitation.invitationId, axis.axis) as Row | undefined;
        if (existing && str(existing.root_id) === input.rootId &&
            str(existing.value) === axis.value && nstr(existing.window) === axis.window) {
          continue;
        }
        if (existing) {
          tx.db.prepare(`UPDATE opening_feedback SET root_id = ?, value = ?, window = ?, attributed = 1,
            task_id = ?, recorded_at = ?, revision = revision + 1 WHERE invitation_id = ? AND axis = ?`).run(
            input.rootId, axis.value, axis.window, input.taskId ?? null, at,
            invitation.invitationId, axis.axis,
          );
        } else {
          tx.db.prepare(`INSERT INTO opening_feedback
            (invitation_id, axis, root_id, value, window, attributed, task_id, recorded_at, revision)
            VALUES (?,?,?,?,?,1,?,?,1)`).run(
            invitation.invitationId, axis.axis, input.rootId, axis.value, axis.window, input.taskId ?? null, at,
          );
        }
        applied.push(axis.axis);
      }
      if (applied.length > 0) this.#bump(tx, at);
      return {
        outcome: applied.length > 0 ? "applied" as Outcome : "duplicate" as Outcome,
        reason: null, applied, invitation,
      };
    });
  }

  feedback(): OpeningFeedbackRecord[] {
    if (!this.#hasSchema()) return [];
    return this.#store.transaction((tx) =>
      (tx.db.prepare("SELECT * FROM opening_feedback ORDER BY recorded_at, invitation_id, axis").all() as Row[])
        .map((row) => this.#feedbackFromRow(row)));
  }

  recordActivity(input: OpeningActivityInput): OpeningActivityOutcome {
    const at = input.at ?? this.#now();
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      this.#ensureMeta(tx, at);
      if (!time(at)) return { outcome: "invalid" as Outcome, reason: "invalid_at", activity: null };
      const kind = input.kind ?? "owner_message";
      if (!nonEmpty(kind, 64)) return { outcome: "invalid" as Outcome, reason: "invalid_kind", activity: null };
      const eventId = input.eventId === undefined ? null : input.eventId;
      if (eventId !== null && !nonEmpty(eventId, 512)) {
        return { outcome: "invalid" as Outcome, reason: "invalid_event_id", activity: null };
      }
      if (eventId !== null) {
        const existing = tx.db.prepare("SELECT * FROM opening_activity WHERE source_event_id = ? AND kind = ?")
          .get(eventId, kind) as Row | undefined;
        if (existing) return { outcome: "duplicate" as Outcome, reason: null, activity: this.#activityFromRow(existing) };
      }
      const localDay = localDateInZone(this.#rules.timeZone, at);
      const hour = localHourAt(this.#rules.timeZone, at);
      const info = tx.db.prepare(`INSERT INTO opening_activity
        (kind, at, local_day, hour, busy, owner_initiated, source_event_id, created_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(
        kind, at, localDay, hour, input.busy === true ? 1 : 0, input.ownerInitiated === true ? 1 : 0, eventId, at,
      );
      this.#bump(tx, at);
      const row = tx.db.prepare("SELECT * FROM opening_activity WHERE id = ?").get(Number(info.lastInsertRowid)) as Row;
      return { outcome: "applied" as Outcome, reason: null, activity: this.#activityFromRow(row) };
    });
  }

  timing(now = this.#now()): OpeningTimingSnapshot {
    if (!this.#hasSchema()) return this.#emptyTiming(now);
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      this.#ensureMeta(tx, now);
      const ctx = { ...this.#buildContext(tx, now, { attention: "unknown" }, undefined), modelAvailable: false };
      return this.#timingSnapshot(ctx);
    });
  }

  invitations(): OpeningInvitationRecord[] {
    if (!this.#hasSchema()) return [];
    return this.#store.transaction((tx) =>
      (tx.db.prepare("SELECT * FROM opening_invitation ORDER BY invited_at, invitation_id").all() as Row[])
        .map((row) => this.#invitationFromRow(row)));
  }

  attempts(): OpeningAttemptRecord[] {
    if (!this.#hasSchema()) return [];
    return this.#store.transaction((tx) =>
      (tx.db.prepare("SELECT * FROM opening_attempt_link ORDER BY attempted_at, attempt_id").all() as Row[])
        .map((row) => this.#attemptFromRow(row)));
  }

  cooldowns(): { kind: string; key: string; until: number; reason: string }[] {
    if (!this.#hasSchema()) return [];
    return this.#store.transaction((tx) =>
      (tx.db.prepare("SELECT kind, key, until, reason FROM opening_cooldown ORDER BY kind, key").all() as Row[])
        .map((row) => ({ kind: str(row.kind), key: str(row.key), until: num(row.until), reason: str(row.reason) })));
  }

  /** Current invitation row by invitation id or attempt id (null when absent). */
  invitation(id: string): OpeningInvitationRecord | null {
    if (!this.#hasSchema() || typeof id !== "string" || id.length === 0 || id.length > 512) return null;
    return this.#store.transaction((tx) => {
      const row = tx.db.prepare(`SELECT * FROM opening_invitation WHERE invitation_id = ? OR attempt_id = ?
        ORDER BY CASE WHEN invitation_id = ? THEN 0 ELSE 1 END LIMIT 1`).get(id, id, id) as Row | undefined;
      return row ? this.#invitationFromRow(row) : null;
    });
  }

  /** Recorded evidence reports, oldest first; optionally for one attempt. */
  invitationEvidence(attemptId?: string): OpeningInvitationEvidenceRecord[] {
    if (!this.#hasTable("opening_invitation_evidence")) return [];
    return this.#store.transaction((tx) => {
      const rows = attemptId === undefined
        ? tx.db.prepare("SELECT * FROM opening_invitation_evidence ORDER BY recorded_at, evidence_id").all() as Row[]
        : tx.db.prepare(
          "SELECT * FROM opening_invitation_evidence WHERE attempt_id = ? ORDER BY recorded_at, evidence_id",
        ).all(attemptId) as Row[];
      return rows.map((row) => this.#evidenceFromRow(row));
    });
  }

  /**
   * Read-only invitation diagnosis: current state, whether it currently
   * counts as a valid unanswered miss, why not, and its evidence trail.
   */
  invitationDiagnostics(attemptId: string, at = this.#now()): OpeningInvitationDiagnostic | null {
    if (!this.#hasSchema()) return null;
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      this.#ensureMeta(tx, at);
      const row = tx.db.prepare("SELECT * FROM opening_invitation WHERE attempt_id = ?")
        .get(attemptId) as Row | undefined;
      if (!row) return null;
      const invitation = this.#invitationFromRow(row);
      const eligibility = this.#invitationIneligible(tx, row, at);
      const responded = invitation.responseState === "replied" || invitation.responseState === "refused";
      const evidenceRows = tx.db.prepare(
        "SELECT * FROM opening_invitation_evidence WHERE attempt_id = ? ORDER BY recorded_at, evidence_id",
      ).all(attemptId) as Row[];
      return {
        invitation,
        eligible: !responded && !eligibility.ineligible,
        ineligibleReason: eligibility.ineligible ? eligibility.reason : null,
        countableUnanswered: invitation.responseState === "unanswered" && !eligibility.ineligible,
        evidence: evidenceRows.map((evidence) => this.#evidenceFromRow(evidence)),
      };
    });
  }

  /** Current acceptance statistics (explicit attributed acceptance feedback only). */
  acceptance(now = this.#now()): readonly OpeningAcceptanceStat[] {
    return this.timing(now).acceptance;
  }

  /** Read-only cooldown / unanswered / acceptance diagnostic snapshot. */
  cooldownReport(now = this.#now()): OpeningCooldownReport {
    const snapshot = this.timing(now);
    const rows = !this.#hasSchema() ? [] : this.#store.transaction((tx) =>
      tx.db.prepare("SELECT * FROM opening_cooldown ORDER BY kind, key").all() as Row[]);
    const cooldowns = rows.map((row) => {
      const source = parseJson<{ attemptId?: unknown }>(row.source_json, {});
      return {
        kind: str(row.kind), key: str(row.key), until: num(row.until), reason: str(row.reason),
        active: num(row.until) > now,
        sourceAttemptId: typeof source.attemptId === "string" ? source.attemptId : null,
        revision: num(row.revision),
      };
    });
    return {
      now,
      globalUntil: snapshot.cooldowns.globalUntil,
      classUntil: snapshot.cooldowns.classUntil,
      cooldowns,
      unanswered: snapshot.unanswered,
      acceptance: snapshot.acceptance,
    };
  }

  status(): OpeningStatus {
    const counts = () => {
      if (!this.#hasSchema()) return null;
      return this.#store.transaction((tx) => {
        const meta = tx.db.prepare("SELECT revision FROM opening_meta WHERE id = 1").get() as Row | undefined;
        const count = (table: string, where = "") =>
          num((tx.db.prepare(`SELECT count(*) AS n FROM ${table} ${where}`).get() as Row).n);
        return {
          revision: meta ? num(meta.revision) : 0,
          currentCandidates: count("opening_candidate", "WHERE state = 'current'"),
          activeProposals: count("opening_proposal", "WHERE state = 'proposed'"),
          decisions: count("opening_decision"),
          attempts: count("opening_attempt_link"),
          invitations: count("opening_invitation"),
          cooldowns: count("opening_cooldown"),
        };
      });
    };
    const data = counts() ?? {
      revision: 0, currentCandidates: 0, activeProposals: 0, decisions: 0, attempts: 0, invitations: 0, cooldowns: 0,
    };
    return { ruleVersion: OPENINGS_RULE_VERSION, ...data, experienceMode: this.#experienceMode };
  }

  // ------------------------------ scheduler ----------------------------------

  /** One host-scheduler wake using the injected host ports. */
  async cycle(signal?: AbortSignal): Promise<OpeningCompareResult> {
    return this.compare({ signal });
  }

  abort(): void {
    /* compare accepts an AbortSignal; no timer or background work is owned here. */
  }

  /**
   * A session reset withdraws unsent proposals. Candidates are bound to the
   * session epoch and stop matching after W01 beginSession; cooldowns and
   * timing learning are profile-level and are intentionally not erased.
   */
  sessionReset(): { proposalsWithdrawn: number } {
    if (!this.#hasSchema()) return { proposalsWithdrawn: 0 };
    const at = this.#now();
    return this.#store.transaction((tx) => {
      const info = tx.db.prepare(
        "UPDATE opening_proposal SET state = 'withdrawn', revision = revision + 1, updated_at = ? WHERE state = 'proposed'",
      ).run(at);
      if (Number(info.changes) > 0) this.#bump(tx, at);
      return { proposalsWithdrawn: Number(info.changes) };
    });
  }
}

export type { OpeningModelDecision };
