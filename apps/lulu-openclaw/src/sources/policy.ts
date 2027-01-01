// Controlled query/read policy (C03/C08, W07).
//
// Nothing reaches an adapter until it passes this gate: the W03 grant check
// (when supplied), the read window, the allowed public terms, source types,
// origins/source ids, applicable-time window and the canonical-address rules.
// The gate is pure and performs no I/O; a refusal is therefore provably before
// adapter I/O.
import type { ControlBook } from "../../core/controls/index.ts";
import type {
  AllowedSourceQuery, SourceQueryRequest, SourceSearchCandidate, SourceType,
} from "./types.ts";
import { SOURCE_TYPES } from "./types.ts";
import { canonicalOrigin, validateSourceUrl } from "./url.ts";

export interface SourceGrantCheck {
  readonly allowed: boolean;
  readonly reason?: string | null;
  readonly nextCondition?: string | null;
}

export interface SourceActivityContext {
  readonly canonicalUrl: string;
  readonly sourceId: string | null;
  readonly originFamily: string | null;
  readonly action: "search" | "read" | "recheck";
  readonly now: number;
}

export interface SourcePolicyOptions {
  readonly subject: string;
  readonly grantRevision: string;
  /** Public terms the owner/host has authorized for this research subject. */
  readonly allowedTerms: readonly string[];
  readonly allowedSourceTypes?: readonly SourceType[];
  readonly allowedOrigins: readonly string[];
  readonly allowedSourceIds?: readonly string[];
  /** Host-known article URLs (subscriptions, release pages, prior records). */
  readonly allowedTargets?: readonly string[];
  /** When this subject may be read at all (C03 period check). */
  readonly readWindow?: { readonly from: number; readonly to: number } | null;
  /** Applicable-time window for articles. */
  readonly applicableWindow?: { readonly from: number; readonly to: number } | null;
  /** Literal private owner text that must never be sent to a search adapter. */
  readonly privateOwnerText?: readonly string[];
  /** Target used for the W03 grant check. Defaults to the subject. */
  readonly grantTarget?: string;
  /** Usually `controlBookGrant(book)`; when absent the narrow policy inputs are the authorization. */
  readonly evaluateGrant?: (input: {
    readonly target: string;
    readonly purpose: "research";
    readonly now: number;
  }) => SourceGrantCheck;
  /** Optional object/authorization invalidation check used in flight. */
  readonly isActive?: (context: SourceActivityContext) => boolean | { readonly active: boolean; readonly reason?: string | null };
  readonly now?: () => number;
}

export type PolicyRefusalKind = "revoked" | "refused" | "incomplete";

export type SourcePolicyDecision =
  | { readonly allowed: true; readonly reason: null }
  | { readonly allowed: false; readonly kind: PolicyRefusalKind; readonly reason: string };

export type QueryAuthorization =
  | { readonly allowed: true; readonly query: AllowedSourceQuery }
  | { readonly allowed: false; readonly kind: PolicyRefusalKind; readonly reason: string };

export interface CandidateVerification {
  readonly verified: boolean;
  readonly reason: string | null;
}

export interface ReadCheckInput {
  readonly canonicalUrl: string;
  readonly sourceType: SourceType | string | null | undefined;
  readonly sourceId?: string | null;
  readonly provenance: "known" | "search" | "cursor" | "free";
  readonly applicableAt?: number | null;
}

export interface RecordCheckInput {
  readonly canonicalUrl: string;
  readonly sourceId: string | null | undefined;
  readonly sourceType: SourceType | string | null | undefined;
  readonly applicableAt: number | null | undefined;
}

function normalizeKey(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
}

function insideWindow(window: { readonly from: number; readonly to: number } | null, time: number): boolean {
  return window === null || (time >= window.from && time < window.to);
}

function validWindow(window: { readonly from: number; readonly to: number } | null | undefined): window is { readonly from: number; readonly to: number } | null {
  return window === null || window === undefined
    || (Number.isFinite(window.from) && Number.isFinite(window.to) && window.from < window.to);
}

export function controlBookGrant(book: Pick<ControlBook, "evaluate">): NonNullable<SourcePolicyOptions["evaluateGrant"]> {
  return (input) => {
    const decision = book.evaluate({ target: input.target, purpose: "research", now: input.now });
    return { allowed: decision.allowed, reason: decision.reason, nextCondition: decision.nextCondition };
  };
}

