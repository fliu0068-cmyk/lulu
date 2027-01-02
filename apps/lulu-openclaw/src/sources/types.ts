// Layer-10 W07 source adapter vocabulary (C08).
//
// A source read is a per-article result, never a bare success boolean. The
// preview `research` path in `src/research.ts` is deliberately unchanged; this
// module is opt-in and only sees already-authorized, already-narrowed queries.

export const SOURCE_TYPES = ["subscription", "release", "paper", "page"] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export const SOURCE_ROLES = ["publisher", "official", "repost", "unknown"] as const;
export type SourceRole = (typeof SOURCE_ROLES)[number];

export const SOURCE_LINEAGES = ["original", "repost", "unknown"] as const;
export type SourceLineage = (typeof SOURCE_LINEAGES)[number];

/** The only per-article result states allowed by C08. */
export const SOURCE_RESULT_STATES = [
  "found", "unchanged", "no_match", "incomplete", "source_error", "revoked",
] as const;
export type SourceResultState = (typeof SOURCE_RESULT_STATES)[number];

export type SourceComparison = "new" | "same" | "changed" | "incomparable" | "none";

/** A quote locatable inside the exact normalized article version. */
export interface QuoteSpan {
  readonly text: string;
  /** Index into `SourceRecord.normalizedText`. */
  readonly start: number;
  readonly end: number;
  readonly kind: "claim" | "excerpt";
  readonly claimId?: string;
}

export interface SourceClaim {
  readonly id: string;
  readonly text: string;
  /** Index into `SourceRecord.quotes`. */
  readonly quoteIndex: number;
}

/**
 * Metadata preserved for later source-reputation consumers (W08/W09). The
 * adapter never calculates reputation and never treats an unverified result,
 * preference, silence or repost count as a verifiable fact.
 */
export interface LaterResult {
  readonly id: string;
  readonly kind: string;
  readonly observedAt: number;
  readonly verified: boolean;
  readonly sourceUrl?: string;
  readonly claimIds?: readonly string[];
}

/** Claim supplied by an adapter. Its quote must be uniquely locatable. */
export interface RawSourceClaim {
  readonly id: string;
  readonly text: string;
  readonly quote: string;
}

/**
 * One uniform record for every known source type (subscription, project
 * release, paper, ordinary page). `version` is an opaque string covering the
 * parser version and the fingerprint of the *complete* normalized substantive
 * body, not a title or first paragraph.
 */
export interface SourceRecord {
  readonly sourceId: string;
  readonly publisher: string;
  readonly role: SourceRole;
  /** Domains/topics in which a special role (official) is applicable. */
  readonly roleScope: readonly string[];
  readonly canonicalUrl: string;
  readonly origin: string;
  /** Reposts of one original share a family. `null` means origin unknown. */
  readonly originFamily: string | null;
  readonly lineage: SourceLineage;
  readonly originalUrl: string | null;
  readonly sourceType: SourceType;
  readonly applicableAt: number | null;
  readonly publishedAt: number | null;
  readonly fetchedAt: number;
  readonly parserVersion: string;
  readonly version: string;
  readonly contentFingerprint: string;
  readonly normalizedText: string;
  readonly excerpt: string;
  readonly quotes: readonly QuoteSpan[];
  readonly claims: readonly SourceClaim[];
  readonly laterResults: readonly LaterResult[];
}

/** Raw article shape returned by a local/synthetic adapter. */
export interface RawSourceArticle {
  readonly canonicalUrl: string;
  readonly sourceId?: string;
  readonly publisher?: string;
  readonly role?: SourceRole;
  readonly roleScope?: readonly string[];
  readonly originFamily?: string | null;
  readonly lineage?: SourceLineage;
  readonly originalUrl?: string | null;
  readonly sourceType?: SourceType;
  readonly publishedAt?: number | null;
  readonly applicableAt?: number | null;
  readonly parserVersion?: string;
  readonly html?: string;
  readonly text?: string;
  readonly paragraphs?: readonly string[];
  readonly bytes?: Uint8Array;
  readonly claims?: readonly RawSourceClaim[];
  readonly laterResults?: readonly LaterResult[];
}

