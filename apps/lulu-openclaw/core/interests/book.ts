// Layer-10 W06: interests, topics, feedback, retention and the reset
// whitelist. All writes use the W01 single-writer connection and transaction;
// W06 owns its tables and never writes authority (grants, holds, drafts). The
// only cross-module writes are explicit synonym control targets and the reset
// revocation of positive W03 permissions described in README.md.
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ControlBook } from "../controls/index.ts";
import { ownerSpan } from "../owner-span.ts";
import { safeText } from "../policy.ts";
import type { CommandResult, LayerStore, LayerTx, Outcome } from "../store/index.ts";
import {
  DEFAULT_EVIDENCE_RETENTION_MS, DEFAULT_FEEDBACK_WINDOW_MS, DEFAULT_PROMOTION_DATES,
  DEFAULT_TRIAL_WINDOW_MS, INTEREST_EVIDENCE_PURPOSES, interestsSchema,
} from "./schema.ts";
import {
  DEFAULT_INTEREST_RULES,
  type Attribution, type ClueView, type DelegationRecord, type ExcerptResult,
  type FeedbackAggregate, type FeedbackAxis, type FeedbackContributionRecord, type FeedbackProposalInput,
  type FeedbackValue, type IngestOutcome, type InterestContributionRecord, type InterestDetailView,
  type InterestExperienceCandidate, type InterestExperienceMode,
  type InterestProposalInput, type InterestRelationRecord, type InterestRules, type InterestSignal,
  type InterestStage, type InterestStatus, type InterestSubject, type InterestSupportView,
  type InterestTopicRecord, type InterestView, type ObservationInterestInput, type ObservationInterestResult,
  type OwnIdeaInput, type OwnIdeaRecord, type PersonalizationMode, type PersonalizationView,
  type ApprovedOwnCatalogEntry, type ApprovedOwnCatalogInput, type CatalogIdeaOutcome, type CatalogImportResult,
  type OwnIdeaEvidenceInput, type OwnIdeaEvidenceRecord, type OwnIdeaEvidenceResult, type OwnIdeaMaterialRef,
  type OwnIdeaProgressKind, type OwnIdeaRevokeResult,
  type RecallTopic, type RecallView, type RecalculateResult, type RecordDelegatedInterestInput,
  type RegisterDelegationInput, type RelationKind, type ResetResult, type SweepResult,
} from "./types.ts";

type Row = Record<string, unknown>;

const DAY = 86_400_000;
const INTEREST_SUBJECTS: readonly InterestSubject[] = ["owner", "lulu"];
const SIGNALS: readonly InterestSignal[] = ["explicit", "practice", "question", "mention"];
const AXES: readonly FeedbackAxis[] = ["content", "style", "timing", "frequency", "accuracy"];
const VALUES: readonly FeedbackValue[] = ["positive", "negative", "correction", "unclear"];
const RELATION_KINDS: readonly RelationKind[] = ["synonym", "parent", "child", "sibling"];

const num = (value: unknown) => Number(value);
const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
const maybeNum = (value: unknown) => (value === null || value === undefined ? null : Number(value));