export class SourcePolicy {
  readonly subject: string;
  readonly grantRevision: string;
  readonly #now: () => number;
  readonly #allowedTermKeys: ReadonlySet<string>;
  readonly #allowedSourceTypes: readonly SourceType[];
  readonly #allowedOrigins: readonly string[];
  readonly #allowedSourceIds: readonly string[];
  readonly #allowedTargets: ReadonlySet<string>;
  readonly #readWindow: { readonly from: number; readonly to: number } | null;
  readonly #applicableWindow: { readonly from: number; readonly to: number } | null;
  readonly #privateOwnerText: readonly string[];
  readonly #grantTarget: string;
  readonly #evaluateGrant: SourcePolicyOptions["evaluateGrant"];
  readonly #isActive: SourcePolicyOptions["isActive"];

  constructor(options: SourcePolicyOptions) {
    if (!options.subject.trim() || !options.grantRevision.trim()) {
      throw new Error("Source policy needs a subject and grant revision");
    }
    if (!validWindow(options.readWindow) || !validWindow(options.applicableWindow)) {
      throw new Error("Source policy window must have finite from < to");
    }
    const types = options.allowedSourceTypes ?? SOURCE_TYPES;
    for (const type of types) {
      if (!SOURCE_TYPES.includes(type)) throw new Error("Unsupported source type: " + type);
    }
    const origins: string[] = [];
    for (const raw of options.allowedOrigins) {
      const origin = canonicalOrigin(raw);
      if (!origin) throw new Error("Invalid source policy origin: " + raw);
      if (!origins.includes(origin)) origins.push(origin);
    }
    this.subject = options.subject;
    this.grantRevision = options.grantRevision;
    this.#now = options.now ?? (() => Date.now());
    this.#allowedTermKeys = new Set(options.allowedTerms.map(normalizeKey).filter(Boolean));
    this.#allowedSourceTypes = [...new Set(types)];
    this.#allowedOrigins = origins;
    this.#allowedSourceIds = [...new Set(options.allowedSourceIds ?? [])];
    this.#allowedTargets = new Set(options.allowedTargets ?? []);
    this.#readWindow = options.readWindow ?? null;
    this.#applicableWindow = options.applicableWindow ?? null;
    this.#privateOwnerText = (options.privateOwnerText ?? []).map(normalizeKey).filter((text) => text.length >= 2);
    this.#grantTarget = options.grantTarget ?? options.subject;
    this.#evaluateGrant = options.evaluateGrant;
    this.#isActive = options.isActive;
  }

  now(): number {
    return this.#now();
  }

  allowedSourceTypes(): readonly SourceType[] {
    return this.#allowedSourceTypes;
  }

  allowedOrigins(): readonly string[] {
    return this.#allowedOrigins;
  }

  /**
   * Whether a caller-supplied label/term contains literal private owner text.
   * Used to keep private words out of emitted plan labels and diagnostics.
   */
  containsPrivateText(value: string): boolean {
    if (typeof value !== "string") return false;
    return this.#containsPrivateText(normalizeKey(value));
  }

  /** Whether the exact URL is a host-known target or an already-verified record. */
  isHostKnownTarget(canonicalUrl: string): boolean {
    return this.#allowedTargets.has(canonicalUrl);
  }

  checkBinding(plan: { readonly subject: string; readonly grantRevision: string }): SourcePolicyDecision {
    if (plan.subject !== this.subject) return { allowed: false, kind: "revoked", reason: "subject_mismatch" };
    if (plan.grantRevision !== this.grantRevision) return { allowed: false, kind: "revoked", reason: "grant_revision_mismatch" };
    return { allowed: true, reason: null };
  }

