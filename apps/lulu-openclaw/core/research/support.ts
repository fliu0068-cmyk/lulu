// Pure, deterministic helpers for the W08 research layer. No I/O, no clock and
// no model: independence rules, a literal claim matcher for E1 fixtures,
// reputation weights and priority ordering.

import { createHash } from "node:crypto";
import type {
  ResearchClaimVerdict, ResearchLaterResult, ResearchSourcePlanRecord, ResearchSourceRecord, ResearchSubjectKind,
} from "./types.ts";

export function researchDigest(...items: (string | number | null | undefined)[]): string {
  return createHash("sha256").update(items.map((item) => item === null || item === undefined ? "" : String(item)).join("\u0000"))
    .digest("hex");
}

export function normalizeKey(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
}

/** `official` only applies inside its declared role scope; other roles are ordinary. */
export function roleApplies(record: Pick<ResearchSourceRecord, "role" | "roleScope">, domain: string | null): boolean {
  if (record.role !== "official") return true;
  if (!domain) return false;
  const wanted = normalizeKey(domain);
  return record.roleScope.some((scope) => normalizeKey(scope) === wanted);
}

/**
 * Missing identity evidence is never assumed verified. A record needs a
 * source id, a known publisher/role, an origin family and a non-unknown
 * lineage before it can contribute an independent family vote. A domain-like
 * family alone does not make an unknown publisher independent.
 */
export function isIndependentSource(record: Pick<ResearchSourceRecord,
  "sourceId" | "publisher" | "role" | "roleScope" | "originFamily" | "lineage">): boolean {
  const publisher = record.publisher.trim();
  if (!record.sourceId.trim() || !publisher || normalizeKey(publisher) === "unknown") return false;
  if (record.role === "unknown") return false;
  if (record.role === "official" && !record.roleScope.some((scope) => scope.trim() !== "")) return false;
  return record.originFamily !== null && record.originFamily.trim().length > 0 && record.lineage !== "unknown";
}

function canonicalQualificationScope(scope: readonly string[]): string[] {
  return [...new Set(scope.map((entry) => normalizeKey(entry)).filter(Boolean))].sort();
}

/** Whether two records carry the same source identity/role qualification. */
export function sameSourceQualification(
  known: Pick<ResearchSourceRecord,
    "sourceId" | "publisher" | "role" | "roleScope" | "originFamily" | "lineage" | "originalUrl" | "sourceType">,
  next: Pick<ResearchSourceRecord,
    "sourceId" | "publisher" | "role" | "roleScope" | "originFamily" | "lineage" | "originalUrl" | "sourceType">,
): boolean {
  const optional = (value: string | null | undefined): string | null => {
    const trimmed = (value ?? "").trim();
    return trimmed ? trimmed : null;
  };
  return known.sourceId.trim() === next.sourceId.trim()
    && known.publisher.trim() === next.publisher.trim()
    && known.role === next.role
    && JSON.stringify(canonicalQualificationScope(known.roleScope))
      === JSON.stringify(canonicalQualificationScope(next.roleScope))
    && optional(known.originFamily) === optional(next.originFamily)
    && known.lineage === next.lineage
    && optional(known.originalUrl) === optional(next.originalUrl)
    && known.sourceType === next.sourceType;
}

const NEGATION_PREFIXES = [
  "refutes:", "refute:", "refuted:", "counter-evidence:", "counterevidence:", "counter evidence:",
  "反驳：", "反驳:", "不成立：", "不成立:",
];
const NEGATION_MARKERS = ["not true", "is false", "不成立", "并非如此", "已被推翻", "撤回"];

/**
 * Deterministic E1 claim matcher. A source claim supports the question claim
 * when it states it literally, and refutes it when it carries an explicit
 * counter-evidence marker. Everything else is `unknown` and adds no vote.
 * Real semantic verification is a model/Solvi concern (E3/W14), not a string
 * heuristic; this helper only makes the synthetic fixtures reproducible.
 */
export function matchClaimVerdict(claimText: string, sourceClaimText: string): ResearchClaimVerdict {
  const claim = normalizeKey(claimText);
  const source = normalizeKey(sourceClaimText);
  if (!claim || !source) return "unknown";
  for (const prefix of NEGATION_PREFIXES) {
    if (!source.startsWith(prefix)) continue;
    const rest = source.slice(prefix.length).trim();
    if (rest === claim || rest.includes(claim) || (rest.length >= 8 && claim.includes(rest))) return "refutes";
    return "unknown";
  }
  if (source.includes(claim) && NEGATION_MARKERS.some((marker) => source.includes(marker))) return "refutes";
  if (source === claim || source.includes(claim)) return "supports";
  // A source claim that is a substring of the question claim is not enough.
  return "unknown";
}

const NON_EVIDENCE_LATER_KINDS = new Set([
  "preference", "preference_shift", "no_reply", "no_response", "silence", "unanswered",
  "repost", "repost_count", "popularity", "view_count", "views",
]);