function sha(...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function normalizeLabel(label: string): string {
  return label.normalize("NFKC").trim().replace(/\s+/gu, " ");
}

function labelKey(label: string): string {
  return normalizeLabel(label).toLowerCase();
}

function safeLabel(label: unknown): string | undefined {
  if (!safeText(label, 80)) return undefined;
  if (!normalizeLabel(label)) return undefined;
  return normalizeLabel(label);
}

function safeId(value: unknown, max = 200): string | undefined {
  if (!safeText(value, max)) return undefined;
  return value;
}

function stringArray(value: unknown): string[] {
  if (typeof value !== "string" || !value.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function validTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("sv-SE", { timeZone }).format(0);
    return true;
  } catch {
    return false;
  }
}

export function localDateInZone(at: number, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("sv-SE", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(at);
    const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    return [values.year, values.month, values.day].join("-");
  } catch {
    return new Date(at).toISOString().slice(0, 10);
  }
}

function normalizeRules(input: Partial<InterestRules> | undefined): InterestRules {
  const rules: InterestRules = { ...DEFAULT_INTEREST_RULES, ...(input ?? {}) };
  if (!safeText(rules.version, 80)) throw Error("Invalid interest rule version");
  if (!Number.isSafeInteger(rules.evidenceRetentionMs) || rules.evidenceRetentionMs <= 0
    || rules.evidenceRetentionMs > DEFAULT_EVIDENCE_RETENTION_MS) {
    throw Error("Interest evidence retention must be positive and at most 7 days");
  }
  if (!Number.isSafeInteger(rules.trialWindowMs) || rules.trialWindowMs <= 0
    || rules.trialWindowMs > 366 * DAY) throw Error("Invalid interest trial window");
  if (!Number.isSafeInteger(rules.feedbackStatWindowMs) || rules.feedbackStatWindowMs <= 0
    || rules.feedbackStatWindowMs > 366 * DAY) throw Error("Invalid feedback statistics window");
  if (!Number.isSafeInteger(rules.promotionMinDates) || rules.promotionMinDates < 1
    || rules.promotionMinDates > 16) throw Error("Invalid interest promotion date count");
  if (!validTimeZone(rules.timeZone)) throw Error("Invalid interest time zone");
  return rules;
}

export function hasInterestsSchema(db: DatabaseSync): boolean {
  return !!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'interest_meta'").get();
}

export function ensureInterestsSchema(db: DatabaseSync): void {
  db.exec(interestsSchema);
}

/**
 * Ingest verified observation proposals directly inside a W01 B transaction.
 * The controller uses this entry point; W06 never applies controls or writes
 * authority here.
 */
export function ingestInterestObservation(
  tx: LayerTx, input: ObservationInterestInput, options: { rules?: Partial<InterestRules>; timeZone?: string } = {},
): ObservationInterestResult {
  ensureInterestsSchema(tx.db);
  const rules = normalizeRules(options.rules);
  let timeZone = options.timeZone ?? rules.timeZone;
  try {
    timeZone = options.timeZone ?? tx.state().timeZone;
  } catch {
    // Fall back to the configured rule time zone.
  }
  return ingestObservationTx({ tx, rules: { ...rules, timeZone }, timeZone }, input);
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return !!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function bumpMeta(tx: LayerTx, at: number, rules: InterestRules): number {
  tx.db.prepare("UPDATE interest_meta SET revision = revision + 1, rule_version = ?, updated_at = ? WHERE id = 1")
    .run(rules.version, at);
  const row = tx.db.prepare("SELECT revision FROM interest_meta WHERE id = 1").get() as Row | undefined;
  return num(row?.revision);
}

function metaRevision(db: DatabaseSync): number {
  if (!hasInterestsSchema(db)) return 0;
  const row = db.prepare("SELECT revision FROM interest_meta WHERE id = 1").get() as Row | undefined;
  return num(row?.revision);
}

interface Ctx {
  tx: LayerTx;
  rules: InterestRules;
  timeZone: string;
}

function topicFromRow(row: Row): InterestTopicRecord {
  return {
    topicId: String(row.topic_id),
    subject: row.subject as InterestSubject,
    label: String(row.label),
    origin: String(row.origin),
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
  };
}

function relationFromRow(row: Row): InterestRelationRecord {
  return {
    id: String(row.id),
    subject: row.subject as InterestSubject,
    fromTopicId: String(row.from_topic),
    toTopicId: String(row.to_topic),
    kind: row.kind as RelationKind,
    state: row.state as "active" | "revoked",
    sourceRoot: text(row.source_root),
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
    revokedAt: maybeNum(row.revoked_at),
  };
}

function contributionFromRow(row: Row): InterestContributionRecord {
  return {
    id: String(row.id),
    subject: row.subject as InterestSubject,
    topicId: String(row.topic_id),
    rootType: String(row.root_type),
    rootId: String(row.root_id),
    rootVersion: String(row.root_version),
    purpose: String(row.purpose),
    factId: String(row.fact_id),
    experienceId: experienceIdFromFactId(String(row.topic_id), String(row.fact_id)),
    signal: String(row.signal),
    attribution: row.attribution as Attribution,
    counted: num(row.counted) === 1,
    quoteSpan: text(row.quote_span),
    evidenceId: text(row.evidence_id),
    evidenceRevision: maybeNum(row.evidence_revision),
    occurredAt: num(row.occurred_at),
    localDate: String(row.local_date),
    evidenceExpiresAt: num(row.evidence_expires_at),
    statExpiresAt: num(row.stat_expires_at),
    delegationId: text(row.delegation_id),
    ruleVersion: String(row.rule_version),
    state: row.state as "current" | "expired" | "invalid",
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
  };
}

function feedbackFromRow(row: Row): FeedbackContributionRecord {
  return {
    id: String(row.id),
    subject: row.subject as InterestSubject,
    targetId: String(row.target_id),
    axis: row.axis as FeedbackAxis,
    value: row.value as FeedbackValue,
    rootType: String(row.root_type),
    rootId: String(row.root_id),
    rootVersion: String(row.root_version),
    purpose: String(row.purpose),
    evidenceId: text(row.evidence_id),
    evidenceRevision: maybeNum(row.evidence_revision),
    occurredAt: num(row.occurred_at),
    localDate: String(row.local_date),
    evidenceExpiresAt: num(row.evidence_expires_at),
    statExpiresAt: num(row.stat_expires_at),
    ruleVersion: String(row.rule_version),
    state: row.state as "current" | "expired" | "invalid",
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
  };
}

function ownIdeaEvidenceFromRow(row: Row, at: number): OwnIdeaEvidenceRecord {
  const evidenceValid = String(row.eu_state) === "current"
    && Number(row.eu_revision) === Number(row.evidence_revision)
    && (row.eu_expires_at === null || row.eu_expires_at === undefined || Number(row.eu_expires_at) > at);
  return {
    id: String(row.id),
    ideaId: String(row.idea_id),
    kind: String(row.kind) as OwnIdeaProgressKind,
    evidenceId: String(row.evidence_id),
    evidenceRevision: num(row.evidence_revision),
    rootType: String(row.root_type),
    rootId: String(row.root_id),
    rootVersion: String(row.root_version),
    purpose: String(row.purpose),
    factId: String(row.fact_id),
    signal: String(row.signal ?? ""),
    detail: text(row.detail),
    occurredAt: num(row.occurred_at),
    state: String(row.state) === "current" ? (evidenceValid ? "current" : "invalid") : "invalid",
    current: String(row.state) === "current" && evidenceValid,
    createdAt: num(row.created_at),
  };
}

function ownIdeaFromRow(row: Row, meta?: Row, evidenceRows: readonly Row[] = [], at = 0): OwnIdeaRecord {
  const material = meta ? parseJsonArray<OwnIdeaMaterialRef>(meta.material_json) : [];
  return {
    ideaId: String(row.idea_id),
    subject: "lulu",
    topicId: text(row.topic_id),
    label: String(row.label),
    origin: String(row.origin),
    novelty: num(row.novelty),
    support: stringArray(row.support),
    state: row.state as OwnIdeaRecord["state"],
    expiresAt: num(row.expires_at),
    version: num(row.version),
    materialRefs: material,
    gaps: meta ? parseJsonArray<string>(meta.gaps_json) : [],
    supportEvidence: evidenceRows.map((evidenceRow) => ownIdeaEvidenceFromRow(evidenceRow, at)),
    lastProgressAt: meta ? maybeNum(meta.last_progress_at) : null,
    reviewAt: meta ? maybeNum(meta.review_at) : null,
    nextReviewCondition: meta ? text(meta.next_review_condition) : null,
    catalogId: meta ? text(meta.catalog_id) : null,
    catalogVersion: meta ? text(meta.catalog_version) : null,
    entryId: meta ? text(meta.entry_id) : null,
    ruleVersion: meta ? String(meta.rule_version) : "c07@1.0",
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
  };
}

function parseJsonArray<T>(value: unknown): T[] {
  try {
    if (typeof value !== "string" || !value) return [];
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed as T[] : [];
  } catch {
    return [];
  }
}

function delegationFromRow(row: Row): DelegationRecord {
  return {
    delegationId: String(row.delegation_id),
    subject: row.subject as InterestSubject,
    purpose: String(row.purpose),
    endAt: num(row.end_at),
    state: row.state as DelegationRecord["state"],
    revokedAt: maybeNum(row.revoked_at),
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
  };
}

function getTopic(db: DatabaseSync, topicId: string): InterestTopicRecord | undefined {
  const row = db.prepare("SELECT * FROM interest_topic WHERE topic_id = ?").get(topicId) as Row | undefined;
  return row ? topicFromRow(row) : undefined;
}

function findTopic(db: DatabaseSync, subject: InterestSubject, label: string): InterestTopicRecord | undefined {
  const row = db.prepare("SELECT * FROM interest_topic WHERE subject = ? AND label_key = ?")
    .get(subject, labelKey(label)) as Row | undefined;
  return row ? topicFromRow(row) : undefined;
}

function ensureTopicTx(
  ctx: Ctx, subject: InterestSubject, label: string, origin: string, at: number,
): InterestTopicRecord {
  ensureInterestsSchema(ctx.tx.db);
  const existing = findTopic(ctx.tx.db, subject, label);
  if (existing) return existing;
  const normalized = normalizeLabel(label);
  const key = normalized.toLowerCase();
  const topicId = sha("lulu-interest-topic-v1", ctx.tx.scopeRef, ctx.tx.bindingEpoch, subject, key);
  ctx.tx.db.prepare(`INSERT INTO interest_topic(topic_id, subject, label, label_key, origin, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(topicId, subject, normalized, key, origin, at, at);
  ctx.tx.db.prepare(`INSERT OR IGNORE INTO interest_state
    (subject, topic_id, state, confirmed, confidence, support_count, support_root_ids, support_dates,
     last_independent_at, review_at, rule_version, version, created_at, updated_at)
    VALUES (?, ?, 'tentative', 0, 0, 0, '[]', '[]', NULL, NULL, ?, 1, ?, ?)`)
    .run(subject, topicId, ctx.rules.version, at, at);
  bumpMeta(ctx.tx, at, ctx.rules);
  return getTopic(ctx.tx.db, topicId)!;
}

function activeRelations(db: DatabaseSync, subject: InterestSubject, topicId: string, kinds: readonly RelationKind[]): Row[] {
  if (!hasInterestsSchema(db) || !kinds.length) return [];
  const marks = kinds.map(() => "?").join(",");
  return db.prepare(`SELECT * FROM interest_relation WHERE subject = ? AND state = 'active'
    AND kind IN (${marks}) AND (from_topic = ? OR to_topic = ?)`)
    .all(subject, ...kinds, topicId, topicId) as Row[];
}

function relatedTopics(
  db: DatabaseSync, subject: InterestSubject, topicId: string, kinds: readonly RelationKind[], maxRounds = 16,
): { topicId: string; relation: RelationKind; viaTopicId: string }[] {
  const seen = new Set<string>([topicId]);
  const queue: { id: string; relation: RelationKind | "self"; via: string | null }[] = [{ id: topicId, relation: "self", via: null }];
  const out: { topicId: string; relation: RelationKind; viaTopicId: string }[] = [];
  for (let round = 0; round < maxRounds && queue.length; round++) {
    const current = queue.shift()!;
    const edges = activeRelations(db, subject, current.id, kinds);
    for (const edge of edges) {
      const from = String(edge.from_topic);
      const to = String(edge.to_topic);
      const other = from === current.id ? to : from;
      if (seen.has(other)) continue;
      seen.add(other);
      const relation = String(edge.kind) as RelationKind;
      out.push({ topicId: other, relation, viaTopicId: current.id });
      queue.push({ id: other, relation, via: current.id });
    }
  }
  return out;
}

function synonymGroup(db: DatabaseSync, subject: InterestSubject, topicId: string): string[] {
  return [topicId, ...relatedTopics(db, subject, topicId, ["synonym"]).map((item) => item.topicId)];
}

function aliasesFor(db: DatabaseSync, topicId: string): string[] {
  if (!hasInterestsSchema(db)) return [];
  const topic = getTopic(db, topicId);
  if (!topic) return [];
  const labels: string[] = [];
  for (const related of relatedTopics(db, topic.subject, topicId, ["synonym"])) {
    const other = getTopic(db, related.topicId);
    if (other) labels.push(other.label);
  }
  return uniqueSorted(labels);
}

function thirdPartyAttribution(quote: string): boolean {
  const marker = /(?:我的朋友|我朋友|朋友|同事|家人|别人|他人|有人|网友|同学|老师|老板|妈妈|爸爸|女朋友|男朋友|妻子|丈夫|他们|她们|(?:他|她|它|你)(?:之前|刚才|上次|前面)?(?:说|提到)|助手|机器人|Lulu|AI|引用|转载|转述|听说|据说)/u;
  return marker.test(quote);
}

function longTermOwnerStatement(quote: string): boolean {
  const marker = /(?:长期|一直|一直以来|以后|持续|坚持|始终|永远|长期以)/u;
  return marker.test(quote);
}

function literalOwnerQuote(textValue: string, quote: unknown): boolean {
  if (!safeText(quote, 400)) return false;
  const first = textValue.indexOf(quote);
  if (first < 0 || first !== textValue.lastIndexOf(quote)) return false;
  return ownerSpan(textValue, [first, first + quote.length]);
}

function inboundRoot(db: DatabaseSync, eventId: string, allowApplied: boolean): Row | undefined {
  const row = db.prepare("SELECT * FROM inbound_event WHERE id = ?").get(eventId) as Row | undefined;
  if (!row) return undefined;
  const status = String(row.status);
  if (status === "unverified" || status === "registered") return undefined;
  if (status === "applied" && !allowApplied) return undefined;
  return row;
}

interface ContributionEvidenceRow extends Row {
  id: string;
  root_id: string;
  purpose: string;
  subject_id: string;
  fact_id: string;
  state: string;
  evidence_state: string | null;
  evidence_expires: number | null;
  evidence_excerpt: string | null;
  evidence_quote: string | null;
  evidence_revoked: number;
}

function contributionEvidence(db: DatabaseSync, subject: InterestSubject, topicId: string): ContributionEvidenceRow[] {
  if (!hasInterestsSchema(db)) return [];
  return db.prepare(`SELECT c.*, e.state AS evidence_state, e.expires_at AS evidence_expires,
      e.excerpt AS evidence_excerpt, e.quote_span AS evidence_quote,
      CASE WHEN EXISTS (
        SELECT 1 FROM replay_mark r WHERE r.key = 'evidence_root:' || c.root_id
          OR r.key = 'evidence:' || COALESCE(c.evidence_id, '')
          OR (r.key = 'forget:interest:' || c.topic_id AND c.occurred_at <= r.first_at)
      ) THEN 1 ELSE 0 END AS evidence_revoked
    FROM interest_contribution c LEFT JOIN evidence_use e ON e.id = c.evidence_id
    WHERE c.subject = ? AND c.topic_id = ? AND c.state = 'current'
    ORDER BY c.occurred_at, c.id`).all(subject, topicId) as unknown as ContributionEvidenceRow[];
}

function evidenceStatsUsable(row: ContributionEvidenceRow): boolean {
  if (num(row.evidence_revoked) === 1) return false;
  const state = row.evidence_state;
  if (state === null || state === undefined) return false;
  return state !== "invalid" && state !== "superseded";
}

function evidenceExcerptUsable(row: ContributionEvidenceRow, now: number): boolean {
  if (!evidenceStatsUsable(row)) return false;
  if (row.evidence_state !== "current") return false;
  return row.evidence_expires !== null && num(row.evidence_expires) > now;
}

interface StateRow {
  state: InterestStage;
  confirmed: boolean;
  confidence: number;
  supportCount: number;
  supportRootIds: string[];
  supportDates: string[];
  lastIndependentAt: number | null;
  reviewAt: number | null;
  ruleVersion: string;
  version: number;
}

function stateRow(db: DatabaseSync, subject: InterestSubject, topicId: string): StateRow | undefined {
  if (!hasInterestsSchema(db)) return undefined;
  const row = db.prepare("SELECT * FROM interest_state WHERE subject = ? AND topic_id = ?")
    .get(subject, topicId) as Row | undefined;
  if (!row) return undefined;
  return {
    state: row.state as InterestStage,
    confirmed: num(row.confirmed) === 1,
    confidence: num(row.confidence),
    supportCount: num(row.support_count),
    supportRootIds: stringArray(row.support_root_ids),
    supportDates: stringArray(row.support_dates),
    lastIndependentAt: maybeNum(row.last_independent_at),
    reviewAt: maybeNum(row.review_at),
    ruleVersion: String(row.rule_version),
    version: num(row.version),
  };
}

interface Evaluation {
  topic: InterestTopicRecord;
  previous: StateRow | undefined;
  state: InterestStage;
  confirmed: boolean;
  confidence: number;
  supportCount: number;
  supportRootIds: string[];
  supportDates: string[];
  lastIndependentAt: number | null;
  reviewAt: number | null;
  ruleVersion: string;
  version: number;
  supports: ContributionEvidenceRow[];
  invalidated: number;
}

function evaluateTopic(
  db: DatabaseSync, rules: InterestRules, subject: InterestSubject, topicId: string, at: number,
): Evaluation | undefined {
  const topic = getTopic(db, topicId);
  if (!topic || topic.subject !== subject) return undefined;
  const previous = stateRow(db, subject, topicId);
  const rows = contributionEvidence(db, subject, topicId);
  const valid: ContributionEvidenceRow[] = [];
  let invalidated = 0;
  for (const row of rows) {
    const counted = num(row.counted) === 1 && row.attribution === "owner";
    if (!evidenceStatsUsable(row)) {
      if (counted) invalidated++;
      continue;
    }
    if (num(row.stat_expires_at) <= at) continue;
    if (counted) valid.push(row);
  }
  let confirmed = previous?.confirmed === true;
  if (confirmed && valid.length === 0 && invalidated > 0) confirmed = false;
  const dates = uniqueSorted(valid.map((row) => String(row.local_date)));
  const roots = uniqueSorted(valid.map((row) => String(row.root_id)));
  const qualifier = valid.some((row) => ["practice", "explicit", "mention"].includes(String(row.signal)));
  let state: InterestStage;
  let confidence: number;
  if (confirmed) {
    state = "active";
    confidence = 1;
  } else if (dates.length >= rules.promotionMinDates && qualifier) {
    state = "active";
    confidence = Math.min(0.9, 0.5 + 0.15 * dates.length);
  } else if (dates.length > 0) {
    state = previous?.state === "active" || previous?.state === "fading" ? "fading" : "tentative";
    confidence = state === "fading" ? 0.2 : 0.3;
  } else {
    state = "archived";
    confidence = 0;
  }
  const last = valid.length ? Math.max(...valid.map((row) => num(row.occurred_at))) : null;
  const nextExpiry = valid.length ? Math.min(...valid.map((row) => num(row.stat_expires_at))) : null;
  return {
    topic,
    previous,
    state,
    confirmed,
    confidence,
    supportCount: dates.length,
    supportRootIds: roots,
    supportDates: dates,
    lastIndependentAt: last,
    reviewAt: confirmed ? null : nextExpiry,
    ruleVersion: rules.version,
    version: previous?.version ?? 1,
    supports: rows,
    invalidated,
  };
}

function writeEvaluation(ctx: Ctx, evaluation: Evaluation, at: number): boolean {
  const previous = evaluation.previous;
  const changed = !previous
    || previous.state !== evaluation.state
    || previous.confirmed !== evaluation.confirmed
    || previous.confidence !== evaluation.confidence
    || previous.supportCount !== evaluation.supportCount
    || previous.lastIndependentAt !== evaluation.lastIndependentAt
    || previous.reviewAt !== evaluation.reviewAt
    || previous.ruleVersion !== evaluation.ruleVersion
    || JSON.stringify(previous.supportRootIds) !== JSON.stringify(evaluation.supportRootIds)
    || JSON.stringify(previous.supportDates) !== JSON.stringify(evaluation.supportDates);
  if (!changed) return false;
  ctx.tx.db.prepare(`INSERT INTO interest_state
    (subject, topic_id, state, confirmed, confidence, support_count, support_root_ids, support_dates,
     last_independent_at, review_at, rule_version, version, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(subject, topic_id) DO UPDATE SET
      state = excluded.state, confirmed = excluded.confirmed, confidence = excluded.confidence,
      support_count = excluded.support_count, support_root_ids = excluded.support_root_ids,
      support_dates = excluded.support_dates, last_independent_at = excluded.last_independent_at,
      review_at = excluded.review_at, rule_version = excluded.rule_version,
      version = excluded.version, updated_at = excluded.updated_at`).run(
    evaluation.topic.subject, evaluation.topic.topicId, evaluation.state,
    evaluation.confirmed ? 1 : 0, evaluation.confidence, evaluation.supportCount,
    JSON.stringify(evaluation.supportRootIds), JSON.stringify(evaluation.supportDates),
    evaluation.lastIndependentAt, evaluation.reviewAt, evaluation.ruleVersion,
    (previous?.version ?? 0) + 1, previous ? evaluation.topic.createdAt : at, at,
  );
  return true;
}

function viewOf(evaluation: Evaluation, db: DatabaseSync): InterestView {
  return {
    subject: evaluation.topic.subject,
    topicId: evaluation.topic.topicId,
    label: evaluation.topic.label,
    origin: evaluation.topic.origin,
    state: evaluation.state,
    confirmed: evaluation.confirmed,
    confidence: evaluation.confidence,
    supportCount: evaluation.supportCount,
    supportRootIds: evaluation.supportRootIds,
    supportDates: evaluation.supportDates,
    lastIndependentAt: evaluation.lastIndependentAt,
    reviewAt: evaluation.reviewAt,
    ruleVersion: evaluation.ruleVersion,
    aliases: aliasesFor(db, evaluation.topic.topicId),
    version: evaluation.version,
  };
}

function storedView(topic: InterestTopicRecord, stored: StateRow, db: DatabaseSync): InterestView {
  return {
    subject: topic.subject,
    topicId: topic.topicId,
    label: topic.label,
    origin: topic.origin,
    state: stored.state,
    confirmed: stored.confirmed,
    confidence: stored.confidence,
    supportCount: stored.supportCount,
    supportRootIds: stored.supportRootIds,
    supportDates: stored.supportDates,
    lastIndependentAt: stored.lastIndependentAt,
    reviewAt: stored.reviewAt,
    ruleVersion: stored.ruleVersion,
    aliases: aliasesFor(db, topic.topicId),
    version: stored.version,
  };
}

function recalcTopic(ctx: Ctx, subject: InterestSubject, topicId: string, at: number): { view: InterestView | null; changed: boolean } {
  const evaluation = evaluateTopic(ctx.tx.db, ctx.rules, subject, topicId, at);
  if (!evaluation) return { view: null, changed: false };
  const changed = writeEvaluation(ctx, evaluation, at);
  const fresh = changed ? evaluateTopic(ctx.tx.db, ctx.rules, subject, topicId, at) ?? evaluation : evaluation;
  return { view: viewOf(fresh, ctx.tx.db), changed };
}

function topicOriginForSignal(signal: InterestSignal): string {
  return signal === "explicit" ? "owner_explicit" : "owner_inferred";
}

function experienceFactId(topicId: string, experienceId: string): string {
  return "topic:" + topicId + ":exp:" + experienceId;
}

function experienceIdFromFactId(topicId: string, factId: string): string | null {
  const prefix = experienceFactId(topicId, "");
  return factId.startsWith(prefix) && factId.length > prefix.length ? factId.slice(prefix.length) : null;
}

function getExperience(db: DatabaseSync, experienceId: string): Row | undefined {
  if (!safeId(experienceId, 200)) return undefined;
  return db.prepare("SELECT * FROM interest_experience WHERE experience_id = ?")
    .get(experienceId) as Row | undefined;
}

function resolveExperienceRoot(db: DatabaseSync, experienceId: string): Row | undefined {
  let current = getExperience(db, experienceId);
  const seen = new Set<string>();
  while (current && current.state === "merged" && current.merged_into) {
    const id = String(current.experience_id);
    if (seen.has(id)) return undefined;
    seen.add(id);
    current = getExperience(db, String(current.merged_into));
  }
  return current && current.state === "current" ? current : undefined;
}

function experienceTreeIds(db: DatabaseSync, experienceId: string): string[] {
  const ids: string[] = [experienceId];
  const seen = new Set<string>(ids);
  for (let index = 0; index < ids.length && index < 32; index += 1) {
    const rows = db.prepare("SELECT experience_id FROM interest_experience WHERE subject = 'owner' AND merged_into = ?")
      .all(ids[index]!) as Row[];
    for (const row of rows) {
      const id = String(row.experience_id);
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
  }
  return ids;
}

function ensureExperienceRow(
  ctx: Ctx, topicId: string, eventId: string, experienceId: string, basisDate: string, at: number,
): void {
  if (getExperience(ctx.tx.db, experienceId)) return;
  ctx.tx.db.prepare(`INSERT INTO interest_experience
    (experience_id, subject, topic_id, basis_root_id, basis_date, state, merged_into, created_at, updated_at)
    VALUES (?, 'owner', ?, ?, ?, 'current', NULL, ?, ?)`).run(
    experienceId, topicId, eventId, basisDate, at, at,
  );
}

function setExperienceContributionDates(
  ctx: Ctx, topicId: string, experienceIds: readonly string[], date: string, at: number,
): void {
  for (const experienceId of experienceIds) {
    ctx.tx.db.prepare(`UPDATE interest_contribution SET local_date = ?, updated_at = ?
      WHERE subject = 'owner' AND topic_id = ? AND fact_id = ?`).run(
      date, at, topicId, experienceFactId(topicId, experienceId),
    );
  }
}

function experienceHasUsableSupport(
  db: DatabaseSync, topicId: string, experienceId: string, at: number,
): boolean {
  const factId = experienceFactId(topicId, experienceId);
  const rows = contributionEvidence(db, "owner", topicId).filter((row) => String(row.fact_id) === factId);
  return rows.some((row) =>
    num(row.counted) === 1 && row.attribution === "owner" && evidenceStatsUsable(row)
    && num(row.stat_expires_at) > at);
}

function applyExperienceCorrection(
  ctx: Ctx, topic: InterestTopicRecord, proposal: InterestProposalInput, at: number,
): { ok: boolean; reason: string | null; duplicate?: boolean; experienceId?: string } {
  const experience = proposal.experience;
  if (!experience || (experience.mode !== "merge" && experience.mode !== "split")
    || typeof experience.ref !== "string" || !experience.ref.trim()
    || typeof experience.corrects !== "string" || !experience.corrects.trim()) {
    return { ok: false, reason: "invalid_experience_reference" };
  }
  const refRoot = resolveExperienceRoot(ctx.tx.db, experience.ref);
  const source = getExperience(ctx.tx.db, experience.corrects);
  if (!refRoot || !source || refRoot.subject !== "owner" || source.subject !== "owner"
    || refRoot.topic_id !== topic.topicId || source.topic_id !== topic.topicId) {
    return { ok: false, reason: "experience_ref_unknown" };
  }
  const sourceId = String(source.experience_id);
  const rootId = String(refRoot.experience_id);
  if (experience.mode === "merge") {
    if (sourceId === rootId) return { ok: false, reason: "experience_ref_unknown" };
    if (source.state === "merged") {
      const existingRoot = resolveExperienceRoot(ctx.tx.db, sourceId);
      return existingRoot && String(existingRoot.experience_id) === rootId
        ? { ok: true, reason: null, duplicate: true, experienceId: rootId }
        : { ok: false, reason: "experience_ref_unknown" };
    }
    if (source.state !== "current") return { ok: false, reason: "experience_ref_unknown" };
    const ids = experienceTreeIds(ctx.tx.db, sourceId);
    ctx.tx.db.prepare(`UPDATE interest_experience SET state = 'merged', merged_into = ?, updated_at = ?
      WHERE experience_id = ?`).run(rootId, at, sourceId);
    setExperienceContributionDates(ctx, topic.topicId, ids, String(refRoot.basis_date), at);
    return { ok: true, reason: null, experienceId: rootId };
  }
  if (source.state === "current") return { ok: true, reason: null, duplicate: true, experienceId: sourceId };
  if (source.state !== "merged" || !source.merged_into) return { ok: false, reason: "experience_ref_unknown" };
  const existingRoot = resolveExperienceRoot(ctx.tx.db, sourceId);
  if (!existingRoot || String(existingRoot.experience_id) !== rootId) {
    return { ok: false, reason: "experience_ref_unknown" };
  }
  const ids = experienceTreeIds(ctx.tx.db, sourceId);
  ctx.tx.db.prepare(`UPDATE interest_experience SET state = 'current', merged_into = NULL, updated_at = ?
    WHERE experience_id = ?`).run(at, sourceId);
  setExperienceContributionDates(ctx, topic.topicId, ids, String(source.basis_date), at);
  return { ok: true, reason: null, experienceId: sourceId };
}

/** Recent owner experience candidates the program may show the observer. */
export function recentInterestExperiences(
  store: LayerStore, options: { subject?: InterestSubject; limit?: number } = {},
): InterestExperienceCandidate[] {
  if (!hasInterestsSchema(store.db)) return [];
  const exists = store.db.prepare(
    "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'interest_experience'",
  ).get();
  if (!exists) return [];
  const subject = options.subject ?? "owner";
  if (!INTEREST_SUBJECTS.includes(subject)) return [];
  const limit = Math.min(Math.max(options.limit ?? 8, 1), 32);
  const rows = store.db.prepare(`SELECT e.*, t.label FROM interest_experience e
    JOIN interest_topic t ON t.topic_id = e.topic_id
    WHERE e.subject = ? AND e.state IN ('current','merged')
    ORDER BY e.updated_at DESC, e.experience_id LIMIT ?`).all(subject, limit) as Row[];
  return rows.map((row) => ({
    experienceId: String(row.experience_id), topicId: String(row.topic_id),
    label: String(row.label), basisDate: String(row.basis_date),
    state: row.state as "current" | "merged",
    mergedInto: row.merged_into === null || row.merged_into === undefined ? null : String(row.merged_into),
  }));
}

function makeContributionId(
  ctx: Ctx, subject: InterestSubject, topicId: string, rootType: string, rootId: string,
  purpose: string, factId: string,
): string {
  return sha("lulu-interest-contribution-v1", ctx.tx.scopeRef, ctx.tx.bindingEpoch, subject, topicId,
    rootType, rootId, purpose, factId);
}

function recordObservedInterest(
  ctx: Ctx, event: Row, textValue: string, proposal: InterestProposalInput,
): IngestOutcome {
  const label = safeLabel(proposal?.label);
  if (!label || !SIGNALS.includes(proposal?.signal) || typeof proposal?.quote !== "string") {
    return { kind: "interest", subject: "owner", outcome: "invalid", reason: "invalid_interest_proposal" };
  }
  if (!literalOwnerQuote(textValue, proposal.quote)) {
    return { kind: "interest", subject: "owner", outcome: "invalid", reason: "quote_not_owner_literal", label };
  }
  const at = num(event.received_at);
  const eventId = String(event.id);
  const revision = num(event.revision);
  // A deterministic topic-id check blocks an old queued observation from
  // recreating a forgotten interest topic even after a restart.
  const topicIdCandidate = sha("lulu-interest-topic-v1", ctx.tx.scopeRef, ctx.tx.bindingEpoch,
    "owner", normalizeLabel(label).toLowerCase());
  if (hasTable(ctx.tx.db, "replay_mark")) {
    const mark = ctx.tx.db.prepare("SELECT first_at FROM replay_mark WHERE key = ?")
      .get("forget:interest:" + topicIdCandidate) as Row | undefined;
    if (mark && at <= num(mark.first_at)) {
      return { kind: "interest", subject: "owner", outcome: "invalid", reason: "target_forgotten", label };
    }
  }
  const topic = ensureTopicTx(ctx, "owner", label, topicOriginForSignal(proposal.signal), ctx.tx.now());
  const attribution: Attribution = thirdPartyAttribution(proposal.quote) ? "clue" : "owner";
  const counted = attribution === "owner";
  const purpose = "interest.observed";
  const now = ctx.tx.now();
  let localDate = localDateInZone(at, ctx.timeZone);
  let factId = "topic:" + topic.topicId;
  let experienceId: string | null = null;
  let experienceMode: InterestExperienceMode | undefined;
  const experienceInput = proposal.experience;
  if (experienceInput) {
    const mode = experienceInput.mode;
    if (mode !== "new" && mode !== "continue" && mode !== "merge" && mode !== "split") {
      return {
        kind: "interest", subject: "owner", outcome: "held", reason: "invalid_experience_reference",
        topicId: topic.topicId, label, signal: proposal.signal, attribution,
      };
    }
    experienceMode = mode;
    if (attribution === "clue") {
      // A quoted friend/assistant never creates or joins the owner's
      // experience, even when the same message also has an owner practice.
      factId = "topic:" + topic.topicId + ":clue:"
        + sha("lulu-interest-clue-v1", ctx.tx.scopeRef, ctx.tx.bindingEpoch, topic.topicId, eventId, proposal.quote);
    } else if (mode === "merge" || mode === "split") {
      const corrected = applyExperienceCorrection(ctx, topic, proposal, now);
      if (!corrected.ok) {
        return {
          kind: "interest", subject: "owner", outcome: "held", reason: corrected.reason,
          topicId: topic.topicId, label, signal: proposal.signal, attribution,
          experienceId: null, experienceMode: mode,
        };
      }
      if (corrected.duplicate) {
        return {
          kind: "interest", subject: "owner", outcome: "duplicate", reason: "experience_correction_exists",
          topicId: topic.topicId, label, signal: proposal.signal, counted: false, attribution,
          experienceId: corrected.experienceId ?? null, experienceMode: mode,
        };
      }
      bumpMeta(ctx.tx, now, ctx.rules);
      return {
        kind: "interest", subject: "owner", outcome: "applied",
        reason: mode === "merge" ? "experience_merged" : "experience_split",
        topicId: topic.topicId, label, signal: proposal.signal, counted: false, attribution,
        experienceId: corrected.experienceId ?? null, experienceMode: mode,
      };
    } else if (mode === "new") {
      experienceId = sha("lulu-interest-experience-v1", ctx.tx.scopeRef, ctx.tx.bindingEpoch,
        "owner", topic.topicId, eventId, proposal.quote);
      ensureExperienceRow(ctx, topic.topicId, eventId, experienceId, localDate, now);
      factId = experienceFactId(topic.topicId, experienceId);
    } else {
      const ref = safeId(experienceInput.ref, 200);
      const root = ref ? resolveExperienceRoot(ctx.tx.db, ref) : undefined;
      if (!root || root.subject !== "owner" || root.topic_id !== topic.topicId) {
        return {
          kind: "interest", subject: "owner", outcome: "held", reason: "experience_ref_unknown",
          topicId: topic.topicId, label, signal: proposal.signal, attribution,
          experienceId: null, experienceMode: mode,
        };
      }
      if (!experienceHasUsableSupport(ctx.tx.db, topic.topicId, String(root.experience_id), now)) {
        return {
          kind: "interest", subject: "owner", outcome: "held", reason: "experience_support_missing",
          topicId: topic.topicId, label, signal: proposal.signal, attribution,
          experienceId: null, experienceMode: mode,
        };
      }
      experienceId = String(root.experience_id);
      localDate = String(root.basis_date);
      factId = experienceFactId(topic.topicId, experienceId);
    }
  }
  const existing = ctx.tx.db.prepare(`SELECT * FROM interest_contribution
    WHERE root_type = 'inbound' AND root_id = ? AND purpose = ? AND subject = 'owner' AND fact_id = ?`)
    .get(eventId, purpose, factId) as Row | undefined;
  if (existing) {
    const current = contributionFromRow(existing);
    return {
      kind: "interest", subject: "owner", outcome: "duplicate", reason: "contribution_exists",
      topicId: topic.topicId, label, signal: proposal.signal, counted: current.counted,
      attribution: current.attribution, contributionId: current.id, evidenceId: current.evidenceId ?? undefined,
      evidenceExpiresAt: current.evidenceExpiresAt, statExpiresAt: current.statExpiresAt,
      experienceId: current.experienceId, experienceMode,
    };
  }
  const evidenceExpires = at + ctx.rules.evidenceRetentionMs;
  const contribution = ctx.tx.recordContribution({
    rootType: "inbound", rootId: eventId, rootVersion: String(revision), purpose,
    subjectId: "owner", factId, signal: proposal.signal, quoteSpan: proposal.quote,
    occurredAt: at, expiresAt: evidenceExpires,
  });
  if (!contribution.evidence || (contribution.outcome !== "applied" && contribution.outcome !== "duplicate")) {
    return {
      kind: "interest", subject: "owner", outcome: contribution.outcome === "duplicate" ? "duplicate" : "invalid",
      reason: contribution.reason ?? "evidence_rejected", topicId: topic.topicId, label,
    };
  }
  const statExpires = at + ctx.rules.trialWindowMs;
  const id = makeContributionId(ctx, "owner", topic.topicId, "inbound", eventId, purpose, factId);
  ctx.tx.db.prepare(`INSERT INTO interest_contribution
    (id, subject, topic_id, root_type, root_id, root_version, purpose, fact_id, signal, attribution, counted,
     quote_span, evidence_id, evidence_revision, occurred_at, local_date, evidence_expires_at,
     stat_expires_at, delegation_id, rule_version, state, created_at, updated_at)
    VALUES (?, 'owner', ?, 'inbound', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'current', ?, ?)`)
    .run(id, topic.topicId, eventId, String(revision), purpose, factId, proposal.signal, attribution,
      counted ? 1 : 0, proposal.quote, contribution.evidence.id, contribution.evidence.revision,
      at, localDate, evidenceExpires, statExpires,
      ctx.rules.version, now, now);
  if (counted && proposal.signal === "explicit" && longTermOwnerStatement(proposal.quote)) {
    ctx.tx.db.prepare("UPDATE interest_state SET confirmed = 1 WHERE subject = 'owner' AND topic_id = ?")
      .run(topic.topicId);
  }
  bumpMeta(ctx.tx, now, ctx.rules);
  return {
    kind: "interest", subject: "owner", outcome: "applied", reason: null, topicId: topic.topicId,
    label, signal: proposal.signal, counted, attribution, contributionId: id,
    evidenceId: contribution.evidence.id, evidenceExpiresAt: evidenceExpires, statExpiresAt: statExpires,
    experienceId, experienceMode,
  };
}

function recordObservedFeedback(ctx: Ctx, event: Row, textValue: string, proposal: FeedbackProposalInput): IngestOutcome {
  const target = safeId(proposal?.target, 200);
  if (!target || !AXES.includes(proposal?.axis) || !VALUES.includes(proposal?.value)
    || typeof proposal?.quote !== "string") {
    return { kind: "feedback", subject: "owner", outcome: "invalid", reason: "invalid_feedback_proposal" };
  }
  if (!literalOwnerQuote(textValue, proposal.quote)) {
    return { kind: "feedback", subject: "owner", outcome: "invalid", reason: "quote_not_owner_literal", targetId: target };
  }
  const at = num(event.received_at);
  const eventId = String(event.id);
  const revision = num(event.revision);
  // A target-level forget marker blocks an old queued/backup observation
  // whose received time predates the forget. A genuinely new explicit
  // statement after the forget remains learnable.
  if (hasTable(ctx.tx.db, "replay_mark")) {
    const mark = ctx.tx.db.prepare("SELECT first_at FROM replay_mark WHERE key = ?")
      .get("forget:feedback:" + target) as Row | undefined;
    if (mark && at <= num(mark.first_at)) {
      return { kind: "feedback", subject: "owner", outcome: "invalid", reason: "target_forgotten", targetId: target };
    }
  }
  const existing = ctx.tx.db.prepare(`SELECT * FROM interest_feedback
    WHERE root_type = 'inbound' AND root_id = ? AND subject = 'owner' AND target_id = ? AND axis = ?`)
    .get(eventId, target, proposal.axis) as Row | undefined;
  if (existing) {
    const current = feedbackFromRow(existing);
    return {
      kind: "feedback", subject: "owner", outcome: "duplicate", reason: "feedback_exists",
      targetId: target, axis: proposal.axis, value: current.value, evidenceId: current.evidenceId ?? undefined,
      evidenceExpiresAt: current.evidenceExpiresAt, statExpiresAt: current.statExpiresAt,
    };
  }
  const purpose = "feedback." + proposal.axis;
  const factId = "target:" + target;
  const evidenceExpires = at + ctx.rules.evidenceRetentionMs;
  const contribution = ctx.tx.recordContribution({
    rootType: "inbound", rootId: eventId, rootVersion: String(revision), purpose, subjectId: "owner",
    factId, signal: proposal.axis + ":" + proposal.value, quoteSpan: proposal.quote,
    occurredAt: at, expiresAt: evidenceExpires,
  });
  if (!contribution.evidence || (contribution.outcome !== "applied" && contribution.outcome !== "duplicate")) {
    return {
      kind: "feedback", subject: "owner", outcome: contribution.outcome === "duplicate" ? "duplicate" : "invalid",
      reason: contribution.reason ?? "evidence_rejected", targetId: target, axis: proposal.axis, value: proposal.value,
    };
  }
  const statExpires = at + ctx.rules.feedbackStatWindowMs;
  const id = sha("lulu-interest-feedback-v1", ctx.tx.scopeRef, ctx.tx.bindingEpoch, eventId,
    "owner", target, proposal.axis);
  const now = ctx.tx.now();
  ctx.tx.db.prepare(`INSERT INTO interest_feedback
    (id, subject, target_id, axis, value, root_type, root_id, root_version, purpose, evidence_id,
     evidence_revision, occurred_at, local_date, evidence_expires_at, stat_expires_at, rule_version, state,
     created_at, updated_at)
    VALUES (?, 'owner', ?, ?, ?, 'inbound', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'current', ?, ?)`)
    .run(id, target, proposal.axis, proposal.value, eventId, String(revision), purpose,
      contribution.evidence.id, contribution.evidence.revision, at, localDateInZone(at, ctx.timeZone),
      evidenceExpires, statExpires, ctx.rules.version, now, now);
  bumpMeta(ctx.tx, now, ctx.rules);
  return {
    kind: "feedback", subject: "owner", outcome: "applied", reason: null, targetId: target,
    axis: proposal.axis, value: proposal.value, evidenceId: contribution.evidence.id,
    evidenceExpiresAt: evidenceExpires, statExpiresAt: statExpires,
  };
}

function ingestObservationTx(ctx: Ctx, input: ObservationInterestInput): ObservationInterestResult {
  ensureInterestsSchema(ctx.tx.db);
  const result: ObservationInterestResult = { interests: [], feedback: [] };
  const event = inboundRoot(ctx.tx.db, input.eventId, false);
  if (!event) {
    const outcome: IngestOutcome = {
      kind: "interest", subject: "owner", outcome: "invalid", reason: "root_not_ready_or_unknown",
    };
    for (const proposal of input.interests ?? []) {
      result.interests.push({ ...outcome, label: safeLabel(proposal?.label) });
    }
    for (const proposal of input.feedback ?? []) {
      result.feedback.push({
        ...outcome, kind: "feedback", targetId: safeId(proposal?.target), axis: proposal?.axis, value: proposal?.value,
      });
    }
    return result;
  }
  if (typeof input.text !== "string" || !input.text) {
    for (const proposal of input.interests ?? []) {
      result.interests.push({
        kind: "interest", subject: "owner", outcome: "invalid", reason: "text_unavailable", label: safeLabel(proposal?.label),
      });
    }
    for (const proposal of input.feedback ?? []) {
      result.feedback.push({
        kind: "feedback", subject: "owner", outcome: "invalid", reason: "text_unavailable",
        targetId: safeId(proposal?.target), axis: proposal?.axis, value: proposal?.value,
      });
    }
    return result;
  }
  const touched = new Set<string>();
  for (const proposal of input.interests ?? []) {
    const outcome = recordObservedInterest(ctx, event, input.text, proposal);
    result.interests.push(outcome);
    if (outcome.topicId && outcome.outcome === "applied") touched.add(outcome.topicId);
  }
  for (const proposal of input.feedback ?? []) {
    result.feedback.push(recordObservedFeedback(ctx, event, input.text, proposal));
  }
  const now = ctx.tx.now();
  for (const topicId of touched) {
    const recalculated = recalcTopic(ctx, "owner", topicId, now);
    if (recalculated.changed) bumpMeta(ctx.tx, now, ctx.rules);
  }
  return result;
}

function inferAttributionForQuote(quote: string): Attribution {
  return thirdPartyAttribution(quote) ? "clue" : "owner";
}

export interface InterestBookOptions {
  now?: () => number;
  rules?: Partial<InterestRules>;
  timeZone?: string;
}

export interface EnsureTopicInput {
  subject: InterestSubject;
  label: string;
  origin?: string;
}

export interface EnsureTopicResult {
  outcome: Outcome;
  reason: string | null;
  topic: InterestTopicRecord | null;
}

export interface RelationInput {
  subject?: InterestSubject;
  fromTopicId: string;
  toTopicId: string;
  kind: RelationKind;
  sourceRoot?: string;
}

export interface RelationResult {
  outcome: Outcome;
  reason: string | null;
  relation: InterestRelationRecord | null;
}

export interface SplitResult {
  outcome: Outcome;
  reason: string | null;
  relation: InterestRelationRecord | null;
  carriedRestrictions: number;
}

export interface DelegationRevokeResult {
  outcome: Outcome;
  reason: string | null;
  revokedEvidence: number;
  topics: string[];
}

export class InterestBook {
  readonly store: LayerStore;
  readonly #options: InterestBookOptions;

  constructor(store: LayerStore, options: InterestBookOptions = {}) {
    this.store = store;
    this.#options = options;
  }

  get rules(): InterestRules {
    return normalizeRules(this.#options.rules);
  }

  #now(value?: number): number {
    return value ?? this.#options.now?.() ?? Date.now();
  }

  #timeZone(): string {
    const configured = this.#options.timeZone ?? this.#options.rules?.timeZone;
    if (configured) return configured;
    try {
      return this.store.state().timeZone;
    } catch {
      return DEFAULT_INTEREST_RULES.timeZone;
    }
  }

  #ctx(tx: LayerTx): Ctx {
    const rules = this.rules;
    const timeZone = this.#timeZone();
    return { tx, rules: { ...rules, timeZone }, timeZone };
  }

  /** Ingest verified observation proposals inside the caller's B transaction. */
  ingest(tx: LayerTx, input: ObservationInterestInput): ObservationInterestResult {
    return ingestObservationTx(this.#ctx(tx), input);
  }

  /** Convenience wrapper when the caller owns the surrounding transaction. */
  recordObservation(input: ObservationInterestInput): ObservationInterestResult {
    return this.store.transaction((tx) => this.ingest(tx, input));
  }

  topic(topicId: string): InterestTopicRecord | undefined {
    if (!hasInterestsSchema(this.store.db)) return undefined;
    return getTopic(this.store.db, topicId);
  }

  topics(filter: { subject?: InterestSubject } = {}): InterestTopicRecord[] {
    if (!hasInterestsSchema(this.store.db)) return [];
    const rows = filter.subject
      ? this.store.db.prepare("SELECT * FROM interest_topic WHERE subject = ? ORDER BY subject, label").all(filter.subject)
      : this.store.db.prepare("SELECT * FROM interest_topic ORDER BY subject, label").all();
    return (rows as Row[]).map(topicFromRow);
  }

  ensureTopic(input: EnsureTopicInput): EnsureTopicResult {
    return this.store.transaction((tx) => {
      ensureInterestsSchema(tx.db);
      const label = safeLabel(input?.label);
      if (!label || !INTEREST_SUBJECTS.includes(input?.subject)) {
        return { outcome: "invalid", reason: "invalid_topic", topic: null };
      }
      const origin = safeId(input.origin, 80) ?? (input.subject === "lulu" ? "lulu_own" : "owner_inferred");
      const ctx = this.#ctx(tx);
      const before = findTopic(tx.db, input.subject, label);
      const topic = ensureTopicTx(ctx, input.subject, label, origin, this.#now());
      return { outcome: before ? "duplicate" : "applied", reason: before ? "topic_exists" : null, topic };
    });
  }

  relations(filter: { subject?: InterestSubject; activeOnly?: boolean } = {}): InterestRelationRecord[] {
    if (!hasInterestsSchema(this.store.db)) return [];
    const clauses: string[] = [];
    const values: (string | number)[] = [];
    if (filter.subject) {
      clauses.push("subject = ?");
      values.push(filter.subject);
    }
    if (filter.activeOnly !== false) clauses.push("state = 'active'");
    const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
    const rows = this.store.db.prepare("SELECT * FROM interest_relation" + where + " ORDER BY created_at, id")
      .all(...values) as Row[];
    return rows.map(relationFromRow);
  }

  addRelation(input: RelationInput): RelationResult {
    return this.store.transaction((tx) => {
      const ctx = this.#ctx(tx);
      ensureInterestsSchema(tx.db);
      if (!RELATION_KINDS.includes(input?.kind)) {
        return { outcome: "invalid", reason: "invalid_relation_kind", relation: null };
      }
      const from = getTopic(tx.db, input.fromTopicId);
      const to = getTopic(tx.db, input.toTopicId);
      if (!from || !to) return { outcome: "invalid", reason: "unknown_topic", relation: null };
      if (from.topicId === to.topicId) return { outcome: "invalid", reason: "self_relation", relation: null };
      const subject = input.subject ?? from.subject;
      if (from.subject !== to.subject || from.subject !== subject) {
        return { outcome: "invalid", reason: "subject_mismatch", relation: null };
      }
      if (input.kind === "synonym") {
        const existingPath = relatedTopics(tx.db, subject, to.topicId, ["synonym"]);
        if (existingPath.some((item) => item.topicId === from.topicId)) {
          return { outcome: "invalid", reason: "relation_cycle", relation: null };
        }
      }
      const existing = tx.db.prepare(`SELECT * FROM interest_relation WHERE subject = ? AND from_topic = ?
        AND to_topic = ? AND kind = ? AND state = 'active'`)
        .get(subject, from.topicId, to.topicId, input.kind) as Row | undefined;
      if (existing) {
        return { outcome: "duplicate", reason: "relation_exists", relation: relationFromRow(existing) };
      }
      const at = this.#now();
      if (input.kind === "synonym") {
        const controls = new ControlBook(this.store, { now: (this.#options.now ?? (() => at)) });
        const alias = controls.addAlias(from.topicId, to.topicId, "alias");
        if (alias.result !== "applied" && alias.result !== "duplicate") {
          return { outcome: alias.result, reason: "alias_" + (alias.reason ?? "rejected"), relation: null };
        }
      }
      const id = randomUUID();
      tx.db.prepare(`INSERT INTO interest_relation(id, subject, from_topic, to_topic, kind, state,
        source_root, created_at, updated_at, revoked_at)
        VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL)`).run(
        id, subject, from.topicId, to.topicId, input.kind, safeId(input.sourceRoot, 200) ?? null, at, at,
      );
      bumpMeta(tx, at, ctx.rules);
      const created = tx.db.prepare("SELECT * FROM interest_relation WHERE id = ?").get(id) as Row;
      return { outcome: "applied", reason: null, relation: relationFromRow(created) };
    });
  }

  mergeSynonyms(input: {
    primaryTopicId: string; aliasTopicId: string; subject?: InterestSubject; sourceRoot?: string;
  }): RelationResult {
    return this.addRelation({
      subject: input.subject, fromTopicId: input.aliasTopicId, toTopicId: input.primaryTopicId,
      kind: "synonym", sourceRoot: input.sourceRoot,
    });
  }

  /**
   * Split a synonym mapping. The original relation row and W03 target map stay
   * as revoked history. Any active restriction that covered the merged group
   * is copied to every member before the control alias is removed, so a
   * stop/pause issued while merged cannot be bypassed by splitting.
   */
  splitSynonym(input: { fromTopicId: string; toTopicId: string }): SplitResult {
    return this.store.transaction((tx) => {
      const ctx = this.#ctx(tx);
      ensureInterestsSchema(tx.db);
      const from = getTopic(tx.db, input.fromTopicId);
      const to = getTopic(tx.db, input.toTopicId);
      if (!from || !to) return { outcome: "invalid", reason: "unknown_topic", relation: null, carriedRestrictions: 0 };
      if (from.subject !== to.subject) {
        return { outcome: "invalid", reason: "subject_mismatch", relation: null, carriedRestrictions: 0 };
      }
      const row = tx.db.prepare(`SELECT * FROM interest_relation WHERE subject = ? AND kind = 'synonym'
        AND state = 'active' AND ((from_topic = ? AND to_topic = ?) OR (from_topic = ? AND to_topic = ?))`)
        .get(from.subject, from.topicId, to.topicId, to.topicId, from.topicId) as Row | undefined;
      if (!row) return { outcome: "duplicate", reason: "relation_missing", relation: null, carriedRestrictions: 0 };
      const relation = relationFromRow(row);
      const at = this.#now();
      const group = synonymGroup(tx.db, from.subject, relation.fromTopicId);
      const carried = materializeGroupRestrictions(tx, relation, group, at);
      const controls = new ControlBook(this.store, { now: this.#options.now ?? (() => at) });
      controls.removeAlias(relation.fromTopicId, relation.toTopicId);
      controls.removeAlias(relation.toTopicId, relation.fromTopicId);
      tx.db.prepare("UPDATE interest_relation SET state = 'revoked', revoked_at = ?, updated_at = ? WHERE id = ?")
        .run(at, at, relation.id);
      bumpMeta(tx, at, ctx.rules);
      for (const topicId of group) recalcTopic(ctx, from.subject, topicId, at);
      const revoked = tx.db.prepare("SELECT * FROM interest_relation WHERE id = ?").get(relation.id) as Row;
      return {
        outcome: "applied", reason: null, relation: relationFromRow(revoked),
        carriedRestrictions: carried,
      };
    });
  }

  removeRelation(input: RelationInput): SplitResult {
    if (input.kind === "synonym") return this.splitSynonym({
      fromTopicId: input.fromTopicId, toTopicId: input.toTopicId,
    });
    return this.store.transaction((tx) => {
      const ctx = this.#ctx(tx);
      ensureInterestsSchema(tx.db);
      const at = this.#now();
      const row = tx.db.prepare(`SELECT * FROM interest_relation WHERE from_topic = ? AND to_topic = ?
        AND kind = ? AND state = 'active'`).get(input.fromTopicId, input.toTopicId, input.kind) as Row | undefined;
      if (!row) return { outcome: "duplicate", reason: "relation_missing", relation: null, carriedRestrictions: 0 };
      tx.db.prepare("UPDATE interest_relation SET state = 'revoked', revoked_at = ?, updated_at = ? WHERE id = ?")
        .run(at, at, String(row.id));
      bumpMeta(tx, at, ctx.rules);
      const revoked = tx.db.prepare("SELECT * FROM interest_relation WHERE id = ?").get(String(row.id)) as Row;
      return { outcome: "applied", reason: null, relation: relationFromRow(revoked), carriedRestrictions: 0 };
    });
  }

  recall(input: { topicId: string; subject?: InterestSubject }): RecallView | undefined {
    if (!hasInterestsSchema(this.store.db)) return undefined;
    const topic = getTopic(this.store.db, input.topicId);
    if (!topic) return undefined;
    if (input.subject && input.subject !== topic.subject) return undefined;
    const rules = this.rules;
    const at = this.#now();
    const related = relatedTopics(this.store.db, topic.subject, topic.topicId, RELATION_KINDS);
    const topics: RecallTopic[] = [{
      topicId: topic.topicId, subject: topic.subject, label: topic.label, relation: "self",
      viaTopicId: null, state: stateRow(this.store.db, topic.subject, topic.topicId)?.state ?? null,
      confirmed: stateRow(this.store.db, topic.subject, topic.topicId)?.confirmed ?? false,
    }];
    for (const item of related) {
      const other = getTopic(this.store.db, item.topicId);
      if (!other || other.subject !== topic.subject) continue;
      const stored = stateRow(this.store.db, other.subject, other.topicId);
      const evaluation = other.subject === "owner"
        ? evaluateTopic(this.store.db, rules, other.subject, other.topicId, at)
        : undefined;
      topics.push({
        topicId: other.topicId, subject: other.subject, label: other.label, relation: item.relation,
        viaTopicId: item.viaTopicId, state: evaluation?.state ?? stored?.state ?? null,
        confirmed: evaluation?.confirmed ?? stored?.confirmed ?? false,
      });
    }
    return {
      subject: topic.subject, topicId: topic.topicId, label: topic.label, topics,
      labels: uniqueSorted(topics.map((item) => item.label)),
    };
  }

  currentInterests(input: {
    subject?: InterestSubject; now?: number; includeTentative?: boolean; includeFading?: boolean;
  } = {}): InterestView[] {
    if (!hasInterestsSchema(this.store.db)) return [];
    const subject = input.subject ?? "owner";
    if (!INTEREST_SUBJECTS.includes(subject)) return [];
    const rules = this.rules;
    const at = this.#now(input.now);
    const rows = this.store.db.prepare("SELECT topic_id FROM interest_state WHERE subject = ? ORDER BY topic_id")
      .all(subject) as Row[];
    const views: InterestView[] = [];
    for (const row of rows) {
      const topicId = String(row.topic_id);
      if (subject === "lulu" && !this.#hasValidOwnIdea(topicId, at)) continue;
      if (subject === "lulu") {
        const topic = getTopic(this.store.db, topicId);
        const stored = stateRow(this.store.db, subject, topicId);
        if (!topic || !stored || stored.state === "archived") continue;
        if (stored.state === "fading" && !input.includeFading) continue;
        if (stored.state === "tentative" && !input.includeTentative) continue;
        views.push(storedView(topic, stored, this.store.db));
        continue;
      }
      const evaluation = evaluateTopic(this.store.db, rules, subject, topicId, at);
      if (!evaluation) continue;
      if (evaluation.state === "archived") continue;
      if (evaluation.state === "fading" && !input.includeFading) continue;
      if (evaluation.state === "tentative" && !input.includeTentative) continue;
      if (!evaluation.confirmed && evaluation.supportCount === 0) continue;
      views.push(viewOf(evaluation, this.store.db));
    }
    return views;
  }

  interestDetail(input: { topicId: string; subject?: InterestSubject; now?: number }): InterestDetailView | undefined {
    if (!hasInterestsSchema(this.store.db)) return undefined;
    const topic = getTopic(this.store.db, input.topicId);
    if (!topic) return undefined;
    if (input.subject && input.subject !== topic.subject) return undefined;
    const at = this.#now(input.now);
    const evaluation = evaluateTopic(this.store.db, this.rules, topic.subject, topic.topicId, at);
    const stored = stateRow(this.store.db, topic.subject, topic.topicId);
    const supportsRows = topic.subject === "owner" ? (evaluation?.supports ?? []) : [];
    const view = topic.subject === "owner"
      ? (evaluation ? viewOf(evaluation, this.store.db) : undefined)
      : (stored ? storedView(topic, stored, this.store.db) : undefined);
    if (!view) return undefined;
    const supports: InterestSupportView[] = supportsRows.map((row) => {
      const usable = evidenceExcerptUsable(row, at);
      const revoked = num(row.evidence_revoked) === 1;
      const state = String(row.evidence_state ?? "");
      const reason = usable ? null
        : revoked ? "revoked"
          : state === "expired" ? "expired"
            : state === "invalid" ? "invalid"
              : state === "superseded" ? "superseded"
                : num(row.evidence_expires_at) <= at ? "expired"
                  : "unavailable";
      return {
        rootType: String(row.root_type), rootId: String(row.root_id), rootVersion: String(row.root_version),
        purpose: String(row.purpose), factId: String(row.fact_id), signal: String(row.signal),
        attribution: row.attribution as Attribution, counted: num(row.counted) === 1,
        occurredAt: num(row.occurred_at), localDate: String(row.local_date),
        evidenceId: text(row.evidence_id), evidenceRevision: maybeNum(row.evidence_revision),
        evidenceExpiresAt: num(row.evidence_expires_at), statExpiresAt: num(row.stat_expires_at),
        delegationId: text(row.delegation_id), state: row.state as InterestSupportView["state"],
        excerptAvailable: usable, excerpt: usable ? (text(row.evidence_quote) ?? text(row.evidence_excerpt)) : null,
        excerptReason: reason,
      };
    });
    return { ...view, supports };
  }

  clues(input: { subject?: InterestSubject; now?: number } = {}): ClueView[] {
    if (!hasInterestsSchema(this.store.db)) return [];
    const subject = input.subject ?? "owner";
    const at = this.#now(input.now);
    const rows = this.store.db.prepare(`SELECT c.*, t.label, e.state AS evidence_state,
        e.expires_at AS evidence_expires, e.excerpt AS evidence_excerpt, e.quote_span AS evidence_quote,
        CASE WHEN EXISTS (
          SELECT 1 FROM replay_mark r WHERE r.key = 'evidence_root:' || c.root_id
            OR r.key = 'evidence:' || COALESCE(c.evidence_id, '')
        ) THEN 1 ELSE 0 END AS evidence_revoked
      FROM interest_contribution c JOIN interest_topic t ON t.topic_id = c.topic_id
        LEFT JOIN evidence_use e ON e.id = c.evidence_id
      WHERE c.subject = ? AND c.attribution = 'clue' AND c.state = 'current'
        AND c.stat_expires_at > ?
      ORDER BY c.occurred_at, c.id`).all(subject, at) as unknown as ContributionEvidenceRow[];
    return rows.filter((row) => evidenceExcerptUsable(row, at)).map((row) => {
      return {
        subject, topicId: String(row.topic_id), label: String(row.label), rootId: String(row.root_id),
        signal: String(row.signal), purpose: String(row.purpose), occurredAt: num(row.occurred_at),
        localDate: String(row.local_date), evidenceId: text(row.evidence_id),
        evidenceExpiresAt: num(row.evidence_expires_at), statExpiresAt: num(row.stat_expires_at),
        excerptAvailable: true,
        excerpt: text(row.evidence_quote) ?? text(row.evidence_excerpt),
      };
    });
  }

  contributions(filter: {
    subject?: InterestSubject; topicId?: string; state?: "current" | "expired" | "invalid";
  } = {}): InterestContributionRecord[] {
    if (!hasInterestsSchema(this.store.db)) return [];
    const clauses: string[] = [];
    const values: string[] = [];
    if (filter.subject) { clauses.push("subject = ?"); values.push(filter.subject); }
    if (filter.topicId) { clauses.push("topic_id = ?"); values.push(filter.topicId); }
    if (filter.state) { clauses.push("state = ?"); values.push(filter.state); }
    const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
    const rows = this.store.db.prepare(
      "SELECT * FROM interest_contribution" + where + " ORDER BY occurred_at, id",
    ).all(...values) as Row[];
    return rows.map(contributionFromRow);
  }

  feedbackContributions(filter: {
    subject?: InterestSubject; targetId?: string; state?: "current" | "expired" | "invalid";
  } = {}): FeedbackContributionRecord[] {
    if (!hasInterestsSchema(this.store.db)) return [];
    const clauses: string[] = [];
    const values: string[] = [];
    if (filter.subject) { clauses.push("subject = ?"); values.push(filter.subject); }
    if (filter.targetId) { clauses.push("target_id = ?"); values.push(filter.targetId); }
    if (filter.state) { clauses.push("state = ?"); values.push(filter.state); }
    const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
    const rows = this.store.db.prepare(
      "SELECT * FROM interest_feedback" + where + " ORDER BY occurred_at, id",
    ).all(...values) as Row[];
    return rows.map(feedbackFromRow);
  }

  feedbackSummary(input: {
    subject?: InterestSubject; target?: string; now?: number;
  } = {}): FeedbackAggregate[] {
    if (!hasInterestsSchema(this.store.db)) return [];
    const subject = input.subject ?? "owner";
    const at = this.#now(input.now);
    const rows = this.store.db.prepare(`SELECT f.*, e.state AS evidence_state, e.expires_at AS evidence_expires,
        e.excerpt AS evidence_excerpt, e.quote_span AS evidence_quote,
        CASE WHEN EXISTS (
        SELECT 1 FROM replay_mark r WHERE r.key = 'evidence_root:' || f.root_id
          OR r.key = 'evidence:' || COALESCE(f.evidence_id, '')
          OR (r.key = 'forget:feedback:' || f.target_id AND f.occurred_at <= r.first_at)
        ) THEN 1 ELSE 0 END AS evidence_revoked
      FROM interest_feedback f LEFT JOIN evidence_use e ON e.id = f.evidence_id
      WHERE f.subject = ? AND f.state = 'current' AND f.stat_expires_at > ?
      ORDER BY f.target_id, f.axis, f.value`).all(subject, at) as unknown as ContributionEvidenceRow[];
    const groups = new Map<string, {
      subject: InterestSubject; targetId: string; axis: FeedbackAxis; value: FeedbackValue;
      rootIds: Set<string>; localDates: Set<string>; lastAt: number | null;
    }>();
    for (const row of rows) {
      if (!evidenceStatsUsable(row)) continue;
      if (input.target && String(row.target_id) !== input.target) continue;
      const key = String(row.target_id) + "\n" + String(row.axis) + "\n" + String(row.value);
      const group = groups.get(key) ?? {
        subject, targetId: String(row.target_id), axis: row.axis as FeedbackAxis,
        value: row.value as FeedbackValue, rootIds: new Set<string>(), localDates: new Set<string>(),
        lastAt: null,
      };
      group.rootIds.add(String(row.root_id));
      group.localDates.add(String(row.local_date));
      group.lastAt = Math.max(group.lastAt ?? 0, num(row.occurred_at));
      groups.set(key, group);
    }
    return [...groups.values()].map((group) => ({
      subject: group.subject, targetId: group.targetId, axis: group.axis, value: group.value,
      count: group.localDates.size, rootIds: uniqueSorted([...group.rootIds]), lastAt: group.lastAt,
    }));
  }

  delegations(): DelegationRecord[] {
    if (!hasInterestsSchema(this.store.db)) return [];
    const rows = this.store.db.prepare("SELECT * FROM interest_delegation ORDER BY created_at, delegation_id")
      .all() as Row[];
    return rows.map(delegationFromRow);
  }

  readExcerpt(input: { evidenceId: string; now?: number }): ExcerptResult {
    const at = this.#now(input.now);
    const base: ExcerptResult = {
      allowed: false, reason: "unknown_evidence", evidenceId: input.evidenceId, purpose: null,
      expiresAt: null, excerpt: null,
    };
    if (!hasInterestsSchema(this.store.db)) return base;
    const row = this.store.db.prepare("SELECT * FROM evidence_use WHERE id = ?").get(input.evidenceId) as Row | undefined;
    if (!row) return base;
    const purpose = String(row.purpose);
    const result: ExcerptResult = {
      allowed: false, reason: null, evidenceId: input.evidenceId, purpose,
      expiresAt: maybeNum(row.expires_at), excerpt: null,
    };
    if (!(INTEREST_EVIDENCE_PURPOSES as readonly string[]).includes(purpose)) {
      return { ...result, reason: "not_interest_evidence" };
    }
    const revoked = !!this.store.db.prepare("SELECT 1 AS ok FROM replay_mark WHERE key = ? OR key = ?")
      .get("evidence_root:" + String(row.root_id), "evidence:" + input.evidenceId);
    if (revoked) return { ...result, reason: "revoked" };
    if (row.state !== "current") {
      return { ...result, reason: row.state === "expired" ? "expired" : String(row.state) };
    }
    if (row.expires_at !== null && row.expires_at !== undefined && at >= num(row.expires_at)) {
      return { ...result, reason: "expired" };
    }
    return {
      ...result, allowed: true, excerpt: text(row.quote_span) ?? text(row.excerpt),
    };
  }

  registerDelegation(input: RegisterDelegationInput): {
    outcome: Outcome; reason: string | null; delegation: DelegationRecord | null;
  } {
    return this.store.transaction((tx) => {
      ensureInterestsSchema(tx.db);
      const ctx = this.#ctx(tx);
      const id = safeId(input?.delegationId, 200);
      const subject = input?.subject ?? "owner";
      const purpose = safeId(input?.purpose, 80) ?? "delegated";
      const endAt = input?.endAt;
      const at = this.#now();
      if (!id || !INTEREST_SUBJECTS.includes(subject) || !Number.isSafeInteger(endAt) || endAt! <= at) {
        return { outcome: "invalid", reason: "invalid_delegation", delegation: null };
      }
      const existing = tx.db.prepare("SELECT * FROM interest_delegation WHERE delegation_id = ?").get(id) as Row | undefined;
      if (existing) {
        const current = delegationFromRow(existing);
        if (current.subject === subject && current.purpose === purpose && current.endAt === endAt) {
          return { outcome: "duplicate", reason: "delegation_exists", delegation: current };
        }
        return { outcome: "invalid", reason: "delegation_exists", delegation: current };
      }
      tx.db.prepare(`INSERT INTO interest_delegation(delegation_id, subject, purpose, end_at, state,
        revoked_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', NULL, ?, ?)`)
        .run(id, subject, purpose, endAt!, at, at);
      bumpMeta(tx, at, ctx.rules);
      const row = tx.db.prepare("SELECT * FROM interest_delegation WHERE delegation_id = ?").get(id) as Row;
      return { outcome: "applied", reason: null, delegation: delegationFromRow(row) };
    });
  }

  recordDelegatedInterest(input: RecordDelegatedInterestInput): IngestOutcome {
    return this.store.transaction((tx) => {
      const ctx = this.#ctx(tx);
      ensureInterestsSchema(tx.db);
      const base: IngestOutcome = {
        kind: "interest", subject: "owner", outcome: "invalid", reason: "invalid_delegated_interest",
      };
      const delegationId = safeId(input?.delegationId, 200);
      const label = safeLabel(input?.label);
      const at = this.#now();
      if (!delegationId || !label || !SIGNALS.includes(input?.signal)) return base;
      const delegationRow = tx.db.prepare("SELECT * FROM interest_delegation WHERE delegation_id = ?")
        .get(delegationId) as Row | undefined;
      if (!delegationRow) return { ...base, label, reason: "unknown_delegation" };
      const delegation = delegationFromRow(delegationRow);
      if (delegation.subject !== "owner") {
        return { ...base, label, reason: "delegation_subject_mismatch" };
      }
      if (delegation.state !== "active" || delegation.endAt <= at) {
        return { ...base, label, reason: "delegation_not_active" };
      }
      const event = inboundRoot(tx.db, input.eventId, true);
      if (!event) return { ...base, label, reason: "root_not_trusted" };
      if (typeof input.text !== "string" || !literalOwnerQuote(input.text, input.quote)) {
        return { ...base, label, reason: "quote_not_owner_literal" };
      }
      const attribution: Attribution = inferAttributionForQuote(input.quote);
      if (attribution !== "owner") return { ...base, label, reason: "attribution_ambiguous" };
      const topic = ensureTopicTx(ctx, "owner", label, "owner_explicit", at);
      const eventId = String(event.id);
      const revision = num(event.revision);
      const receivedAt = num(event.received_at);
      const purpose = "interest.delegated";
      const factId = "topic:" + topic.topicId;
      const existing = tx.db.prepare(`SELECT * FROM interest_contribution
        WHERE root_type = 'inbound' AND root_id = ? AND purpose = ? AND subject = 'owner' AND fact_id = ?`)
        .get(eventId, purpose, factId) as Row | undefined;
      if (existing) {
        const current = contributionFromRow(existing);
        return {
          kind: "interest", subject: "owner", outcome: "duplicate", reason: "contribution_exists",
          topicId: topic.topicId, label, signal: input.signal, counted: current.counted,
          attribution: current.attribution, contributionId: current.id, evidenceId: current.evidenceId ?? undefined,
          evidenceExpiresAt: current.evidenceExpiresAt, statExpiresAt: current.statExpiresAt,
        };
      }
      const contribution = tx.recordContribution({
        rootType: "inbound", rootId: eventId, rootVersion: String(revision), purpose,
        subjectId: "owner", factId, signal: input.signal, quoteSpan: input.quote,
        occurredAt: receivedAt, expiresAt: delegation.endAt,
      });
      if (!contribution.evidence || (contribution.outcome !== "applied" && contribution.outcome !== "duplicate")) {
        return {
          ...base, label, topicId: topic.topicId,
          outcome: contribution.outcome === "duplicate" ? "duplicate" : "invalid",
          reason: contribution.reason ?? "evidence_rejected",
        };
      }
      const id = makeContributionId(ctx, "owner", topic.topicId, "inbound", eventId, purpose, factId);
      const now = tx.now();
      tx.db.prepare(`INSERT INTO interest_contribution
        (id, subject, topic_id, root_type, root_id, root_version, purpose, fact_id, signal, attribution, counted,
         quote_span, evidence_id, evidence_revision, occurred_at, local_date, evidence_expires_at,
         stat_expires_at, delegation_id, rule_version, state, created_at, updated_at)
        VALUES (?, 'owner', ?, 'inbound', ?, ?, ?, ?, ?, 'owner', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'current', ?, ?)`)
        .run(id, topic.topicId, eventId, String(revision), purpose, factId, input.signal, input.quote,
          contribution.evidence.id, contribution.evidence.revision, receivedAt,
          localDateInZone(receivedAt, ctx.timeZone), delegation.endAt, delegation.endAt,
          delegationId, ctx.rules.version, now, now);
      bumpMeta(tx, now, ctx.rules);
      recalcTopic(ctx, "owner", topic.topicId, now);
      return {
        kind: "interest", subject: "owner", outcome: "applied", reason: null, topicId: topic.topicId,
        label, signal: input.signal, counted: true, attribution, contributionId: id,
        evidenceId: contribution.evidence.id, evidenceExpiresAt: delegation.endAt,
        statExpiresAt: delegation.endAt,
      };
    });
  }

  revokeDelegation(delegationId: string, now?: number): DelegationRevokeResult {
    return this.store.transaction((tx) => {
      ensureInterestsSchema(tx.db);
      const ctx = this.#ctx(tx);
      const at = this.#now(now);
      const row = tx.db.prepare("SELECT * FROM interest_delegation WHERE delegation_id = ?")
        .get(delegationId) as Row | undefined;
      if (!row) return { outcome: "invalid", reason: "unknown_delegation", revokedEvidence: 0, topics: [] };
      if (row.state === "revoked") {
        return { outcome: "duplicate", reason: "delegation_revoked", revokedEvidence: 0, topics: [] };
      }
      const topicRows = tx.db.prepare(`SELECT DISTINCT topic_id FROM interest_contribution
        WHERE delegation_id = ? AND state = 'current'`).all(delegationId) as Row[];
      const evidenceRows = tx.db.prepare(`SELECT DISTINCT c.evidence_id FROM interest_contribution AS c
        JOIN evidence_use AS e ON e.id = c.evidence_id
        WHERE c.delegation_id = ? AND c.state = 'current' AND c.evidence_id IS NOT NULL
          AND e.state = 'current'`).all(delegationId) as Row[];
      let revokedEvidence = 0;
      for (const evidence of evidenceRows) {
        // Invalidate through W01 so dependents built on this delegated use
        // (derived objects / reflection experience) follow the support graph
        // and W12 receives cleanup/recompute tasks. The independent inferred
        // use of the same root has its own evidence row and is untouched.
        const result = tx.revoke({ targetType: "evidence", targetId: String(evidence.evidence_id), reason: "delegation_revoked" });
        revokedEvidence += result.invalidatedEvidence;
      }
      tx.db.prepare("UPDATE interest_contribution SET state = 'invalid', updated_at = ? WHERE delegation_id = ? AND state = 'current'")
        .run(at, delegationId);
      tx.db.prepare("UPDATE interest_delegation SET state = 'revoked', revoked_at = ?, updated_at = ? WHERE delegation_id = ?")
        .run(at, at, delegationId);
      const topics = topicRows.map((item) => String(item.topic_id));
      for (const topicId of topics) recalcTopic(ctx, "owner", topicId, at);
      bumpMeta(tx, at, ctx.rules);
      return { outcome: "applied", reason: null, revokedEvidence, topics };
    });
  }

  #ideaMeta(db: DatabaseSync, ideaId: string): Row | undefined {
    return db.prepare("SELECT * FROM lulu_idea_meta WHERE idea_id = ?").get(ideaId) as Row | undefined;
  }

  #ideaStopped(db: DatabaseSync, ideaId: string): boolean {
    return !!db.prepare("SELECT 1 AS ok FROM lulu_idea_tombstone WHERE idea_id = ?").get(ideaId);
  }

  #ideaEvidenceRows(db: DatabaseSync, ideaId: string): Row[] {
    return db.prepare(`SELECT e.*, u.state AS eu_state, u.revision AS eu_revision, u.expires_at AS eu_expires_at
      FROM lulu_idea_evidence e LEFT JOIN evidence_use u ON u.id = e.evidence_id
      WHERE e.idea_id = ? ORDER BY e.created_at, e.id`).all(ideaId) as Row[];
  }

  #ideaPendingRows(db: DatabaseSync, ideaId: string): Row[] {
    return db.prepare(`SELECT e.*, u.state AS eu_state, u.revision AS eu_revision, u.expires_at AS eu_expires_at
      FROM lulu_idea_evidence e LEFT JOIN evidence_use u ON u.id = e.evidence_id
      WHERE e.idea_id = ? AND e.state = 'current' ORDER BY e.created_at, e.id`).all(ideaId) as Row[];
  }

  #ideaEvidenceValid(row: Row, at: number): boolean {
    return String(row.eu_state) === "current" && Number(row.eu_revision) === Number(row.evidence_revision)
      && (row.eu_expires_at === null || row.eu_expires_at === undefined || Number(row.eu_expires_at) > at);
  }

  #ideaRecord(db: DatabaseSync, row: Row, at: number): OwnIdeaRecord {
    return ownIdeaFromRow(row, this.#ideaMeta(db, String(row.idea_id)), this.#ideaEvidenceRows(db, String(row.idea_id)), at);
  }

  /** A cold-start idea with only catalog material stays usable until expiry.
   *  Once progress evidence was recorded, every recorded basis must still be
   *  current; an invalidated joint support hides the idea until recalculation
   *  rebuilds it from remaining independent evidence (or archives it). */
  #ideaIsCurrent(db: DatabaseSync, row: Row, at: number): boolean {
    const ideaId = String(row.idea_id);
    if (String(row.state) !== "active" || num(row.expires_at) <= at) return false;
    if (this.#ideaStopped(db, ideaId)) return false;
    const pending = this.#ideaPendingRows(db, ideaId);
    if (pending.some((entry) => !this.#ideaEvidenceValid(entry, at))) return false;
    const meta = this.#ideaMeta(db, ideaId);
    if (pending.length === 0 && meta && meta.last_progress_at !== null && meta.last_progress_at !== undefined) return false;
    return true;
  }

  #createOwnIdeaTx(tx: LayerTx, input: OwnIdeaInput & {
    entryJson?: string; catalogId?: string; catalogVersion?: string; entryId?: string;
  }, at: number): { outcome: Outcome; reason: string | null; idea: OwnIdeaRecord | null } {
    ensureInterestsSchema(tx.db);
    const ctx = this.#ctx(tx);
    const label = safeLabel(input?.label);
    const origin = safeId(input?.origin, 80);
    const novelty = input?.novelty;
    const expiresAt = input?.expiresAt;
    if (!label || !origin || typeof novelty !== "number" || !Number.isFinite(novelty)
      || novelty < 0 || novelty > 1 || !Number.isSafeInteger(expiresAt) || expiresAt! <= at) {
      return { outcome: "invalid", reason: "invalid_own_idea", idea: null };
    }
    const support = uniqueSorted((input.support ?? []).filter((item): item is string => typeof item === "string"));
    const ideaId = safeId(input.ideaId, 200)
      ?? sha("lulu-own-idea-v1", tx.scopeRef, tx.bindingEpoch, label, origin, at);
    if (this.#ideaStopped(tx.db, ideaId)) return { outcome: "invalid", reason: "idea_revoked", idea: null };
    const existing = tx.db.prepare("SELECT * FROM lulu_idea WHERE idea_id = ?").get(ideaId) as Row | undefined;
    if (existing) return { outcome: "duplicate", reason: "idea_exists", idea: this.#ideaRecord(tx.db, existing, at) };
    const topic = ensureTopicTx(ctx, "lulu", label, "lulu_own", at);
    tx.db.prepare(`INSERT INTO lulu_idea(idea_id, subject, topic_id, label, origin, novelty, support,
      state, expires_at, version, created_at, updated_at)
      VALUES (?, 'lulu', ?, ?, ?, ?, ?, 'active', ?, 1, ?, ?)`).run(
      ideaId, topic.topicId, label, origin, novelty, JSON.stringify(support), expiresAt!, at, at,
    );
    const refs = (input.materialRefs ?? []).filter((ref) => safeId(ref?.id, 200) && safeId(ref?.version, 200))
      .map((ref) => ({ id: safeId(ref.id, 200)!, version: safeId(ref.version, 200)! }));
    const gaps = uniqueSorted((input.gaps ?? []).filter((gap): gap is string => typeof gap === "string" && gap.trim() !== ""));
    tx.db.prepare(`INSERT OR REPLACE INTO lulu_idea_meta(idea_id, material_json, gaps_json, last_progress_at,
      review_at, next_review_condition, rule_version, catalog_id, catalog_version, entry_id, entry_json,
      created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      ideaId, JSON.stringify(refs), JSON.stringify(gaps),
      Number.isSafeInteger(input.reviewAt) ? input.reviewAt! : null,
      safeId(input.nextReviewCondition, 200) ?? null, ctx.rules.version,
      safeId(input.catalogId, 120) ?? null, safeId(input.catalogVersion, 120) ?? null,
      safeId(input.entryId, 120) ?? null, input.entryJson ?? "{}", at, at,
    );
    tx.db.prepare(`UPDATE interest_state SET state = 'active', confirmed = 0, confidence = ?,
      support_count = ?, support_root_ids = ?, support_dates = '[]', last_independent_at = ?,
      review_at = ?, rule_version = ?, version = version + 1, updated_at = ?
      WHERE subject = 'lulu' AND topic_id = ?`).run(
      novelty, support.length, JSON.stringify(support), at, expiresAt!, ctx.rules.version, at, topic.topicId,
    );
    bumpMeta(tx, at, ctx.rules);
    const row = tx.db.prepare("SELECT * FROM lulu_idea WHERE idea_id = ?").get(ideaId) as Row;
    return { outcome: "applied", reason: null, idea: this.#ideaRecord(tx.db, row, at) };
  }

  recordOwnIdea(input: OwnIdeaInput): { outcome: Outcome; reason: string | null; idea: OwnIdeaRecord | null } {
    return this.store.transaction((tx) => this.#createOwnIdeaTx(tx, input, this.#now()));
  }

  /** Import a host-approved public research catalog into Lulu's own idea pool.
   *  Only public catalog entries (question seed, public terms, allowed
   *  origins) are accepted; no owner message is copied and no permission or
   *  question id is derived from an owner scope. Replays keep one stable idea
   *  id per catalog entry; a stopped/expired idea is never recreated. */
  importApprovedCatalog(input: ApprovedOwnCatalogInput): CatalogImportResult {
    return this.store.transaction((tx) => {
      ensureInterestsSchema(tx.db);
      const at = this.#now();
      const catalogId = safeId(input?.catalogId, 80) ?? "";
      const version = safeId(input?.version, 80) ?? "";
      if (!catalogId || !version || input?.approved !== true || !Array.isArray(input?.entries)) {
        return {
          catalogId, version, revision: metaRevision(tx.db),
          outcomes: [{ entryId: "-", ideaId: "", outcome: "invalid" as const, reason: "catalog_not_approved", idea: null }],
        };
      }
      const horizon = Number.isSafeInteger(input.maxHorizonMs) && input.maxHorizonMs! > 0 ? input.maxHorizonMs! : 30 * DAY;
      const outcomes: CatalogIdeaOutcome[] = [];
      for (const entry of input.entries) {
        const entryId = safeId(entry?.entryId, 120);
        const label = safeLabel(entry?.label);
        if (!entryId || !label) {
          outcomes.push({ entryId: entryId ?? "-", ideaId: "", outcome: "invalid", reason: "invalid_catalog_entry", idea: null });
          continue;
        }
        const ideaId = "idea-" + sha("lulu-own-catalog-idea-v1", tx.scopeRef, tx.bindingEpoch, catalogId, entryId).slice(0, 32);
        const existing = tx.db.prepare("SELECT * FROM lulu_idea WHERE idea_id = ?").get(ideaId) as Row | undefined;
        if (existing) {
          const stopped = this.#ideaStopped(tx.db, ideaId);
          const inactive = num(existing.expires_at) <= at || String(existing.state) !== "active";
          outcomes.push({
            entryId, ideaId,
            outcome: stopped ? "stopped" : inactive ? "expired" : "duplicate",
            reason: stopped ? "idea_revoked" : inactive ? "idea_inactive" : "idea_exists",
            idea: this.#ideaRecord(tx.db, existing, at),
          });
          continue;
        }
        if (this.#ideaStopped(tx.db, ideaId)) {
          outcomes.push({ entryId, ideaId, outcome: "stopped", reason: "idea_revoked", idea: null });
          continue;
        }
        const expiresAt = entry.expiresAt;
        if (!Number.isSafeInteger(expiresAt) || expiresAt <= at) {
          outcomes.push({ entryId, ideaId, outcome: "expired", reason: "entry_expired", idea: null });
          continue;
        }
        if (expiresAt > at + horizon) {
          outcomes.push({ entryId, ideaId, outcome: "invalid", reason: "catalog_horizon_exceeded", idea: null });
          continue;
        }
        const hypothesis = safeId(entry.hypothesis ?? label, 2000) ?? label;
        const claims = (entry.claims ?? []).map((claim: { claimRef?: string; text?: string }) => ({
          claimRef: safeId(claim?.claimRef, 80) ?? "", text: safeId(claim?.text, 2000) ?? "",
        })).filter((claim: { claimRef: string; text: string }) => claim.claimRef && claim.text);
        const publicTerms = uniqueSorted((entry.publicTerms ?? []).filter((term: unknown): term is string => typeof term === "string" && term.trim() !== ""));
        const origins = uniqueSorted((entry.origins ?? []).filter((origin: unknown): origin is string => typeof origin === "string" && origin.trim() !== ""));
        const sourceIds = uniqueSorted((entry.sourceIds ?? []).filter((id: unknown): id is string => typeof id === "string" && id.trim() !== ""));
        const entryJson = JSON.stringify({
          entryId, label, hypothesis, claims, publicTerms, origins, sourceIds,
        });
        const created = this.#createOwnIdeaTx(tx, {
          ideaId, label, origin: `approved_catalog:${catalogId}`,
          novelty: typeof entry.novelty === "number" && Number.isFinite(entry.novelty)
            ? Math.max(0, Math.min(1, entry.novelty)) : 0.5,
          support: [], expiresAt,
          materialRefs: [entry.materialRef ?? { id: catalogId, version }],
          gaps: entry.gaps ?? [],
          ...(Number.isSafeInteger(entry.reviewAt) ? { reviewAt: entry.reviewAt } : {}),
          ...(entry.nextReviewCondition ? { nextReviewCondition: entry.nextReviewCondition } : {}),
          entryJson, catalogId, catalogVersion: version, entryId,
        }, at);
        outcomes.push({
          entryId, ideaId,
          outcome: created.outcome === "applied" ? "applied" : "invalid",
          reason: created.reason, idea: created.idea,
        });
      }
      return { catalogId, version, revision: metaRevision(tx.db), outcomes };
    });
  }

  /** Add verified research progress to one own idea. Replaying the same
   *  evidence version is a duplicate and never adds value; adding a new basis
   *  version never extends the idea's expiry or any permission. A revoked
   *  evidence root cannot be re-recorded (W01 root replay mark), so late
   *  revisions cannot resurrect invalidated support. */
  recordIdeaEvidence(input: OwnIdeaEvidenceInput): OwnIdeaEvidenceResult {
    return this.store.transaction((tx) => {
      ensureInterestsSchema(tx.db);
      const ctx = this.#ctx(tx);
      const at = this.#now();
      const ideaId = safeId(input?.ideaId, 200);
      const evidenceId = safeId(input?.evidenceId, 200);
      if (!ideaId || !evidenceId) {
        return { outcome: "invalid", reason: "invalid_idea_evidence", idea: null, evidence: null };
      }
      const row = tx.db.prepare("SELECT * FROM lulu_idea WHERE idea_id = ?").get(ideaId) as Row | undefined;
      if (!row) return { outcome: "invalid", reason: "idea_missing", idea: null, evidence: null };
      if (this.#ideaStopped(tx.db, ideaId)) return { outcome: "invalid", reason: "idea_revoked", idea: null, evidence: null };
      if (String(row.state) === "archived" || num(row.expires_at) <= at) {
        return { outcome: "invalid", reason: "idea_inactive", idea: this.#ideaRecord(tx.db, row, at), evidence: null };
      }
      const kind = input.kind;
      if (kind !== "gap_filled" && kind !== "counter_evidence" && kind !== "new_question") {
        return { outcome: "invalid", reason: "invalid_progress_kind", idea: this.#ideaRecord(tx.db, row, at), evidence: null };
      }
      const evidenceRow = tx.db.prepare("SELECT * FROM evidence_use WHERE id = ?").get(evidenceId) as Row | undefined;
      if (!evidenceRow) return { outcome: "invalid", reason: "idea_evidence_missing", idea: this.#ideaRecord(tx.db, row, at), evidence: null };
      if (String(evidenceRow.state) !== "current") {
        return { outcome: "invalid", reason: "idea_evidence_invalid", idea: this.#ideaRecord(tx.db, row, at), evidence: null };
      }
      if (String(evidenceRow.root_type).startsWith("reflection_")) {
        return { outcome: "invalid", reason: "idea_evidence_not_independent", idea: this.#ideaRecord(tx.db, row, at), evidence: null };
      }
      const evidenceRevision = input.evidenceRevision ?? num(evidenceRow.revision);
      if (num(evidenceRow.revision) !== evidenceRevision) {
        return { outcome: "invalid", reason: "idea_evidence_revision", idea: this.#ideaRecord(tx.db, row, at), evidence: null };
      }
      if (evidenceRow.expires_at !== null && evidenceRow.expires_at !== undefined && num(evidenceRow.expires_at) <= at) {
        return { outcome: "invalid", reason: "idea_evidence_expired", idea: this.#ideaRecord(tx.db, row, at), evidence: null };
      }
      const pending = this.#ideaPendingRows(tx.db, ideaId);
      if (pending.some((entry) => !this.#ideaEvidenceValid(entry, at))) {
        return { outcome: "invalid", reason: "idea_basis_invalid", idea: this.#ideaRecord(tx.db, row, at), evidence: null };
      }
      const existing = tx.db.prepare(`SELECT * FROM lulu_idea_evidence
        WHERE idea_id = ? AND evidence_id = ? AND evidence_revision = ? AND kind = ?`)
        .get(ideaId, evidenceId, evidenceRevision, kind) as Row | undefined;
      if (existing) {
        const joined = tx.db.prepare(`SELECT e.*, u.state AS eu_state, u.revision AS eu_revision, u.expires_at AS eu_expires_at
          FROM lulu_idea_evidence e LEFT JOIN evidence_use u ON u.id = e.evidence_id WHERE e.id = ?`).get(String(existing.id)) as Row;
        return {
          outcome: "duplicate", reason: "idea_evidence_exists",
          idea: this.#ideaRecord(tx.db, row, at), evidence: ownIdeaEvidenceFromRow(joined, at),
        };
      }
      const other = tx.db.prepare(`SELECT 1 AS ok FROM lulu_idea_evidence
        WHERE idea_id = ? AND evidence_id = ? AND evidence_revision = ? AND state = 'current'`)
        .get(ideaId, evidenceId, evidenceRevision);
      if (other) {
        return { outcome: "invalid", reason: "evidence_already_counted", idea: this.#ideaRecord(tx.db, row, at), evidence: null };
      }
      const id = "ie-" + sha("lulu-idea-evidence-v1", tx.scopeRef, tx.bindingEpoch, ideaId, evidenceId, evidenceRevision, kind).slice(0, 40);
      tx.db.prepare(`INSERT INTO lulu_idea_evidence
        (id, idea_id, kind, evidence_id, evidence_revision, root_type, root_id, root_version, purpose,
         fact_id, signal, detail, occurred_at, state, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'current', ?)`).run(
        id, ideaId, kind, evidenceId, evidenceRevision, String(evidenceRow.root_type), String(evidenceRow.root_id),
        String(evidenceRow.root_version), String(evidenceRow.purpose), String(evidenceRow.fact_id),
        String(evidenceRow.signal ?? ""), input.detail ?? null, input.occurredAt ?? num(evidenceRow.occurred_at), at,
      );
      tx.db.prepare("UPDATE lulu_idea SET state = 'active', version = version + 1, updated_at = ? WHERE idea_id = ?")
        .run(at, ideaId);
      tx.db.prepare("UPDATE lulu_idea_meta SET last_progress_at = ?, updated_at = ?, rule_version = ? WHERE idea_id = ?")
        .run(input.occurredAt ?? at, at, ctx.rules.version, ideaId);
      tx.db.prepare(`UPDATE interest_state SET state = 'active', last_independent_at = ?, updated_at = ?,
        version = version + 1 WHERE subject = 'lulu' AND topic_id = ?`)
        .run(input.occurredAt ?? at, at, String(row.topic_id ?? ""));
      bumpMeta(tx, at, ctx.rules);
      const updated = tx.db.prepare("SELECT * FROM lulu_idea WHERE idea_id = ?").get(ideaId) as Row;
      const joined = tx.db.prepare(`SELECT e.*, u.state AS eu_state, u.revision AS eu_revision, u.expires_at AS eu_expires_at
        FROM lulu_idea_evidence e LEFT JOIN evidence_use u ON u.id = e.evidence_id WHERE e.id = ?`).get(id) as Row;
      return {
        outcome: "applied", reason: null,
        idea: this.#ideaRecord(tx.db, updated, at), evidence: ownIdeaEvidenceFromRow(joined, at),
      };
    });
  }

  /** Withdraw one own idea. A tombstone keeps it from being recreated from a
   *  catalog replay or extended by late evidence. */
  revokeOwnIdea(ideaId: string, reason: string): OwnIdeaRevokeResult {
    return this.store.transaction((tx) => {
      ensureInterestsSchema(tx.db);
      const ctx = this.#ctx(tx);
      const at = this.#now();
      const id = safeId(ideaId, 200);
      const why = safeId(reason, 200);
      if (!id || !why) return { outcome: "invalid", reason: "invalid_idea_revocation", idea: null };
      const row = tx.db.prepare("SELECT * FROM lulu_idea WHERE idea_id = ?").get(id) as Row | undefined;
      if (!row) return { outcome: "invalid", reason: "idea_missing", idea: null };
      const stopped = this.#ideaStopped(tx.db, id);
      if (!stopped) {
        tx.db.prepare("INSERT OR REPLACE INTO lulu_idea_tombstone(idea_id, reason, created_at) VALUES (?, ?, ?)").run(id, why, at);
      }
      tx.db.prepare("UPDATE lulu_idea SET state = 'archived', version = version + 1, updated_at = ? WHERE idea_id = ?")
        .run(at, id);
      tx.db.prepare("UPDATE lulu_idea_evidence SET state = 'invalid' WHERE idea_id = ? AND state = 'current'").run(id);
      tx.db.prepare(`UPDATE interest_state SET state = 'archived', confidence = 0, updated_at = ?,
        version = version + 1 WHERE subject = 'lulu' AND topic_id = ?`).run(at, String(row.topic_id ?? ""));
      if (!stopped) bumpMeta(tx, at, ctx.rules);
      const updated = tx.db.prepare("SELECT * FROM lulu_idea WHERE idea_id = ?").get(id) as Row;
      return {
        outcome: stopped ? "duplicate" : "applied",
        reason: stopped ? "idea_already_revoked" : null,
        idea: this.#ideaRecord(tx.db, updated, at),
      };
    });
  }

  #recalculateOwnIdeasTx(tx: LayerTx, at: number): number {
    const ideas = tx.db.prepare("SELECT * FROM lulu_idea ORDER BY idea_id").all() as Row[];
    let changed = 0;
    for (const idea of ideas) {
      if (String(idea.state) === "archived") continue; // never resurrect
      const pending = this.#ideaPendingRows(tx.db, String(idea.idea_id));
      const invalid = pending.filter((entry) => !this.#ideaEvidenceValid(entry, at));
      if (invalid.length === 0) continue;
      for (const entry of invalid) {
        tx.db.prepare("UPDATE lulu_idea_evidence SET state = 'invalid' WHERE id = ?").run(String(entry.id));
      }
      const remaining = pending.length - invalid.length;
      if (remaining === 0) {
        tx.db.prepare("UPDATE lulu_idea SET state = 'archived', version = version + 1, updated_at = ? WHERE idea_id = ?")
          .run(at, String(idea.idea_id));
        tx.db.prepare(`UPDATE interest_state SET state = 'archived', confidence = 0, updated_at = ?,
          version = version + 1 WHERE subject = 'lulu' AND topic_id = ?`).run(at, String(idea.topic_id ?? ""));
      } else {
        tx.db.prepare("UPDATE lulu_idea SET version = version + 1, updated_at = ? WHERE idea_id = ?")
          .run(at, String(idea.idea_id));
      }
      changed += 1;
    }
    return changed;
  }

  #readyOwnIdeaRead(db: DatabaseSync): boolean {
    if (!hasInterestsSchema(db)) return false;
    if (!hasTable(db, "lulu_idea_meta") || !hasTable(db, "lulu_idea_evidence") || !hasTable(db, "lulu_idea_tombstone")) {
      try { ensureInterestsSchema(db); } catch { return false; }
    }
    return hasTable(db, "lulu_idea_meta") && hasTable(db, "lulu_idea_evidence") && hasTable(db, "lulu_idea_tombstone");
  }

  currentOwnIdeas(input: { now?: number } = {}): OwnIdeaRecord[] {
    if (!this.#readyOwnIdeaRead(this.store.db)) return [];
    const at = this.#now(input.now);
    const db = this.store.db;
    const rows = db.prepare(`SELECT * FROM lulu_idea WHERE subject = 'lulu' AND state = 'active'
      AND expires_at > ? ORDER BY expires_at, idea_id`).all(at) as Row[];
    const out: OwnIdeaRecord[] = [];
    for (const row of rows) {
      if (!this.#ideaIsCurrent(db, row, at)) continue;
      out.push(this.#ideaRecord(db, row, at));
    }
    return out;
  }

  ownIdea(ideaId: string, input: { now?: number } = {}): OwnIdeaRecord | undefined {
    if (!this.#readyOwnIdeaRead(this.store.db)) return undefined;
    const at = this.#now(input.now);
    const row = this.store.db.prepare("SELECT * FROM lulu_idea WHERE idea_id = ?").get(ideaId) as Row | undefined;
    return row ? this.#ideaRecord(this.store.db, row, at) : undefined;
  }

  ownIdeas(filter: { catalogId?: string; includeInactive?: boolean; now?: number } = {}): OwnIdeaRecord[] {
    if (!this.#readyOwnIdeaRead(this.store.db)) return [];
    const at = this.#now(filter.now);
    const db = this.store.db;
    const rows = db.prepare("SELECT * FROM lulu_idea WHERE subject = 'lulu' ORDER BY idea_id").all() as Row[];
    const out: OwnIdeaRecord[] = [];
    for (const row of rows) {
      if (!filter.includeInactive && !this.#ideaIsCurrent(db, row, at)) continue;
      const record = this.#ideaRecord(db, row, at);
      if (filter.catalogId !== undefined && record.catalogId !== filter.catalogId) continue;
      out.push(record);
    }
    return out;
  }

  /** Recompute only Lulu's own ideas: drop invalidated evidence from the
   *  active basis and archive an idea that has no valid basis left. Never
   *  resurrects an archived or stopped idea. */
  recalculateOwnIdeas(now?: number): { at: number; changed: number; revision: number } {
    return this.store.transaction((tx) => {
      const at = this.#now(now);
      if (!hasInterestsSchema(tx.db)) return { at, changed: 0, revision: 0 };
      const ctx = this.#ctx(tx);
      const changed = this.#recalculateOwnIdeasTx(tx, at);
      const revision = changed > 0 ? bumpMeta(tx, at, ctx.rules) : metaRevision(tx.db);
      return { at, changed, revision };
    });
  }

  #hasValidOwnIdea(topicId: string, at: number): boolean {
    if (!hasInterestsSchema(this.store.db)) return false;
    const rows = this.store.db.prepare("SELECT * FROM lulu_idea WHERE topic_id = ? AND state = 'active' AND expires_at > ?")
      .all(topicId, at) as Row[];
    return rows.some((row) => this.#ideaIsCurrent(this.store.db, row, at));
  }

  readPersonalization(input: { mode?: PersonalizationMode; now?: number } = {}): PersonalizationView {
    const mode = input.mode ?? "live";
    const at = this.#now(input.now);
    const base: PersonalizationView = {
      mode, subject: "owner", interests: [], luluGrowth: [], feedback: [], authority: null,
      categories: [], generatedAt: at,
    };
    if (mode === "new_binding") return base;
    const luluGrowth = this.currentOwnIdeas({ now: at });
    if (mode === "reset") {
      return {
        ...base, luluGrowth,
        interests: this.currentInterests({ subject: "owner", now: at }).filter((item) => item.confirmed),
        categories: ["confirmed_interests", "lulu_growth"],
      };
    }
    return {
      ...base, luluGrowth,
      interests: this.currentInterests({ subject: "owner", now: at }),
      feedback: this.feedbackSummary({ subject: "owner", now: at }),
      categories: ["active_interests", "lulu_growth", "feedback"],
    };
  }

  recalculate(now?: number): RecalculateResult {
    return this.store.transaction((tx) => {
      if (!hasInterestsSchema(tx.db)) return { at: this.#now(now), recalculated: 0, changed: 0, revision: 0 };
      const ctx = this.#ctx(tx);
      const at = this.#now(now);
      const rows = tx.db.prepare("SELECT topic_id FROM interest_state WHERE subject = 'owner' ORDER BY topic_id")
        .all() as Row[];
      let changed = 0;
      for (const row of rows) {
        if (recalcTopic(ctx, "owner", String(row.topic_id), at).changed) changed++;
      }
      const ideaCount = num((tx.db.prepare("SELECT count(*) AS n FROM lulu_idea").get() as Row).n);
      const ideasChanged = this.#recalculateOwnIdeasTx(tx, at);
      const revision = changed + ideasChanged > 0 ? bumpMeta(tx, at, ctx.rules) : metaRevision(tx.db);
      return { at, recalculated: rows.length + ideaCount, changed: changed + ideasChanged, revision };
    });
  }

  sweepExpired(now?: number): SweepResult {
    return this.store.transaction((tx) => {
      const at = this.#now(now);
      if (!hasInterestsSchema(tx.db)) {
        return {
          at, expiredEvidence: 0, expiredContributions: 0, expiredFeedback: 0,
          archivedIdeas: 0, endedDelegations: 0, recalculated: 0, revision: 0,
        };
      }
      const ctx = this.#ctx(tx);
      const marks = INTEREST_EVIDENCE_PURPOSES.map(() => "?").join(",");
      const evidence = tx.db.prepare(`UPDATE evidence_use SET state = 'expired', invalidated_at = ?
        WHERE state = 'current' AND purpose IN (${marks}) AND expires_at IS NOT NULL AND expires_at <= ?`)
        .run(at, ...INTEREST_EVIDENCE_PURPOSES, at);
      const contributions = tx.db.prepare(`UPDATE interest_contribution SET state = 'expired', updated_at = ?
        WHERE state = 'current' AND stat_expires_at <= ?`).run(at, at);
      const feedback = tx.db.prepare(`UPDATE interest_feedback SET state = 'expired', updated_at = ?
        WHERE state = 'current' AND stat_expires_at <= ?`).run(at, at);
      const delegations = tx.db.prepare(`UPDATE interest_delegation SET state = 'ended', updated_at = ?
        WHERE state = 'active' AND end_at <= ?`).run(at, at);
      const ideas = tx.db.prepare(`UPDATE lulu_idea SET state = 'archived', updated_at = ?
        WHERE state IN ('active','fading') AND expires_at <= ?`).run(at, at);
      tx.db.prepare(`UPDATE interest_state SET state = 'archived', confidence = 0, support_count = 0,
        support_root_ids = '[]', support_dates = '[]', review_at = NULL, version = version + 1, updated_at = ?
        WHERE subject = 'lulu' AND state IN ('active','fading') AND NOT EXISTS (
          SELECT 1 FROM lulu_idea i WHERE i.topic_id = interest_state.topic_id
            AND i.state = 'active' AND i.expires_at > ?
        )`).run(at, at);
      const topics = tx.db.prepare("SELECT topic_id FROM interest_state WHERE subject = 'owner' ORDER BY topic_id")
        .all() as Row[];
      let changed = 0;
      for (const row of topics) {
        if (recalcTopic(ctx, "owner", String(row.topic_id), at).changed) changed++;
      }
      const changedAny = Number(evidence.changes) + Number(contributions.changes) + Number(feedback.changes)
        + Number(delegations.changes) + Number(ideas.changes) + changed > 0;
      const revision = changedAny ? bumpMeta(tx, at, ctx.rules) : metaRevision(tx.db);
      return {
        at, expiredEvidence: Number(evidence.changes), expiredContributions: Number(contributions.changes),
        expiredFeedback: Number(feedback.changes), archivedIdeas: Number(ideas.changes),
        endedDelegations: Number(delegations.changes), recalculated: topics.length, revision,
      };
    });
  }

  status(): InterestStatus {
    const db = this.store.db;
    if (!hasInterestsSchema(db)) {
      return {
        ruleVersion: DEFAULT_INTEREST_RULES.version, revision: 0, topics: 0,
        ownerInterests: { active: 0, tentative: 0, fading: 0, archived: 0, confirmed: 0 },
        clues: 0, contributions: 0, feedback: 0, ownIdeas: 0, relations: 0, delegations: 0,
      };
    }
    const count = (sql: string) => {
      const row = db.prepare(sql).get() as Row | undefined;
      return num(row?.n ?? 0);
    };
    const byState = (state: InterestStage) => count(
      `SELECT count(*) AS n FROM interest_state WHERE subject = 'owner' AND state = '${state}'`,
    );
    return {
      ruleVersion: (db.prepare("SELECT rule_version FROM interest_meta WHERE id = 1").get() as Row | undefined)?.rule_version as string
        ?? DEFAULT_INTEREST_RULES.version,
      revision: metaRevision(db),
      topics: count("SELECT count(*) AS n FROM interest_topic"),
      ownerInterests: {
        active: byState("active"), tentative: byState("tentative"), fading: byState("fading"),
        archived: byState("archived"),
        confirmed: count("SELECT count(*) AS n FROM interest_state WHERE subject = 'owner' AND confirmed = 1"),
      },
      clues: count("SELECT count(*) AS n FROM interest_contribution WHERE subject = 'owner' AND attribution = 'clue' AND state = 'current'"),
      contributions: count("SELECT count(*) AS n FROM interest_contribution WHERE state = 'current'"),
      feedback: count("SELECT count(*) AS n FROM interest_feedback WHERE state = 'current'"),
      ownIdeas: count("SELECT count(*) AS n FROM lulu_idea WHERE state = 'active'"),
      relations: count("SELECT count(*) AS n FROM interest_relation WHERE state = 'active'"),
      delegations: count("SELECT count(*) AS n FROM interest_delegation WHERE state = 'active'"),
    };
  }
}

function materializeGroupRestrictions(
  tx: LayerTx, relation: InterestRelationRecord, group: readonly string[], at: number,
): number {
  if (!hasTable(tx.db, "control_restriction")) return 0;
  if (group.length < 2) return 0;
  const marks = group.map(() => "?").join(",");
  const restrictions = tx.db.prepare(`SELECT * FROM control_restriction
    WHERE state = 'active' AND target_id IN (${marks})
      AND (expires_at IS NULL OR expires_at > ?)`).all(...group, at) as Row[];
  let carried = 0;
  let versionBumps = 0;
  for (const restriction of restrictions) {
    const sourceTarget = String(restriction.target_id);
    for (const member of group) {
      if (member === sourceTarget) continue;
      const existing = tx.db.prepare(`SELECT 1 AS ok FROM control_restriction
        WHERE target_id = ? AND purpose = ? AND kind = ? AND state = 'active'
          AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`)
        .get(member, String(restriction.purpose), String(restriction.kind), at);
      if (existing) continue;
      const id = sha("lulu-interest-synonym-split-v1", tx.scopeRef, tx.bindingEpoch, relation.id,
        String(restriction.id), member);
      const maxRow = tx.db.prepare("SELECT max(version) AS n FROM control_restriction WHERE target_id = ? AND purpose = ? AND kind = ?")
        .get(member, String(restriction.purpose), String(restriction.kind)) as Row | undefined;
      const version = num(maxRow?.n ?? 0) + 1;
      tx.db.prepare(`INSERT INTO control_restriction
        (id, incident_id, event_id, input_seq, target_id, purpose, kind, state, reason, version,
         created_at, updated_at, effective_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`).run(
        id, "synonym-split." + relation.id, text(restriction.event_id), maybeNum(restriction.input_seq),
        member, String(restriction.purpose), String(restriction.kind), String(restriction.reason),
        version, at, at, at, maybeNum(restriction.expires_at),
      );
      carried++;
      versionBumps++;
    }
  }
  if (versionBumps > 0) {
    if (hasTable(tx.db, "control_meta")) {
      tx.db.prepare("UPDATE control_meta SET revision = revision + 1 WHERE id = 1").run();
    }
    tx.bumpControlRevision();
  }
  return carried;
}

function applySessionResetTx(tx: LayerTx, options: {
  now?: number; rules?: Partial<InterestRules>;
} = {}): ResetResult {
  ensureInterestsSchema(tx.db);
  const storedVersion = tx.db.prepare("SELECT rule_version FROM interest_meta WHERE id = 1").get() as Row | undefined;
  const rules = normalizeRules({
    ...(options.rules ?? {}),
    ...(options.rules?.version ? {} : { version: String(storedVersion?.rule_version ?? DEFAULT_INTEREST_RULES.version) }),
  });
  const at = options.now ?? tx.now();
  const sessionEpoch = tx.state().sessionEpoch;
  let revision = metaRevision(tx.db);
  let anyW06Change = false;
  const ownerUnconfirmedBefore = tx.db.prepare(`SELECT count(*) AS n FROM interest_state
    WHERE subject = 'owner' AND confirmed = 0 AND state != 'archived'`).get() as Row | undefined;
  const archivedTopics = num(ownerUnconfirmedBefore?.n ?? 0);
  const scopeFor = (alias: string): string => `${alias}subject = 'owner' AND ${alias}state = 'current' AND (${alias}attribution = 'clue'
    OR ${alias}delegation_id IS NOT NULL
    OR ${alias}topic_id IN (SELECT topic_id FROM interest_state WHERE subject = 'owner' AND confirmed = 0))`;
  const scope = scopeFor("");
  const marks = INTEREST_EVIDENCE_PURPOSES.map(() => "?").join(",");
  // Select exactly the evidence rows the reset used to UPDATE directly, then
  // revoke each one through W01 in this same transaction. Target "evidence"
  // (not "evidence_root") is deliberate: one root can also carry
  // confirmed-interest evidence, the other purpose of a shared interest, W02
  // observation evidence or feedback, each with its own lifetime/whitelist
  // semantics. Revoking the root would erase evidence D01 keeps readable.
  // tx.revoke marks the row invalid, writes the replay mark, invalidates
  // dependent derived objects through support groups and enqueues
  // cleanup/recompute tasks for W12.
  const contributionEvidence = tx.db.prepare(`SELECT DISTINCT c.evidence_id FROM interest_contribution AS c
    JOIN evidence_use AS e ON e.id = c.evidence_id
    WHERE ${scopeFor("c.")} AND c.evidence_id IS NOT NULL
      AND e.state = 'current' AND e.purpose IN (${marks})`).all(...INTEREST_EVIDENCE_PURPOSES) as Row[];
  const feedbackEvidenceRows = tx.db.prepare(`SELECT DISTINCT f.evidence_id FROM interest_feedback AS f
    JOIN evidence_use AS e ON e.id = f.evidence_id
    WHERE f.subject = 'owner' AND f.state = 'current' AND f.evidence_id IS NOT NULL
      AND e.state = 'current' AND e.purpose IN (${marks})`).all(...INTEREST_EVIDENCE_PURPOSES) as Row[];
  const invalidatedEvidenceIds = uniqueSorted(
    [...contributionEvidence, ...feedbackEvidenceRows].map((row) => String(row.evidence_id)),
  );
  let invalidatedEvidence = 0;
  for (const evidenceId of invalidatedEvidenceIds) {
    const revoked = tx.revoke({ targetType: "evidence", targetId: evidenceId, reason: "session_reset" });
    invalidatedEvidence += revoked.invalidatedEvidence;
  }
  const contributionUpdate = tx.db.prepare(`UPDATE interest_contribution SET state = 'invalid', updated_at = ?
    WHERE ${scope}`).run(at);
  const feedbackUpdate = tx.db.prepare(`UPDATE interest_feedback SET state = 'invalid', updated_at = ?
    WHERE subject = 'owner' AND state = 'current'`).run(at);
  const delegationBefore = tx.db.prepare(`SELECT count(*) AS n FROM interest_delegation
    WHERE subject = 'owner' AND state = 'active'`).get() as Row | undefined;
  const delegationUpdate = tx.db.prepare(`UPDATE interest_delegation SET state = 'revoked', revoked_at = ?, updated_at = ?
    WHERE subject = 'owner' AND state = 'active'`).run(at, at);
  const stateUpdate = tx.db.prepare(`UPDATE interest_state SET state = 'archived', confidence = 0,
    support_count = 0, support_root_ids = '[]', support_dates = '[]', last_independent_at = NULL,
    review_at = NULL, version = version + 1, updated_at = ?
    WHERE subject = 'owner' AND confirmed = 0`).run(at);
  const experienceUpdate = tx.db.prepare(`UPDATE interest_experience SET state = 'invalid', merged_into = NULL, updated_at = ?
    WHERE subject = 'owner' AND topic_id IN (
      SELECT topic_id FROM interest_state WHERE subject = 'owner' AND confirmed = 0)`).run(at);
  anyW06Change = archivedTopics + invalidatedEvidence + Number(contributionUpdate.changes)
    + Number(feedbackUpdate.changes) + Number(delegationUpdate.changes)
    + Number(stateUpdate.changes) + Number(experienceUpdate.changes) > 0;
  if (anyW06Change) revision = bumpMeta(tx, at, rules);

  let revokedGrants = 0;
  let stoppedSubscriptions = 0;
  let closedQuestions = 0;
  let invalidatedContent = 0;
  let rejectedPendingResults = 0;
  if (hasTable(tx.db, "control_grant")) {
    const grant = tx.db.prepare(`UPDATE control_grant SET state = 'revoked', revoked_at = ?,
      revoked_reason = 'session_reset', version = version + 1, updated_at = ? WHERE state = 'active'`).run(at, at);
    revokedGrants = Number(grant.changes);
  }
  if (hasTable(tx.db, "control_subscription")) {
    const subscription = tx.db.prepare(`UPDATE control_subscription SET state = 'stopped',
      version = version + 1, updated_at = ? WHERE state = 'active'`).run(at);
    stoppedSubscriptions = Number(subscription.changes);
  }
  if (hasTable(tx.db, "control_question")) {
    const questions = tx.db.prepare(`UPDATE control_question SET state = 'closed', updated_at = ?
      WHERE state IN ('pending','asked')`).run(at);
    closedQuestions = Number(questions.changes);
  }
  if (hasTable(tx.db, "control_content")) {
    const content = tx.db.prepare(`UPDATE control_content SET state = 'invalidated',
      version = version + 1, updated_at = ? WHERE state = 'current'`).run(at);
    invalidatedContent = Number(content.changes);
  }
  if (hasTable(tx.db, "control_pending_result")) {
    const pending = tx.db.prepare(`UPDATE control_pending_result SET state = 'rejected',
      reason = 'session_reset', updated_at = ? WHERE state = 'pending'`).run(at);
    rejectedPendingResults = Number(pending.changes);
  }
  const controlChanges = revokedGrants + stoppedSubscriptions + closedQuestions
    + invalidatedContent + rejectedPendingResults;
  if (controlChanges > 0 && hasTable(tx.db, "control_meta")) {
    tx.db.prepare("UPDATE control_meta SET revision = revision + 1 WHERE id = 1").run();
    tx.bumpControlRevision();
  }
  return {
    sessionEpoch,
    archivedTopics,
    invalidatedContributions: Number(contributionUpdate.changes),
    invalidatedFeedback: Number(feedbackUpdate.changes),
    revokedDelegations: Number(delegationBefore?.n ?? 0),
    revokedGrants,
    stoppedSubscriptions,
    closedQuestions,
    invalidatedContent,
    rejectedPendingResults,
    revision,
  };
}

export function applyInterestSessionReset(tx: LayerTx, options: {
  now?: number; rules?: Partial<InterestRules>;
} = {}): ResetResult {
  return applySessionResetTx(tx, options);
}

/**
 * Reset a session and apply the D01 whitelist in one W01 transaction. W06
 * keeps confirmed interests and Lulu growth; unconfirmed guesses, raw
 * feedback, clues and active delegations leave the new session. W03 positive
 * grants and subscriptions are revoked for the same profile/binding; its
 * stop/pause restrictions, holds, skips, questions and replay marks remain.
 */
export function resetInterestSession(store: LayerStore, sessionEpoch: string): CommandResult {
  return store.transaction((tx) => {
    const result = tx.beginSession(sessionEpoch);
    if (result.outcome !== "applied" && result.outcome !== "duplicate") return result;
    applySessionResetTx(tx, { now: tx.now() });
    return result;
  });
}