/** Host-verified metadata for one public source. Missing identity fields stay missing; this type never implies verification. */
export interface HostSourceMetadata {
  readonly sourceId?: string;
  readonly publisher?: string;
  readonly role?: SourceRole;
  readonly roleScope?: readonly string[];
  readonly originFamily?: string | null;
  readonly lineage?: SourceLineage;
  readonly originalUrl?: string | null;
  readonly sourceType?: SourceType;
  readonly publishedAt?: number | null;
  readonly applicableAt?: number | null;
  readonly identityVerified?: boolean;
}

export interface SourceSearchCandidate {
  readonly canonicalUrl: string;
  readonly sourceId?: string;
  readonly publisher?: string;
  readonly role?: SourceRole;
  readonly roleScope?: readonly string[];
  readonly originFamily?: string | null;
  readonly lineage?: SourceLineage;
  readonly originalUrl?: string | null;
  readonly sourceType?: SourceType;
  readonly publishedAt?: number | null;
  readonly applicableAt?: number | null;
  /** Explicit `false` keeps a dynamically discovered source as a candidate. */
  readonly identityVerified?: boolean;
  readonly title?: string;
}

export interface SourceCandidateResult {
  readonly candidate: SourceSearchCandidate;
  readonly verified: boolean;
  readonly read: boolean;
  readonly reason: string | null;
}

/** Caller request for a public query. Only validated fields reach adapters. */
export interface SourceQueryRequest {
  readonly terms: readonly string[];
  readonly sourceTypes?: readonly SourceType[];
  readonly origins?: readonly string[];
  readonly applicableWindow?: { readonly from: number; readonly to: number } | null;
}

/** The already-authorized query passed to a source adapter. */
export interface AllowedSourceQuery {
  readonly terms: readonly string[];
  readonly sourceTypes: readonly SourceType[];
  readonly origins: readonly string[];
  readonly applicableWindow: { readonly from: number; readonly to: number } | null;
  readonly grantRevision: string;
  readonly cursor?: string | null;
}

export interface SourceAdapterReadRequest {
  readonly canonicalUrl: string;
  readonly sourceType: SourceType;
  readonly sourceId: string | null;
  readonly purpose: "read" | "recheck";
  readonly roundId: string;
}

export type AdapterResult<T> =
  | { readonly ok: true; readonly value: T; readonly truncated?: boolean; readonly cursor?: string | null }
  | { readonly ok: false; readonly reason: string; readonly retryable?: boolean };

export interface SourceSearchPayload {
  readonly candidates: readonly SourceSearchCandidate[];
}

export interface SourceAdapter {
  readonly id: string;
  search(query: AllowedSourceQuery, signal: AbortSignal): Promise<AdapterResult<SourceSearchPayload>>;
  read(request: SourceAdapterReadRequest, signal: AbortSignal): Promise<AdapterResult<RawSourceArticle>>;
}

/** An article/target whose version should be checked. */
export interface SourceCheckTarget {
  readonly canonicalUrl: string;
  readonly sourceType?: SourceType;
  readonly sourceId?: string | null;
  /** Known prior record: a successful recheck of the same version is `unchanged`. */
  readonly known?: SourceRecord | null;
  /** Old draft quotes that must remain uniquely locatable. */
  readonly requiredQuotes?: readonly string[];
}

export interface SourceCheckPlan {
  readonly questionId: string;
  readonly roundId: string;
  readonly subject: string;
  readonly grantRevision: string;
  readonly claimIds?: readonly string[];
  readonly query?: SourceQueryRequest;
  readonly targets?: readonly SourceCheckTarget[];
  readonly known?: Readonly<Record<string, SourceRecord>>;
  readonly requiredQuotes?: Readonly<Record<string, readonly string[]>>;
  readonly excludedHypotheses?: readonly string[];
  readonly cursor?: string | null;
  /** Optional per-group read cap; budget metering is still authoritative. */
  readonly maxReads?: number;
}

export interface SourceItemResult {
  readonly state: SourceResultState;
  readonly canonicalUrl: string | null;
  readonly sourceId: string | null;
  readonly originFamily: string | null;
  readonly sourceType: SourceType | null;
  /** Present only for `found`/`unchanged`; never for errors or revoked reads. */
  readonly record: SourceRecord | null;
  readonly reason: string | null;
  readonly cursor: string | null;
  readonly verifiedVersion: string | null;
  readonly previousVersion: string | null;
  readonly comparison: SourceComparison;
  /** True when the result may be used as current evidence. */
  readonly usable: boolean;
  /** True when an old draft citing this source must be discarded. */
  readonly invalidatesDraft: boolean;
}

