// Origin family and independent-support metadata (W07, P06.a).
//
// Reposts under one origin family count as one source. An unknown origin adds
// no independent support. An official role only applies inside its declared
// scope, so it creates no cross-domain privilege. Only a later result that is
// explicitly verified may feed source reputation (W08/W09 own the formula).
import type { LaterResult, SourceRecord, SourceRole } from "./types.ts";

export interface SourceSupportContext {
  /** Claim subject domain, e.g. "health" or "finance". */
  readonly domain?: string;
}

export interface SourceSupportEntry {
  readonly sourceId: string;
  readonly originFamily: string | null;
  readonly lineage: SourceRecord["lineage"];
  readonly role: SourceRole;
  /** False for an `official` role used outside its declared scope. */
  readonly roleApplicable: boolean;
  readonly independent: boolean;
}

export interface SourceSupportSummary {
  /** Distinct known origin families, in first-seen order. */
  readonly families: readonly string[];
  readonly independentSupports: number;
  /** Records whose origin is unknown; they contribute no independent support. */
  readonly unknownOriginCount: number;
  readonly entries: readonly SourceSupportEntry[];
}

const NON_EVIDENCE_LATER_KINDS = new Set([
  "preference", "preference_shift", "no_reply", "no_response", "silence",
  "repost", "repost_count", "popularity", "view_count",
]);

/** Non-official roles are ordinary; official only applies in a declared domain. */
export function roleApplies(record: Pick<SourceRecord, "role" | "roleScope">, domain?: string): boolean {
  if (record.role !== "official") return true;
  if (!domain) return false;
  const wanted = domain.trim().toLowerCase();
  return record.roleScope.some((scope) => scope.trim().toLowerCase() === wanted);
}

/**
 * Identity/qualification evidence required before a record can contribute an
 * independent support. Missing or defaulted identity metadata (an unknown
 * publisher/role, no origin family, unknown lineage or an official role with
 * no declared duty scope) is never assumed verified. A known origin family
 * alone, even when it is just the host domain, does not create independence.
 */
export function isSourceIdentityQualified(record: Pick<SourceRecord,
  "sourceId" | "publisher" | "role" | "roleScope" | "originFamily" | "lineage">): boolean {
  const publisher = record.publisher.trim();
  if (!record.sourceId.trim() || !publisher || publisher.toLowerCase() === "unknown") return false;
  if (record.role === "unknown") return false;
  if (record.role === "official" && !record.roleScope.some((scope) => scope.trim() !== "")) return false;
  const family = record.originFamily;
  if (family === null || family.trim() === "") return false;
  if (record.lineage === "unknown") return false;
  return true;
}

/** A qualified source with a known origin family can add one independent vote. */
export function isIndependentSource(record: Pick<SourceRecord,
  "sourceId" | "publisher" | "role" | "roleScope" | "originFamily" | "lineage">): boolean {
  return isSourceIdentityQualified(record);
}

export function summarizeIndependence(
  records: readonly SourceRecord[],
  context: SourceSupportContext = {},
): SourceSupportSummary {
  const families: string[] = [];
  let unknownOriginCount = 0;
  const entries: SourceSupportEntry[] = [];
  for (const record of records) {
    const family = record.originFamily;
    const independent = isIndependentSource(record);
    if (independent) {
      if (family !== null && !families.includes(family)) families.push(family);
    } else {
      unknownOriginCount += 1;
    }
    entries.push({
      sourceId: record.sourceId,
      originFamily: family,
      lineage: record.lineage,
      role: record.role,
      roleApplicable: roleApplies(record, context.domain),
      independent,
    });
  }
  return { families, independentSupports: families.length, unknownOriginCount, entries };
}

export interface VerifiedLaterResult {
  readonly sourceId: string;
  readonly originFamily: string | null;
  readonly resultId: string;
  readonly kind: string;
  readonly observedAt: number;
  readonly claimIds: readonly string[];
}

/**
 * Only verified, evidence-like later results are eligible to adjust a source's
 * reputation. Preferences, silence, no-reply and repost counts are excluded
 * even if a producer wrongly marks them verified.
 */
export function verifiedLaterResults(records: readonly SourceRecord[]): VerifiedLaterResult[] {
  const results: VerifiedLaterResult[] = [];
  for (const record of records) {
    for (const result of record.laterResults) {
      if (!isReputationEligibleLaterResult(result)) continue;
      results.push({
        sourceId: record.sourceId,
        originFamily: record.originFamily,
        resultId: result.id,
        kind: result.kind,
        observedAt: result.observedAt,
        claimIds: result.claimIds ?? [],
      });
    }
  }
  return results;
}

export function isReputationEligibleLaterResult(result: LaterResult): boolean {
  if (result.verified !== true) return false;
  if (!Number.isFinite(result.observedAt)) return false;
  if (!result.id.trim() || !result.kind.trim()) return false;
  return !NON_EVIDENCE_LATER_KINDS.has(result.kind.trim().toLowerCase());
}
