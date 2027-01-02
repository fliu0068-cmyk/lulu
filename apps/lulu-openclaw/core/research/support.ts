// Pure, deterministic helpers for the W08 research layer. No I/O, no clock and
// no model: independence rules, a literal claim matcher for E1 fixtures,
// reputation weights and priority ordering.

import { createHash } from "node:crypto";
import type {
  ResearchClaimVerdict, ResearchLaterResult, ResearchSourceRecord, ResearchSubjectKind,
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
