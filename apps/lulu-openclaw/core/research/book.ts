// W08 research book: durable questions, fair cross-day scheduling, bounded
// source rounds and strategy review on top of the W01 single-writer store.
//
// Every write runs inside `LayerStore.transaction`, so W01's single writer,
// savepoint and revocation semantics apply. External reads and model calls
// are injected ports executed outside the transaction; the host's W07/W05
// adapters own the actual I/O, W03 grants and W04 metering.

import { randomUUID } from "node:crypto";
import {
  ensureBudget, release, reserve, settle, start, usage,
  type BudgetConfig, type ReserveMeter,
} from "../budget/index.ts";
import { nextLocalMidnight } from "../budget/calendar.ts";
import {
  claimRegistrationInTransaction, settleRegistrationInTransaction,
  type ControlBook, type DelegationDecisionRecord, type GrantRecord, type RegistrationRecord,
} from "../controls/index.ts";
import type { InterestBook } from "../interests/index.ts";
import type { LayerStore, LayerTx } from "../store/index.ts";
import { ensureResearchSchema, hasResearchSchema, RESEARCH_RULE_VERSION } from "./schema.ts";
import {
  canonicalPlanKey, compareDue, isIndependentSource, isReputationEligibleLaterResult, matchClaimVerdict,
  mergeCompatiblePlans, normalizeKey, planNarrowingError, priorityValue as computePriority, researchDigest,
  reputationScore, reputationWeight, roleApplies, sameSourceQualification, type ResearchPlanShape,
} from "./support.ts";
import {
  DEFAULT_RESEARCH_RULES,
  type ResearchAuthorization, type ResearchBookOptions, type ResearchClaimInput, type ResearchClaimRecord,
  type ResearchClaimStatus, type ResearchClaimVerdict, type ResearchComputeAdvice, type ResearchCursor,
  type ResearchCycleResult, type ResearchDecision, type ResearchEvidenceLink, type ResearchEvolutionRecord,
  type ResearchEvolutionResult, type ResearchFinding, type ResearchGapRecord, type ResearchGrantSnapshot,
  type ResearchMergeInput, type ResearchModelAdvice, type ResearchPlanAdvice, type ResearchQuestionRecord,
  type ResearchReflectionSuggestion, type ResearchRegisterInput, type ResearchRegistrationConsumption,
  type ResearchRegistrationPlan, type ResearchRegistrationProcessOptions, type ResearchResumeOptions, type ResearchReviseInput,
  type ResearchRoundOutcome, type ResearchSplitInput,
  type ResearchRoundRecord, type ResearchRoundReflectionInput, type ResearchRules, type ResearchSourceContext, type ResearchSourceGroup,
  type ResearchSourceItem, type ResearchSourcePlanInput, type ResearchSourcePlanRecord, type ResearchSourceRecord,
  type ResearchSourceReputation, type ResearchStepResult, type ResearchStrategyReviewRecord,
  type ResearchSubjectKind, type ResearchSubjectView, type ResearchTrigger, type ResearchWindow,
} from "./types.ts";
import type { DerivedMemberInput, EvidenceRecord, TaskRecord } from "../store/types.ts";

type Row = Record<string, unknown>;
type FieldValue = string | number | null;

/** Internal control-flow errors: W03's processRegistration rolls the whole
 *  transaction (including the claim) back when the callback throws. */
class ResearchRegistrationAbort extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

class ResearchEvolutionAbort extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

const REPUTATION_NEGATIVE = new Set(["retraction", "retracted", "withdrawal", "撤稿", "errata", "erratum", "correction", "corrected", "勘误"]);

