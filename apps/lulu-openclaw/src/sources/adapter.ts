// Deterministic local/synthetic source adapter for E1 fixtures (W07).
//
// It never opens a socket, calls a model or reads a personal profile. Tests
// script pages, failures, truncation, parser versions and redirects in memory;
// every search/read is logged so "refused before adapter I/O" is provable by
// call count. Production W08 may implement `SourceAdapter` for real sources.
import type {
  AdapterResult, AllowedSourceQuery, RawSourceArticle, SourceAdapter, SourceAdapterReadRequest,
  SourceLineage, SourceRole, SourceSearchCandidate, SourceSearchPayload, SourceType,
} from "./types.ts";
import { SOURCE_TYPES } from "./types.ts";

export interface LocalCandidateFixture extends SourceSearchCandidate {
  /** Terms that match this candidate; omitted means it matches any query. */
  readonly matchTerms?: readonly string[];
}

export type LocalSearchOutcome =
  | { readonly kind: "results"; readonly candidates?: readonly LocalCandidateFixture[] }
  | { readonly kind: "truncated"; readonly candidates?: readonly LocalCandidateFixture[]; readonly cursor?: string | null }
  | { readonly kind: "failure"; readonly reason: string; readonly retryable?: boolean };

export type LocalReadOutcome =
  | {
    readonly kind: "page";
    readonly page?: Partial<LocalPageFixture>;
    readonly truncated?: boolean;
    readonly cursor?: string | null;
  }
  | { readonly kind: "failure"; readonly reason: string; readonly retryable?: boolean };

export interface LocalPageFixture {
  readonly canonicalUrl?: string;
  readonly sourceId?: string;
  readonly publisher?: string;
  readonly role?: SourceRole;
  readonly roleScope?: readonly string[];
  readonly lineage?: SourceLineage;
  readonly originFamily?: string | null;
  readonly originalUrl?: string | null;
  readonly sourceType?: SourceType;
  readonly publishedAt?: number | null;
  readonly applicableAt?: number | null;
  readonly parserVersion?: string;
  readonly html?: string;
  readonly text?: string;
  readonly paragraphs?: readonly string[];
  readonly bytes?: Uint8Array;
  readonly claims?: readonly { readonly id: string; readonly text: string; readonly quote: string }[];
  readonly laterResults?: readonly {
    readonly id: string;
    readonly kind: string;
    readonly observedAt: number;
    readonly verified: boolean;
    readonly sourceUrl?: string;
    readonly claimIds?: readonly string[];
  }[];
  /** Scripted outcomes consumed in order; after exhaustion the base page is used. */
  readonly outcomes?: readonly LocalReadOutcome[];
  /** Called after the read is admitted and before the result returns. */
  readonly onRead?: (request: SourceAdapterReadRequest, readNumber: number) => void;
}

export interface LocalAdapterOptions {
  readonly id?: string;
  readonly pages?: readonly LocalPageFixture[] | Readonly<Record<string, LocalPageFixture>>;
  readonly candidates?: readonly LocalCandidateFixture[];
  readonly searchOutcomes?: readonly LocalSearchOutcome[];
}

function termKey(term: string): string {
  return term.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
}

function rawArticle(page: LocalPageFixture, requestedUrl: string): RawSourceArticle {
  return {
    canonicalUrl: page.canonicalUrl ?? requestedUrl,
    sourceId: page.sourceId,
    publisher: page.publisher,
    role: page.role,
    roleScope: page.roleScope,
    originFamily: page.originFamily,
    lineage: page.lineage,
    originalUrl: page.originalUrl,
    sourceType: page.sourceType,
    publishedAt: page.publishedAt,
    applicableAt: page.applicableAt,
    parserVersion: page.parserVersion,
    html: page.html,
    text: page.text,
    paragraphs: page.paragraphs,
    bytes: page.bytes,
    claims: page.claims,
    laterResults: page.laterResults,
  };
}

export class LocalSourceAdapter implements SourceAdapter {
  readonly id: string;
  readonly searchLog: AllowedSourceQuery[] = [];
  readonly readLog: SourceAdapterReadRequest[] = [];
  readonly #pages = new Map<string, LocalPageFixture>();
  readonly #readCounts = new Map<string, number>();
  readonly #candidates: LocalCandidateFixture[];
  #searchOutcomes: LocalSearchOutcome[];