export interface SourceGap {
  readonly scope: "plan" | "search" | "article" | "candidate";
  readonly target: string | null;
  readonly state: SourceResultState;
  readonly reason: string | null;
}

export interface SourceRefusal {
  readonly stage: "plan" | "query" | "candidate" | "target" | "search";
  readonly target: string | null;
  readonly reason: string;
  readonly beforeAdapterIo: boolean;
}

export interface SourceSearchSummary {
  readonly state: "ok" | "no_match" | "incomplete" | "source_error" | "revoked";
  readonly reason: string | null;
  readonly cursor: string | null;
  readonly truncated: boolean;
}

export interface SourceSearchOutcome {
  readonly state: "ok" | "no_match" | "incomplete" | "source_error" | "revoked";
  readonly reason: string | null;
  readonly candidates: readonly SourceCandidateResult[];
  readonly refusals: readonly SourceRefusal[];
  readonly cursor: string | null;
  readonly truncated: boolean;
  readonly budgetRefs: readonly string[];
}

export interface SourceGroupResult {
  readonly questionId: string;
  readonly roundId: string;
  readonly subject: string;
  readonly grantRevision: string;
  readonly claimIds: readonly string[];
  readonly sourcePlan: readonly string[];
  readonly items: readonly SourceItemResult[];
  readonly candidates: readonly SourceCandidateResult[];
  readonly refusals: readonly SourceRefusal[];
  readonly search: SourceSearchSummary | null;
  readonly cursor: string | null;
  readonly gap: readonly SourceGap[];
  readonly excludedHypotheses: readonly string[];
  readonly nextReason: string | null;
  readonly nextDue: number | null;
  readonly budgetRefs: readonly string[];
  readonly complete: boolean;
}

export interface SourceSearchRequest {
  readonly roundId: string;
  readonly query: SourceQueryRequest;
  readonly cursor?: string | null;
  readonly jobId?: string;
}

export interface SourceReadTarget {
  readonly roundId: string;
  readonly canonicalUrl: string;
  readonly sourceType?: SourceType | null;
  readonly sourceId?: string | null;
  readonly known?: SourceRecord | null;
  readonly requiredQuotes?: readonly string[];
  /** `known` is explicit host/caller provenance; omitted is derived. */
  readonly provenance?: "known" | "cursor";
}

export type RecheckDecision = "verified" | "changed" | "invalid" | "incomplete" | "source_error" | "revoked";

export interface SourceRecheckRequest {
  readonly roundId?: string;
  readonly known: SourceRecord;
  readonly requiredQuotes?: readonly string[];
}

export interface SourceRecheckResult {
  readonly state: SourceResultState;
  readonly decision: RecheckDecision;
  readonly usable: boolean;
  readonly invalidatesDraft: boolean;
  readonly record: SourceRecord | null;
  readonly reason: string | null;
  readonly canonicalUrl: string;
  readonly sourceId: string | null;
  readonly originFamily: string | null;
  readonly previousVersion: string;
  readonly verifiedVersion: string | null;
  readonly cursor: string | null;
  readonly gap: string | null;
  readonly budgetRefs: readonly string[];
}

export type SourceMeterKind = "search" | "read" | "recheck";

export interface SourceMeterAction {
  readonly kind: SourceMeterKind;
  readonly jobId: string;
  readonly stepId: string;
  readonly canonicalUrl?: string | null;
}

export interface SourceMeterHandle {
  readonly kind: SourceMeterKind;
  readonly jobId: string;
  readonly stepId: string;
  readonly meter: "external_read";
}

export type SourceMeterDecision =
  | { readonly allowed: true; readonly handle: SourceMeterHandle }
  | { readonly allowed: false; readonly reason: string };

export interface SourceMeterOutcome {
  readonly outcome: "accepted" | "failed" | "stale" | "unknown";
  readonly reason?: string | null;
}

/**
 * One reservation per managed search, first read or re-read. `begin` must be
 * committed before adapter I/O and `settle` after it, even when the action
 * timed out or the in-flight grant was revoked. A local cache/reorder consumes
 * no reservation and cannot replace the W11 pre-publication re-read.
 */
export interface SourceMeter {
  begin(action: SourceMeterAction): SourceMeterDecision;
  settle(handle: SourceMeterHandle, outcome: SourceMeterOutcome): void;
}