export function isReputationEligibleLaterResult(result: Pick<ResearchLaterResult, "verified" | "observedAt" | "id" | "kind">): boolean {
  if (result.verified !== true) return false;
  if (!Number.isFinite(result.observedAt)) return false;
  if (!result.id.trim() || !result.kind.trim()) return false;
  return !NON_EVIDENCE_LATER_KINDS.has(normalizeKey(result.kind));
}

/** Verified, evidence-like later results only; preferences/silence/reposts never count. */
export function reputationWeight(kind: string): number {
  const key = normalizeKey(kind);
  if (key === "retraction" || key === "retracted" || key === "withdrawal" || key === "撤稿") return -3;
  if (key === "errata" || key === "erratum" || key === "correction" || key === "corrected" || key === "勘误") return -1;
  if (key === "confirmation" || key === "confirmed" || key === "replication" || key === "replicated"
    || key === "upheld" || key === "verified") return 1;
  return 1;
}

/** Modest, documented Solvi-style trust helper: unknown until evidence exists. */
export function reputationScore(weights: readonly number[]): number | null {
  if (weights.length === 0) return null;
  const delta = weights.reduce((sum, weight) => sum + weight, 0);
  const milli = Math.max(0, Math.min(1000, 500 + delta * 100));
  return milli / 1000;
}

export function subjectKindValid(kind: unknown): kind is ResearchSubjectKind {
  return kind === "owner_watch" || kind === "owner_interest" || kind === "lulu_own";
}

/**
 * Lower beats higher. Never-opportuned due questions always go first; then
 * importance, open gaps, progress and the estimated next cost.
 */
export function compareDue(
  left: { opportunities: number; priorityValue: number; nextDue: number; questionId: string },
  right: { opportunities: number; priorityValue: number; nextDue: number; questionId: string },
): number {
  const leftNew = left.opportunities === 0 ? 0 : 1;
  const rightNew = right.opportunities === 0 ? 0 : 1;
  if (leftNew !== rightNew) return leftNew - rightNew;
  if (left.priorityValue !== right.priorityValue) return right.priorityValue - left.priorityValue;
  if (left.nextDue !== right.nextDue) return left.nextDue - right.nextDue;
  return left.questionId.localeCompare(right.questionId);
}

export function priorityValue(input: {
  importance: number; gapCount: number; progress: boolean; estimatedCost: number;
}): number {
  return input.importance * 1_000_000 + input.gapCount * 1_000 + (input.progress ? 100 : 0) - input.estimatedCost;
}

// ---- C08@2.0 plan scope: narrowing, compatibility and canonical digest --------

export type ResearchPlanShape = Pick<
  ResearchSourcePlanRecord,
  "terms" | "sourceTypes" | "origins" | "sourceIds" | "targets" | "readWindow" | "applicableWindow" | "domain"
>;

function sortedUnique<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function canonicalPlan(plan: ResearchPlanShape): unknown {
  return {
    terms: sortedUnique(plan.terms.map((term) => normalizeKey(term))),
    sourceTypes: sortedUnique(plan.sourceTypes),
    origins: sortedUnique(plan.origins),
    sourceIds: sortedUnique(plan.sourceIds),
    targets: [...plan.targets]
      .map((target) => ({
        canonicalUrl: target.canonicalUrl,
        sourceType: target.sourceType ?? null,
        sourceId: target.sourceId ?? null,
      }))
      .sort((left, right) => left.canonicalUrl.localeCompare(right.canonicalUrl)),
    readWindow: plan.readWindow === null ? null : { from: plan.readWindow.from, to: plan.readWindow.to },
    applicableWindow: plan.applicableWindow === null ? null : {
      from: plan.applicableWindow.from, to: plan.applicableWindow.to,
    },
    domain: plan.domain,
  };
}

/** Order-insensitive summary of an already-normalized public source plan. */
export function canonicalPlanKey(plan: ResearchPlanShape): string {
  return JSON.stringify(canonicalPlan(plan));
}

/**
 * A derived question's source plan may only narrow its parent's permission.
 * Terms, source types, origins, explicit source ids, host-known targets and
 * both time windows must be contained; a parent domain cannot be dropped.
 */