  constructor(options: LocalAdapterOptions = {}) {
    this.id = options.id ?? "local-synthetic";
    this.#candidates = [...(options.candidates ?? [])];
    this.#searchOutcomes = [...(options.searchOutcomes ?? [])];
    if (options.pages) {
      if (Array.isArray(options.pages)) {
        for (const page of options.pages as readonly LocalPageFixture[]) {
          if (!page.canonicalUrl) throw new Error("Local source page needs a canonicalUrl");
          this.#pages.set(page.canonicalUrl, page);
        }
      } else {
        for (const [url, page] of Object.entries(options.pages as Readonly<Record<string, LocalPageFixture>>)) {
          this.#pages.set(page.canonicalUrl ?? url, page);
        }
      }
    }
  }

  setPage(url: string, page?: LocalPageFixture): void {
    if (page === undefined) {
      this.#pages.delete(url);
      return;
    }
    this.#pages.set(url, { ...page, canonicalUrl: page.canonicalUrl ?? url });
  }

  setCandidates(candidates: readonly LocalCandidateFixture[]): void {
    this.#candidates.splice(0, this.#candidates.length, ...candidates);
  }

  setSearchOutcomes(outcomes: readonly LocalSearchOutcome[]): void {
    this.#searchOutcomes = [...outcomes];
  }

  async search(query: AllowedSourceQuery, signal: AbortSignal): Promise<AdapterResult<SourceSearchPayload>> {
    signal.throwIfAborted();
    this.searchLog.push({
      terms: [...query.terms],
      sourceTypes: [...query.sourceTypes],
      origins: [...query.origins],
      applicableWindow: query.applicableWindow === null ? null : { ...query.applicableWindow },
      grantRevision: query.grantRevision,
      cursor: query.cursor ?? null,
    });
    const outcome: LocalSearchOutcome = this.#searchOutcomes.shift() ?? { kind: "results" };
    if (outcome.kind === "failure") {
      return { ok: false, reason: outcome.reason, retryable: outcome.retryable };
    }
    const pool = outcome.candidates ?? this.#candidates;
    const wanted = new Set(query.terms.map(termKey));
    const candidates = pool
      .filter((candidate) => {
        if (!candidate.matchTerms) return true;
        return candidate.matchTerms.some((term) => wanted.has(termKey(term)));
      })
      .map(({ matchTerms: _matchTerms, ...candidate }) => ({
        ...candidate,
        // This local fixture adapter represents already-declared synthetic
        // sources. An unspecified flag therefore keeps the historical fixture
        // behaviour; the policy itself still requires an explicit true and
        // real adapters must provide it, while explicit false stays unverified.
        identityVerified: candidate.identityVerified === undefined ? true : candidate.identityVerified,
      }));
    const payload: SourceSearchPayload = { candidates };
    if (outcome.kind === "truncated") {
      return { ok: true, value: payload, truncated: true, cursor: outcome.cursor ?? "search-cursor" };
    }
    return { ok: true, value: payload };
  }

  async read(request: SourceAdapterReadRequest, signal: AbortSignal): Promise<AdapterResult<RawSourceArticle>> {
    signal.throwIfAborted();
    this.readLog.push({ ...request });
    const page = this.#pages.get(request.canonicalUrl);
    if (!page) return { ok: false, reason: "not_found" };
    const readIndex = this.#readCounts.get(request.canonicalUrl) ?? 0;
    this.#readCounts.set(request.canonicalUrl, readIndex + 1);
    page.onRead?.(request, readIndex + 1);

    const outcome = page.outcomes?.[readIndex];
    if (outcome?.kind === "failure") {
      return { ok: false, reason: outcome.reason, retryable: outcome.retryable };
    }
    const merged: LocalPageFixture = outcome?.kind === "page"
      ? { ...page, ...outcome.page, canonicalUrl: outcome.page?.canonicalUrl ?? page.canonicalUrl ?? request.canonicalUrl }
      : { ...page, canonicalUrl: page.canonicalUrl ?? request.canonicalUrl };
    // An outcome page override may carry an insecure or malformed type; the
    // runtime validates the returned record against policy before accepting it.
    if (merged.sourceType !== undefined && !SOURCE_TYPES.includes(merged.sourceType)) {
      return { ok: false, reason: "unsupported_source_type" };
    }
    if (outcome?.kind === "page" && outcome.truncated === true) {
      return { ok: true, value: rawArticle(merged, request.canonicalUrl), truncated: true, cursor: outcome.cursor ?? "chunk" };
    }
    return { ok: true, value: rawArticle(merged, request.canonicalUrl) };
  }
}