function str(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}
function num(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}
function nullableNum(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}
function nullableStr(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}
function bool(value: unknown): boolean {
  return Number(value ?? 0) !== 0;
}
function parseJson<T>(value: unknown, fallback: T): T {
  try {
    if (typeof value !== "string" || !value) return fallback;
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
function json(value: unknown): string {
  return JSON.stringify(value);
}
function withinWindow(window: ResearchWindow | null, at: number): boolean {
  return window === null || (at >= window.from && at < window.to);
}

function emptyRoundOutcome(items: readonly ResearchSourceItem[]): ResearchRoundOutcome {
  const states = items.map((item) => item.state);
  if (states.includes("found")) return "found";
  if (states.includes("unchanged")) return "unchanged";
  if (states.includes("source_error")) return "source_error";
  if (states.includes("incomplete")) return "incomplete";
  if (states.includes("revoked")) return "revoked";
  return "no_match";
}

export class ResearchBook {
  readonly store: LayerStore;
  readonly #now: () => number;
  readonly #controls: ControlBook | undefined;
  readonly #interests: InterestBook | undefined;
  readonly #sources: ResearchBookOptions["sources"];
  readonly #model: ResearchBookOptions["model"];
  readonly #compute: ResearchBookOptions["compute"];
  readonly #reflection: ResearchBookOptions["reflection"];
  readonly #registrationPlan: ResearchBookOptions["registrationPlan"];
  readonly #registrationHolder: string;
  readonly #budget: BudgetConfig;
  readonly #rules: ResearchRules;
  #current?: AbortController;

  constructor(store: LayerStore, options: ResearchBookOptions) {
    this.store = store;
    this.#now = options.now ?? (() => Date.now());
    this.#controls = options.controls;
    this.#interests = options.interests;
    this.#sources = options.sources;
    this.#model = options.model;
    this.#compute = options.compute;
    this.#reflection = options.reflection;
    this.#registrationPlan = options.registrationPlan;
    this.#registrationHolder = options.registrationHolder ?? "w08";
    this.#budget = options.budget ?? {};
    this.#rules = { ...DEFAULT_RESEARCH_RULES, ...(options.rules ?? {}) };
  }

  get rules(): ResearchRules {
    return this.#rules;
  }

  // ---- schema and row mapping -------------------------------------------------

  #ensure(tx: LayerTx): void {
    ensureResearchSchema(tx.db, tx.now());
  }

  #planFromInput(input: ResearchSourcePlanInput): ResearchSourcePlanRecord {
    const terms = (input.terms ?? []).map((term) => String(term).normalize("NFKC").replace(/\s+/gu, " ").trim())
      .filter((term) => term.length > 0 && term.length <= 200);
    const privateText = (input.privateOwnerText ?? []).map(normalizeKey).filter((text) => text.length >= 2);
    for (const term of terms) {
      const key = normalizeKey(term);
      if (privateText.some((text) => text.includes(key) || key.includes(text))) {
        throw new Error("private_owner_text");
      }
    }
    const allowedTypes = ["subscription", "release", "paper", "page"] as const;
    const sourceTypes = [...new Set(input.sourceTypes ?? ["page"])].filter(
      (type): type is "subscription" | "release" | "paper" | "page" => (allowedTypes as readonly string[]).includes(type),
    );
    if (sourceTypes.length === 0) sourceTypes.push("page");
    const origins: string[] = [];
    for (const raw of input.origins ?? []) {
      const value = String(raw).trim();
      if (!value) continue;
      if (!origins.includes(value)) origins.push(value);
    }
    const sourceIds = [...new Set((input.sourceIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
    const targets = (input.targets ?? []).map((target) => ({
      canonicalUrl: String(target.canonicalUrl).trim(), sourceType: target.sourceType, sourceId: target.sourceId ?? null,
    })).filter((target) => target.canonicalUrl.length > 0);
    return {
      terms, sourceTypes, origins, sourceIds, targets,
      readWindow: input.readWindow === undefined ? null : input.readWindow,
      applicableWindow: input.applicableWindow === undefined ? null : input.applicableWindow,
      domain: input.domain ?? null,
    };
  }

  #planRecord(tx: LayerTx, questionId: string): ResearchSourcePlanRecord {
    const row = tx.db.prepare("SELECT * FROM research_source_plan WHERE question_id = ?").get(questionId) as Row | undefined;
    if (!row) {
      return { terms: [], sourceTypes: ["page"], origins: [], sourceIds: [], targets: [], readWindow: null, applicableWindow: null, domain: null };
    }
    return {
      terms: parseJson<readonly string[]>(row.terms_json, []),
      sourceTypes: parseJson<readonly ("subscription" | "release" | "paper" | "page")[]>(row.source_types_json, ["page"]),
      origins: parseJson<readonly string[]>(row.origins_json, []),
      sourceIds: parseJson<readonly string[]>(row.source_ids_json, []),
      targets: parseJson<readonly { canonicalUrl: string; sourceType?: "subscription" | "release" | "paper" | "page"; sourceId?: string | null }[]>(row.targets_json, []),
      readWindow: parseJson<ResearchWindow | null>(row.read_window_json, null),
      applicableWindow: parseJson<ResearchWindow | null>(row.applicable_window_json, null),
      domain: nullableStr(row.domain),
    };
  }

  #questionFromRow(tx: LayerTx, row: Row): ResearchQuestionRecord {
    const questionId = str(row.question_id);
    const plan = this.#planRecord(tx, questionId);
    return {
      questionId,
      subjectId: str(row.subject_id),
      subjectKind: str(row.subject_kind) as ResearchSubjectKind,
      subjectRef: str(row.subject_ref),
      label: str(row.label),
      grantTarget: str(row.grant_target),
      domain: nullableStr(row.domain),
      hypothesis: str(row.hypothesis),
      importance: num(row.importance),
      status: str(row.status) as ResearchQuestionRecord["status"],
      claims: parseJson<ResearchClaimInput[]>(row.claims_json, []),
      singleSourceOk: bool(row.single_source_ok),
      roundCounter: num(row.round_counter),
      openRoundId: nullableStr(row.open_round_id),
      cursor: nullableStr(row.cursor),
      cursorRoundId: nullableStr(row.cursor_round_id),
      excludedHypotheses: parseJson<string[]>(row.excluded_json, []),
      gapCount: num(row.gap_count),
      gapSummary: str(row.gap_summary),
      lastProgressAt: nullableNum(row.last_progress_at),
      lastReason: nullableStr(row.last_reason),
      nextReason: nullableStr(row.next_reason),
      nextTrigger: nullableStr(row.next_trigger),
      nextDue: num(row.next_due),
      stallCount: num(row.stall_count),
      substantiveRounds: num(row.substantive_rounds),
      opportunities: num(row.opportunities),
      lastOpportunityAt: nullableNum(row.last_opportunity_at),
      searchAttempts: num(row.search_attempts),
      lastSearchAt: nullableNum(row.last_search_at),
      priorityValue: num(row.priority_value),
      priorityReason: nullableStr(row.priority_reason),
      savedPriority: nullableNum(row.saved_priority),
      savedReason: nullableStr(row.saved_reason),
      priorityPosition: nullableNum(row.priority_position),
      closedAt: nullableNum(row.closed_at),
      reopenReason: nullableStr(row.reopen_reason),
      grantRevision: str(row.grant_revision),
      grantState: str(row.grant_state),
      version: num(row.version),
      createdAt: num(row.created_at),
      updatedAt: num(row.updated_at),
      sourcePlan: plan,
      rootQuestionId: nullableStr(row.root_question_id) ?? questionId,
      parentId: nullableStr(row.parent_id),
      gapRef: nullableStr(row.gap_ref),
      changeReason: nullableStr(row.change_reason),
      revision: num(row.revision) || 1,
      mergedInto: nullableStr(row.merged_into),
      registrationId: nullableStr(row.registration_id),
      delegationDecisionId: nullableStr(row.delegation_decision_id),
      planRevision: str(row.plan_revision) || "0",
      planDigest: str(row.plan_digest),
      delegatedGrantVersion: nullableNum(row.delegated_grant_version),
    };
  }

  #questionRow(tx: LayerTx, questionId: string): Row | undefined {
    return tx.db.prepare(`SELECT q.*, s.kind AS subject_kind, s.ref AS subject_ref, s.label AS subject_label
      FROM research_question AS q JOIN research_subject AS s ON s.subject_id = q.subject_id
      WHERE q.question_id = ?`).get(questionId) as Row | undefined;
  }

  #question(tx: LayerTx, questionId: string): ResearchQuestionRecord | undefined {
    const row = this.#questionRow(tx, questionId);
    if (!row) return undefined;
    return { ...this.#questionFromRow(tx, row), label: str(row.subject_label) };
  }

  #setQuestion(tx: LayerTx, questionId: string, fields: Record<string, FieldValue>): void {
    const keys = Object.keys(fields);
    if (keys.length === 0) return;
    const sql = `UPDATE research_question SET ${keys.map((key) => `${key} = ?`).join(", ")}, version = version + 1 WHERE question_id = ?`;
    tx.db.prepare(sql).run(...keys.map((key) => fields[key] ?? null), questionId);
  }

  #setRound(tx: LayerTx, roundId: string, fields: Record<string, FieldValue>): void {
    const keys = Object.keys(fields);
    if (keys.length === 0) return;
    const sql = `UPDATE research_round SET ${keys.map((key) => `${key} = ?`).join(", ")}, version = version + 1 WHERE round_id = ?`;
    tx.db.prepare(sql).run(...keys.map((key) => fields[key] ?? null), roundId);
  }

  #roundRow(tx: LayerTx, roundId: string): Row | undefined {
    return tx.db.prepare("SELECT * FROM research_round WHERE round_id = ?").get(roundId) as Row | undefined;
  }

  #roundFromRow(row: Row): ResearchRoundRecord {
    return {
      roundId: str(row.round_id), questionId: str(row.question_id), roundNumber: num(row.round_number),
      status: str(row.status) as ResearchRoundRecord["status"],
      outcome: str(row.outcome) as ResearchRoundOutcome,
      subject: str(row.subject), grantRevision: str(row.grant_revision),
      claimIds: parseJson<string[]>(row.claim_ids_json, []),
      sourcePlan: parseJson<string[]>(row.source_plan_json, []),
      cursorBefore: nullableStr(row.cursor_before), cursorAfter: nullableStr(row.cursor_after),
      excludedHypotheses: parseJson<string[]>(row.excluded_json, []),
      gap: parseJson<string[]>(row.gap_json, []),
      nextReason: nullableStr(row.next_reason), nextDue: nullableNum(row.next_due),
      budgetRefs: parseJson<string[]>(row.budget_refs_json, []),
      progress: bool(row.progress), substantiveProgress: bool(row.substantive_progress),
      items: parseJson<ResearchRoundRecord["items"]>(row.items_json, []),
      candidates: parseJson<ResearchRoundRecord["candidates"]>(row.candidates_json, []),
      startedAt: num(row.started_at), finishedAt: nullableNum(row.finished_at), version: num(row.version),
    };
  }

  // ---- read API ---------------------------------------------------------------

  questions(filter: { status?: ResearchQuestionRecord["status"] } = {}): ResearchQuestionRecord[] {
    if (!hasResearchSchema(this.store.db)) return [];
    return this.store.transaction((tx) => {
      const rows = (filter.status
        ? tx.db.prepare(`SELECT q.*, s.kind AS subject_kind, s.ref AS subject_ref, s.label AS subject_label
            FROM research_question AS q JOIN research_subject AS s ON s.subject_id = q.subject_id
            WHERE q.status = ? ORDER BY q.question_id`).all(filter.status)
        : tx.db.prepare(`SELECT q.*, s.kind AS subject_kind, s.ref AS subject_ref, s.label AS subject_label
            FROM research_question AS q JOIN research_subject AS s ON s.subject_id = q.subject_id
            ORDER BY q.question_id`).all()) as Row[];
      return rows.map((row) => ({ ...this.#questionFromRow(tx, row), label: str(row.subject_label) }));
    });
  }

  question(questionId: string): ResearchQuestionRecord | undefined {
    if (!hasResearchSchema(this.store.db)) return undefined;
    return this.store.transaction((tx) => this.#question(tx, questionId));
  }

  subjects(): ResearchSubjectView[] {
    if (!hasResearchSchema(this.store.db)) return [];
    return this.store.transaction((tx) => {
      const rows = tx.db.prepare("SELECT * FROM research_subject ORDER BY subject_id").all() as Row[];
      return rows.map((row) => ({
        subjectId: str(row.subject_id), kind: str(row.kind) as ResearchSubjectKind, ref: str(row.ref),
        label: str(row.label), version: num(row.version),
      }));
    });
  }

  dueQuestions(at = this.#now()): ResearchQuestionRecord[] {
    if (!hasResearchSchema(this.store.db)) return [];
    return this.questions().filter((question) =>
      (question.status === "open" || question.status === "waiting") && question.nextDue <= at);
  }

  rounds(questionId?: string): ResearchRoundRecord[] {
    if (!hasResearchSchema(this.store.db)) return [];
    return this.store.transaction((tx) => {
      const rows = (questionId
        ? tx.db.prepare("SELECT * FROM research_round WHERE question_id = ? ORDER BY round_number, round_id").all(questionId)
        : tx.db.prepare("SELECT * FROM research_round ORDER BY question_id, round_number").all()) as Row[];
      return rows.map((row) => this.#roundFromRow(row));
    });
  }

  round(roundId: string): ResearchRoundRecord | undefined {
    if (!hasResearchSchema(this.store.db)) return undefined;
    return this.store.transaction((tx) => {
      const row = this.#roundRow(tx, roundId);
      return row ? this.#roundFromRow(row) : undefined;
    });
  }

  gaps(questionId: string, filter: { openOnly?: boolean } = {}): ResearchGapRecord[] {
    if (!hasResearchSchema(this.store.db)) return [];
    return this.store.transaction((tx) => {
      const rows = (filter.openOnly
        ? tx.db.prepare("SELECT * FROM research_gap WHERE question_id = ? AND state = 'open' ORDER BY gap_id").all(questionId)
        : tx.db.prepare("SELECT * FROM research_gap WHERE question_id = ? ORDER BY gap_id").all(questionId)) as Row[];
      return rows.map((row) => this.#gapFromRow(row));
    });
  }

  #gapFromRow(row: Row): ResearchGapRecord & { gapKey: string } {
    return {
      gapId: str(row.gap_id), questionId: str(row.question_id), roundId: nullableStr(row.round_id),
      claimRef: nullableStr(row.claim_ref), scope: str(row.scope), target: nullableStr(row.target),
      kind: str(row.kind), state: str(row.state) as "open" | "closed", reason: nullableStr(row.reason),
      createdAt: num(row.created_at), updatedAt: num(row.updated_at), closedAt: nullableNum(row.closed_at),
      version: num(row.version), gapKey: str(row.gap_key),
    };
  }

  cursor(questionId: string): ResearchCursor | undefined {
    if (!hasResearchSchema(this.store.db)) return undefined;
    return this.store.transaction((tx) => {
      const row = tx.db.prepare("SELECT * FROM research_cursor WHERE question_id = ?").get(questionId) as Row | undefined;
      if (!row) return undefined;
      return {
        questionId: str(row.question_id), roundId: nullableStr(row.round_id), cursor: nullableStr(row.cursor),
        savedAt: num(row.saved_at), version: num(row.version),
      };
    });
  }

  grantSnapshot(questionId: string): ResearchGrantSnapshot | undefined {
    if (!hasResearchSchema(this.store.db)) return undefined;
    return this.store.transaction((tx) => {
      const row = tx.db.prepare("SELECT * FROM research_grant WHERE question_id = ?").get(questionId) as Row | undefined;
      if (!row) return undefined;
      return {
        questionId: str(row.question_id), target: str(row.target), grantRevision: str(row.grant_revision),
        state: str(row.state) as ResearchGrantSnapshot["state"], reason: nullableStr(row.reason),
        expiresAt: nullableNum(row.expires_at), checkedAt: num(row.checked_at), version: num(row.version),
      };
    });
  }

  claims(questionId: string): ResearchClaimRecord[] {
    if (!hasResearchSchema(this.store.db)) return [];
    return this.store.transaction((tx) => {
      const question = this.#question(tx, questionId);
      if (!question) return [];
      return question.claims.map((claim) => this.#claimView(tx, question, claim));
    });
  }

  claim(questionId: string, claimRef: string): ResearchClaimRecord | undefined {
    return this.claims(questionId).find((claim) => claim.claimRef === claimRef);
  }

  evidence(questionId: string, filter: { currentOnly?: boolean } = {}): ResearchEvidenceLink[] {
    if (!hasResearchSchema(this.store.db)) return [];
    return this.store.transaction((tx) => {
      const rows = tx.db.prepare("SELECT * FROM research_evidence_link WHERE question_id = ? ORDER BY claim_ref, canonical_url")
        .all(questionId) as Row[];
      const links = rows.map((row) => this.#linkFromRow(row)).filter((link) => {
        if (!filter.currentOnly) return true;
        return link.state === "current" && this.#linkEvidenceCurrent(tx, link);
      });
      return links;
    });
  }

  #linkFromRow(row: Row): ResearchEvidenceLink & { evidenceId: string | null; evidenceRevision: number | null } {
    return {
      questionId: str(row.question_id), claimRef: str(row.claim_ref), sourceId: nullableStr(row.source_id),
      canonicalUrl: str(row.canonical_url), originFamily: nullableStr(row.origin_family),
      lineage: str(row.lineage), role: str(row.role), roleApplicable: bool(row.role_applicable),
      independent: bool(row.independent), version: str(row.version), quote: nullableStr(row.quote),
      verdict: str(row.verdict) as ResearchClaimVerdict, evidenceId: nullableStr(row.evidence_id),
      evidenceRevision: nullableNum(row.evidence_revision), state: str(row.state) as "current" | "invalid",
      updatedAt: num(row.updated_at),
    };
  }

  findings(questionId?: string, filter: { currentOnly?: boolean } = {}): ResearchFinding[] {
    if (!hasResearchSchema(this.store.db)) return [];
    return this.store.transaction((tx) => {
      const rows = (questionId
        ? tx.db.prepare("SELECT * FROM research_finding WHERE question_id = ? ORDER BY created_at, finding_id").all(questionId)
        : tx.db.prepare("SELECT * FROM research_finding ORDER BY question_id, created_at").all()) as Row[];
      return rows.map((row) => ({
        findingId: str(row.finding_id), questionId: str(row.question_id), roundId: nullableStr(row.round_id),
        summary: str(row.summary),
        claimStatuses: parseJson<ResearchFinding["claimStatuses"]>(row.claim_statuses_json, []),
        version: num(row.version), state: str(row.state) as "current" | "invalid",
        createdAt: num(row.created_at), updatedAt: num(row.updated_at),
      })).filter((finding) => !filter.currentOnly || finding.state === "current");
    });
  }

  strategyReviews(questionId?: string): ResearchStrategyReviewRecord[] {
    if (!hasResearchSchema(this.store.db)) return [];
    return this.store.transaction((tx) => {
      const rows = (questionId
        ? tx.db.prepare("SELECT * FROM research_strategy_review WHERE question_id = ? ORDER BY created_at, review_id").all(questionId)
        : tx.db.prepare("SELECT * FROM research_strategy_review ORDER BY question_id, created_at").all()) as Row[];
      return rows.map((row) => ({
        reviewId: str(row.review_id), questionId: str(row.question_id), roundId: nullableStr(row.round_id),
        trigger: str(row.trigger) as ResearchStrategyReviewRecord["trigger"], stallCount: num(row.stall_count),
        decision: str(row.decision) as ResearchDecision, reason: str(row.reason),
        finding: nullableStr(row.finding), remainingGap: nullableStr(row.remaining_gap),
        nextReason: nullableStr(row.next_reason), nextDue: nullableNum(row.next_due),
        createdAt: num(row.created_at), version: num(row.version),
      }));
    });
  }

  reputation(sourceId: string): ResearchSourceReputation | undefined {
    if (!hasResearchSchema(this.store.db)) return undefined;
    return this.store.transaction((tx) => {
      const row = tx.db.prepare("SELECT * FROM research_source_reputation WHERE source_id = ?").get(sourceId) as Row | undefined;
      if (!row) return undefined;
      const milli = nullableNum(row.score_milli);
      return {
        sourceId: str(row.source_id), originFamily: nullableStr(row.origin_family),
        score: milli === null ? null : milli / 1000, events: num(row.events), positive: num(row.positive),
        negative: num(row.negative), updatedAt: num(row.updated_at), version: num(row.version),
      };
    });
  }

  // ---- registration -----------------------------------------------------------

  registerQuestion(input: ResearchRegisterInput): {
    outcome: "applied" | "duplicate" | "invalid"; reason: string | null; question: ResearchQuestionRecord | null;
  } {
    return this.store.transaction((tx) => {
      this.#ensure(tx);
      const now = tx.now();
      const label = (input.label ?? input.hypothesis).trim().slice(0, 200);
      const hypothesis = String(input.hypothesis ?? "").trim().slice(0, 2_000);
      const subjectRef = String(input.subjectRef ?? "").trim().slice(0, 200);
      const kind = input.subjectKind;
      if (!subjectRef || !hypothesis || !label) return { outcome: "invalid", reason: "invalid_question", question: null };
      if (kind !== "owner_watch" && kind !== "owner_interest" && kind !== "lulu_own") {
        return { outcome: "invalid", reason: "invalid_subject_kind", question: null };
      }
      const claims = (input.claims ?? []).map((claim) => ({
        claimRef: String(claim.claimRef).trim().slice(0, 80), text: String(claim.text).trim().slice(0, 2_000),
      })).filter((claim) => claim.claimRef && claim.text);
      if (claims.length === 0) return { outcome: "invalid", reason: "claims_required", question: null };
      if (new Set(claims.map((claim) => claim.claimRef)).size !== claims.length) {
        return { outcome: "invalid", reason: "duplicate_claim_ref", question: null };
      }
      let plan: ResearchSourcePlanRecord;
      try {
        plan = this.#planFromInput(input.sourcePlan);
      } catch {
        return { outcome: "invalid", reason: "private_owner_text", question: null };
      }
      if (plan.origins.length === 0 || (plan.terms.length === 0 && plan.targets.length === 0)) {
        return { outcome: "invalid", reason: "invalid_source_plan", question: null };
      }
      const grantTarget = (input.grantTarget ?? subjectRef).trim().slice(0, 200);
      const questionId = input.questionId?.trim() || "q-" + researchDigest(
        tx.scopeRef, tx.bindingEpoch, kind, subjectRef, hypothesis, JSON.stringify(plan),
      ).slice(0, 40);
      const existing = this.#questionRow(tx, questionId);
      if (existing) return { outcome: "duplicate", reason: null, question: this.#question(tx, questionId) ?? null };
      const subjectId = "subj-" + researchDigest(tx.scopeRef, tx.bindingEpoch, kind, subjectRef).slice(0, 32);
      const subjectRow = tx.db.prepare("SELECT * FROM research_subject WHERE subject_id = ?").get(subjectId) as Row | undefined;
      if (subjectRow) {
        tx.db.prepare("UPDATE research_subject SET label = ?, updated_at = ?, version = version + 1 WHERE subject_id = ?")
          .run(label, now, subjectId);
      } else {
        tx.db.prepare(`INSERT INTO research_subject(subject_id, kind, ref, label, created_at, updated_at, version)
          VALUES (?, ?, ?, ?, ?, ?, 1)`).run(subjectId, kind, subjectRef, label, now, now);
      }
      const importance = typeof input.importance === "number" && Number.isFinite(input.importance)
        ? Math.max(0, Math.min(1, input.importance)) : 0.5;
      const excluded = [...new Set((input.excludedHypotheses ?? []).map((item) => String(item).trim()).filter(Boolean))];
      const nextDue = Number.isSafeInteger(input.nextDue) ? input.nextDue! : now;
      const priority = computePriority({
        importance, gapCount: claims.length, progress: false,
        estimatedCost: Math.min(1, plan.terms.length > 0 ? 1 : 0) + Math.min(1, plan.targets.length > 0 ? 1 : 0),
      });
      const rootQuestionId = input.rootQuestionId?.trim() || questionId;
      const parentId = input.parentId?.trim() || null;
      const gapRef = input.gapRef?.trim() || null;
      const changeReason = input.changeReason?.trim() || null;
      const revision = Number.isSafeInteger(input.revision) && (input.revision ?? 0) > 0 ? input.revision! : 1;
      const registrationId = input.registrationId?.trim() || null;
      const delegationDecisionId = input.delegationDecisionId?.trim() || null;
      const planRevision = input.planRevision?.trim() || "0";
      const planDigest = researchDigest(canonicalPlanKey(plan));
      const delegatedGrantVersion = Number.isSafeInteger(input.delegatedGrantVersion)
        ? input.delegatedGrantVersion! : null;
      tx.db.prepare(`INSERT INTO research_question(
        question_id, subject_id, hypothesis, domain, importance, single_source_ok, status, claims_json,
        round_counter, excluded_json, gap_count, gap_summary, next_due, priority_value, priority_reason,
        grant_target, grant_revision, grant_state, root_question_id, parent_id, gap_ref, change_reason,
        revision, registration_id, delegation_decision_id, plan_revision, plan_digest, delegated_grant_version,
        created_at, updated_at, version)
        VALUES (?, ?, ?, ?, ?, ?, 'open', ?, 0, ?, ?, ?, ?, ?, ?, ?, 'none', 'unchecked', ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, 1)`).run(
        questionId, subjectId, hypothesis, plan.domain, importance, input.singleSourceOk === true ? 1 : 0,
        json(claims), json(excluded), claims.length, claims.map((claim) => claim.claimRef).join(","),
        nextDue, priority, "important/gaps/cost", grantTarget, rootQuestionId, parentId, gapRef, changeReason,
        revision, registrationId, delegationDecisionId, planRevision, planDigest, delegatedGrantVersion,
        now, now,
      );
      tx.db.prepare(`INSERT INTO research_source_plan(question_id, terms_json, source_types_json, origins_json,
        source_ids_json, targets_json, read_window_json, applicable_window_json, domain, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        questionId, json(plan.terms), json(plan.sourceTypes), json(plan.origins), json(plan.sourceIds),
        json(plan.targets), plan.readWindow === null ? null : json(plan.readWindow),
        plan.applicableWindow === null ? null : json(plan.applicableWindow), plan.domain, now,
      );
      for (const claim of claims) {
        tx.db.prepare(`INSERT INTO research_claim(question_id, claim_ref, text, status, updated_at, version)
          VALUES (?, ?, ?, 'unknown', ?, 1)`).run(questionId, claim.claimRef, claim.text, now);
        this.#upsertGap(tx, questionId, `claim:${claim.claimRef}`, {
          scope: "claim", target: claim.claimRef, kind: "support", claimRef: claim.claimRef,
          reason: "support_missing", state: "open",
        }, null, now);
      }
      this.#refreshGapSummary(tx, questionId, now);
      return { outcome: "applied", reason: null, question: this.#question(tx, questionId) ?? null };
    });
  }

  // ---- W03 registration consumption (C08@2.0 / C04) ---------------------------

  /** Stable core-question id for one valid research delegation to a target. */
  delegationQuestionId(target: string): string {
    return "q-" + researchDigest(this.store.scopeRef, this.store.bindingEpoch, String(target).trim(), "research").slice(0, 40);
  }

  #prepareRegistrationPlan(
    registration: RegistrationRecord, decision: DelegationDecisionRecord | null,
    plan: ResearchRegistrationPlan | null,
  ): { ok: true; plan: ResearchRegistrationPlan; effectivePlanRevision: string } | { ok: false; reason: string } {
    if (!plan) return { ok: false, reason: "plan_unavailable" };
    if (!String(plan.hypothesis ?? "").trim()) return { ok: false, reason: "invalid_question" };
    const claims = (plan.claims ?? []).map((claim) => ({
      claimRef: String(claim.claimRef ?? "").trim(), text: String(claim.text ?? "").trim(),
    })).filter((claim) => claim.claimRef && claim.text);
    if (claims.length === 0) return { ok: false, reason: "claims_required" };
    if (new Set(claims.map((claim) => claim.claimRef)).size !== claims.length) {
      return { ok: false, reason: "duplicate_claim_ref" };
    }
    let sourcePlan: ResearchSourcePlanRecord;
    try {
      sourcePlan = this.#planFromInput(plan.sourcePlan);
    } catch {
      return { ok: false, reason: "private_owner_text" };
    }
    if (sourcePlan.origins.length === 0 || (sourcePlan.terms.length === 0 && sourcePlan.targets.length === 0)) {
      return { ok: false, reason: "invalid_source_plan" };
    }
    const pinned = registration.planRevision && registration.planRevision !== "0" ? registration.planRevision : null;
    const supplied = plan.planRevision?.trim() || null;
    if (pinned !== null && supplied !== null && pinned !== supplied) {
      return { ok: false, reason: "plan_conflict" };
    }
    const effectivePlanRevision = pinned ?? supplied ?? "p0";
    // A verified owner quote may exist only as a minimal W03 reference. The
    // public question/plan must never copy that sentence: program-built public
    // terms are fine, a raw conversation copy is not.
    const quote = normalizeKey(decision?.quoteSpan ?? "");
    const copied = (text: string): boolean => {
      const value = normalizeKey(text);
      return quote.length >= 8 && value.length > 0 && value.includes(quote);
    };
    if (copied(plan.hypothesis) || copied(plan.label ?? "")
      || claims.some((claim) => copied(claim.text))) {
      return { ok: false, reason: "private_owner_text" };
    }
    if (sourcePlan.terms.some((term) => normalizeKey(term) === quote)) {
      return { ok: false, reason: "private_owner_text" };
    }
    return {
      ok: true,
      plan: { ...plan, claims },
      effectivePlanRevision,
    };
  }

  #delegatedEquivalence(
    existing: ResearchQuestionRecord, registration: RegistrationRecord,
    plan: ResearchRegistrationPlan, effectivePlanRevision: string,
  ): string | null {
    if (existing.subjectKind !== "owner_watch" || existing.subjectRef !== registration.targetId
      || existing.grantTarget !== registration.targetId) {
      return "subject_mismatch";
    }
    const expected = new Map((plan.claims ?? []).map((claim) => [String(claim.claimRef).trim(), String(claim.text).trim()]));
    const actual = new Map(existing.claims.map((claim) => [claim.claimRef, claim.text]));
    if (expected.size !== actual.size) return "claims_mismatch";
    for (const [claimRef, text] of expected) if (actual.get(claimRef) !== text) return "claims_mismatch";
    let planRecord: ResearchSourcePlanRecord;
    try {
      planRecord = this.#planFromInput(plan.sourcePlan);
    } catch {
      return "plan_conflict";
    }
    if (existing.planDigest !== researchDigest(canonicalPlanKey(planRecord))) return "plan_conflict";
    if (existing.planRevision !== effectivePlanRevision) return "plan_conflict";
    if (existing.delegatedGrantVersion !== registration.grantRevision) return "grant_conflict";
    return null;
  }

  #consumeRegistrationTx(
    tx: LayerTx, registration: RegistrationRecord, plan: ResearchRegistrationPlan,
    effectivePlanRevision: string, decision: DelegationDecisionRecord | null,
  ): { ok: boolean; questionId?: string; planRevision?: string; reason?: string } {
    const at = tx.now();
    this.#ensure(tx);
    if (registration.scopeRef !== this.store.scopeRef || registration.bindingEpoch !== this.store.bindingEpoch) {
      throw new ResearchRegistrationAbort("identity_mismatch");
    }
    if (registration.purpose !== "research") throw new ResearchRegistrationAbort("purpose_not_research");
    if (!decision || decision.targetId !== registration.targetId || decision.purpose !== "research"
      || decision.decisionId !== registration.decisionId) {
      throw new ResearchRegistrationAbort("decision_mismatch");
    }
    if (decision.grantRevision !== null && decision.grantRevision !== registration.grantRevision) {
      throw new ResearchRegistrationAbort("grant_revision_changed");
    }
    if (registration.policyRevision !== this.store.state().policyRevision) {
      throw new ResearchRegistrationAbort("policy_revision_changed");
    }
    let candidatePlan: ResearchSourcePlanRecord;
    try {
      candidatePlan = this.#planFromInput(plan.sourcePlan);
    } catch {
      return { ok: false, reason: "private_owner_text" };
    }
    const candidate = {
      grantTarget: registration.targetId, subjectKind: "owner_watch" as const,
      subjectRef: registration.targetId, sourcePlan: candidatePlan,
    };
    const auth = this.#authorize(candidate, at);
    if (!auth.allowed) throw new ResearchRegistrationAbort(auth.reason ?? "not_authorized");
    const questionId = this.delegationQuestionId(registration.targetId);
    const existing = this.#question(tx, questionId);
    if (existing) {
      if (existing.status === "paused" || existing.status === "closed" || existing.status === "superseded") {
        throw new ResearchRegistrationAbort("question_" + existing.status);
      }
      const conflict = this.#delegatedEquivalence(existing, registration, plan, effectivePlanRevision);
      if (conflict !== null) return { ok: false, questionId: existing.questionId, reason: conflict };
      const latest = this.#authorize(existing, at);
      this.#recordGrant(tx, existing, latest, at);
      if (!latest.allowed) throw new ResearchRegistrationAbort(latest.reason ?? "not_authorized");
      return { ok: true, questionId: existing.questionId, planRevision: effectivePlanRevision };
    }
    const created = this.registerQuestion({
      questionId, subjectKind: "owner_watch", subjectRef: registration.targetId,
      label: plan.label ?? plan.hypothesis, grantTarget: registration.targetId,
      hypothesis: plan.hypothesis, importance: plan.importance, claims: plan.claims,
      sourcePlan: plan.sourcePlan, excludedHypotheses: plan.excludedHypotheses,
      singleSourceOk: plan.singleSourceOk, nextDue: plan.nextDue,
      planRevision: effectivePlanRevision, registrationId: registration.registrationId,
      delegationDecisionId: registration.decisionId, delegatedGrantVersion: registration.grantRevision,
    });
    if (created.outcome !== "applied" || !created.question) {
      return { ok: false, questionId: created.question?.questionId, reason: created.reason ?? "register_invalid" };
    }
    const inserted = this.#question(tx, questionId);
    if (!inserted) return { ok: false, reason: "register_invalid" };
    const latest = this.#authorize(inserted, at);
    if (!latest.allowed) throw new ResearchRegistrationAbort(latest.reason ?? "not_authorized");
    this.#recordGrant(tx, inserted, latest, at);
    return { ok: true, questionId, planRevision: effectivePlanRevision };
  }

  /**
   * Consume due W03 `control_registration` todos. Each registration is claimed
   * and settled through W03's `processRegistration`, and the W08 question is
   * inserted inside that same transaction callback. W03 owns leases, epochs,
   * decision/policy/grant rechecks and terminal states; W08 additionally
   * verifies its own subject/watch/interest authorization and the public plan.
   */
  processRegistrations(options: ResearchRegistrationProcessOptions): ResearchRegistrationConsumption[] {
    const controls = this.#controls;
    if (!controls) return [];
    const now = options.now ?? this.#now();
    const holder = options.holder ?? this.#registrationHolder;
    let records = controls.registrations().filter((registration) => registration.purpose === "research");
    if (options.registrationId) records = records.filter((registration) => registration.registrationId === options.registrationId);
    if (options.target) records = records.filter((registration) => registration.targetId === options.target);
    const results: ResearchRegistrationConsumption[] = [];
    for (const registration of records) {
      const base = {
        registrationId: registration.registrationId, targetId: registration.targetId,
        questionId: registration.questionId, registration,
      };
      if (registration.state === "registered") {
        results.push({ ...base, outcome: "denied", reason: "already_registered" });
        continue;
      }
      if (registration.state !== "pending" && registration.state !== "claimed"
        && registration.state !== "failed" && registration.state !== "blocked") {
        results.push({ ...base, outcome: "denied", reason: registration.state });
        continue;
      }
      if (registration.state === "claimed" && registration.claimExpiresAt !== null && registration.claimExpiresAt > now) {
        results.push({ ...base, outcome: "denied", reason: "already_claimed" });
        continue;
      }
      if (!options.registrationId && !options.target && registration.nextDue > now) {
        results.push({ ...base, outcome: "denied", reason: "not_due" });
        continue;
      }
      const questionId = this.delegationQuestionId(registration.targetId);
      const current = this.question(questionId);
      if (current && current.status !== "open" && current.status !== "waiting") {
        results.push({ ...base, questionId, outcome: "blocked", reason: "question_" + current.status });
        continue;
      }
      const decision = controls.delegationDecisions({ targetId: registration.targetId, purpose: "research" })
        .find((entry) => entry.decisionId === registration.decisionId) ?? null;
      let plan: ResearchRegistrationPlan | null = null;
      try {
        plan = options.plan(registration, decision);
      } catch {
        plan = null;
      }
      const prepared = this.#prepareRegistrationPlan(registration, decision, plan);
      if (!prepared.ok) {
        results.push({
          ...base, outcome: prepared.reason === "plan_unavailable" ? "blocked" : "failed", reason: prepared.reason,
        });
        continue;
      }
      let consumed: ReturnType<ControlBook["processRegistration"]>;
      try {
        consumed = controls.processRegistration({
          registrationId: registration.registrationId, holder, now, claimTtlMs: options.claimTtlMs,
          register: (tx, claimed) => this.#consumeRegistrationTx(
            tx, claimed, prepared.plan, prepared.effectivePlanRevision, decision,
          ),
        });
      } catch (error) {
        if (error instanceof ResearchRegistrationAbort) {
          results.push({ ...base, outcome: "blocked", reason: error.reason });
        } else {
          results.push({ ...base, outcome: "invalid", reason: "registration_failed" });
        }
        continue;
      }
      results.push({
        registrationId: registration.registrationId, targetId: registration.targetId,
        questionId: consumed.registration?.questionId ?? consumed.registerResult?.questionId ?? null,
        outcome: consumed.outcome, reason: consumed.reason ?? consumed.registerResult?.reason ?? null,
        registration: consumed.registration,
      });
    }
    return results;
  }

  // ---- claim views ------------------------------------------------------------

  #claimView(tx: LayerTx, question: ResearchQuestionRecord, claim: ResearchClaimInput): ResearchClaimRecord {
    const row = tx.db.prepare("SELECT * FROM research_claim WHERE question_id = ? AND claim_ref = ?")
      .get(question.questionId, claim.claimRef) as Row | undefined;
    const links = this.#currentSupportLinks(tx, question.questionId, claim.claimRef);
    const families: string[] = [];
    let hasRefute = false;
    let verdict: ResearchClaimVerdict = "unknown";
    for (const link of links) {
      if (link.verdict === "refutes") hasRefute = true;
      if (link.verdict === "supports" && link.originFamily && !families.includes(link.originFamily)) families.push(link.originFamily);
    }
    let status: ResearchClaimStatus = "unknown";
    if (hasRefute) {
      status = "refute"; verdict = "refutes";
    } else if (families.length >= (question.singleSourceOk ? 1 : this.#rules.supportThreshold)) {
      status = "support"; verdict = "supports";
    } else if (families.length >= 1) {
      status = "partial"; verdict = "partial";
    }
    const derivedId = row ? nullableStr(row.derived_id) : null;
    const derivedRevision = row ? nullableNum(row.derived_revision) : null;
    const groupIds: string[] = [];
    if (derivedId && derivedRevision !== null) {
      const current = tx.currentDerived(derivedId);
      if (current && current.revision === derivedRevision) groupIds.push(`${derivedId}@${derivedRevision}`);
    }
    return {
      claimRef: claim.claimRef, text: claim.text, status, verdict,
      independentFamilies: families, evidenceGroupIds: groupIds,
      derivedId, derivedRevision, updatedAt: row ? num(row.updated_at) : num(question.updatedAt),
    };
  }

  #currentSupportLinks(tx: LayerTx, questionId: string, claimRef: string): (ResearchEvidenceLink & { evidenceId: string | null; evidenceRevision: number | null })[] {
    const rows = tx.db.prepare(`SELECT * FROM research_evidence_link
      WHERE question_id = ? AND claim_ref = ? AND state = 'current' AND independent = 1`).all(questionId, claimRef) as Row[];
    return rows.map((row) => this.#linkFromRow(row)).filter((link) => this.#linkEvidenceCurrent(tx, link));
  }

  #rootId(questionId: string, canonicalUrl: string): string {
    return "research:" + researchDigest(questionId, canonicalUrl).slice(0, 40);
  }

  #linkEvidenceCurrent(tx: LayerTx, link: { questionId: string; claimRef: string; canonicalUrl: string; evidenceId: string | null; evidenceRevision: number | null; independent: boolean }): boolean {
    if (!link.independent || !link.evidenceId) return false;
    const current = tx.currentEvidenceByKey("research_source", this.#rootId(link.questionId, link.canonicalUrl),
      "research", link.questionId, link.claimRef);
    return !!current && current.id === link.evidenceId && current.revision === link.evidenceRevision
      && current.state === "current" && (current.expiresAt === null || current.expiresAt > tx.now());
  }

  // ---- gaps -------------------------------------------------------------------

  #upsertGap(
    tx: LayerTx, questionId: string, gapKey: string, input: {
      scope: string; target: string | null; kind: string; claimRef: string | null; reason: string | null;
      state: "open" | "closed";
    }, roundId: string | null, now: number,
  ): void {
    const existing = tx.db.prepare("SELECT * FROM research_gap WHERE question_id = ? AND gap_key = ?")
      .get(questionId, gapKey) as Row | undefined;
    if (existing) {
      if (input.state === "open") {
        tx.db.prepare(`UPDATE research_gap SET round_id = ?, state = 'open', reason = ?, target = ?, scope = ?,
          kind = ?, claim_ref = ?, updated_at = ?, closed_at = NULL, version = version + 1
          WHERE gap_id = ?`).run(roundId, input.reason, input.target, input.scope, input.kind, input.claimRef, now, str(existing.gap_id));
      } else {
        tx.db.prepare(`UPDATE research_gap SET state = 'closed', reason = ?, round_id = COALESCE(?, round_id),
          updated_at = ?, closed_at = COALESCE(closed_at, ?), version = version + 1 WHERE gap_id = ?`)
          .run(input.reason, roundId, now, now, str(existing.gap_id));
      }
      return;
    }
    const gapId = "gap-" + researchDigest(tx.scopeRef, tx.bindingEpoch, questionId, gapKey).slice(0, 32);
    tx.db.prepare(`INSERT INTO research_gap(gap_id, question_id, gap_key, round_id, claim_ref, scope, target, kind,
      state, reason, created_at, updated_at, closed_at, version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`).run(
      gapId, questionId, gapKey, roundId, input.claimRef, input.scope, input.target, input.kind,
      input.state, input.reason, now, now, input.state === "closed" ? now : null,
    );
  }

  #refreshGapSummary(tx: LayerTx, questionId: string, now: number): { count: number; summary: string; text: string } {
    const rows = tx.db.prepare("SELECT * FROM research_gap WHERE question_id = ? AND state = 'open' ORDER BY gap_id")
      .all(questionId) as Row[];
    const summary = rows.map((row) => {
      const target = nullableStr(row.target);
      return `${str(row.scope)}${target ? ":" + target : ""}${row.reason ? "(" + str(row.reason) + ")" : ""}`;
    }).join("; ");
    this.#setQuestion(tx, questionId, { gap_count: rows.length, gap_summary: summary, updated_at: now });
    const question = this.#question(tx, questionId);
    if (question) {
      const priority = computePriority({
        importance: question.importance, gapCount: rows.length, progress: question.substantiveRounds > 0,
        estimatedCost: (question.sourcePlan.terms.length > 0 ? 1 : 0) + (question.sourcePlan.targets.length > 0 ? 1 : 0),
      });
      this.#setQuestion(tx, questionId, { priority_value: priority });
    }
    return { count: rows.length, summary, text: summary };
  }

  // ---- authorization (W03 + W06 + own time/source checks) ---------------------

  #grantRevision(decisionGrant: GrantRecord | null, controlRevision: number): string {
    if (!decisionGrant) return "grant:none:c" + controlRevision;
    return `grant:${decisionGrant.version}:${decisionGrant.targetId}:c${controlRevision}`;
  }

  #authorize(
    question: Pick<ResearchQuestionRecord, "grantTarget" | "subjectKind" | "subjectRef" | "sourcePlan">,
    at: number,
  ): ResearchAuthorization {
    const target = question.grantTarget;
    const deny = (reason: string, kind: ResearchAuthorization["kind"], grantRevision = "grant:none", expiresAt: number | null = null): ResearchAuthorization =>
      ({ allowed: false, reason, kind, target, grantRevision, expiresAt });
    if (!this.#controls) return deny("controls_unavailable", "grant");
    if (!this.#interests && question.subjectKind !== "owner_watch") return deny("interest_book_unavailable", "subject");
    if (question.subjectKind === "lulu_own" && question.grantTarget !== question.subjectRef) {
      // Lulu's own idea never borrows an owner grant by pointing at the
      // owner's target; its grant scope is its own idea id only.
      return deny("lulu_grant_scope_mismatch", "subject");
    }
    const decision = this.#controls.evaluate({
      target, purpose: "research", now: at, scopeRef: this.store.scopeRef, bindingEpoch: this.store.bindingEpoch,
    });
    const grantRevision = this.#grantRevision(decision.grant, this.store.state().controlRevision);
    if (!decision.allowed) {
      return deny(decision.reason ?? "grant_denied", "grant", grantRevision, decision.grant?.expiresAt ?? null);
    }
    if (question.subjectKind === "owner_watch") {
      // The owner must still be watching the subject. The watch purpose is the
      // proposal's purpose; research permission itself comes from the purpose
      // matrix above, so stopping an opening watch does not by itself cancel
      // an independent research grant.
      const active = this.#controls.subscriptions().some((sub) =>
        sub.targetId === question.subjectRef && sub.state === "active"
        && (sub.expiresAt === null || sub.expiresAt > at));
      if (!active) return deny("watch_missing", "subject", grantRevision, decision.grant?.expiresAt ?? null);
    } else if (question.subjectKind === "owner_interest") {
      const current = this.#interests!.currentInterests({ subject: "owner", now: at, includeTentative: true });
      if (!current.some((interest) => interest.topicId === question.subjectRef)) {
        return deny("interest_stale", "subject", grantRevision, decision.grant?.expiresAt ?? null);
      }
    } else {
      const ideas = this.#interests!.currentOwnIdeas({ now: at });
      if (!ideas.some((idea) => idea.ideaId === question.subjectRef || idea.topicId === question.subjectRef)) {
        return deny("idea_stale", "subject", grantRevision, decision.grant?.expiresAt ?? null);
      }
    }
    if (!withinWindow(question.sourcePlan.readWindow, at)) {
      return deny("outside_read_window", "window", grantRevision, decision.grant?.expiresAt ?? null);
    }
    if (question.sourcePlan.terms.length === 0 && question.sourcePlan.targets.length === 0) {
      return deny("empty_source_plan", "plan", grantRevision, decision.grant?.expiresAt ?? null);
    }
    return { allowed: true, reason: null, kind: null, target, grantRevision, expiresAt: decision.grant?.expiresAt ?? null };
  }

  #recordGrant(tx: LayerTx, question: ResearchQuestionRecord, auth: ResearchAuthorization, at: number): void {
    const state = auth.allowed ? "valid" : auth.kind === "grant" && auth.reason === "grant_expired" ? "expired"
      : auth.kind === "grant" && (auth.reason === "grant_revoked" || auth.reason === "restricted:stop") ? "revoked" : "denied";
    const existing = tx.db.prepare("SELECT * FROM research_grant WHERE question_id = ?").get(question.questionId) as Row | undefined;
    if (!existing) {
      tx.db.prepare(`INSERT INTO research_grant(question_id, target, grant_revision, state, reason, expires_at,
        checked_at, version) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`).run(
        question.questionId, auth.target, auth.grantRevision, state, auth.reason, auth.expiresAt, at,
      );
    } else if (str(existing.grant_revision) !== auth.grantRevision || str(existing.state) !== state
      || nullableStr(existing.reason) !== auth.reason || nullableNum(existing.expires_at) !== auth.expiresAt) {
      tx.db.prepare(`UPDATE research_grant SET target = ?, grant_revision = ?, state = ?, reason = ?,
        expires_at = ?, checked_at = ?, version = version + 1 WHERE question_id = ?`).run(
        auth.target, auth.grantRevision, state, auth.reason, auth.expiresAt, at, question.questionId,
      );
    } else {
      tx.db.prepare("UPDATE research_grant SET checked_at = ? WHERE question_id = ?").run(at, question.questionId);
    }
    if (auth.allowed) {
      if (question.grantRevision !== auth.grantRevision || question.grantState !== "valid") {
        this.#setQuestion(tx, question.questionId, {
          grant_revision: auth.grantRevision, grant_state: "valid", updated_at: at,
        });
      }
    } else if (auth.kind === "grant" || auth.kind === "subject") {
      if (question.grantRevision !== "grant:none" || question.grantState !== "denied") {
        this.#setQuestion(tx, question.questionId, {
          grant_revision: "grant:none", grant_state: "denied", updated_at: at,
        });
      }
    } else if (auth.grantRevision !== "grant:none") {
      // A closed time window or an empty source plan is not a grant refusal:
      // the grant itself was valid, so keep that snapshot for the next window.
      if (question.grantRevision !== auth.grantRevision || question.grantState !== "valid") {
        this.#setQuestion(tx, question.questionId, {
          grant_revision: auth.grantRevision, grant_state: "valid", updated_at: at,
        });
      }
    } else {
      this.#setQuestion(tx, question.questionId, { updated_at: at });
    }
  }

  // ---- invalidation and forgetting --------------------------------------------

  #invalidateTx(tx: LayerTx, questionId: string, reason: string, at: number): { evidenceInvalidated: number; claimsInvalidated: number } {
    const question = this.#question(tx, questionId);
    if (!question) return { evidenceInvalidated: 0, claimsInvalidated: 0 };
    const links = tx.db.prepare("SELECT * FROM research_evidence_link WHERE question_id = ? AND state = 'current'")
      .all(questionId) as Row[];
    let evidenceInvalidated = 0;
    for (const row of links) {
      const link = this.#linkFromRow(row);
      if (link.evidenceId) {
        const current = tx.currentEvidenceByKey("research_source", this.#rootId(questionId, link.canonicalUrl),
          "research", questionId, link.claimRef);
        if (current && current.id === link.evidenceId) {
          const revoked = tx.revoke({ targetType: "evidence", targetId: link.evidenceId, reason });
          if (revoked.outcome === "applied") evidenceInvalidated += 1;
        }
      }
      tx.db.prepare("UPDATE research_evidence_link SET state = 'invalid', updated_at = ?, row_version = row_version + 1 WHERE question_id = ? AND claim_ref = ? AND canonical_url = ?")
        .run(at, questionId, link.claimRef, link.canonicalUrl);
    }
    let claimsInvalidated = 0;
    for (const claim of question.claims) {
      const result = tx.db.prepare("UPDATE research_claim SET status = 'unavailable', updated_at = ?, version = version + 1 WHERE question_id = ? AND claim_ref = ?")
        .run(at, questionId, claim.claimRef);
      if (Number(result.changes) > 0) claimsInvalidated += 1;
    }
    tx.db.prepare("UPDATE research_document SET state = 'invalid', record_json = '{}', updated_at = ?, row_version = row_version + 1 WHERE question_id = ?")
      .run(at, questionId);
    tx.db.prepare("UPDATE research_finding SET state = 'invalid', summary = '', claim_statuses_json = '[]', updated_at = ?, version = version + 1 WHERE question_id = ?")
      .run(at, questionId);
    tx.db.prepare("UPDATE research_gap SET state = 'closed', reason = ?, updated_at = ?, closed_at = COALESCE(closed_at, ?), version = version + 1 WHERE question_id = ? AND state = 'open'")
      .run(reason, at, at, questionId);
    if (question.openRoundId) {
      this.#setRound(tx, question.openRoundId, {
        status: "revoked", outcome: "revoked", finished_at: at, next_reason: reason,
      });
      tx.db.prepare("DELETE FROM research_cursor WHERE question_id = ?").run(questionId);
      this.#setQuestion(tx, questionId, {
        open_round_id: null, cursor: null, cursor_round_id: null,
      });
    }
    const events = tx.db.prepare("SELECT * FROM research_reputation_event WHERE question_id = ? AND state = 'current'")
      .all(questionId) as Row[];
    const affected = new Set<string>();
    for (const event of events) {
      affected.add(str(event.source_id));
      tx.db.prepare("UPDATE research_reputation_event SET state = 'invalid', updated_at = ?, version = version + 1 WHERE event_id = ?")
        .run(at, str(event.event_id));
    }
    for (const sourceId of affected) this.#recomputeReputationTx(tx, sourceId, at);
    // A closed/superseded/paused question must not be resurrected into a
    // schedulable state by losing its authorization. Its current evidence,
    // claims and findings are invalidated and `grant_state` becomes `revoked`
    // (so a later sweep does not repeat the invalidation), while its terminal
    // or paused status is preserved. Open/waiting questions keep the existing
    // waiting-for-a-new-grant behavior.
    const preserveStatus = question.status === "closed" || question.status === "superseded" || question.status === "paused";
    this.#setQuestion(tx, questionId, {
      ...(preserveStatus ? {} : {
        status: "waiting", next_trigger: "grant", next_due: at + this.#rules.grantRetryMs,
      }),
      next_reason: reason,
      grant_state: "revoked", grant_revision: "grant:none", last_reason: reason, updated_at: at,
    });
    this.#refreshGapSummary(tx, questionId, at);
    tx.db.prepare(`INSERT INTO research_invalidation(question_id, reason, at, seq, evidence_invalidated, claims_invalidated)
      VALUES (?, ?, ?, ?, ?, ?)`).run(questionId, reason, at, this.store.state().revocationSeq, evidenceInvalidated, claimsInvalidated);
    return { evidenceInvalidated, claimsInvalidated };
  }

  invalidateQuestion(questionId: string, reason: string): { outcome: "applied" | "invalid"; reason: string; evidenceInvalidated: number; claimsInvalidated: number } {
    return this.store.transaction((tx) => {
      this.#ensure(tx);
      if (!this.#question(tx, questionId)) return { outcome: "invalid", reason: "unknown_question", evidenceInvalidated: 0, claimsInvalidated: 0 };
      const result = this.#invalidateTx(tx, questionId, reason, tx.now());
      return { outcome: "applied", reason, ...result };
    });
  }

  /** Mark a question explicitly paused (e.g. owner removed research permission). */
  pauseQuestion(questionId: string, reason: string, at = this.#now()): boolean {
    return this.store.transaction((tx) => {
      this.#ensure(tx);
      const question = this.#question(tx, questionId);
      if (!question) return false;
      if (question.status === "closed" || question.status === "superseded" || question.status === "paused") return false;
      this.#setQuestion(tx, questionId, {
        status: "paused", next_reason: reason, next_trigger: "manual", next_due: at + this.#rules.strategyWaitMs,
        last_reason: reason, updated_at: at,
      });
      this.#evolutionTx(tx, {
        rootQuestionId: question.rootQuestionId, questionId, action: "pause", parentId: question.parentId,
        gapRef: question.gapRef, relatedIds: [], changeReason: reason, revision: question.revision,
        actor: "w08", at,
      });
      return true;
    });
  }

  // ---- question evolution (C08@2.0, decision 05) ------------------------------

  #evolutionTx(tx: LayerTx, input: {
    rootQuestionId: string; questionId: string; action: string; parentId?: string | null;
    gapRef?: string | null; relatedIds?: readonly string[]; changeReason?: string | null;
    revision: number; actor?: string | null; at: number;
  }): void {
    tx.db.prepare(`INSERT INTO research_evolution(root_question_id, question_id, action, parent_id, gap_ref,
      related_ids_json, change_reason, revision, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.rootQuestionId, input.questionId, input.action, input.parentId ?? null, input.gapRef ?? null,
      json(input.relatedIds ?? []), input.changeReason ?? null, input.revision, input.actor ?? null, input.at,
    );
  }

  evolution(questionId?: string): ResearchEvolutionRecord[] {
    if (!hasResearchSchema(this.store.db)) return [];
    return this.store.transaction((tx) => {
      if (questionId) {
        const question = this.#question(tx, questionId);
        if (!question) return [];
        const rows = tx.db.prepare(`SELECT * FROM research_evolution WHERE root_question_id = ?
          ORDER BY id`).all(question.rootQuestionId) as Row[];
        return rows.map((row) => ({
          id: num(row.id), rootQuestionId: str(row.root_question_id), questionId: str(row.question_id),
          action: str(row.action), parentId: nullableStr(row.parent_id), gapRef: nullableStr(row.gap_ref),
          relatedIds: parseJson<string[]>(row.related_ids_json, []), changeReason: nullableStr(row.change_reason),
          revision: num(row.revision), actor: nullableStr(row.actor), createdAt: num(row.created_at),
        }));
      }
      const rows = tx.db.prepare("SELECT * FROM research_evolution ORDER BY id").all() as Row[];
      return rows.map((row) => ({
        id: num(row.id), rootQuestionId: str(row.root_question_id), questionId: str(row.question_id),
        action: str(row.action), parentId: nullableStr(row.parent_id), gapRef: nullableStr(row.gap_ref),
        relatedIds: parseJson<string[]>(row.related_ids_json, []), changeReason: nullableStr(row.change_reason),
        revision: num(row.revision), actor: nullableStr(row.actor), createdAt: num(row.created_at),
      }));
    });
  }

  #replacePlanTx(tx: LayerTx, questionId: string, plan: ResearchSourcePlanRecord, at: number): void {
    tx.db.prepare(`UPDATE research_source_plan SET terms_json = ?, source_types_json = ?, origins_json = ?,
      source_ids_json = ?, targets_json = ?, read_window_json = ?, applicable_window_json = ?, domain = ?,
      updated_at = ? WHERE question_id = ?`).run(
      json(plan.terms), json(plan.sourceTypes), json(plan.origins), json(plan.sourceIds), json(plan.targets),
      plan.readWindow === null ? null : json(plan.readWindow),
      plan.applicableWindow === null ? null : json(plan.applicableWindow), plan.domain, at, questionId,
    );
  }

  #recordFitsPlan(record: ResearchSourceRecord, plan: ResearchSourcePlanRecord): boolean {
    if (!plan.origins.includes(record.origin)) return false;
    if (plan.sourceIds.length > 0 && !plan.sourceIds.includes(record.sourceId)) return false;
    if (!plan.sourceTypes.includes(record.sourceType)) return false;
    if (plan.applicableWindow !== null) {
      const stamp = record.applicableAt ?? record.publishedAt;
      if (stamp === null || stamp < plan.applicableWindow.from || stamp > plan.applicableWindow.to) return false;
    }
    return true;
  }

  /** Copy already-current source records/evidence into a derived/merged
   *  question and recompute its claim support under its own W01 subject. */
  #transferEvidenceTx(tx: LayerTx, target: ResearchQuestionRecord, sourceQuestionIds: readonly string[], at: number): void {
    const docs = new Map<string, Row>();
    for (const questionId of new Set(sourceQuestionIds)) {
      const rows = tx.db.prepare("SELECT * FROM research_document WHERE question_id = ? AND state = 'current'")
        .all(questionId) as Row[];
      for (const row of rows) {
        const url = str(row.canonical_url);
        if (!url) continue;
        const existing = docs.get(url);
        if (!existing || num(row.updated_at) > num(existing.updated_at)) docs.set(url, row);
      }
    }
    // Reconcile any links the destination already held before its plan was
    // narrowed/merged. Evidence outside the destination scope is revoked and
    // its link invalidated so an old parent finding cannot survive a split.
    const existingLinks = tx.db.prepare(`SELECT * FROM research_evidence_link
      WHERE question_id = ? AND state = 'current'`).all(target.questionId) as Row[];
    for (const row of existingLinks) {
      const link = this.#linkFromRow(row);
      const doc = tx.db.prepare("SELECT record_json FROM research_document WHERE question_id = ? AND canonical_url = ?")
        .get(target.questionId, link.canonicalUrl) as Row | undefined;
      const docRecord = doc ? parseJson<ResearchSourceRecord | null>(doc.record_json, null) : null;
      if (docRecord && this.#recordFitsPlan(docRecord, target.sourcePlan)) continue;
      this.#revokeLinkEvidenceTx(tx, link, at);
      tx.db.prepare(`UPDATE research_evidence_link SET state = 'invalid', updated_at = ?, row_version = row_version + 1
        WHERE question_id = ? AND claim_ref = ? AND canonical_url = ?`)
        .run(at, target.questionId, link.claimRef, link.canonicalUrl);
    }
    const records: ResearchSourceRecord[] = [];
    const items: ResearchSourceItem[] = [];
    for (const row of docs.values()) {
      const record = parseJson<ResearchSourceRecord | null>(row.record_json, null);
      if (!record || !record.canonicalUrl) continue;
      if (!this.#recordFitsPlan(record, target.sourcePlan)) continue;
      records.push(record);
      items.push({
        state: "found", canonicalUrl: record.canonicalUrl, sourceId: record.sourceId,
        originFamily: record.originFamily, sourceType: record.sourceType, record, reason: null, cursor: null,
        verifiedVersion: record.version, previousVersion: null, comparison: "found", usable: true,
        invalidatesDraft: false,
      });
    }
    if (records.length === 0) return;
    this.#acceptRecordsTx(tx, target, null, records, items, at);
    const views = target.claims.map((claim) => this.#claimView(tx, target, claim));
    if (views.some((view) => view.status !== "unknown")) {
      this.#upsertFindingTx(tx, target.questionId, null, views, at);
    }
  }

  #supersedeTx(tx: LayerTx, question: ResearchQuestionRecord, input: {
    reason: string; changeReason: string; mergedInto?: string | null;
    invalidateFindings: boolean; at: number;
  }): void {
    if (question.openRoundId) {
      const round = this.#roundRow(tx, question.openRoundId);
      if (round && (str(round.status) === "started" || str(round.status) === "incomplete")) {
        this.#setRound(tx, question.openRoundId, {
          status: "revoked", outcome: "revoked", finished_at: input.at, next_reason: input.reason,
          cursor_after: null,
        });
      }
    }
    tx.db.prepare("DELETE FROM research_cursor WHERE question_id = ?").run(question.questionId);
    if (input.invalidateFindings) {
      tx.db.prepare(`UPDATE research_finding SET state = 'invalid', summary = '', claim_statuses_json = '[]',
        updated_at = ?, version = version + 1 WHERE question_id = ?`).run(input.at, question.questionId);
    }
    tx.db.prepare("UPDATE research_gap SET state = 'closed', reason = ?, updated_at = ?, closed_at = COALESCE(closed_at, ?), version = version + 1 WHERE question_id = ? AND state = 'open'")
      .run(input.reason, input.at, input.at, question.questionId);
    this.#setQuestion(tx, question.questionId, {
      status: "superseded", merged_into: input.mergedInto ?? null, closed_at: input.at,
      open_round_id: null, cursor: null, cursor_round_id: null, next_trigger: "superseded",
      next_reason: input.reason, last_reason: input.reason, change_reason: input.changeReason,
      revision: question.revision + 1, updated_at: input.at,
    });
    this.#refreshGapSummary(tx, question.questionId, input.at);
  }

  /** Withdraw a still-pending/claimed W03 todo that belongs to a finished or
   *  superseded question. A registration already pointing at another question
   *  is left untouched. */
  #withdrawPendingRegistrationTx(tx: LayerTx, question: ResearchQuestionRecord, at: number, reason: string): string | null {
    if (!this.#controls) return null;
    const registration = this.#controls.registrationForTarget(question.grantTarget);
    if (!registration) return null;
    if (registration.state !== "pending" && registration.state !== "claimed") return registration.state;
    if (registration.questionId !== null && registration.questionId !== question.questionId) return registration.state;
    if (registration.state === "claimed") {
      const direct = settleRegistrationInTransaction(tx, {
        registrationId: registration.registrationId, claimEpoch: registration.claimEpoch,
        state: "withdrawn", reason, now: at,
      });
      if (direct.outcome === "settled") return direct.registration?.state ?? null;
    }
    const claimed = claimRegistrationInTransaction(tx, {
      registrationId: registration.registrationId, holder: "w08-evolution", now: at,
    });
    if (claimed.outcome !== "claimed" || !claimed.registration) return claimed.registration?.state ?? registration.state;
    const settled = settleRegistrationInTransaction(tx, {
      registrationId: registration.registrationId, claimEpoch: claimed.registration.claimEpoch,
      state: "withdrawn", reason, now: at,
    });
    return settled.registration?.state ?? null;
  }

  /**
   * Split by evidence gaps. Derived questions must narrow the parent's public
   * scope and claims, share the same root, have unique root+gap and form no
   * cycle. The parent stops being scheduled; children share its root fairness
   * slot and W04 budget.
   */
  splitQuestion(questionId: string, input: ResearchSplitInput): ResearchEvolutionResult {
    try {
      return this.store.transaction((tx) => {
        this.#ensure(tx);
        const now = input.now ?? tx.now();
        const parent = this.#question(tx, questionId);
        if (!parent) return { outcome: "invalid", reason: "unknown_question", questionIds: [] };
        if (parent.status !== "open" && parent.status !== "waiting") {
          return { outcome: "denied", reason: "question_not_active", questionIds: [] };
        }
        const auth = this.#authorize(parent, now);
        this.#recordGrant(tx, parent, auth, now);
        if (!auth.allowed) {
          // A split is a new handoff; revoked/expired work is never revived.
          return { outcome: "denied", reason: auth.reason ?? "not_authorized", questionIds: [] };
        }
        const reason = input.reason?.trim();
        if (!reason) return { outcome: "invalid", reason: "change_reason_required", questionIds: [] };
        if (!input.children || input.children.length === 0) {
          return { outcome: "invalid", reason: "children_required", questionIds: [] };
        }
        const rootId = parent.rootQuestionId || parent.questionId;
        const gapRefs = new Set<string>();
        const prepared: {
          child: ResearchSplitInput["children"][number]; childId: string;
          claims: ResearchClaimInput[]; plan: ResearchSourcePlanRecord;
        }[] = [];
        for (const child of input.children) {
          const gapRef = String(child.gapRef ?? "").trim();
          if (!gapRef) return { outcome: "invalid", reason: "gap_ref_required", questionIds: [] };
          if (gapRefs.has(gapRef)) return { outcome: "denied", reason: "duplicate_split_gap", questionIds: [] };
          gapRefs.add(gapRef);
          const existingGap = tx.db.prepare(
            "SELECT question_id FROM research_question WHERE root_question_id = ? AND gap_ref = ?",
          ).get(rootId, gapRef) as Row | undefined;
          if (existingGap) {
            return { outcome: "duplicate", reason: "duplicate_split", questionIds: [str(existingGap.question_id)] };
          }
          const claims = (child.claims ?? parent.claims).map((claim) => ({
            claimRef: String(claim.claimRef ?? "").trim(), text: String(claim.text ?? "").trim(),
          })).filter((claim) => claim.claimRef && claim.text);
          if (claims.length === 0) return { outcome: "invalid", reason: "claims_required", questionIds: [] };
          if (new Set(claims.map((claim) => claim.claimRef)).size !== claims.length) {
            return { outcome: "invalid", reason: "duplicate_claim_ref", questionIds: [] };
          }
          for (const claim of claims) {
            const parentClaim = parent.claims.find((entry) => entry.claimRef === claim.claimRef);
            if (!parentClaim || parentClaim.text !== claim.text) {
              return { outcome: "denied", reason: "scope_widening", questionIds: [] };
            }
          }
          if (child.singleSourceOk === true && !parent.singleSourceOk) {
            return { outcome: "denied", reason: "scope_widening", questionIds: [] };
          }
          let plan: ResearchSourcePlanRecord;
          try {
            plan = this.#planFromInput(child.sourcePlan);
          } catch {
            return { outcome: "invalid", reason: "private_owner_text", questionIds: [] };
          }
          if (plan.origins.length === 0 || (plan.terms.length === 0 && plan.targets.length === 0)) {
            return { outcome: "invalid", reason: "invalid_source_plan", questionIds: [] };
          }
          const narrowing = planNarrowingError(parent.sourcePlan, plan);
          if (narrowing !== null) return { outcome: "denied", reason: narrowing, questionIds: [] };
          const childId = child.questionId?.trim()
            || "q-" + researchDigest(tx.scopeRef, tx.bindingEpoch, rootId, parent.questionId, gapRef).slice(0, 40);
          if (childId === parent.questionId) return { outcome: "denied", reason: "cycle", questionIds: [] };
          const seen = new Set<string>();
          let cursor: string | null = parent.questionId;
          while (cursor) {
            if (cursor === childId) return { outcome: "denied", reason: "cycle", questionIds: [] };
            if (seen.has(cursor)) return { outcome: "denied", reason: "cycle", questionIds: [] };
            seen.add(cursor);
            cursor = this.#question(tx, cursor)?.parentId ?? null;
          }
          if (this.#question(tx, childId)) {
            return { outcome: "denied", reason: "question_conflict", questionIds: [] };
          }
          prepared.push({ child, childId, claims, plan });
        }
        const revision = Number.isSafeInteger(input.revision) && (input.revision ?? 0) > 0
          ? input.revision! : parent.revision + 1;
        const childIds: string[] = [];
        for (const item of prepared) {
          const gapRef = String(item.child.gapRef).trim();
          const created = this.registerQuestion({
            questionId: item.childId, subjectKind: parent.subjectKind, subjectRef: parent.subjectRef,
            label: item.child.label ?? parent.label, grantTarget: parent.grantTarget,
            hypothesis: item.child.hypothesis, importance: item.child.importance ?? parent.importance,
            claims: item.claims, sourcePlan: item.child.sourcePlan,
            excludedHypotheses: item.child.excludedHypotheses ?? parent.excludedHypotheses,
            singleSourceOk: item.child.singleSourceOk === true, nextDue: item.child.nextDue,
            rootQuestionId: rootId, parentId: parent.questionId, gapRef,
            changeReason: item.child.changeReason ?? reason, revision, planRevision: parent.planRevision,
          });
          if (created.outcome !== "applied" || !created.question) {
            throw new ResearchEvolutionAbort(created.reason ?? "child_invalid");
          }
          const childId = created.question.questionId;
          childIds.push(childId);
          this.#transferEvidenceTx(tx, created.question, [parent.questionId], now);
          const current = this.#question(tx, childId);
          if (current) {
            const childAuth = this.#authorize(current, now);
            this.#recordGrant(tx, current, childAuth, now);
          }
          this.#evolutionTx(tx, {
            rootQuestionId: rootId, questionId: childId, action: "split", parentId: parent.questionId,
            gapRef, relatedIds: [parent.questionId], changeReason: item.child.changeReason ?? reason,
            revision, actor: "w08", at: now,
          });
        }
        this.#supersedeTx(tx, parent, {
          reason: "split:" + [...gapRefs].join(","), changeReason: reason, invalidateFindings: true, at: now,
        });
        this.#evolutionTx(tx, {
          rootQuestionId: rootId, questionId: parent.questionId, action: "split", parentId: parent.parentId,
          gapRef: parent.gapRef, relatedIds: childIds, changeReason: reason, revision: parent.revision,
          actor: "w08", at: now,
        });
        return {
          outcome: "applied", reason: null, questionIds: childIds,
          questions: childIds.map((id) => this.#question(tx, id)!).filter(Boolean),
        };
      });
    } catch (error) {
      if (error instanceof ResearchEvolutionAbort) return { outcome: "invalid", reason: error.reason, questionIds: [] };
      throw error;
    }
  }

  /**
   * Merge compatible questions into the primary. Subject and grant target
   * must match, evidence scope is the intersection of all plans and claim
   * refs must not conflict. Old ids/sources stay traceable; absorbed
   * questions stop being scheduled and their stale findings are invalidated.
   */
  mergeQuestions(primaryQuestionId: string, input: ResearchMergeInput): ResearchEvolutionResult {
    try {
      return this.store.transaction((tx) => {
        this.#ensure(tx);
        const now = input.now ?? tx.now();
        const primary = this.#question(tx, primaryQuestionId);
        if (!primary) return { outcome: "invalid", reason: "unknown_question", questionIds: [] };
        const reason = input.reason?.trim();
        if (!reason) return { outcome: "invalid", reason: "change_reason_required", questionIds: [] };
        const ids = [...new Set((input.questionIds ?? []).map((id) => String(id).trim()).filter(Boolean))]
          .filter((id) => id !== primaryQuestionId);
        if (ids.length === 0) return { outcome: "invalid", reason: "merge_questions_required", questionIds: [] };
        const members: ResearchQuestionRecord[] = [primary];
        for (const id of ids) {
          const member = this.#question(tx, id);
          if (!member) return { outcome: "invalid", reason: "unknown_question", questionIds: [] };
          members.push(member);
        }
        for (const member of members) {
          if (member.status !== "open" && member.status !== "waiting") {
            return { outcome: "denied", reason: "question_not_active", questionIds: [] };
          }
          const auth = this.#authorize(member, now);
          this.#recordGrant(tx, member, auth, now);
          if (!auth.allowed) return { outcome: "denied", reason: auth.reason ?? "not_authorized", questionIds: [] };
          if (member.subjectKind !== primary.subjectKind || member.subjectRef !== primary.subjectRef) {
            return { outcome: "denied", reason: "subject_mismatch", questionIds: [] };
          }
          if (member.grantTarget !== primary.grantTarget) {
            return { outcome: "denied", reason: "grant_scope_mismatch", questionIds: [] };
          }
        }
        const mergedPlan = mergeCompatiblePlans(members.map((member) => member.sourcePlan));
        if (!mergedPlan.ok) return { outcome: "denied", reason: mergedPlan.reason, questionIds: [] };
        const claimMap = new Map<string, string>();
        for (const member of members) for (const claim of member.claims) {
          const existing = claimMap.get(claim.claimRef);
          if (existing !== undefined && existing !== claim.text) {
            return { outcome: "denied", reason: "claim_conflict", questionIds: [] };
          }
          claimMap.set(claim.claimRef, claim.text);
        }
        if (claimMap.size === 0) return { outcome: "invalid", reason: "claims_required", questionIds: [] };
        const claims: ResearchClaimInput[] = [...claimMap].map(([claimRef, text]) => ({ claimRef, text }));
        const singleSourceOk = members.every((member) => member.singleSourceOk);
        const importance = Math.max(...members.map((member) => member.importance));
        const excluded = [...new Set(members.flatMap((member) => member.excludedHypotheses))];
        const revision = Math.max(...members.map((member) => member.revision)) + 1;
        this.#replacePlanTx(tx, primary.questionId, mergedPlan.plan, now);
        tx.db.prepare(`UPDATE research_question SET domain = ?, importance = ?, single_source_ok = ?,
          claims_json = ?, excluded_json = ?, change_reason = ?, revision = ?, status = 'waiting',
          next_due = ?, next_reason = 'merged', next_trigger = 'merge', last_reason = 'merged',
          updated_at = ?, version = version + 1 WHERE question_id = ?`).run(
          mergedPlan.plan.domain, importance, singleSourceOk ? 1 : 0, json(claims), json(excluded),
          reason, revision, now, now, primary.questionId,
        );
        const mergedQuestion = this.#question(tx, primary.questionId)!;
        this.#transferEvidenceTx(tx, mergedQuestion, members.map((member) => member.questionId), now);
        this.#refreshGapSummary(tx, primary.questionId, now);
        for (const member of members.slice(1)) {
          this.#supersedeTx(tx, member, {
            reason: "merged_into:" + primary.questionId, changeReason: "merged",
            mergedInto: primary.questionId, invalidateFindings: true, at: now,
          });
          this.#evolutionTx(tx, {
            rootQuestionId: member.rootQuestionId, questionId: member.questionId, action: "merge",
            parentId: member.parentId, gapRef: member.gapRef, relatedIds: [primary.questionId],
            changeReason: reason, revision: member.revision, actor: "w08", at: now,
          });
        }
        this.#evolutionTx(tx, {
          rootQuestionId: primary.rootQuestionId, questionId: primary.questionId, action: "merge",
          parentId: primary.parentId, gapRef: primary.gapRef, relatedIds: ids, changeReason: reason,
          revision, actor: "w08", at: now,
        });
        const questionIds = [primary.questionId, ...ids];
        return {
          outcome: "applied", reason: null, questionIds,
          questions: questionIds.map((id) => this.#question(tx, id)!).filter(Boolean),
        };
      });
    } catch (error) {
      if (error instanceof ResearchEvolutionAbort) return { outcome: "invalid", reason: error.reason, questionIds: [] };
      throw error;
    }
  }

  /** Resume a paused question only after the current grant/subject permission
   *  is re-verified. A revoked or expired delegation never resumes. */
  resumeQuestion(questionId: string, options: ResearchResumeOptions = {}): { outcome: "applied" | "denied" | "invalid"; reason: string | null } {
    return this.store.transaction((tx) => {
      this.#ensure(tx);
      const now = options.now ?? tx.now();
      const question = this.#question(tx, questionId);
      if (!question) return { outcome: "invalid", reason: "unknown_question" };
      if (question.status !== "paused") return { outcome: "denied", reason: "not_paused" };
      const auth = this.#authorize(question, now);
      this.#recordGrant(tx, question, auth, now);
      if (!auth.allowed) {
        this.#setQuestion(tx, questionId, {
          next_reason: auth.reason, last_reason: auth.reason, updated_at: now,
        });
        return { outcome: "denied", reason: auth.reason ?? "not_authorized" };
      }
      this.#setQuestion(tx, questionId, {
        status: "waiting", next_reason: "resumed", next_trigger: "resume", next_due: now,
        last_reason: "resumed", updated_at: now,
      });
      this.#evolutionTx(tx, {
        rootQuestionId: question.rootQuestionId, questionId, action: "resume", parentId: question.parentId,
        gapRef: question.gapRef, relatedIds: [], changeReason: "resumed", revision: question.revision,
        actor: "w08", at: now,
      });
      return { outcome: "applied", reason: null };
    });
  }

  /** Finish a question: cancel its open round, clear its cursor, close open
   *  gaps and withdraw a still-pending W03 handoff. Late results are rejected
   *  by the round finalizer because the question is no longer active. */
  finishQuestion(questionId: string, input: { reason?: string; now?: number } = {}): ResearchEvolutionResult {
    return this.store.transaction((tx) => {
      this.#ensure(tx);
      const now = input.now ?? tx.now();
      const question = this.#question(tx, questionId);
      if (!question) return { outcome: "invalid", reason: "unknown_question", questionIds: [] };
      if (question.status === "closed") return { outcome: "duplicate", reason: "already_closed", questionIds: [questionId] };
      if (question.status === "superseded") return { outcome: "denied", reason: "question_superseded", questionIds: [] };
      const reason = input.reason?.trim() || "finished";
      this.#withdrawPendingRegistrationTx(tx, question, now, "question_finished");
      if (question.openRoundId) {
        this.#setRound(tx, question.openRoundId, {
          status: "revoked", outcome: "revoked", finished_at: now, next_reason: "question_finished",
          cursor_after: null,
        });
      }
      tx.db.prepare("DELETE FROM research_cursor WHERE question_id = ?").run(questionId);
      tx.db.prepare(`UPDATE research_gap SET state = 'closed', reason = ?, updated_at = ?,
        closed_at = COALESCE(closed_at, ?), version = version + 1 WHERE question_id = ? AND state = 'open'`)
        .run(reason, now, now, questionId);
      this.#setQuestion(tx, questionId, {
        status: "closed", closed_at: now, open_round_id: null, cursor: null, cursor_round_id: null,
        next_reason: reason, next_trigger: "finish", last_reason: reason, change_reason: reason,
        revision: question.revision + 1, updated_at: now,
      });
      this.#refreshGapSummary(tx, questionId, now);
      this.#evolutionTx(tx, {
        rootQuestionId: question.rootQuestionId, questionId, action: "finish", parentId: question.parentId,
        gapRef: question.gapRef, relatedIds: [], changeReason: reason, revision: question.revision + 1,
        actor: "w08", at: now,
      });
      return {
        outcome: "applied", reason: null, questionIds: [questionId],
        questions: [this.#question(tx, questionId)!].filter(Boolean),
      };
    });
  }

  /**
   * A new version of the same core question at a normal review. Permission is
   * re-verified; a revoked/expired/cancelled delegation never revives. The
   * public source scope and claims can only narrow. Grant expiry/review dates
   * are never changed here (no background renewal).
   */
  reviseQuestion(questionId: string, input: ResearchReviseInput): ResearchEvolutionResult {
    try {
      return this.store.transaction((tx) => {
        this.#ensure(tx);
        const now = input.now ?? tx.now();
        const question = this.#question(tx, questionId);
        if (!question) return { outcome: "invalid", reason: "unknown_question", questionIds: [] };
        if (question.status === "closed" || question.status === "superseded") {
          return { outcome: "denied", reason: "question_not_active", questionIds: [] };
        }
        if (question.status !== "open" && question.status !== "waiting") {
          return { outcome: "denied", reason: "question_not_active", questionIds: [] };
        }
        const auth = this.#authorize(question, now);
        this.#recordGrant(tx, question, auth, now);
        if (!auth.allowed) return { outcome: "denied", reason: auth.reason ?? "not_authorized", questionIds: [] };
        const reason = input.reason?.trim();
        if (!reason) return { outcome: "invalid", reason: "change_reason_required", questionIds: [] };
        let claims = question.claims;
        const hadClaims = input.claims !== undefined;
        if (input.claims) {
          claims = input.claims.map((claim) => ({
            claimRef: String(claim.claimRef ?? "").trim(), text: String(claim.text ?? "").trim(),
          })).filter((claim) => claim.claimRef && claim.text);
          if (claims.length === 0) return { outcome: "invalid", reason: "claims_required", questionIds: [] };
          if (new Set(claims.map((claim) => claim.claimRef)).size !== claims.length) {
            return { outcome: "invalid", reason: "duplicate_claim_ref", questionIds: [] };
          }
          for (const claim of claims) {
            const previous = question.claims.find((entry) => entry.claimRef === claim.claimRef);
            if (!previous || previous.text !== claim.text) {
              return { outcome: "denied", reason: "scope_widening", questionIds: [] };
            }
          }
        }
        let plan = question.sourcePlan;
        if (input.sourcePlan) {
          try {
            plan = this.#planFromInput(input.sourcePlan);
          } catch {
            return { outcome: "invalid", reason: "private_owner_text", questionIds: [] };
          }
          if (plan.origins.length === 0 || (plan.terms.length === 0 && plan.targets.length === 0)) {
            return { outcome: "invalid", reason: "invalid_source_plan", questionIds: [] };
          }
          const narrowing = planNarrowingError(question.sourcePlan, plan);
          if (narrowing !== null) return { outcome: "denied", reason: narrowing, questionIds: [] };
        }
        const hypothesis = input.hypothesis?.trim() || question.hypothesis;
        const importance = typeof input.importance === "number" && Number.isFinite(input.importance)
          ? Math.max(0, Math.min(1, input.importance)) : question.importance;
        const excluded = input.excludedHypotheses === undefined
          ? question.excludedHypotheses
          : [...new Set(input.excludedHypotheses.map((item) => String(item).trim()).filter(Boolean))];
        this.#setQuestion(tx, questionId, {
          hypothesis, domain: plan.domain, importance, claims_json: json(claims),
          excluded_json: json(excluded), change_reason: reason, revision: question.revision + 1,
          updated_at: now,
        });
        if (input.sourcePlan) this.#replacePlanTx(tx, questionId, plan, now);
        const updatedQuestion = this.#question(tx, questionId)!;
        if (hadClaims) {
          const retained = new Set(claims.map((claim) => claim.claimRef));
          const removed = question.claims.filter((claim) => !retained.has(claim.claimRef));
          for (const claim of removed) {
            const links = tx.db.prepare(`SELECT * FROM research_evidence_link
              WHERE question_id = ? AND claim_ref = ? AND state = 'current'`).all(questionId, claim.claimRef) as Row[];
            for (const row of links) {
              const link = this.#linkFromRow(row);
              this.#revokeLinkEvidenceTx(tx, link, now);
              tx.db.prepare(`UPDATE research_evidence_link SET state = 'invalid', updated_at = ?, row_version = row_version + 1
                WHERE question_id = ? AND claim_ref = ? AND canonical_url = ?`)
                .run(now, questionId, claim.claimRef, link.canonicalUrl);
            }
            tx.db.prepare("DELETE FROM research_claim WHERE question_id = ? AND claim_ref = ?").run(questionId, claim.claimRef);
            tx.db.prepare(`UPDATE research_gap SET state = 'closed', reason = 'claim_removed', updated_at = ?,
              closed_at = COALESCE(closed_at, ?), version = version + 1
              WHERE question_id = ? AND claim_ref = ? AND state = 'open'`).run(now, now, questionId, claim.claimRef);
          }
          // Rebuild each retained claim and the current finding from only the
          // remaining support links so no removed content stays in the summary.
          for (const claim of updatedQuestion.claims) this.#rebuildClaimTx(tx, updatedQuestion, claim, now);
          const liveClaims = updatedQuestion.claims.map((claim) => this.#claimView(tx, updatedQuestion, claim));
          this.#upsertFindingTx(tx, questionId, updatedQuestion.openRoundId ?? null, liveClaims, now, true);
        }
        this.#refreshGapSummary(tx, questionId, now);
        this.#evolutionTx(tx, {
          rootQuestionId: question.rootQuestionId, questionId, action: "revise", parentId: question.parentId,
          gapRef: question.gapRef, relatedIds: [], changeReason: reason, revision: question.revision + 1,
          actor: "w08", at: now,
        });
        return {
          outcome: "applied", reason: null, questionIds: [questionId],
          questions: [this.#question(tx, questionId)!].filter(Boolean),
        };
      });
    } catch (error) {
      if (error instanceof ResearchEvolutionAbort) return { outcome: "invalid", reason: error.reason, questionIds: [] };
      throw error;
    }
  }

  // ---- reputation -------------------------------------------------------------

  #recordLaterResultsTx(tx: LayerTx, records: readonly ResearchSourceRecord[], questionId: string | null, at: number): string[] {
    const reopened: string[] = [];
    for (const record of records) {
      for (const result of record.laterResults) {
        if (!isReputationEligibleLaterResult(result)) continue;
        const sourceId = record.sourceId.trim();
        if (!sourceId) continue;
        const weight = reputationWeight(result.kind);
        const eventId = "rep-" + researchDigest(tx.scopeRef, tx.bindingEpoch, sourceId, result.id).slice(0, 32);
        const existing = tx.db.prepare("SELECT * FROM research_reputation_event WHERE event_id = ?").get(eventId) as Row | undefined;
        if (!existing) {
          tx.db.prepare(`INSERT INTO research_reputation_event(event_id, source_id, origin_family, result_id, kind,
            observed_at, weight, state, question_id, created_at, updated_at, version)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'current', ?, ?, ?, 1)`).run(
            eventId, sourceId, record.originFamily, result.id, result.kind, result.observedAt, weight,
            questionId, at, at,
          );
        } else if (str(existing.state) !== "current" || num(existing.weight) !== weight) {
          tx.db.prepare(`UPDATE research_reputation_event SET state = 'current', weight = ?, kind = ?, origin_family = ?,
            observed_at = ?, question_id = COALESCE(?, question_id), updated_at = ?, version = version + 1 WHERE event_id = ?`).run(
            weight, result.kind, record.originFamily, result.observedAt, questionId, at, eventId,
          );
        }
        this.#recomputeReputationTx(tx, sourceId, at);
        if (REPUTATION_NEGATIVE.has(normalizeKey(result.kind))) {
          const rows = tx.db.prepare(`SELECT DISTINCT q.* FROM research_question AS q
            JOIN research_evidence_link AS l ON l.question_id = q.question_id
            WHERE q.status = 'closed' AND (l.source_id = ? OR l.origin_family = ?)`).all(sourceId, record.originFamily) as Row[];
          for (const row of rows) {
            const question = this.#question(tx, str(row.question_id));
            if (!question) continue;
            const trigger = normalizeKey(result.kind) === "retraction" || normalizeKey(result.kind) === "withdrawn"
              || normalizeKey(result.kind) === "withdrawal" || normalizeKey(result.kind) === "撤稿"
              ? "retraction" : "errata";
            if (this.#reopenTx(tx, question, trigger, at)) reopened.push(question.questionId);
          }
        }
      }
    }
    return reopened;
  }

  #recomputeReputationTx(tx: LayerTx, sourceId: string, at: number): void {
    const rows = tx.db.prepare("SELECT weight, origin_family FROM research_reputation_event WHERE source_id = ? AND state = 'current'")
      .all(sourceId) as Row[];
    const weights = rows.map((row) => num(row.weight));
    const score = reputationScore(weights);
    const positive = weights.filter((weight) => weight > 0).length;
    const negative = weights.filter((weight) => weight < 0).length;
    const originFamily = rows.length > 0 ? nullableStr(rows[0]!.origin_family) : null;
    const milli = score === null ? null : Math.round(score * 1000);
    const existing = tx.db.prepare("SELECT * FROM research_source_reputation WHERE source_id = ?").get(sourceId) as Row | undefined;
    if (!existing) {
      tx.db.prepare(`INSERT INTO research_source_reputation(source_id, origin_family, score_milli, events, positive,
        negative, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`).run(
        sourceId, originFamily, milli, weights.length, positive, negative, at,
      );
    } else {
      tx.db.prepare(`UPDATE research_source_reputation SET origin_family = ?, score_milli = ?, events = ?, positive = ?,
        negative = ?, updated_at = ?, version = version + 1 WHERE source_id = ?`).run(
        originFamily, milli, weights.length, positive, negative, at, sourceId,
      );
    }
  }

  /**
   * Feed already-verified later results from W07 records into the reputation
   * ledger. Preferences, no-reply, silence and reposts never count even when a
   * producer wrongly marks them verified.
   */
  recordLaterResults(records: readonly ResearchSourceRecord[], options: { questionId?: string | null } = {}): {
    outcome: "applied"; events: number; reopened: string[];
  } {
    return this.store.transaction((tx) => {
      this.#ensure(tx);
      const before = (tx.db.prepare("SELECT count(*) AS n FROM research_reputation_event").get() as Row | undefined);
      const reopened = this.#recordLaterResultsTx(tx, records, options.questionId ?? null, tx.now());
      const after = (tx.db.prepare("SELECT count(*) AS n FROM research_reputation_event").get() as Row | undefined);
      return { outcome: "applied", events: num(after?.n) - num(before?.n), reopened };
    });
  }

  /**
   * Apply a fresh source record obtained by a recheck to every question that
   * currently holds a document for this canonical URL. Claims, support links,
   * W01 evidence and the current finding are recomputed from the fresh
   * qualification; an old affirmative finding is never silently retained.
   * No new access, reputation or publisher admission is created here.
   */
  revalidateSource(record: ResearchSourceRecord, options: { questionIds?: readonly string[]; now?: number } = {}): {
    outcome: "applied" | "invalid"; reason: string | null; questionIds: string[];
  } {
    if (!record || !record.canonicalUrl || !record.version || !record.sourceId) {
      return { outcome: "invalid", reason: "invalid_source_record", questionIds: [] };
    }
    return this.store.transaction((tx) => {
      this.#ensure(tx);
      const now = options.now ?? tx.now();
      const ids = options.questionIds
        ? [...new Set(options.questionIds)]
        : (tx.db.prepare(
          "SELECT DISTINCT question_id FROM research_document WHERE state = 'current' AND canonical_url = ?",
        ).all(record.canonicalUrl) as Row[]).map((row) => str(row.question_id));
      const affected: string[] = [];
      for (const questionId of ids) {
        const question = this.#question(tx, questionId);
        if (!question) continue;
        const doc = tx.db.prepare(
          "SELECT record_json FROM research_document WHERE question_id = ? AND canonical_url = ? AND state = 'current'",
        ).get(questionId, record.canonicalUrl) as { readonly record_json?: unknown } | undefined;
        if (!doc || typeof doc.record_json !== "string") continue;
        const previous = parseJson<ResearchSourceRecord | null>(doc.record_json, null);
        const qualificationChanged = previous === null || !sameSourceQualification(previous, record);
        const item: ResearchSourceItem = {
          state: "found", canonicalUrl: record.canonicalUrl, sourceId: record.sourceId,
          originFamily: record.originFamily, sourceType: record.sourceType, record,
          reason: qualificationChanged ? "source_qualification_changed" : "source_changed", cursor: null,
          verifiedVersion: record.version, previousVersion: previous?.version ?? null,
          comparison: "changed", usable: true, invalidatesDraft: true,
        };
        this.#acceptRecordsTx(tx, question, null, [record], [item], now);
        const views = question.claims.map((claim) => this.#claimView(tx, question, claim));
        this.#upsertFindingTx(tx, questionId, null, views, now, true);
        affected.push(questionId);
      }
      return affected.length > 0
        ? { outcome: "applied" as const, reason: null, questionIds: affected }
        : { outcome: "invalid" as const, reason: "no_matching_source", questionIds: [] };
    });
  }

  // ---- close / reopen ---------------------------------------------------------

  #reopenCheck(tx: LayerTx, question: ResearchQuestionRecord, trigger: string, at: number): string | null {
    if (question.status !== "closed") return "not_closed";
    if (question.subjectKind !== "owner_watch") return "only_owner_watch_reopens";
    if (trigger !== "errata" && trigger !== "retraction" && trigger !== "counter_evidence") return "invalid_reopen_trigger";
    if (!this.#controls) return "controls_unavailable";
    const active = this.#controls.subscriptions().some((sub) =>
      sub.targetId === question.subjectRef && sub.state === "active"
      && (sub.expiresAt === null || sub.expiresAt > at));
    if (!active) return "watch_missing";
    const decision = this.#controls.evaluate({
      target: question.grantTarget, purpose: "research", now: at,
      scopeRef: this.store.scopeRef, bindingEpoch: this.store.bindingEpoch,
    });
    if (!decision.allowed) return decision.reason ?? "grant_denied";
    return null;
  }

  #reopenTx(tx: LayerTx, question: ResearchQuestionRecord, trigger: string, at: number): boolean {
    const refusal = this.#reopenCheck(tx, question, trigger, at);
    if (refusal !== null) return false;
    this.#setQuestion(tx, question.questionId, {
      status: "open", reopen_reason: trigger, closed_at: null, next_due: at, next_reason: "reopen_" + trigger,
      next_trigger: "reopen", stall_count: 0, updated_at: at,
    });
    tx.db.prepare(`INSERT INTO research_strategy_review(review_id, question_id, round_id, trigger, stall_count,
      decision, reason, finding, remaining_gap, next_reason, next_due, created_at, version)
      VALUES (?, ?, NULL, 'reopen', 0, 'change_source', ?, NULL, ?, ?, ?, ?, 1)`).run(
      "review-" + researchDigest(tx.scopeRef, tx.bindingEpoch, question.questionId, "reopen", trigger, at).slice(0, 32),
      question.questionId, `owner_watch_and_grant_valid:${trigger}`, question.gapSummary, "reopen_" + trigger, at, at,
    );
    return true;
  }

  reopenQuestion(questionId: string, input: { trigger: string }): { outcome: "applied" | "denied" | "invalid"; reason: string | null } {
    return this.store.transaction((tx) => {
      this.#ensure(tx);
      const question = this.#question(tx, questionId);
      if (!question) return { outcome: "invalid", reason: "unknown_question" };
      const refusal = this.#reopenCheck(tx, question, input.trigger, tx.now());
      if (refusal !== null) return { outcome: "denied", reason: refusal };
      this.#reopenTx(tx, question, input.trigger, tx.now());
      return { outcome: "applied", reason: null };
    });
  }

  #closeTx(tx: LayerTx, questionId: string, at: number, finding: string | null, reason: string): void {
    void finding;
    const question = this.#question(tx, questionId);
    if (question) this.#withdrawPendingRegistrationTx(tx, question, at, "question_finished");
    tx.db.prepare("DELETE FROM research_cursor WHERE question_id = ?").run(questionId);
    tx.db.prepare(`UPDATE research_gap SET state = 'closed', reason = ?, updated_at = ?,
      closed_at = COALESCE(closed_at, ?), version = version + 1 WHERE question_id = ? AND state = 'open'`)
      .run(reason, at, at, questionId);
    this.#setQuestion(tx, questionId, {
      status: "closed", closed_at: at, next_reason: reason, next_trigger: "closed",
      next_due: at + this.#rules.strategyWaitMs, last_reason: reason, change_reason: reason,
      revision: (question?.revision ?? 0) + 1, open_round_id: null, cursor: null, cursor_round_id: null,
      updated_at: at,
    });
    if (question) this.#evolutionTx(tx, {
      rootQuestionId: question.rootQuestionId, questionId, action: "finish", parentId: question.parentId,
      gapRef: question.gapRef, relatedIds: [], changeReason: reason, revision: question.revision + 1,
      actor: "strategy", at,
    });
  }

  // ---- cycle ------------------------------------------------------------------

  abort(): void {
    this.#current?.abort();
  }

  /** Session reset: abort in-flight work; W03/W06 revoke old grants so the next sweep invalidates. */
  sessionReset(): void {
    this.#current?.abort();
  }

  async cycle(signal?: AbortSignal): Promise<ResearchCycleResult> {
    if (signal?.aborted) return { wake: "cancelled", steps: [], reasons: ["aborted"] };
    const controller = new AbortController();
    this.#current = controller;
    const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    const steps: ResearchStepResult[] = [];
    const reasons: string[] = [];
    const registrations: ResearchRegistrationConsumption[] = [];
    try {
      this.#begin();
      const now = this.#now();
      this.#recoverInterrupted(now);
      if (this.#controls && this.#registrationPlan) {
        // C08@2.0: registration handoffs are consumed after startup recovery
        // and before normal scheduling. W03 owns the claim/lease/settle; W08
        // inserts the question inside that same transaction callback.
        registrations.push(...this.processRegistrations({ now, plan: this.#registrationPlan }));
        reasons.push(...registrations.map((entry) => "registration:" + entry.outcome));
      }
      this.#sweepUnauthorized(now);
      const due = this.#due(now, steps);
      if (due.length === 0) {
        return {
          wake: steps.length > 0 || registrations.some((entry) => entry.outcome === "registered") ? "processed" : "idle",
          steps, reasons: reasons.length > 0 || registrations.length > 0
            ? reasons : steps.map((step) => step.reason ?? step.action),
          registrations,
        };
      }
      let processed = 0;
      const servedRoots = new Set<string>();
      for (let index = 0; index < due.length; index += 1) {
        if (combined.aborted) { reasons.push("aborted"); break; }
        if (processed >= this.#rules.maxQuestionsPerWake) { reasons.push("wake_cap"); break; }
        const rootId = due[index]!.question.rootQuestionId || due[index]!.question.questionId;
        // Derived children share their root's fairness opportunity: at most
        // one member of a root group takes an external step per wake. The
        // sibling stays due for the next wake and the independent question
        // still gets its own step.
        if (servedRoots.has(rootId)) continue;
        const remaining = this.#remaining();
        if (remaining.externalRead !== null && remaining.externalRead <= 0) {
          for (const rest of due.slice(index)) {
            this.#blockForBudget(rest.question.questionId, "budget_wait", "external_read_exhausted", now, remaining.dayEndsAt);
            steps.push({
              questionId: rest.question.questionId, roundId: null, action: "budget", outcome: null,
              reason: "external_read_exhausted", externalBudgetRefs: [], modelCalls: 0, progress: false,
            });
          }
          reasons.push("budget_external_read");
          break;
        }
        const step = await this.#runQuestion(due[index]!, combined, remaining);
        if (step) {
          steps.push(step);
          servedRoots.add(rootId);
        }
        processed += 1;
      }
      return { wake: steps.length > 0 || registrations.some((entry) => entry.outcome === "registered") ? "processed" : "idle", steps, reasons, registrations };
    } catch (error) {
      if (combined.aborted) return { wake: "cancelled", steps, reasons: ["aborted"] };
      return { wake: steps.length > 0 ? "processed" : "idle", steps, reasons: ["cycle_failed"], registrations };
    } finally {
      if (this.#current === controller) this.#current = undefined;
    }
  }

  #begin(): void {
    this.store.transaction((tx) => {
      this.#ensure(tx);
      ensureBudget(tx, this.#budget);
      tx.db.prepare("UPDATE research_meta SET revision = revision + 1, updated_at = ? WHERE id = 1").run(tx.now());
    });
  }

  #remaining(): { externalRead: number | null; researchModel: number | null; dayEndsAt: number | null; dayId: string | null } {
    return this.store.transaction((tx) => {
      const u = usage(tx, {}, this.#budget);
      return {
        externalRead: u.byMeter.external_read.remaining,
        researchModel: u.byMeter.research_model.remaining,
        dayEndsAt: u.day?.endsAt ?? null,
        dayId: u.dayId ?? null,
      };
    });
  }

  #recoverInterrupted(now: number): void {
    this.store.transaction((tx) => {
      const rows = tx.db.prepare("SELECT * FROM research_round WHERE status = 'started'").all() as Row[];
      for (const row of rows) {
        const roundId = str(row.round_id);
        const questionId = str(row.question_id);
        this.#setRound(tx, roundId, {
          status: "interrupted", outcome: "interrupted", finished_at: now, next_reason: "interrupted",
          cursor_after: null,
        });
        tx.db.prepare("DELETE FROM research_cursor WHERE question_id = ?").run(questionId);
        this.#setQuestion(tx, questionId, {
          open_round_id: null, cursor: null, cursor_round_id: null, last_reason: "interrupted",
          next_reason: "interrupted", next_trigger: "source", next_due: now + this.#rules.incompleteRetryMs,
          updated_at: now,
        });
      }
    });
  }

  #sweepUnauthorized(now: number): void {
    this.store.transaction((tx) => {
      // Every question that still has a valid grant snapshot is re-authorized,
      // including closed/superseded/paused ones: a later stop/revocation/
      // expiry must invalidate their current evidence, claims and findings,
      // not just stop new reads. Questions without a valid grant (already
      // revoked/denied/expired or never authorized) are not selected again, so
      // a repeated sweep or replay is idempotent. A still-valid closed
      // question only has its grant revision refreshed when needed.
      const rows = tx.db.prepare("SELECT * FROM research_question WHERE grant_state = 'valid'").all() as Row[];
      for (const row of rows) {
        const question = this.#question(tx, str(row.question_id));
        if (!question) continue;
        const auth = this.#authorize(question, now);
        if (auth.allowed) {
          if (auth.grantRevision !== question.grantRevision) {
            // A renewed grant changes the authorization version. A saved
            // cursor from the old version must not be resumed.
            if (question.openRoundId) {
              this.#setRound(tx, question.openRoundId, {
                status: "failed", outcome: "not_authorized", finished_at: now,
                next_reason: "grant_revision_changed", cursor_after: null,
              });
              tx.db.prepare("DELETE FROM research_cursor WHERE question_id = ?").run(question.questionId);
              this.#setQuestion(tx, question.questionId, {
                open_round_id: null, cursor: null, cursor_round_id: null, updated_at: now,
              });
            }
            this.#recordGrant(tx, { ...question, grantRevision: auth.grantRevision }, auth, now);
          }
          continue;
        }
        if (auth.kind === "grant" || auth.kind === "subject") {
          this.#recordGrant(tx, question, auth, now);
          this.#invalidateTx(tx, question.questionId, auth.reason ?? "not_authorized", now);
        }
      }
    });
  }

  #due(now: number, steps: ResearchStepResult[]): { question: ResearchQuestionRecord; auth: ResearchAuthorization }[] {
    const rows = this.questions().filter((question) =>
      (question.status === "open" || question.status === "waiting") && question.nextDue <= now);
    rows.sort(compareDue);
    const due: { question: ResearchQuestionRecord; auth: ResearchAuthorization }[] = [];
    for (const question of rows) {
      const outcome = this.store.transaction((tx) => {
        const current = this.#question(tx, question.questionId);
        if (!current || (current.status !== "open" && current.status !== "waiting") || current.nextDue > now) {
          return { skipped: true as const };
        }
        const auth = this.#authorize(current, now);
        this.#recordGrant(tx, current, auth, now);
        if (!auth.allowed) {
          if (auth.kind === "grant" || auth.kind === "subject") {
            const hasCurrent = !!tx.db.prepare("SELECT 1 AS ok FROM research_evidence_link WHERE question_id = ? AND state = 'current' LIMIT 1")
              .get(current.questionId);
            if (current.grantState === "valid" || hasCurrent) {
              // A live permission was lost: invalidate old evidence and claims.
              this.#invalidateTx(tx, current.questionId, auth.reason ?? "not_authorized", now);
            } else {
              // Never authorized (or already denied): record the refusal, no content to revoke.
              this.#setQuestion(tx, current.questionId, {
                status: "waiting", next_reason: auth.reason, last_reason: auth.reason, next_trigger: "grant",
                next_due: now + this.#rules.grantRetryMs, grant_state: "denied", grant_revision: "grant:none",
                updated_at: now,
              });
            }
          } else {
            this.#setQuestion(tx, current.questionId, {
              next_reason: auth.reason, last_reason: auth.reason,
              next_trigger: auth.kind === "window" ? "window" : auth.kind === "plan" ? "plan" : "grant",
              next_due: auth.kind === "window" ? this.#windowNextDue(current, now) : now + this.#rules.grantRetryMs,
              updated_at: now,
            });
          }
        }
        return { skipped: false as const, question: current, auth };
      });
      if (outcome.skipped) continue;
      if (!outcome.auth.allowed) {
        steps.push({
          questionId: question.questionId, roundId: null, action: outcome.auth.kind === "window" ? "wait" : "denied",
          outcome: "not_authorized", reason: outcome.auth.reason, externalBudgetRefs: [], modelCalls: 0, progress: false,
        });
        continue;
      }
      due.push({ question: outcome.question, auth: outcome.auth });
    }
    return due;
  }

  #windowNextDue(question: ResearchQuestionRecord, now: number): number {
    const window = question.sourcePlan.readWindow;
    if (!window) return now + this.#rules.grantRetryMs;
    if (now < window.from) return window.from;
    return now + this.#rules.incompleteRetryMs;
  }

  #blockForBudget(questionId: string, trigger: string, reason: string, now: number, dayEndsAt: number | null): void {
    this.store.transaction((tx) => {
      const question = this.#question(tx, questionId);
      if (!question) return;
      this.#setQuestion(tx, questionId, {
        saved_priority: question.priorityValue, saved_reason: reason, priority_position: question.priorityPosition,
        next_reason: reason, last_reason: reason, next_trigger: trigger,
        next_due: dayEndsAt !== null ? dayEndsAt : nextLocalMidnight(this.store.state().timeZone, now),
        updated_at: now,
      });
    });
  }

  // ---- one question step ------------------------------------------------------

  #pendingTargets(tx: LayerTx, question: ResearchQuestionRecord): ResearchPendingTarget[] {
    const pending: ResearchPendingTarget[] = [];
    for (const target of question.sourcePlan.targets) {
      const doc = tx.db.prepare("SELECT * FROM research_document WHERE question_id = ? AND canonical_url = ? AND state = 'current'")
        .get(question.questionId, target.canonicalUrl) as Row | undefined;
      const openGap = tx.db.prepare(`SELECT 1 AS ok FROM research_gap WHERE question_id = ? AND state = 'open'
        AND scope = 'article' AND target = ? LIMIT 1`).get(question.questionId, target.canonicalUrl);
      if (!doc || openGap) {
        pending.push({
          canonicalUrl: target.canonicalUrl, sourceType: target.sourceType, sourceId: target.sourceId ?? null,
          known: doc ? parseJson<ResearchSourceRecord | null>(doc.record_json, null) : null,
        });
      }
    }
    return pending;
  }

  #searchFeasible(question: ResearchQuestionRecord, at: number): boolean {
    if (question.sourcePlan.terms.length === 0) return false;
    if (question.searchAttempts === 0 || question.lastSearchAt === null) return true;
    return question.lastSearchAt + this.#rules.searchRefreshMs <= at;
  }

  #localAction(tx: LayerTx, question: ResearchQuestionRecord, at: number): { action: "search" | "read" | "none"; pending: ResearchPendingTarget[] } {
    const pending = this.#pendingTargets(tx, question);
    const feasibleSearch = this.#searchFeasible(question, at);
    if (feasibleSearch) return { action: "search", pending };
    if (pending.length > 0) return { action: "read", pending };
    return { action: "none", pending };
  }

  async #runQuestion(
    item: { question: ResearchQuestionRecord; auth: ResearchAuthorization },
    signal: AbortSignal,
    remaining: { externalRead: number | null; researchModel: number | null; dayEndsAt: number | null; dayId: string | null },
  ): Promise<ResearchStepResult | null> {
    const now = this.#now();
    // Decide the action and create (or resume) the bounded round.
    const setup: QuestionSetup = this.store.transaction((tx): QuestionSetup => {
      const question = this.#question(tx, item.question.questionId);
      if (!question) return { kind: "skip" as const };
      if (question.status !== "open" && question.status !== "waiting") return { kind: "skip" as const };
      const auth = this.#authorize(question, now);
      if (!auth.allowed) return { kind: "denied" as const, auth };
      let roundId = question.openRoundId;
      let resume = false;
      let roundRow: Row | undefined;
      let plan: ResearchSourceCheckPlanDraft | null = null;
      if (roundId && question.cursor && question.cursorRoundId === roundId) {
        roundRow = this.#roundRow(tx, roundId);
        const storedPlan = roundRow ? parseJson<ResearchSourceCheckPlanDraft | null>(roundRow.plan_json, null) : null;
        if (roundRow && storedPlan && str(roundRow.grant_revision) === auth.grantRevision) {
          resume = true;
          plan = storedPlan;
        } else if (roundRow) {
          // The authorization version changed (or the plan is unusable): the old
          // cursor must not be resumed under a different grant.
          this.#setRound(tx, roundId, {
            status: "failed", outcome: "not_authorized", finished_at: now,
            next_reason: "grant_revision_changed", cursor_after: null,
          });
          tx.db.prepare("DELETE FROM research_cursor WHERE question_id = ?").run(question.questionId);
          this.#setQuestion(tx, question.questionId, {
            open_round_id: null, cursor: null, cursor_round_id: null, updated_at: now,
          });
          roundId = null;
        }
      } else if (roundId) {
        roundRow = this.#roundRow(tx, roundId);
        const storedPlan = roundRow ? parseJson<ResearchSourceCheckPlanDraft | null>(roundRow.plan_json, null) : null;
        if (roundRow && storedPlan && !question.cursor) {
          resume = true;
          plan = storedPlan;
        } else {
          roundId = null;
        }
      }
      if (!resume || !roundId || !plan) {
        const local = this.#localAction(tx, question, now);
        if (local.action === "none") {
          // No feasible authorized next step. Never start an automatic round.
          this.#setQuestion(tx, question.questionId, { updated_at: now });
          const fresh = this.#question(tx, question.questionId) ?? question;
          return {
            kind: "no_step", auth, question: fresh,
            unresolved: fresh.claims.some((claim) => {
              const view = this.#claimView(tx, fresh, claim);
              return view.status !== "support" && view.status !== "refute";
            }),
            allResolved: fresh.claims.every((claim) => {
              const view = this.#claimView(tx, fresh, claim);
              return view.status === "support" || view.status === "refute";
            }),
          };
        }
        const nextNumber = question.roundCounter + 1;
        roundId = "r-" + researchDigest(tx.scopeRef, tx.bindingEpoch, question.questionId, nextNumber).slice(0, 32);
        const draft: ResearchSourceCheckPlanDraft = {
          action: local.action,
          query: local.action === "search" && question.sourcePlan.terms.length > 0
            ? { terms: [...question.sourcePlan.terms], sourceTypes: [...question.sourcePlan.sourceTypes],
                origins: [...question.sourcePlan.origins],
                applicableWindow: question.sourcePlan.applicableWindow }
            : undefined,
          targets: local.action === "read" ? local.pending.map((target) => ({
            canonicalUrl: target.canonicalUrl, sourceType: target.sourceType, sourceId: target.sourceId ?? null,
            known: target.known ?? null,
          })) : undefined,
          known: local.action === "read" ? Object.fromEntries(local.pending.filter((target) => target.known)
            .map((target) => [target.canonicalUrl, target.known!])) : undefined,
          maxReads: this.#rules.maxReadsPerRound,
        };
        plan = draft;
        tx.db.prepare(`INSERT INTO research_round(round_id, question_id, round_number, status, outcome, subject,
          grant_revision, claim_ids_json, source_plan_json, plan_json, cursor_before, excluded_json, gap_json,
          budget_refs_json, started_at, items_json, version)
          VALUES (?, ?, ?, 'started', 'not_authorized', ?, ?, ?, ?, ?, ?, ?, '[]', '[]', ?, '[]', 1)`).run(
          roundId, question.questionId, nextNumber, question.subjectRef, auth.grantRevision,
          json(question.claims.map((claim) => claim.claimRef)),
          json(local.action === "search" ? question.sourcePlan.terms.map((term) => "term:" + term)
            : local.pending.map((target) => target.canonicalUrl)),
          json(plan), question.cursor ?? null, json(question.excludedHypotheses), now,
        );
        this.#setQuestion(tx, question.questionId, {
          round_counter: nextNumber, open_round_id: roundId, cursor: null, cursor_round_id: null,
          search_attempts: question.searchAttempts + (local.action === "search" ? 1 : 0),
          last_search_at: local.action === "search" ? now : question.lastSearchAt,
          opportunities: question.opportunities + 1, last_opportunity_at: now, updated_at: now,
        });
      } else if (roundId) {
        this.#setRound(tx, roundId, { status: "started", outcome: "not_authorized", finished_at: null });
        this.#setQuestion(tx, question.questionId, {
          opportunities: question.opportunities + 1, last_opportunity_at: now, updated_at: now,
        });
      }
      return { kind: "ready" as const, auth, roundId, plan: plan!, question: this.#question(tx, question.questionId) ?? question };
    });
    if (setup.kind === "skip") return null;
    if (setup.kind === "denied") {
      return {
        questionId: item.question.questionId, roundId: null,
        action: setup.auth.kind === "window" ? "wait" : "denied", outcome: "not_authorized",
        reason: setup.auth.reason, externalBudgetRefs: [], modelCalls: 0, progress: false,
      };
    }
    if (setup.kind === "no_step") {
      const pendingQuestion = setup.question;
      if (!pendingQuestion) return null;
      if (setup.allResolved || setup.unresolved) {
        const reviewed = await this.#strategyReview(pendingQuestion.questionId, null, "no_feasible_plan", signal);
        this.#notifyReflection({
          questionId: pendingQuestion.questionId, subjectRef: pendingQuestion.subjectRef, roundId: null,
          outcome: reviewed.outcome, reason: reviewed.reason, trigger: "no_feasible_plan",
          progress: reviewed.progress,
        });
        return reviewed;
      }
      return null;
    }
    const { auth, roundId } = setup;
    const question = setup.question;
    if (!question) return null;
    // W05 compute advice chooses among feasible actions; it cannot authorize,
    // bypass a grant, or force a stop when the host has an authorized plan.
    let plan = setup.plan;
    if (this.#compute) {
      const advised = await this.#computePlan(question, roundId, auth, remaining, now, signal);
      if (advised === "search" && plan.action !== "search") {
        const feasible = this.#searchFeasible(question, now);
        if (feasible) {
          plan = {
            ...plan, action: "search",
            query: {
              terms: [...question.sourcePlan.terms], sourceTypes: [...question.sourcePlan.sourceTypes],
              origins: [...question.sourcePlan.origins], applicableWindow: question.sourcePlan.applicableWindow,
            },
            targets: undefined, known: undefined,
          };
        }
      } else if (advised === "read" && plan.action !== "read") {
        const targets = this.store.transaction((tx) => {
          this.#ensure(tx);
          return this.#pendingTargets(tx, question);
        });
        if (targets.length > 0) {
          plan = {
            ...plan, action: "read",
            query: undefined,
            targets: targets.map((target) => ({ canonicalUrl: target.canonicalUrl, sourceType: target.sourceType, sourceId: target.sourceId ?? null, known: target.known ?? null })),
            known: Object.fromEntries(targets.filter((target) => target.known).map((target) => [target.canonicalUrl, target.known!])),
          };
        }
      }
    }
    this.store.transaction((tx) => {
      this.#setRound(tx, roundId, {
        plan_json: json(plan), source_plan_json: json(plan.action === "search"
          ? (plan.query?.terms ?? []).map((term) => "term:" + term)
          : (plan.targets ?? []).map((target) => target.canonicalUrl)),
      });
    });
    // Re-check authorization immediately before the external call.
    const checkAuth = this.store.transaction((tx) => {
      const current = this.#question(tx, question.questionId);
      if (!current) return { allowed: false, reason: "unknown_question", kind: "grant" as const };
      if (current.status !== "open" && current.status !== "waiting") {
        return { allowed: false, reason: "question_inactive", kind: "plan" as const };
      }
      const latest = this.#authorize(current, this.#now());
      this.#recordGrant(tx, current, latest, this.#now());
      if (!latest.allowed) this.#invalidateTx(tx, current.questionId, latest.reason ?? "not_authorized", this.#now());
      return latest;
    });
    if (!checkAuth.allowed) {
      this.#finishRound(tx => this.#setRound(tx, roundId, {
        status: "revoked", outcome: "revoked", finished_at: this.#now(), next_reason: checkAuth.reason,
        cursor_after: null,
      }));
      this.store.transaction((tx) => this.#setQuestion(tx, question.questionId, {
        open_round_id: null, cursor: null, cursor_round_id: null, next_reason: checkAuth.reason,
        next_trigger: "grant", next_due: this.#now() + this.#rules.grantRetryMs, last_reason: checkAuth.reason,
        updated_at: this.#now(),
      }));
      return {
        questionId: question.questionId, roundId, action: "source", outcome: "revoked",
        reason: checkAuth.reason, externalBudgetRefs: [], modelCalls: 0, progress: false,
      };
    }
    const context: ResearchSourceContext = {
      questionId: question.questionId, subject: question.subjectRef, subjectKind: question.subjectKind,
      subjectRef: question.subjectRef, label: question.label, grantTarget: question.grantTarget,
      grantRevision: auth.grantRevision, domain: question.domain, plan: question.sourcePlan,
      invocationId: randomUUID(),
    };
    const checkPlan: ResearchSourceCheckPlanForPort = {
      ...plan,
      questionId: question.questionId, roundId, subject: question.subjectRef,
      grantRevision: auth.grantRevision, claimIds: question.claims.map((claim) => claim.claimRef),
      excludedHypotheses: [...question.excludedHypotheses],
      cursor: question.cursor ?? null,
    };
    let group: ResearchSourceGroup;
    try {
      const port = this.#sources(context);
      group = await port.check(checkPlan, signal);
    } catch {
      // Abort/interrupt: do not write any late content and do not replay.
      const aborted = signal.aborted;
      this.store.transaction((tx) => {
        this.#setRound(tx, roundId, {
          status: aborted ? "interrupted" : "failed", outcome: aborted ? "interrupted" : "source_error",
          finished_at: this.#now(), next_reason: aborted ? "aborted" : "reader_failed", cursor_after: null,
        });
        tx.db.prepare("DELETE FROM research_cursor WHERE question_id = ?").run(question.questionId);
        this.#setQuestion(tx, question.questionId, {
          open_round_id: null, cursor: null, cursor_round_id: null, last_reason: aborted ? "aborted" : "reader_failed",
          next_reason: aborted ? "aborted" : "reader_failed", next_trigger: "source",
          next_due: this.#now() + this.#rules.incompleteRetryMs, updated_at: this.#now(),
        });
      });
      return {
        questionId: question.questionId, roundId, action: "source", outcome: aborted ? "interrupted" : "source_error",
        reason: aborted ? "aborted" : "reader_failed", externalBudgetRefs: [], modelCalls: 0, progress: false,
      };
    }
    const applied = await this.#applyGroup(question, roundId, auth, group, now, signal);
    this.#notifyReflection({
      questionId: question.questionId, subjectRef: question.subjectRef, roundId,
      outcome: applied.outcome, reason: applied.reason, trigger: null, progress: applied.progress,
      grantRevision: auth.grantRevision,
    });
    return applied;
  }

  #notifyReflection(input: {
    questionId: string; subjectRef: string; roundId: string | null;
    outcome: ResearchRoundReflectionInput["outcome"]; reason: string | null;
    trigger: ResearchRoundReflectionInput["trigger"]; progress: boolean; grantRevision?: string | null;
  }): void {
    if (!this.#reflection?.afterRound) return;
    try {
      this.#reflection.afterRound({
        questionId: input.questionId, subjectRef: input.subjectRef, roundId: input.roundId,
        outcome: input.outcome, reason: input.reason, trigger: input.trigger,
        progress: input.progress, grantRevision: input.grantRevision ?? null,
        occurredAt: this.#now(),
      });
    } catch {
      // Reflection is advice and must never break a research cycle.
    }
  }

  #finishRound(fn: (tx: LayerTx) => void): void {
    this.store.transaction(fn);
  }

  async #computePlan(
    question: ResearchQuestionRecord, roundId: string, auth: ResearchAuthorization,
    remaining: { externalRead: number | null; researchModel: number | null }, now: number, signal: AbortSignal,
  ): Promise<ResearchPlanAdvice["action"] | null> {
    const compute = this.#compute;
    if (!compute || !compute.available("research.plan")) return null;
    const safe = (prefix: string, value: string): string => prefix + researchDigest(value).slice(0, 16);
    const statusFor = (status: ResearchClaimStatus): "supported" | "refuted" | "unknown" => {
      if (status === "support") return "supported";
      if (status === "refute") return "refuted";
      return "unknown";
    };
    const claims = this.store.transaction((tx) => {
      const current = this.#question(tx, question.questionId);
      if (!current) return [];
      return current.claims.map((claim) => ({
        claim_ref: safe("c_", claim.claimRef), status: statusFor(this.#claimView(tx, current, claim).status),
      }));
    });
    const gaps = this.gaps(question.questionId, { openOnly: true }).slice(0, 8).map((gap, index) => ({
      gap_ref: safe("g_", gap.gapId + index), claim_ref: safe("c_", gap.claimRef ?? question.claims[0]?.claimRef ?? "none"),
      kind: gap.scope === "claim" ? "independent" : "primary",
    }));
    const attempts = this.rounds(question.questionId).slice(-16).flatMap((round) =>
      round.items.slice(0, 4).map((entry) => ({
        tool_ref: "tool_" + researchDigest(entry.sourceId ?? "source").slice(0, 12),
        target_ref: "target_" + researchDigest(entry.canonicalUrl ?? "none").slice(0, 12),
        outcome: entry.state === "found" ? "ok" : entry.state === "unchanged" ? "ok" : entry.state === "no_match" ? "empty"
          : entry.state === "incomplete" ? "unknown" : "failed",
      })));
    const payload = {
      as_of: now, question_ref: safe("q_", question.questionId), claims, gaps,
      excluded: question.excludedHypotheses.slice(0, 8), attempts: attempts.slice(0, 16),
      remaining_budget: {
        external_read: remaining.externalRead === null ? 1_000_000 : Math.max(0, remaining.externalRead),
        research_model: remaining.researchModel === null ? 1_000_000 : Math.max(0, remaining.researchModel),
      },
    };
    try {
      const result: ResearchComputeAdvice = await compute.submit({
        operation: "research.plan", jobId: "compute_" + researchDigest(roundId).slice(0, 16),
        generation: Math.max(1, question.roundCounter), expectedVersions: { question: question.version },
        deadline: now + this.#rules.computeTimeoutMs, payload, signal,
      });
      if (result.status !== "ok") return null;
      const advice = result.payload as Partial<ResearchPlanAdvice> | null;
      if (!advice || typeof advice !== "object") return null;
      return advice.action === "search" || advice.action === "read" || advice.action === "pause" || advice.action === "stop"
        ? advice.action : null;
    } catch {
      // Python unavailable/invalid: the deterministic TS path above remains authoritative.
      return null;
    }
  }

  async #applyGroup(
    question: ResearchQuestionRecord, roundId: string, auth: ResearchAuthorization, group: ResearchSourceGroup,
    now: number, signal: AbortSignal,
  ): Promise<ResearchStepResult> {
    const anyRevoked = group.items.some((entry) => entry.state === "revoked")
      || group.gap.some((entry) => entry.state === "revoked") || group.search?.state === "revoked";
    const denial = this.store.transaction((tx) => {
      const current = this.#question(tx, question.questionId);
      if (!current) return { allowed: false, reason: "unknown_question", kind: "grant" as const };
      const latest = this.#authorize(current, this.#now());
      this.#recordGrant(tx, current, latest, this.#now());
      if (!latest.allowed) this.#invalidateTx(tx, current.questionId, latest.reason ?? "not_authorized", this.#now());
      return latest;
    });
    if (anyRevoked || !denial.allowed) {
      const reason = denial.allowed ? (group.items.find((entry) => entry.state === "revoked")?.reason ?? "revoked") : (denial.reason ?? "not_authorized");
      this.store.transaction((tx) => {
        this.#setRound(tx, roundId, {
          status: "revoked", outcome: "revoked", finished_at: this.#now(), next_reason: reason, cursor_after: null,
          budget_refs_json: json(group.budgetRefs), items_json: json(this.#mergeItems([], group.items)),
          candidates_json: json(this.#candidatesOf(group)),
        });
        tx.db.prepare("DELETE FROM research_cursor WHERE question_id = ?").run(question.questionId);
        this.#setQuestion(tx, question.questionId, {
          open_round_id: null, cursor: null, cursor_round_id: null, last_reason: reason,
          next_reason: reason, next_trigger: "grant", next_due: this.#now() + this.#rules.grantRetryMs,
          updated_at: this.#now(),
        });
      });
      return {
        questionId: question.questionId, roundId, action: "source", outcome: "revoked", reason,
        externalBudgetRefs: [...group.budgetRefs], modelCalls: 0, progress: false,
      };
    }
    return this.#finalizeGroup(question, roundId, group, now, signal);
  }

  #candidatesOf(group: ResearchSourceGroup): ResearchRoundRecord["candidates"] {
    return group.candidates.map((entry) => ({
      canonicalUrl: entry.candidate.canonicalUrl, sourceId: entry.candidate.sourceId ?? null,
      verified: entry.verified, read: entry.read, reason: entry.reason,
    }));
  }

  #mergeItems(
    oldItems: readonly ResearchRoundRecord["items"][number][],
    items: readonly ResearchSourceItem[],
  ): ResearchRoundRecord["items"][number][] {
    const map = new Map<string, ResearchRoundRecord["items"][number]>();
    for (const item of oldItems) map.set(`${item.canonicalUrl ?? ""}\u0000${item.state}`, item);
    for (const item of items) map.set(`${item.canonicalUrl ?? ""}\u0000${item.state}`, {
      state: item.state, canonicalUrl: item.canonicalUrl, sourceId: item.sourceId,
      originFamily: item.originFamily, version: item.verifiedVersion, reason: item.reason,
    });
    return [...map.values()];
  }

  async #finalizeGroup(
    question: ResearchQuestionRecord, roundId: string, group: ResearchSourceGroup, now: number, signal: AbortSignal,
  ): Promise<ResearchStepResult> {
    const outcome: ResearchRoundOutcome = group.complete ? emptyRoundOutcome(group.items) : "incomplete";
    if (!group.complete) {
      const stored = this.store.transaction((tx) => {
        const current = this.#question(tx, question.questionId);
        const roundRow = this.#roundRow(tx, roundId);
        if (!current || !roundRow) return null;
        const at = tx.now();
        if ((current.status !== "open" && current.status !== "waiting") || str(roundRow.status) !== "started") {
          // Finished/superseded/paused during the read: no late content.
          this.#setRound(tx, roundId, {
            status: "revoked", outcome: "revoked", finished_at: at, next_reason: "question_inactive",
            cursor_after: null, budget_refs_json: json(group.budgetRefs), items_json: "[]", candidates_json: "[]",
          });
          tx.db.prepare("DELETE FROM research_cursor WHERE question_id = ?").run(current.questionId);
          if (current.openRoundId === roundId) {
            this.#setQuestion(tx, current.questionId, {
              open_round_id: null, cursor: null, cursor_round_id: null, next_reason: "question_inactive",
              last_reason: "question_inactive", updated_at: at,
            });
          }
          return { revoked: true as const, reason: "question_inactive", progress: false };
        }
        const latest = this.#authorize(current, at);
        this.#recordGrant(tx, current, latest, at);
        if (!latest.allowed) {
          this.#invalidateTx(tx, current.questionId, latest.reason ?? "not_authorized", at);
          this.#setRound(tx, roundId, {
            status: "revoked", outcome: "revoked", finished_at: at, next_reason: latest.reason, cursor_after: null,
            budget_refs_json: json(group.budgetRefs), items_json: json(this.#mergeItems([], group.items)),
            candidates_json: json(this.#candidatesOf(group)),
          });
          return { revoked: true as const, reason: latest.reason ?? "not_authorized", progress: false };
        }
        const oldItems = parseJson<ResearchRoundRecord["items"]>(roundRow.items_json, []);
        const merged = this.#mergeItems(oldItems, group.items);
        const reason = group.items.find((entry) => entry.state === "source_error")?.reason
          ?? group.items.find((entry) => entry.state === "incomplete")?.reason
          ?? group.nextReason ?? "incomplete";
        const cursor = group.cursor;
        const foundRecords = group.items.filter((entry) => entry.state === "found" && entry.usable && entry.record)
          .map((entry) => entry.record as ResearchSourceRecord);
        const changes = this.#acceptRecordsTx(tx, current, roundId, foundRecords, group.items, at);
        const accepted = group.items.filter((entry) => (entry.state === "found" || entry.state === "unchanged") && entry.usable && entry.record)
          .map((entry) => entry.record as ResearchSourceRecord);
        this.#recordLaterResultsTx(tx, accepted, current.questionId, at);
        if (changes.progress) {
          this.#setQuestion(tx, current.questionId, {
            last_progress_at: at, substantive_rounds: current.substantiveRounds + 1,
          });
        }
        const claimViews = current.claims.map((claim) => this.#claimView(tx, current, claim));
        if (changes.qualificationChanged || claimViews.some((claim) => claim.status !== "unknown")) {
          this.#upsertFindingTx(tx, current.questionId, roundId, claimViews, at, changes.qualificationChanged);
        }
        for (const item of group.items) {
          if (item.state === "source_error") {
            this.#upsertGap(tx, current.questionId, `source:article:${item.canonicalUrl ?? item.sourceId ?? "none"}`, {
              scope: "article", target: item.canonicalUrl, kind: "source", claimRef: null, reason: item.reason, state: "open",
            }, roundId, now);
          }
          if (item.state === "found" || item.state === "unchanged") {
            const gapKey = `source:article:${item.canonicalUrl ?? "none"}`;
            this.#upsertGap(tx, current.questionId, gapKey, {
              scope: "article", target: item.canonicalUrl, kind: "source", claimRef: null, reason: null, state: "closed",
            }, roundId, now);
          }
        }
        for (const gap of group.gap) {
          this.#upsertGap(tx, current.questionId, `source:${gap.scope}:${gap.target ?? "none"}`, {
            scope: gap.scope, target: gap.target, kind: "source", claimRef: null, reason: gap.reason, state: "open",
          }, roundId, now);
        }
        const trigger = reason.startsWith("budget:") || reason === "external_read_exhausted" ? "budget"
          : reason === "outside_read_window" ? "window" : "source";
        this.#setRound(tx, roundId, {
          status: "incomplete", outcome: outcome === "incomplete" ? (group.items.some((entry) => entry.state === "source_error") ? "source_error" : "incomplete") : outcome,
          cursor_after: cursor, next_reason: reason, next_due: at + this.#rules.incompleteRetryMs,
          budget_refs_json: json(group.budgetRefs), items_json: json(merged),
          gap_json: json(group.gap.map((entry) => `${entry.scope}:${entry.target ?? "none"}:${entry.state}:${entry.reason ?? ""}`)),
          candidates_json: json(this.#candidatesOf(group)),
          progress: changes.progress ? 1 : 0, substantive_progress: changes.progress ? 1 : 0,
        });
        this.#setQuestion(tx, current.questionId, {
          status: "waiting", open_round_id: roundId, cursor, cursor_round_id: roundId, last_reason: reason,
          next_reason: reason, next_trigger: trigger, next_due: at + this.#rules.incompleteRetryMs,
          updated_at: at,
        });
        tx.db.prepare(`INSERT INTO research_cursor(question_id, round_id, cursor, saved_at, version)
          VALUES (?, ?, ?, ?, 1) ON CONFLICT(question_id) DO UPDATE SET round_id = excluded.round_id,
          cursor = excluded.cursor, saved_at = excluded.saved_at, version = research_cursor.version + 1`).run(
          current.questionId, roundId, cursor, at,
        );
        this.#refreshGapSummary(tx, current.questionId, at);
        return { reason, trigger, revoked: false as const, progress: changes.progress };
      });
      if (!stored) return { questionId: question.questionId, roundId, action: "source", outcome, reason: "unknown_question", externalBudgetRefs: [...group.budgetRefs], modelCalls: 0, progress: false };
      if (stored.revoked) {
        return {
          questionId: question.questionId, roundId, action: "source", outcome: "revoked", reason: stored.reason,
          externalBudgetRefs: [...group.budgetRefs], modelCalls: 0, progress: false,
        };
      }
      return {
        questionId: question.questionId, roundId, action: "source", outcome, reason: stored.reason,
        externalBudgetRefs: [...group.budgetRefs], modelCalls: 0, progress: stored.progress,
      };
    }
    const accepted = group.items.filter((entry) => (entry.state === "found" || entry.state === "unchanged") && entry.usable && entry.record !== null && entry.record !== undefined)
      .map((entry) => entry.record as ResearchSourceRecord);
    const finalized = this.store.transaction((tx) => {
      const current = this.#question(tx, question.questionId);
      const roundRow = this.#roundRow(tx, roundId);
      if (!current || !roundRow) return null;
      const at = tx.now();
      if ((current.status !== "open" && current.status !== "waiting") || str(roundRow.status) !== "started") {
        this.#setRound(tx, roundId, {
          status: "revoked", outcome: "revoked", finished_at: at, next_reason: "question_inactive",
          cursor_after: null, budget_refs_json: json(group.budgetRefs), items_json: "[]", candidates_json: "[]",
        });
        tx.db.prepare("DELETE FROM research_cursor WHERE question_id = ?").run(current.questionId);
        if (current.openRoundId === roundId) {
          this.#setQuestion(tx, current.questionId, {
            open_round_id: null, cursor: null, cursor_round_id: null, next_reason: "question_inactive",
            last_reason: "question_inactive", updated_at: at,
          });
        }
        return { revoked: true as const, reason: "question_inactive" };
      }
      const latest = this.#authorize(current, at);
      if (!latest.allowed) {
        this.#invalidateTx(tx, current.questionId, latest.reason ?? "not_authorized", at);
        this.#setRound(tx, roundId, {
          status: "revoked", outcome: "revoked", finished_at: now, next_reason: latest.reason, cursor_after: null,
          budget_refs_json: json(group.budgetRefs), items_json: json(this.#mergeItems([], group.items)),
        });
        return { revoked: true as const, reason: latest.reason ?? "not_authorized" };
      }
      const oldItems = parseJson<ResearchRoundRecord["items"]>(roundRow.items_json, []);
      const merged = this.#mergeItems(oldItems, group.items);
      const foundRecords = group.items.filter((entry) => entry.state === "found" && entry.usable && entry.record)
        .map((entry) => entry.record as ResearchSourceRecord);
      const changes = this.#acceptRecordsTx(tx, current, roundId, foundRecords, group.items, now);
      for (const gap of group.gap) {
        this.#upsertGap(tx, current.questionId, `source:${gap.scope}:${gap.target ?? "none"}`, {
          scope: gap.scope, target: gap.target, kind: "source", claimRef: null, reason: gap.reason, state: "open",
        }, roundId, now);
      }
      for (const item of group.items) {
        const canonical = item.canonicalUrl;
        if (!canonical) continue;
        const gapKey = `source:article:${canonical}`;
        if (item.state === "found" || item.state === "unchanged") {
          this.#upsertGap(tx, current.questionId, gapKey, {
            scope: "article", target: canonical, kind: "source", claimRef: null, reason: null, state: "closed",
          }, roundId, now);
        } else if (item.state === "source_error" || item.state === "incomplete") {
          this.#upsertGap(tx, current.questionId, gapKey, {
            scope: "article", target: canonical, kind: "source", claimRef: null, reason: item.reason, state: "open",
          }, roundId, now);
        }
      }
      // Later verifiable results feed reputation only; the round itself never
      // lets preferences or silence change a source's trust.
      const reopened = this.#recordLaterResultsTx(tx, accepted, current.questionId, now);
      const claimViews = current.claims.map((claim) => this.#claimView(tx, current, claim));
      const allResolved = claimViews.every((claim) => claim.status === "support" || claim.status === "refute");
      const progress = changes.progress;
      const stall = progress ? 0 : current.stallCount + 1;
      const substantiveRounds = progress ? current.substantiveRounds + 1 : current.substantiveRounds;
      const reason = group.items.find((entry) => entry.state === "source_error")?.reason
        ?? group.items.find((entry) => entry.state === "incomplete")?.reason
        ?? group.nextReason ?? outcome;
      const trigger = reason.startsWith("budget:") ? "budget"
        : reason === "outside_read_window" ? "window" : "source";
      const reviewTrigger: ResearchTrigger | null = !allResolved
        ? (changes.counterEvidence ? "counter_evidence" : (!progress && stall >= 2 ? "two_stalled" : null))
        : null;
      this.#setRound(tx, roundId, {
        status: "completed", outcome, finished_at: now, next_reason: reason, next_due: now + this.#rules.reviewIntervalMs,
        cursor_after: null, budget_refs_json: json(group.budgetRefs), items_json: json(merged),
        gap_json: json(group.gap.map((entry) => `${entry.scope}:${entry.target ?? "none"}:${entry.state}:${entry.reason ?? ""}`)),
        candidates_json: json(this.#candidatesOf(group)),
        progress: progress ? 1 : 0, substantive_progress: progress ? 1 : 0,
      });
      this.#setQuestion(tx, current.questionId, {
        status: "waiting",
        open_round_id: null, cursor: null, cursor_round_id: null, last_reason: reason,
        last_progress_at: progress ? now : current.lastProgressAt,
        stall_count: stall, substantive_rounds: substantiveRounds,
        next_reason: reason, next_trigger: trigger, next_due: now + this.#rules.reviewIntervalMs,
        updated_at: now,
      });
      tx.db.prepare("DELETE FROM research_cursor WHERE question_id = ?").run(current.questionId);
      this.#refreshGapSummary(tx, current.questionId, now);
      if (changes.qualificationChanged || claimViews.some((claim) => claim.status !== "unknown")) {
        this.#upsertFindingTx(tx, current.questionId, roundId, claimViews, now, changes.qualificationChanged);
      }
      if (allResolved) {
        const finalReason = changes.counterEvidence ? "refuted" : "supported";
        const finding = claimViews.map((claim) => `${claim.claimRef}:${claim.status}`).join("; ");
        tx.db.prepare(`INSERT INTO research_strategy_review(review_id, question_id, round_id, trigger, stall_count,
          decision, reason, finding, remaining_gap, next_reason, next_due, created_at, version)
          VALUES (?, ?, ?, ?, ?, 'finish', ?, ?, '', ?, ?, ?, 1)`).run(
          "review-" + researchDigest(tx.scopeRef, tx.bindingEpoch, current.questionId, roundId, "finish").slice(0, 32),
          current.questionId, roundId, changes.counterEvidence ? "counter_evidence" : "no_feasible_plan",
          stall, finalReason, finding, finalReason, now + this.#rules.strategyWaitMs, now,
        );
        this.#closeTx(tx, current.questionId, now, finding, finalReason);
      }
      return {
        revoked: false as const, outcome, reason, progress, counterEvidence: changes.counterEvidence,
        allResolved, reviewTrigger, reopened, stall,
      };
    });
    if (!finalized) {
      return { questionId: question.questionId, roundId, action: "source", outcome, reason: "unknown_question", externalBudgetRefs: [...group.budgetRefs], modelCalls: 0, progress: false };
    }
    if (finalized.revoked) {
      return { questionId: question.questionId, roundId, action: "source", outcome: "revoked", reason: finalized.reason, externalBudgetRefs: [...group.budgetRefs], modelCalls: 0, progress: false };
    }
    if (finalized.reviewTrigger) {
      const review = await this.#strategyReview(question.questionId, roundId, finalized.reviewTrigger, signal);
      return {
        questionId: question.questionId, roundId, action: "source", outcome: finalized.outcome, reason: finalized.reason,
        externalBudgetRefs: [...group.budgetRefs], modelCalls: review.modelCalls, progress: finalized.progress,
      };
    }
    return {
      questionId: question.questionId, roundId, action: "source", outcome: finalized.outcome, reason: finalized.reason,
      externalBudgetRefs: [...group.budgetRefs], modelCalls: 0, progress: finalized.progress,
    };
  }

  #upsertFindingTx(
    tx: LayerTx, questionId: string, roundId: string | null, claims: readonly ResearchClaimRecord[], now: number,
    forceVersion = false,
  ): void {
    const statuses = claims.map((claim) => ({ claimRef: claim.claimRef, status: claim.status }));
    const summary = claims.map((claim) => `${claim.claimRef} ${claim.status}: ${claim.text}`).join(" | ");
    const findingId = "finding-" + researchDigest(tx.scopeRef, tx.bindingEpoch, questionId).slice(0, 32);
    const existing = tx.db.prepare("SELECT * FROM research_finding WHERE finding_id = ?").get(findingId) as Row | undefined;
    if (!existing) {
      tx.db.prepare(`INSERT INTO research_finding(finding_id, question_id, round_id, summary, claim_statuses_json,
        state, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'current', 1, ?, ?)`).run(
        findingId, questionId, roundId, summary, json(statuses), now, now,
      );
      return;
    }
    const same = str(existing.summary) === summary && str(existing.claim_statuses_json) === json(statuses)
      && str(existing.state) === "current";
    if (same && !forceVersion) {
      tx.db.prepare("UPDATE research_finding SET round_id = ?, updated_at = ? WHERE finding_id = ?").run(roundId, now, findingId);
      return;
    }
    tx.db.prepare(`UPDATE research_finding SET round_id = ?, summary = ?, claim_statuses_json = ?, state = 'current',
      version = version + 1, updated_at = ? WHERE finding_id = ?`).run(roundId, summary, json(statuses), now, findingId);
  }

  // ---- per-claim verification and evidence groups -----------------------------

  #recordMatch(record: ResearchSourceRecord, claimText: string): { verdict: ResearchClaimVerdict; quote: string | null } | null {
    let best: { verdict: ResearchClaimVerdict; quote: string | null } | null = null;
    const rank: Record<ResearchClaimVerdict, number> = { unknown: 0, partial: 1, supports: 2, refutes: 3 };
    for (const sourceClaim of record.claims) {
      const verdict = matchClaimVerdict(claimText, sourceClaim.text);
      if (verdict === "unknown") continue;
      const quote = record.quotes[sourceClaim.quoteIndex]?.text ?? null;
      if (!best || rank[verdict] > rank[best.verdict]) best = { verdict, quote };
    }
    return best;
  }

  #acceptRecordsTx(
    tx: LayerTx, question: ResearchQuestionRecord, roundId: string | null, records: readonly ResearchSourceRecord[],
    items: readonly ResearchSourceItem[], now: number,
  ): { progress: boolean; counterEvidence: boolean; qualificationChanged: boolean } {
    const before = new Map<string, number>();
    for (const claim of question.claims) {
      const families = new Set<string>();
      for (const link of this.#currentSupportLinks(tx, question.questionId, claim.claimRef)) {
        if (link.verdict === "supports" && link.originFamily) families.add(link.originFamily);
      }
      before.set(claim.claimRef, families.size);
    }
    // Upsert documents for accepted/known items (found and unchanged). A
    // provider can return an `unchanged` body with a fresh qualification (for
    // example an official duty/scope or provenance change). That record must
    // still flow through claim/evidence recomputation below even though the
    // W07 item state stayed `unchanged`.
    let qualificationChanged = false;
    const qualificationRecords: ResearchSourceRecord[] = [];
    for (const item of items) {
      if ((item.state === "found" || item.state === "unchanged") && item.usable && item.record && item.canonicalUrl) {
        const record = item.record;
        const existingDoc = tx.db.prepare(
          "SELECT record_json FROM research_document WHERE question_id = ? AND canonical_url = ? AND state = 'current'",
        ).get(question.questionId, item.canonicalUrl) as { readonly record_json?: unknown } | undefined;
        if (existingDoc && typeof existingDoc.record_json === "string") {
          const oldRecord = parseJson<ResearchSourceRecord | null>(existingDoc.record_json, null);
          if (oldRecord && !sameSourceQualification(oldRecord, record)) {
            qualificationChanged = true;
            qualificationRecords.push(record);
          }
        }
        this.#upsertDocumentTx(tx, question.questionId, record, now);
      }
    }
    const processRecords = new Map<string, ResearchSourceRecord>();
    for (const record of records) processRecords.set(record.canonicalUrl, record);
    for (const record of qualificationRecords) processRecords.set(record.canonicalUrl, record);
    for (const record of processRecords.values()) {
      const independent = isIndependentSource(record) && roleApplies(record, question.domain);
      const rootId = this.#rootId(question.questionId, record.canonicalUrl);
      for (const claim of question.claims) {
        const match = this.#recordMatch(record, claim.text);
        const existing = tx.db.prepare("SELECT * FROM research_evidence_link WHERE question_id = ? AND claim_ref = ? AND canonical_url = ?")
          .get(question.questionId, claim.claimRef, record.canonicalUrl) as Row | undefined;
        const oldLink = existing ? this.#linkFromRow(existing) : null;
        if (match) {
          if (independent) {
            const currentEvidence: EvidenceRecord | undefined = tx.currentEvidenceByKey(
              "research_source", rootId, "research", question.questionId, claim.claimRef,
            );
            const evidenceInput = {
              rootType: "research_source", rootId, rootVersion: record.version, purpose: "research",
              subjectId: question.questionId, factId: claim.claimRef, signal: match.verdict,
              quoteSpan: match.quote ?? undefined, excerpt: record.excerpt,
              occurredAt: record.publishedAt ?? record.applicableAt ?? now,
              expiresAt: now + this.#rules.evidenceRetentionMs,
              ...(currentEvidence ? { expectedRevision: currentEvidence.revision } : {}),
            };
            const recorded = tx.recordContribution(evidenceInput);
            if (recorded.outcome === "applied" || recorded.outcome === "duplicate") {
              const evidence = recorded.evidence;
              this.#upsertLinkTx(tx, {
                questionId: question.questionId, claimRef: claim.claimRef, canonicalUrl: record.canonicalUrl,
                sourceId: record.sourceId, originFamily: record.originFamily, lineage: record.lineage,
                role: record.role, roleApplicable: roleApplies(record, question.domain), independent: true,
                version: record.version, quote: match.quote, verdict: match.verdict,
                evidenceId: evidence?.id ?? null, evidenceRevision: evidence?.revision ?? null,
                state: "current",
              }, now);
            } else {
              // The W01 root was revoked, the item expired or the revision is
              // stale: never resurrect old content.
              this.#upsertLinkTx(tx, {
                questionId: question.questionId, claimRef: claim.claimRef, canonicalUrl: record.canonicalUrl,
                sourceId: record.sourceId, originFamily: record.originFamily, lineage: record.lineage,
                role: record.role, roleApplicable: roleApplies(record, question.domain), independent: true,
                version: record.version, quote: match.quote, verdict: match.verdict,
                evidenceId: null, evidenceRevision: null, state: "invalid",
              }, now);
            }
          } else {
            // Unknown origin or an official role outside its scope adds no vote.
            if (oldLink?.evidenceId) this.#revokeLinkEvidenceTx(tx, oldLink, now);
            this.#upsertLinkTx(tx, {
              questionId: question.questionId, claimRef: claim.claimRef, canonicalUrl: record.canonicalUrl,
              sourceId: record.sourceId, originFamily: record.originFamily, lineage: record.lineage,
              role: record.role, roleApplicable: roleApplies(record, question.domain), independent: false,
              version: record.version, quote: match.quote, verdict: match.verdict,
              evidenceId: null, evidenceRevision: null, state: "current",
            }, now);
          }
        } else if (oldLink && oldLink.state === "current") {
          if (oldLink.evidenceId) this.#revokeLinkEvidenceTx(tx, oldLink, now);
          tx.db.prepare("UPDATE research_evidence_link SET state = 'invalid', updated_at = ?, row_version = row_version + 1 WHERE question_id = ? AND claim_ref = ? AND canonical_url = ?")
            .run(now, question.questionId, claim.claimRef, record.canonicalUrl);
        }
      }
    }
    let progress = false;
    let counterEvidence = false;
    for (const claim of question.claims) {
      const result = this.#rebuildClaimTx(tx, question, claim, now);
      if (result.status === "refute") counterEvidence = true;
      const beforeCount = before.get(claim.claimRef) ?? 0;
      if (result.independentFamilies.length > beforeCount) progress = true;
      if (result.status === "refute" && !result.previouslyRefuted) counterEvidence = true;
      const gapKey = `claim:${claim.claimRef}`;
      if (result.status === "support" || result.status === "refute") {
        this.#upsertGap(tx, question.questionId, gapKey, {
          scope: "claim", target: claim.claimRef, kind: "support", claimRef: claim.claimRef, reason: result.status, state: "closed",
        }, roundId, now);
      } else {
        this.#upsertGap(tx, question.questionId, gapKey, {
          scope: "claim", target: claim.claimRef, kind: "support", claimRef: claim.claimRef,
          reason: result.status === "partial" ? "independent_confirmation_needed" : "support_missing", state: "open",
        }, roundId, now);
      }
    }
    return { progress, counterEvidence, qualificationChanged };
  }

  #upsertDocumentTx(tx: LayerTx, questionId: string, record: ResearchSourceRecord, now: number): void {
    const existing = tx.db.prepare("SELECT * FROM research_document WHERE question_id = ? AND canonical_url = ?")
      .get(questionId, record.canonicalUrl) as Row | undefined;
    if (!existing) {
      tx.db.prepare(`INSERT INTO research_document(question_id, canonical_url, source_id, version, origin_family, lineage,
        role, role_scope_json, record_json, state, created_at, updated_at, row_version)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'current', ?, ?, 1)`).run(
        questionId, record.canonicalUrl, record.sourceId, record.version, record.originFamily, record.lineage,
        record.role, json(record.roleScope), json(record), now, now,
      );
    } else {
      tx.db.prepare(`UPDATE research_document SET source_id = ?, version = ?, origin_family = ?, lineage = ?, role = ?,
        role_scope_json = ?, record_json = ?, state = 'current', updated_at = ?, row_version = row_version + 1
        WHERE question_id = ? AND canonical_url = ?`).run(
        record.sourceId, record.version, record.originFamily, record.lineage, record.role,
        json(record.roleScope), json(record), now, questionId, record.canonicalUrl,
      );
    }
  }

  #revokeLinkEvidenceTx(tx: LayerTx, link: { questionId: string; claimRef: string; canonicalUrl: string; evidenceId: string | null }, now: number): void {
    if (!link.evidenceId) return;
    const current = tx.currentEvidenceByKey("research_source", this.#rootId(link.questionId, link.canonicalUrl),
      "research", link.questionId, link.claimRef);
    if (current && current.id === link.evidenceId) {
      tx.revoke({ targetType: "evidence", targetId: link.evidenceId, reason: "research_claim_changed" });
    }
    void now;
  }

  #upsertLinkTx(tx: LayerTx, link: {
    questionId: string; claimRef: string; canonicalUrl: string; sourceId: string; originFamily: string | null;
    lineage: string; role: string; roleApplicable: boolean; independent: boolean; version: string;
    quote: string | null; verdict: ResearchClaimVerdict; evidenceId: string | null;
    evidenceRevision: number | null; state: "current" | "invalid";
  }, now: number): void {
    const existing = tx.db.prepare("SELECT * FROM research_evidence_link WHERE question_id = ? AND claim_ref = ? AND canonical_url = ?")
      .get(link.questionId, link.claimRef, link.canonicalUrl) as Row | undefined;
    if (!existing) {
      tx.db.prepare(`INSERT INTO research_evidence_link(question_id, claim_ref, canonical_url, source_id, origin_family,
        lineage, role, role_applicable, independent, version, quote, verdict, evidence_id, evidence_revision,
        state, created_at, updated_at, row_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`).run(
        link.questionId, link.claimRef, link.canonicalUrl, link.sourceId, link.originFamily, link.lineage,
        link.role, link.roleApplicable ? 1 : 0, link.independent ? 1 : 0, link.version, link.quote, link.verdict,
        link.evidenceId, link.evidenceRevision, link.state, now, now,
      );
    } else {
      tx.db.prepare(`UPDATE research_evidence_link SET source_id = ?, origin_family = ?, lineage = ?, role = ?,
        role_applicable = ?, independent = ?, version = ?, quote = ?, verdict = ?, evidence_id = ?, evidence_revision = ?,
        state = ?, updated_at = ?, row_version = row_version + 1 WHERE question_id = ? AND claim_ref = ? AND canonical_url = ?`).run(
        link.sourceId, link.originFamily, link.lineage, link.role, link.roleApplicable ? 1 : 0, link.independent ? 1 : 0,
        link.version, link.quote, link.verdict, link.evidenceId, link.evidenceRevision, link.state, now,
        link.questionId, link.claimRef, link.canonicalUrl,
      );
    }
  }

  #rebuildClaimTx(tx: LayerTx, question: ResearchQuestionRecord, claim: ResearchClaimInput, now: number): {
    status: ResearchClaimStatus; independentFamilies: string[]; previouslyRefuted: boolean;
  } {
    const links = this.#currentSupportLinks(tx, question.questionId, claim.claimRef);
    const supportByFamily = new Map<string, (ResearchEvidenceLink & { evidenceId: string; evidenceRevision: number | null })>();
    const refuteByFamily = new Map<string, (ResearchEvidenceLink & { evidenceId: string; evidenceRevision: number | null })>();
    for (const link of links) {
      if (!link.originFamily || link.evidenceId === null) continue;
      const entry = link as ResearchEvidenceLink & { evidenceId: string; evidenceRevision: number | null };
      if (link.verdict === "supports" && !supportByFamily.has(link.originFamily)) supportByFamily.set(link.originFamily, entry);
      if (link.verdict === "refutes" && !refuteByFamily.has(link.originFamily)) refuteByFamily.set(link.originFamily, entry);
    }
    const families = [...supportByFamily.keys()];
    const refutingFamilies = [...refuteByFamily.keys()];
    const threshold = question.singleSourceOk ? 1 : this.#rules.supportThreshold;
    let status: ResearchClaimStatus = "unknown";
    if (refutingFamilies.length > 0) status = "refute";
    else if (families.length >= threshold) status = "support";
    else if (families.length >= 1) status = "partial";
    const member = (entry: ResearchEvidenceLink & { evidenceId: string; evidenceRevision: number | null }): DerivedMemberInput =>
      ({ kind: "evidence", id: entry.evidenceId, revision: entry.evidenceRevision ?? 1 });
    let groups: DerivedMemberInput[][] = [];
    if (status === "refute") {
      groups = [...refuteByFamily.values()].slice(0, 6).map((entry) => [member(entry)]);
    } else if (status === "support") {
      const entries = [...supportByFamily.values()];
      if (question.singleSourceOk) groups = entries.slice(0, 6).map((entry) => [member(entry)]);
      else {
        for (let left = 0; left < entries.length && left < 6; left += 1) {
          for (let right = left + 1; right < entries.length && groups.length < 6; right += 1) {
            groups.push([member(entries[left]!), member(entries[right]!)]);
          }
        }
        for (const entry of entries) {
          if (entry.role === "official" && entry.roleApplicable && groups.length < 6) groups.push([member(entry)]);
        }
        if (groups.length === 0) groups = entries.slice(0, 6).map((entry) => [member(entry)]);
      }
    } else if (status === "partial") {
      groups = [...supportByFamily.values()].slice(0, 6).map((entry) => [member(entry)]);
    }
    const existing = tx.db.prepare("SELECT * FROM research_claim WHERE question_id = ? AND claim_ref = ?")
      .get(question.questionId, claim.claimRef) as Row | undefined;
    const derivedId = existing ? nullableStr(existing.derived_id) ?? "research-claim-" + researchDigest(tx.scopeRef, tx.bindingEpoch, question.questionId, claim.claimRef).slice(0, 32) : "research-claim-" + researchDigest(tx.scopeRef, tx.bindingEpoch, question.questionId, claim.claimRef).slice(0, 32);
    const previousRevision = existing ? nullableNum(existing.derived_revision) : null;
    let derivedRevision = previousRevision;
    const verdict: ResearchClaimVerdict = status === "refute" ? "refutes" : status === "support" ? "supports" : status === "partial" ? "partial" : "unknown";
    if (groups.length > 0) {
      const added = tx.addDerived({
        type: "research_claim", id: derivedId,
        ...(previousRevision !== null && previousRevision > 0 ? { expectedRevision: previousRevision } : {}),
        fingerprint: researchDigest(status, ...families, ...refutingFamilies),
        payload: { claimRef: claim.claimRef, status, verdict, families, refutingFamilies },
        groups,
      });
      if (added.outcome === "applied" && added.object) derivedRevision = added.object.revision;
    }
    const previouslyRefuted = existing ? str(existing.status) === "refute" : false;
    if (existing) {
      tx.db.prepare(`UPDATE research_claim SET status = ?, derived_id = ?, derived_revision = ?, updated_at = ?,
        version = version + 1 WHERE question_id = ? AND claim_ref = ?`).run(
        status, derivedId, derivedRevision, now, question.questionId, claim.claimRef,
      );
    } else {
      tx.db.prepare(`INSERT INTO research_claim(question_id, claim_ref, text, status, derived_id, derived_revision,
        updated_at, version) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`).run(
        question.questionId, claim.claimRef, claim.text, status, derivedId, derivedRevision, now,
      );
    }
    return { status, independentFamilies: families, previouslyRefuted };
  }

  // ---- strategy review --------------------------------------------------------

  #feasibleNextStep(question: ResearchQuestionRecord, claims: readonly ResearchClaimRecord[]): { feasible: boolean; pending: number; search: boolean; allResolved: boolean; refreshAt: number | null } {
    const unresolved = claims.some((claim) => claim.status !== "support" && claim.status !== "refute");
    const allResolved = !unresolved;
    const pending = question.sourcePlan.targets.filter((target) => {
      const doc = this.store.db.prepare("SELECT 1 AS ok FROM research_document WHERE question_id = ? AND canonical_url = ? AND state = 'current'")
        .get(question.questionId, target.canonicalUrl);
      const gap = this.store.db.prepare("SELECT 1 AS ok FROM research_gap WHERE question_id = ? AND state = 'open' AND scope = 'article' AND target = ?")
        .get(question.questionId, target.canonicalUrl);
      return !doc || !!gap;
    }).length;
    const search = this.#searchFeasible(question, this.#now());
    const refreshAt = question.sourcePlan.terms.length > 0 && question.lastSearchAt !== null
      ? question.lastSearchAt + this.#rules.searchRefreshMs : null;
    return { feasible: !allResolved && (pending > 0 || search), pending, search, allResolved, refreshAt };
  }

  async #strategyReview(questionId: string, roundId: string | null, trigger: "two_stalled" | "counter_evidence" | "no_feasible_plan", signal: AbortSignal): Promise<ResearchStepResult> {
    const now = this.#now();
    const snapshot = this.store.transaction((tx) => {
      this.#ensure(tx);
      const question = this.#question(tx, questionId);
      if (!question) return null;
      const claims = question.claims.map((claim) => this.#claimView(tx, question, claim));
      const gaps = this.gaps(questionId, { openOnly: true }).map((gap) => `${gap.scope}:${gap.target ?? ""}:${gap.reason ?? ""}`);
      const links = this.claimsEvidenceForModel(tx, question);
      return { question, claims, gaps, feasible: this.#feasibleNextStep(question, claims), links };
    });
    if (!snapshot) return { questionId, roundId, action: "paused", outcome: "not_authorized", reason: "unknown_question", externalBudgetRefs: [], modelCalls: 0, progress: false };
    let modelCalls = 0;
    let advice: ResearchModelAdvice | null = null;
    if (this.#model && !signal.aborted) {
      const called = await this.#callStrategyModel(snapshot.question, roundId, trigger, snapshot.claims, snapshot.gaps, snapshot.links, signal);
      modelCalls = called.calls;
      if (called.revoked) {
        return { questionId, roundId, action: "denied", outcome: "revoked", reason: called.reason, externalBudgetRefs: [], modelCalls, progress: false };
      }
      advice = called.advice;
    }
    const decision: { decision: ResearchDecision; reason: string; nextStatus: ResearchQuestionRecord["status"]; nextDue: number; nextReason: string; finding: string | null; excludedAdd?: string } = (() => {
      const { question, claims, feasible } = snapshot;
      const resolved = claims.filter((claim) => claim.status === "support" || claim.status === "refute").map((claim) => `${claim.claimRef}:${claim.status}`).join(", ");
      if (trigger === "no_feasible_plan") {
        if (feasible.allResolved) return { decision: "finish", reason: "claims_resolved", nextStatus: "closed", nextDue: now + this.#rules.strategyWaitMs, nextReason: "finish", finding: resolved, };
        if (feasible.refreshAt !== null && feasible.refreshAt > now) {
          return { decision: "wait", reason: "wait_for_source_refresh", nextStatus: "waiting", nextDue: feasible.refreshAt, nextReason: "strategy_wait", finding: resolved || null };
        }
        return { decision: "pause", reason: "no_feasible_plan", nextStatus: "paused", nextDue: now + this.#rules.strategyWaitMs, nextReason: "no_feasible_plan", finding: resolved || null };
      }
      if (trigger === "counter_evidence") {
        if (feasible.allResolved) return { decision: "finish", reason: "claims_resolved_after_counter_evidence", nextStatus: "closed", nextDue: now + this.#rules.strategyWaitMs, nextReason: "finish", finding: resolved };
        if (feasible.feasible) return { decision: "change_source", reason: "counter_evidence_try_other_source", nextStatus: "waiting", nextDue: now + this.#rules.reviewIntervalMs, nextReason: "strategy_change_source", finding: resolved || null };
        const refuted = claims.find((claim) => claim.status === "refute");
        return { decision: "change_hypothesis", reason: "hypothesis_refuted", nextStatus: "paused", nextDue: now + this.#rules.strategyWaitMs, nextReason: "no_feasible_plan", finding: resolved || null, excludedAdd: refuted?.text };
      }
      if (feasible.allResolved) return { decision: "finish", reason: "claims_resolved", nextStatus: "closed", nextDue: now + this.#rules.strategyWaitMs, nextReason: "finish", finding: resolved };
      if (feasible.feasible) return { decision: "change_source", reason: "two_stalled_try_other_source", nextStatus: "waiting", nextDue: now + this.#rules.reviewIntervalMs, nextReason: "strategy_change_source", finding: resolved || null };
      if (feasible.refreshAt !== null && feasible.refreshAt > now) {
        return { decision: "wait", reason: "wait_for_source_refresh", nextStatus: "waiting", nextDue: feasible.refreshAt, nextReason: "strategy_wait", finding: resolved || null };
      }
      return { decision: "pause", reason: "no_feasible_plan", nextStatus: "paused", nextDue: now + this.#rules.strategyWaitMs, nextReason: "no_feasible_plan", finding: resolved || null };
    })();
    let chosen = decision;
    if (advice && advice.decision) {
      const requested = advice.decision;
      const allowed: ResearchDecision[] = ["change_tool", "change_source", "change_hypothesis", "wait", "finish", "pause"];
      const needsPlan = requested === "change_tool" || requested === "change_source" || requested === "change_hypothesis";
      const ok = allowed.includes(requested) && (!needsPlan || snapshot.feasible.feasible);
      if (ok) {
        chosen = {
          decision: requested,
          reason: advice.reason?.trim() || decision.reason,
          nextStatus: requested === "finish" ? "closed" : requested === "wait" ? "waiting"
            : requested === "pause" ? "paused" : snapshot.feasible.feasible ? "waiting" : "paused",
          nextDue: requested === "wait" ? now + this.#rules.strategyWaitMs
            : requested === "pause" || requested === "finish" ? now + this.#rules.strategyWaitMs
            : needsPlan && snapshot.feasible.feasible ? now + this.#rules.reviewIntervalMs : now + this.#rules.strategyWaitMs,
          nextReason: requested,
          finding: advice.finding ?? decision.finding,
        };
      }
    }
    if (!(advice && advice.decision) && this.#reflection?.suggestion) {
      let reflected: ResearchReflectionSuggestion | null = null;
      try {
        reflected = this.#reflection.suggestion(questionId);
      } catch {
        reflected = null;
      }
      if (reflected) {
        const requested = reflected.decision;
        const allowed: ResearchDecision[] = ["change_tool", "change_source", "change_hypothesis", "wait", "finish", "pause"];
        const needsPlan = requested === "change_tool" || requested === "change_source" || requested === "change_hypothesis";
        if (allowed.includes(requested) && (!needsPlan || snapshot.feasible.feasible)) {
          chosen = {
            decision: requested,
            reason: reflected.reason?.trim() || decision.reason,
            nextStatus: requested === "finish" ? "closed" : requested === "wait" ? "waiting"
              : requested === "pause" ? "paused" : snapshot.feasible.feasible ? "waiting" : "paused",
            nextDue: requested === "wait" ? now + this.#rules.strategyWaitMs
              : requested === "pause" || requested === "finish" ? now + this.#rules.strategyWaitMs
              : needsPlan && snapshot.feasible.feasible ? now + this.#rules.reviewIntervalMs : now + this.#rules.strategyWaitMs,
            nextReason: requested,
            finding: decision.finding,
          };
        }
      }
    }
    this.store.transaction((tx) => {
      const current = this.#question(tx, questionId);
      if (!current || (current.status !== "open" && current.status !== "waiting")) return;
      const reviewId = "review-" + researchDigest(tx.scopeRef, tx.bindingEpoch, questionId, roundId ?? "none", trigger, current.version, now).slice(0, 32);
      const remainingGap = snapshot.gaps.join("; ") || null;
      tx.db.prepare(`INSERT INTO research_strategy_review(review_id, question_id, round_id, trigger, stall_count,
        decision, reason, finding, remaining_gap, next_reason, next_due, created_at, version)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`).run(
        reviewId, questionId, roundId, trigger, current.stallCount, chosen.decision, chosen.reason,
        chosen.finding, advice?.remainingGap ?? remainingGap, chosen.nextReason, chosen.nextDue, now,
      );
      const excluded = chosen.excludedAdd && !current.excludedHypotheses.includes(chosen.excludedAdd)
        ? [...current.excludedHypotheses, chosen.excludedAdd] : current.excludedHypotheses;
      this.#setQuestion(tx, questionId, {
        status: chosen.nextStatus, next_reason: chosen.nextReason, next_trigger: "strategy",
        next_due: chosen.nextDue, last_reason: chosen.reason, excluded_json: json(excluded), updated_at: now,
        ...(chosen.nextStatus === "closed"
          ? { closed_at: now, revision: current.revision + 1, change_reason: chosen.reason } : {}),
      });
      if (chosen.decision === "finish" && snapshot.claims.some((claim) => claim.status !== "unknown")) {
        this.#upsertFindingTx(tx, questionId, roundId, snapshot.claims, now);
      }
      if (chosen.nextStatus === "closed") {
        // Finish closes old handoffs and excludes late/stale outputs.
        this.#withdrawPendingRegistrationTx(tx, current, now, "question_finished");
        tx.db.prepare("DELETE FROM research_cursor WHERE question_id = ?").run(questionId);
        tx.db.prepare(`UPDATE research_gap SET state = 'closed', reason = ?, updated_at = ?,
          closed_at = COALESCE(closed_at, ?), version = version + 1 WHERE question_id = ? AND state = 'open'`)
          .run(chosen.reason, now, now, questionId);
        this.#evolutionTx(tx, {
          rootQuestionId: current.rootQuestionId, questionId, action: "finish", parentId: current.parentId,
          gapRef: current.gapRef, relatedIds: [], changeReason: chosen.reason,
          revision: current.revision + 1, actor: "strategy", at: now,
        });
      }
      this.#refreshGapSummary(tx, questionId, now);
    });
    const action = chosen.decision === "finish" ? "finish" : chosen.decision === "pause" ? "paused" : "strategy";
    return {
      questionId, roundId, action, outcome: null, reason: chosen.reason, externalBudgetRefs: [], modelCalls,
      progress: false,
    };
  }

  claimsEvidenceForModel(tx: LayerTx, question: ResearchQuestionRecord): ResearchModelAdviceEvidence[] {
    const rows = tx.db.prepare("SELECT * FROM research_evidence_link WHERE question_id = ? AND state = 'current' ORDER BY claim_ref, canonical_url")
      .all(question.questionId) as Row[];
    return rows.map((row) => this.#linkFromRow(row)).filter((link) => link.evidenceId !== null && this.#linkEvidenceCurrent(tx, link))
      .map((link) => ({
        claimRef: link.claimRef, sourceId: link.sourceId ?? "", canonicalUrl: link.canonicalUrl,
        version: link.version, quote: link.quote ?? "", originFamily: link.originFamily, role: link.role,
      }));
  }

  async #callStrategyModel(
    question: ResearchQuestionRecord, roundId: string | null, trigger: "two_stalled" | "counter_evidence" | "no_feasible_plan",
    claims: readonly ResearchClaimRecord[], gaps: readonly string[], evidence: readonly ResearchModelAdviceEvidence[],
    signal: AbortSignal,
  ): Promise<{ advice: ResearchModelAdvice | null; calls: number; revoked: boolean; reason: string | null }> {
    const model = this.#model;
    if (!model) return { advice: null, calls: 0, revoked: false, reason: null };
    const at = this.#now();
    const key = {
      jobId: "research:" + question.questionId,
      stepId: `strategy:${roundId ?? "none"}:${trigger}:${question.version}`,
      meter: "research_model" as ReserveMeter,
    };
    const prepared = this.store.transaction((tx) => {
      const current = this.#question(tx, question.questionId);
      if (!current) return { ok: false as const, reason: "unknown_question", revoked: true };
      const auth = this.#authorize(current, at);
      this.#recordGrant(tx, current, auth, at);
      if (!auth.allowed) return { ok: false as const, reason: auth.reason ?? "not_authorized", revoked: true };
      const remaining = usage(tx, {}, this.#budget).byMeter.research_model.remaining;
      if (remaining !== null && remaining <= 0) return { ok: false as const, reason: "limit_research_model", revoked: false };
      const reserved = reserve(tx, { ...key, kind: "research_strategy" }, this.#budget);
      if (reserved.outcome !== "applied") {
        return { ok: false as const, reason: reserved.reason ?? "reserve_denied", revoked: false };
      }
      const started = start(tx, key, this.#budget);
      if (started.outcome !== "applied") {
        release(tx, { ...key, reason: "model_start_failed" }, this.#budget);
        return { ok: false as const, reason: started.reason ?? "start_denied", revoked: false };
      }
      return { ok: true as const };
    });
    if (!prepared.ok) {
      if (prepared.revoked) {
        this.store.transaction((tx) => this.#invalidateTx(tx, question.questionId, prepared.reason, at));
      }
      return { advice: null, calls: 0, revoked: prepared.revoked, reason: prepared.reason };
    }
    const remaining = this.#remaining();
    let advice: ResearchModelAdvice | null = null;
    let failed = false;
    try {
      advice = await model.advise({
        kind: "strategy_review", questionId: question.questionId, roundId, trigger,
        claims: claims.map((claim) => ({ claimRef: claim.claimRef, text: claim.text })),
        evidence: [...evidence], gaps: [...gaps], excludedHypotheses: question.excludedHypotheses,
        stallCount: question.stallCount,
        remaining: { externalRead: remaining.externalRead, researchModel: remaining.researchModel },
      }, signal);
    } catch {
      failed = true;
    }
    const settleAt = this.#now();
    const settled = this.store.transaction((tx) => {
      const current = this.#question(tx, question.questionId);
      if (!current) {
        settle(tx, { ...key, outcome: "stale", reason: "unknown_question" }, this.#budget);
        return { revoked: true, reason: "unknown_question" as string | null };
      }
      const auth = this.#authorize(current, settleAt);
      this.#recordGrant(tx, current, auth, settleAt);
      if (!auth.allowed) {
        settle(tx, { ...key, outcome: "stale", reason: auth.reason ?? "not_authorized" }, this.#budget);
        this.#invalidateTx(tx, current.questionId, auth.reason ?? "not_authorized", settleAt);
        return { revoked: true, reason: auth.reason ?? "not_authorized" as string | null };
      }
      settle(tx, {
        ...key, outcome: failed ? "failed" : advice ? "accepted" : "failed",
        reason: failed ? "model_failed" : advice ? null : "model_empty",
      }, this.#budget);
      return { revoked: false, reason: null };
    });
    if (settled.revoked) {
      return { advice: null, calls: 1, revoked: true, reason: settled.reason };
    }
    return { advice: failed ? null : advice, calls: 1, revoked: false, reason: null };
  }
}

// Local plan draft stored in `research_round.plan_json`. It is the exact
// subset W07 consumes and is replayed only for the same authorization version.
type QuestionSetup =
  | { kind: "skip" }
  | { kind: "denied"; auth: ResearchAuthorization }
  | {
    kind: "no_step"; auth: ResearchAuthorization; unresolved: boolean; allResolved: boolean;
    question: ResearchQuestionRecord;
  }
  | {
    kind: "ready"; auth: ResearchAuthorization; roundId: string; plan: ResearchSourceCheckPlanDraft;
    question: ResearchQuestionRecord;
  };

interface ResearchPendingTarget {
  canonicalUrl: string;
  sourceType?: string;
  sourceId?: string | null;
  known?: ResearchSourceRecord | null;
}

interface ResearchSourceCheckPlanDraft {
  action: "search" | "read";
  query?: {
    terms: string[]; sourceTypes: string[]; origins: string[]; applicableWindow: ResearchWindow | null;
  };
  targets?: { canonicalUrl: string; sourceType?: string; sourceId?: string | null; known?: ResearchSourceRecord | null }[];
  known?: Record<string, ResearchSourceRecord>;
  maxReads: number;
}

interface ResearchSourceCheckPlanForPort extends ResearchSourceCheckPlanDraft {
  questionId: string;
  roundId: string;
  subject: string;
  grantRevision: string;
  claimIds: string[];
  excludedHypotheses: string[];
  cursor: string | null;
}

export type ResearchModelAdviceEvidence = {
  claimRef: string; sourceId: string; canonicalUrl: string; version: string; quote: string;
  originFamily: string | null; role: string;
};

/**
 * Store-level W08 revalidation entry for recheck consumers. It is a no-op when
 * the research schema has not been created (a store used only for non-research
 * candidates). A missing schema never throws.
 */
export function revalidateResearchSource(
  store: LayerStore, record: ResearchSourceRecord,
  options: { questionIds?: readonly string[]; now?: number } = {},
): { outcome: "applied" | "invalid"; reason: string | null; questionIds: string[] } {
  if (!hasResearchSchema(store.db)) {
    return { outcome: "invalid", reason: "research_schema_missing", questionIds: [] };
  }
  const at = options.now;
  const book = new ResearchBook(store, {
    ...(at !== undefined ? { now: () => at } : {}),
    // Revalidation never performs source I/O; the port is intentionally inert.
    sources: () => { throw new Error("revalidate_source_has_no_source_io"); },
  });
  return book.revalidateSource(record, options);
}