export function planNarrowingError(parent: ResearchPlanShape, child: ResearchPlanShape): string | null {
  const parentTerms = new Set(parent.terms.map((term) => normalizeKey(term)));
  for (const term of child.terms) if (!parentTerms.has(normalizeKey(term))) return "scope_widening";
  const parentTypes = new Set(parent.sourceTypes);
  for (const type of child.sourceTypes) if (!parentTypes.has(type)) return "scope_widening";
  const parentOrigins = new Set(parent.origins);
  for (const origin of child.origins) if (!parentOrigins.has(origin)) return "scope_widening";
  if (parent.sourceIds.length > 0) {
    // Empty sourceIds means unrestricted to SourcePolicy, so removing a parent
    // allowlist by narrowing to [] would silently widen access.
    if (child.sourceIds.length === 0) return "scope_widening";
    const parentIds = new Set(parent.sourceIds);
    for (const id of child.sourceIds) if (!parentIds.has(id)) return "scope_widening";
  }
  const parentTargets = new Set(parent.targets.map((target) => target.canonicalUrl));
  for (const target of child.targets) if (!parentTargets.has(target.canonicalUrl)) return "scope_widening";
  const narrowerWindow = (outer: ResearchPlanShape["readWindow"], inner: ResearchPlanShape["readWindow"]): boolean => {
    if (outer === null) return true;
    if (inner === null) return false;
    return inner.from >= outer.from && inner.to <= outer.to;
  };
  if (!narrowerWindow(parent.readWindow, child.readWindow)) return "scope_widening";
  if (!narrowerWindow(parent.applicableWindow, child.applicableWindow)) return "scope_widening";
  if (parent.domain !== null && child.domain !== parent.domain) return "scope_widening";
  return null;
}

function intersectValues(
  plans: readonly ResearchPlanShape[],
  values: (plan: ResearchPlanShape) => readonly string[],
  ignoreEmpty = false,
): string[] {
  let result: string[] | null = null;
  for (const plan of plans) {
    const entries = values(plan);
    if (ignoreEmpty && entries.length === 0) continue;
    const set = new Set(entries);
    result = result === null ? [...set] : result.filter((value) => set.has(value));
  }
  return sortedUnique(result ?? []);
}

function intersectWindow(
  plans: readonly ResearchPlanShape[], key: "readWindow" | "applicableWindow",
): { ok: true; window: ResearchPlanShape["readWindow"] } | { ok: false } {
  const windows = plans.map((plan) => plan[key]).filter((window) => window !== null);
  if (windows.length === 0) return { ok: true, window: null };
  const from = Math.max(...windows.map((window) => window!.from));
  const to = Math.min(...windows.map((window) => window!.to));
  if (from >= to) return { ok: false };
  return { ok: true, window: { from, to } };
}

/**
 * Merge permission is the intersection of every member's public plan. The
 * result can never be broader than any member; subjects and grants are
 * checked by the caller before this point. Similar titles are irrelevant.
 */
export function mergeCompatiblePlans(
  plans: readonly ResearchPlanShape[],
): { ok: true; plan: ResearchPlanShape } | { ok: false; reason: string } {
  if (plans.length === 0) return { ok: false, reason: "no_plans" };
  const domains = new Set(plans.map((plan) => plan.domain).filter((domain) => domain !== null));
  if (domains.size > 1) return { ok: false, reason: "domain_mismatch" };
  const termsByKey = new Map<string, string>();
  for (const plan of plans) for (const term of plan.terms) {
    const key = normalizeKey(term);
    if (!termsByKey.has(key)) termsByKey.set(key, term);
  }
  const termKeys = intersectValues(plans, (plan) => plan.terms.map((term) => normalizeKey(term)));
  const terms = termKeys.map((key) => termsByKey.get(key)!).filter(Boolean);
  const sourceTypes = intersectValues(plans, (plan) => plan.sourceTypes);
  const origins = intersectValues(plans, (plan) => plan.origins);
  // Empty sourceIds is unrestricted; intersect only restricted members. A
  // restricted intersection that becomes empty must fail, never become [].
  const restrictedSourcePlans = plans.filter((plan) => plan.sourceIds.length > 0);
  const sourceIds = restrictedSourcePlans.length > 0
    ? intersectValues(restrictedSourcePlans, (plan) => plan.sourceIds)
    : [];
  const targetByUrl = new Map<string, ResearchPlanShape["targets"][number]>();
  for (const plan of plans) for (const target of plan.targets) {
    if (!targetByUrl.has(target.canonicalUrl)) targetByUrl.set(target.canonicalUrl, target);
  }
  const targets = intersectValues(plans, (plan) => plan.targets.map((target) => target.canonicalUrl))
    .map((url) => targetByUrl.get(url)!);
  const readWindow = intersectWindow(plans, "readWindow");
  const applicableWindow = intersectWindow(plans, "applicableWindow");
  if (!readWindow.ok || !applicableWindow.ok) return { ok: false, reason: "window_incompatible" };
  if (origins.length === 0) return { ok: false, reason: "evidence_scope_incompatible" };
  if (sourceTypes.length === 0) return { ok: false, reason: "evidence_scope_incompatible" };
  if (restrictedSourcePlans.length > 0 && sourceIds.length === 0) {
    return { ok: false, reason: "evidence_scope_incompatible" };
  }
  if (terms.length === 0 && targets.length === 0) return { ok: false, reason: "evidence_scope_incompatible" };
  return {
    ok: true,
    plan: {
      terms, sourceTypes: sourceTypes as ResearchPlanShape["sourceTypes"], origins, sourceIds, targets,
      readWindow: readWindow.window, applicableWindow: applicableWindow.window,
      domain: [...domains][0] ?? null,
    },
  };
}