  authorizeQuery(query: SourceQueryRequest, cursor?: string | null): QueryAuthorization {
    const gate = this.#gate(this.now());
    if (!gate.allowed) return gate;
    if (query.terms.length === 0) return { allowed: false, kind: "refused", reason: "empty_query" };
    const terms: string[] = [];
    for (const raw of query.terms) {
      if (typeof raw !== "string") return { allowed: false, kind: "refused", reason: "invalid_term" };
      const term = raw.normalize("NFKC").replace(/\s+/gu, " ").trim();
      if (!term || term.length > 200 || /[\u0000-\u001f\u007f]/u.test(term)) {
        return { allowed: false, kind: "refused", reason: "invalid_term" };
      }
      const key = normalizeKey(term);
      if (this.#containsPrivateText(key)) return { allowed: false, kind: "refused", reason: "private_owner_text" };
      if (!this.#allowedTermKeys.has(key)) return { allowed: false, kind: "refused", reason: "term_not_allowed" };
      terms.push(term);
    }

    const requestedTypes = query.sourceTypes ?? this.#allowedSourceTypes;
    if (requestedTypes.length === 0) return { allowed: false, kind: "refused", reason: "empty_source_types" };
    const sourceTypes: SourceType[] = [];
    for (const type of requestedTypes) {
      if (!SOURCE_TYPES.includes(type)) return { allowed: false, kind: "refused", reason: "unsupported_source_type" };
      if (!this.#allowedSourceTypes.includes(type)) return { allowed: false, kind: "refused", reason: "unsupported_source_type" };
      if (!sourceTypes.includes(type)) sourceTypes.push(type);
    }

    let origins = this.#allowedOrigins;
    if (query.origins !== undefined) {
      if (query.origins.length === 0) return { allowed: false, kind: "refused", reason: "out_of_scope_source" };
      const narrowed: string[] = [];
      for (const raw of query.origins) {
        const origin = canonicalOrigin(raw);
        if (!origin) return { allowed: false, kind: "refused", reason: "invalid_origin" };
        if (!this.#allowedOrigins.includes(origin)) return { allowed: false, kind: "refused", reason: "out_of_scope_source" };
        if (!narrowed.includes(origin)) narrowed.push(origin);
      }
      origins = narrowed;
    }

    let window = this.#applicableWindow;
    const requestedWindow = query.applicableWindow ?? null;
    if (requestedWindow !== null) {
      if (!Number.isFinite(requestedWindow.from) || !Number.isFinite(requestedWindow.to)
        || requestedWindow.from >= requestedWindow.to) {
        return { allowed: false, kind: "refused", reason: "invalid_time_window" };
      }
      if (window !== null
        && (requestedWindow.from < window.from || requestedWindow.to > window.to)) {
        return { allowed: false, kind: "refused", reason: "out_of_time_scope" };
      }
      window = requestedWindow;
    }

    return {
      allowed: true,
      query: {
        terms,
        sourceTypes,
        origins,
        applicableWindow: window,
        grantRevision: this.grantRevision,
        cursor: cursor ?? null,
      },
    };
  }

  /** Verify a dynamically discovered candidate's identity, type and scope before reading. */
  verifyCandidate(candidate: SourceSearchCandidate): CandidateVerification {
    const url = validateSourceUrl(candidate.canonicalUrl);
    if (!url.ok) return { verified: false, reason: url.reason };
    if (!this.#allowedOrigins.includes(url.origin)) return { verified: false, reason: "out_of_scope_source" };
    if (!candidate.sourceType || !SOURCE_TYPES.includes(candidate.sourceType)
      || !this.#allowedSourceTypes.includes(candidate.sourceType)) {
      return { verified: false, reason: "unsupported_source_type" };
    }
    if (this.#applicableWindow !== null) {
      const time = candidate.applicableAt ?? candidate.publishedAt ?? null;
      if (time === null) return { verified: false, reason: "time_unverified" };
      if (!insideWindow(this.#applicableWindow, time)) return { verified: false, reason: "out_of_time_scope" };
    }
    // Missing identity evidence is not verified identity: only an explicit
    // true from the adapter's host-verified metadata admits a candidate.
    if (candidate.identityVerified !== true) return { verified: false, reason: "source_unverified" };
    const sourceId = (candidate.sourceId ?? "").trim();
    if (!sourceId) return { verified: false, reason: "source_unverified" };
    if (this.#allowedSourceIds.length > 0 && !this.#allowedSourceIds.includes(sourceId)) {
      return { verified: false, reason: "source_not_allowed" };
    }
    return { verified: true, reason: null };
  }

  checkRead(input: ReadCheckInput): SourcePolicyDecision {
    const gate = this.#gate(this.now());
    if (!gate.allowed) return gate;
    const url = validateSourceUrl(input.canonicalUrl);
    if (!url.ok) return { allowed: false, kind: "refused", reason: url.reason };
    if (!this.#allowedOrigins.includes(url.origin)) return { allowed: false, kind: "refused", reason: "out_of_scope_source" };
    if (typeof input.sourceType !== "string" || !SOURCE_TYPES.includes(input.sourceType as SourceType)
      || !this.#allowedSourceTypes.includes(input.sourceType as SourceType)) {
      return { allowed: false, kind: "refused", reason: "unsupported_source_type" };
    }
    if (input.provenance === "free") return { allowed: false, kind: "refused", reason: "free_generated_address" };
    const sourceId = (input.sourceId ?? "").trim();
    if (input.provenance === "search" && !sourceId) {
      return { allowed: false, kind: "refused", reason: "source_unverified" };
    }
    if (sourceId && this.#allowedSourceIds.length > 0 && !this.#allowedSourceIds.includes(sourceId)) {
      return { allowed: false, kind: "refused", reason: "source_not_allowed" };
    }
    if (this.#applicableWindow !== null && input.applicableAt !== undefined && input.applicableAt !== null
      && !insideWindow(this.#applicableWindow, input.applicableAt)) {
      return { allowed: false, kind: "refused", reason: "out_of_time_scope" };
    }
    return { allowed: true, reason: null };
  }

  checkReadResult(input: RecordCheckInput): SourcePolicyDecision {
    const url = validateSourceUrl(input.canonicalUrl);
    if (!url.ok) return { allowed: false, kind: "refused", reason: url.reason };
    if (!this.#allowedOrigins.includes(url.origin)) return { allowed: false, kind: "refused", reason: "out_of_scope_source" };
    const sourceId = (input.sourceId ?? "").trim();
    if (!sourceId) return { allowed: false, kind: "refused", reason: "source_unverified" };
    if (this.#allowedSourceIds.length > 0 && !this.#allowedSourceIds.includes(sourceId)) {
      return { allowed: false, kind: "refused", reason: "source_not_allowed" };
    }
    if (typeof input.sourceType !== "string" || !SOURCE_TYPES.includes(input.sourceType as SourceType)
      || !this.#allowedSourceTypes.includes(input.sourceType as SourceType)) {
      return { allowed: false, kind: "refused", reason: "unsupported_source_type" };
    }
    if (this.#applicableWindow !== null) {
      if (input.applicableAt === null || input.applicableAt === undefined) {
        return { allowed: false, kind: "refused", reason: "time_unverified" };
      }
      if (!insideWindow(this.#applicableWindow, input.applicableAt)) {
        return { allowed: false, kind: "refused", reason: "out_of_time_scope" };
      }
    }
    return { allowed: true, reason: null };
  }

  /** Re-check grant, read window and optional object invalidation after I/O. */
  checkActive(context: SourceActivityContext): { readonly active: boolean; readonly reason: string | null } {
    const grant = this.#grantAt(context.now);
    if (grant !== null) return { active: false, reason: grant };
    if (this.#readWindow !== null && !insideWindow(this.#readWindow, context.now)) {
      return { active: false, reason: "outside_read_window" };
    }
    if (this.#isActive) {
      const result = this.#isActive(context);
      if (result === false) return { active: false, reason: "object_revoked" };
      if (result !== true && result.active === false) {
        return { active: false, reason: result.reason ?? "object_revoked" };
      }
    }
    return { active: true, reason: null };
  }

  #containsPrivateText(termKey: string): boolean {
    if (termKey.length < 2) return false;
    return this.#privateOwnerText.some((privateText) =>
      privateText.includes(termKey) || termKey.includes(privateText));
  }

  #grantAt(now: number): string | null {
    if (!this.#evaluateGrant) return null;
    let decision: SourceGrantCheck;
    try {
      decision = this.#evaluateGrant({ target: this.#grantTarget, purpose: "research", now });
    } catch {
      return "grant_check_failed";
    }
    return decision.allowed ? null : (decision.reason ?? "grant_denied");
  }

  #gate(now: number): SourcePolicyDecision {
    const grantReason = this.#grantAt(now);
    if (grantReason !== null) return { allowed: false, kind: "revoked", reason: grantReason };
    if (this.#readWindow !== null && !insideWindow(this.#readWindow, now)) {
      // The plan is not finished, not unauthorized: C08 records a cursor so
      // the next allowed window re-confirms authorization before continuing.
      return { allowed: false, kind: "incomplete", reason: "outside_read_window" };
    }
    return { allowed: true, reason: null };
  }
}
