// Host-provided source adapter for the locked OpenClaw host (W07).
//
// This generalizes the W13 `HostSourceAdapter` prototype: callers inject the
// host search port (`runtime.webSearch.search`, bound with config by the
// caller) and the guarded reader. The W07 policy/grant gate still runs before
// every call and checks grants again after the adapter returns; this adapter
// adds defensive canonical-URL/origin/type/term checks of its own so a direct
// caller cannot widen scope, and it never follows redirects or accepts a page
// whose URL differs from the requested canonical URL.
//
// The adapter does not decide C08 states itself: `SourceRuntime` turns
// adapter outcomes into found/unchanged/no_match/incomplete/source_error/
// revoked, compares full-body versions, quote spans and parser versions, and
// performs the pre-publication re-read. An excerpt-only host read is not a
// full body: it is reported as truncated (incomplete), never as a new/unchanged
// version. A full-body reader must supply `html`, `text`, `paragraphs` or
// `bytes`; the W13 `guardedRead` prototype only supplies an excerpt and must be
// upgraded before real-site E3/E4 verification.
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import {
  SOURCE_TYPES,
  type AdapterResult,
  type AllowedSourceQuery,
  type LaterResult,
  type RawSourceArticle,
  type RawSourceClaim,
  type SourceAdapter,
  type SourceAdapterReadRequest,
  type SourceLineage,
  type SourceRole,
  type SourceSearchCandidate,
  type SourceSearchPayload,
  type SourceType,
} from "./types.ts";
import { canonicalOrigin, validateSourceUrl } from "./url.ts";
import { SOURCE_PARSER_VERSION } from "./version.ts";

/** Bound host search function, e.g. `(params) => runtime.webSearch.search({ ...params, config })`. */
export type HostWebSearch = OpenClawPluginApi["runtime"]["webSearch"]["search"];

/** What the host reader returns for one canonical URL. */
export interface HostReadResult {
  readonly url: string;
  readonly title?: string;
  /** Full HTML document. Preferred when available. */
  readonly html?: string;
  /** Full plain text body. */
  readonly text?: string;
  /** Full substantive paragraphs. */
  readonly paragraphs?: readonly string[];
  /** Preview-only excerpt. It is NOT sufficient for a full-body version. */
  readonly excerpt?: string;
  /** True when the host could only retrieve part of the body. */
  readonly truncated?: boolean;
  /** Stable incomplete reason when `truncated` is true (e.g. `not_found`). */
  readonly incompleteReason?: string;
  /** Stable pre-body failure reason (e.g. `redirect_refused`) -> `source_error`. */
  readonly failureReason?: string;
  readonly cursor?: string | null;
  readonly bytes?: Uint8Array;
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
  readonly claims?: readonly RawSourceClaim[];
  readonly laterResults?: readonly LaterResult[];
}

/** Injected host reader, e.g. the existing SSRF-guarded reader (which must be upgraded to full body). */
export type HostRead = (url: string, signal: AbortSignal) => Promise<HostReadResult | null>;

/** Host-verified source identity metadata for a candidate or article. */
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

export interface HostSourceIdentifierInput {
  readonly canonicalUrl: string;
  readonly origin: string;
  readonly title?: string;
}

/**
 * Host registry lookup. Returning `null` leaves a dynamically discovered
 * candidate unverified: it stays in the candidate list but is never read.
 */
export type HostSourceIdentifier = (input: HostSourceIdentifierInput) => HostSourceMetadata | null;

export interface HostGrantCheckInput {
  readonly action: "search" | "read" | "recheck";
  readonly canonicalUrl: string | null;
  readonly grantRevision: string | null;
  readonly now: number;
}

/**
 * Optional defense-in-depth grant hook. The authoritative grant check is the
 * W03-backed `SourcePolicy` in `SourceRuntime` (before and after every call);
 * this hook lets a host re-check a stable grant at adapter I/O time.
 */
export type HostGrantCheck = (input: HostGrantCheckInput) => {
  readonly allowed: boolean;
  readonly reason?: string | null;
};

export interface HostSourceAdapterOptions {
  readonly id?: string;
  readonly search: HostWebSearch;
  readonly read: HostRead;
  /** Per search/read timeout in milliseconds. Default 8000 (matches the host reader). */
  readonly timeoutMs?: number;
  /** Maximum search rows requested. Default 5. */
  readonly searchCount?: number;
  /** Parser version stamped on every full-body record. Default `lulu-host-reader-v1`. */
  readonly parserVersion?: string;
  /** Defensive maximum combined body bytes accepted from the injected reader. Default 384 KiB, max 8 MiB. */
  readonly maxBodyBytes?: number;
  readonly now?: () => number;
  /** Optional defense-in-depth allow lists mirroring the W07 SourcePolicy. */
  readonly allowedOrigins?: readonly string[];
  readonly allowedSourceTypes?: readonly SourceType[];
  readonly allowedSourceIds?: readonly string[];
  readonly allowedTerms?: readonly string[];
  /** Free-form owner private text which must never reach the search port. */
  readonly privateOwnerText?: readonly string[];
  /** Host source registry used to verify dynamically discovered sources. */
  readonly identify?: HostSourceIdentifier;
  readonly checkGrant?: HostGrantCheck;
  readonly maxTitleLength?: number;
}

export const HOST_SOURCE_PARSER_VERSION = "lulu-host-reader-v1";
export const HOST_SOURCE_MAX_BODY_BYTES = 384 * 1024;

function normalizeKey(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function positiveInteger(value: number | undefined, fallback: number, name: string, max: number): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > max) {
    throw new TypeError(`Invalid host source adapter option: ${name}`);
  }
  return resolved;
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function cleanTitle(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const title = value.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim();
  if (!title) return undefined;
  return title.length > maxLength ? title.slice(0, maxLength).trimEnd() : title;
}

function validRoundId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function hasFullBody(result: HostReadResult): boolean {
  if (typeof result.html === "string" && result.html.trim().length > 0) return true;
  if (typeof result.text === "string" && result.text.trim().length > 0) return true;
  if (Array.isArray(result.paragraphs)
    && result.paragraphs.some((paragraph) => typeof paragraph === "string" && paragraph.trim().length > 0)) {
    return true;
  }
  return result.bytes instanceof Uint8Array && result.bytes.byteLength > 0;
}

function stableReason(value: unknown): string | null {
  return typeof value === "string" && /^[a-z][a-z0-9_:-]{0,127}$/u.test(value) ? value : null;
}

function bodyByteLength(result: HostReadResult): number {
  let total = 0;
  if (typeof result.html === "string") total += Buffer.byteLength(result.html, "utf8");
  if (typeof result.text === "string") total += Buffer.byteLength(result.text, "utf8");
  if (Array.isArray(result.paragraphs)) {
    for (const paragraph of result.paragraphs) {
      if (typeof paragraph === "string") total += Buffer.byteLength(paragraph, "utf8");
    }
  }
  if (result.bytes instanceof Uint8Array) total += result.bytes.byteLength;
  return total;
}

type BoundedOutcome<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "timeout" }
  | { readonly kind: "failed" };

export class HostSourceAdapter implements SourceAdapter {
  readonly id: string;
  readonly #search: HostWebSearch;
  readonly #read: HostRead;
  readonly #timeoutMs: number;
  readonly #searchCount: number;
  readonly #parserVersion: string;
  readonly #maxBodyBytes: number;
  readonly #now: () => number;
  readonly #allowedOrigins: ReadonlySet<string>;
  readonly #allowedSourceTypes: ReadonlySet<SourceType>;
  readonly #allowedSourceIds: ReadonlySet<string>;
  readonly #allowedTerms: ReadonlySet<string> | null;
  readonly #privateOwnerText: readonly string[];
  readonly #identify: HostSourceIdentifier | undefined;
  readonly #checkGrant: HostGrantCheck | undefined;
  readonly #maxTitleLength: number;

  constructor(options: HostSourceAdapterOptions) {
    if (typeof options?.search !== "function" || typeof options?.read !== "function") {
      throw new TypeError("Host source adapter needs injected search and read functions");
    }
    this.id = options.id ?? "lulu-host-sources";
    this.#search = options.search;
    this.#read = options.read;
    this.#timeoutMs = positiveInteger(options.timeoutMs, 8_000, "timeoutMs", 60_000);
    this.#searchCount = positiveInteger(options.searchCount, 5, "searchCount", 10);
    this.#maxTitleLength = positiveInteger(options.maxTitleLength, 300, "maxTitleLength", 2_000);
    this.#maxBodyBytes = positiveInteger(options.maxBodyBytes, HOST_SOURCE_MAX_BODY_BYTES, "maxBodyBytes", 8 * 1024 * 1024);
    const parserVersion = options.parserVersion ?? HOST_SOURCE_PARSER_VERSION;
    if (typeof parserVersion !== "string" || parserVersion.trim().length === 0 || parserVersion.length > 128) {
      throw new TypeError("Invalid host source adapter option: parserVersion");
    }
    this.#parserVersion = parserVersion;
    this.#now = options.now ?? (() => Date.now());
    const origins = new Set<string>();
    for (const raw of options.allowedOrigins ?? []) {
      const origin = canonicalOrigin(raw);
      if (!origin) throw new TypeError("Invalid host source adapter origin: " + raw);
      origins.add(origin);
    }
    this.#allowedOrigins = origins;
    const types = new Set<SourceType>();
    for (const type of options.allowedSourceTypes ?? []) {
      if (!SOURCE_TYPES.includes(type)) throw new TypeError("Unsupported host source adapter type: " + type);
      types.add(type);
    }
    this.#allowedSourceTypes = types;
    this.#allowedSourceIds = new Set(options.allowedSourceIds ?? []);
    this.#allowedTerms = options.allowedTerms === undefined
      ? null
      : new Set(options.allowedTerms.map(normalizeKey).filter(Boolean));
    this.#privateOwnerText = (options.privateOwnerText ?? []).map(normalizeKey).filter((text) => text.length >= 2);
    this.#identify = options.identify;
    this.#checkGrant = options.checkGrant;
  }

  async search(query: AllowedSourceQuery, signal: AbortSignal): Promise<AdapterResult<SourceSearchPayload>> {
    signal.throwIfAborted();
    const refusal = this.#checkQuery(query, this.#now());
    if (refusal !== null) return { ok: false, reason: refusal, retryable: false };
    const hosts = [...new Set(query.origins.map((origin) => new URL(origin).hostname))];
    const terms = query.terms.map((term) => term.normalize("NFKC").replace(/\s+/gu, " ").trim()).join(" ");
    const site = hosts.length === 1
      ? " site:" + hosts[0]
      : " (" + hosts.map((host) => "site:" + host).join(" OR ") + ")";
    const text = terms + site;
    if (text.length > 1_000) return { ok: false, reason: "query_too_long", retryable: false };
    const outcome = await this.#bounded(this.#timeoutMs, signal, (inner) => this.#search({
      args: { query: text, count: this.#searchCount },
      signal: inner,
      assertCurrent: () => { inner.throwIfAborted(); },
    }));
    if (outcome.kind === "timeout") return { ok: false, reason: "timeout", retryable: true };
    if (outcome.kind === "failed") return { ok: false, reason: "search_failed", retryable: true };
    const response = asRecord(outcome.value);
    const result = response ? (asRecord(response.result) ?? response) : null;
    if (!result || !Array.isArray(result.results)) {
      return { ok: false, reason: "malformed_results", retryable: false };
    }
    const rows = result.results;
    // More rows than we asked for means the host may hold results we cannot
    // see: never report a complete no_match from a truncated search.
    const truncated = result.truncated === true || rows.length > this.#searchCount;
    const cursor = typeof result.cursor === "string" && result.cursor.length > 0 && result.cursor.length <= 1_024
      ? result.cursor
      : null;
    const candidates: SourceSearchCandidate[] = [];
    const seen = new Set<string>();
    for (const row of rows.slice(0, this.#searchCount)) {
      const entry = asRecord(row);
      if (!entry || typeof entry.url !== "string") continue;
      const url = validateSourceUrl(entry.url);
      if (!url.ok) continue;
      if (!query.origins.includes(url.origin)) continue;
      if (seen.has(url.url)) continue;
      seen.add(url.url);
      const title = cleanTitle(entry.title, this.#maxTitleLength);
      let metadata: HostSourceMetadata | null = null;
      if (this.#identify) {
        try {
          metadata = this.#identify({
            canonicalUrl: url.url, origin: url.origin, ...(title !== undefined ? { title } : {}),
          });
        } catch {
          metadata = null;
        }
      }
      // Preserve host-declared identity metadata even when its type is not
      // allowed by this query. Relabeling it to the first allowed type would
      // let SourcePolicy accept a candidate that should be refused as
      // unsupported_source_type. Only candidates without metadata fall back.
      const sourceType = metadata?.sourceType ?? (query.sourceTypes[0] ?? "page");
      const candidate: SourceSearchCandidate = {
        canonicalUrl: url.url,
        sourceType,
        identityVerified: Boolean(metadata?.identityVerified !== false && metadata?.sourceId),
        ...(title !== undefined ? { title } : {}),
        ...(metadata?.sourceId ? { sourceId: metadata.sourceId } : {}),
        ...(metadata?.publisher ? { publisher: metadata.publisher } : {}),
        ...(metadata?.role ? { role: metadata.role } : {}),
        ...(metadata?.roleScope ? { roleScope: [...metadata.roleScope] } : {}),
        ...(metadata && metadata.originFamily !== undefined ? { originFamily: metadata.originFamily } : {}),
        ...(metadata?.lineage ? { lineage: metadata.lineage } : {}),
        ...(metadata && metadata.originalUrl !== undefined ? { originalUrl: metadata.originalUrl } : {}),
        ...(metadata && metadata.publishedAt !== undefined ? { publishedAt: metadata.publishedAt } : {}),
        ...(metadata && metadata.applicableAt !== undefined ? { applicableAt: metadata.applicableAt } : {}),
      };
      candidates.push(candidate);
    }
    const payload: SourceSearchPayload = { candidates };
    if (truncated) {
      return { ok: true, value: payload, truncated: true, ...(cursor !== null ? { cursor } : {}) };
    }
    return { ok: true, value: payload };
  }

  async read(request: SourceAdapterReadRequest, signal: AbortSignal): Promise<AdapterResult<RawSourceArticle>> {
    signal.throwIfAborted();
    const refusal = this.#checkRead(request, this.#now());
    if (refusal !== null) return { ok: false, reason: refusal, retryable: false };
    const outcome = await this.#bounded(this.#timeoutMs, signal, (inner) => this.#read(request.canonicalUrl, inner));
    if (outcome.kind === "timeout") return { ok: false, reason: "timeout", retryable: true };
    if (outcome.kind === "failed") return { ok: false, reason: "read_failed", retryable: true };
    const result = outcome.value;
    if (result === null || typeof result !== "object") return { ok: false, reason: "read_failed", retryable: true };
    const failureReason = stableReason(result.failureReason);
    if (failureReason !== null) {
      return {
        ok: false, reason: failureReason,
        retryable: failureReason === "timeout" || failureReason === "read_failed",
      };
    }
    if (result.url !== request.canonicalUrl) {
      return { ok: false, reason: "canonical_mismatch", retryable: false };
    }
    if (request.sourceId !== null && typeof result.sourceId === "string"
      && result.sourceId !== "" && result.sourceId !== request.sourceId) {
      return { ok: false, reason: "source_identity_mismatch", retryable: false };
    }
    const parserVersion = result.parserVersion === undefined ? this.#parserVersion : result.parserVersion;
    if (typeof parserVersion !== "string" || parserVersion.trim().length === 0 || parserVersion.length > 128) {
      return { ok: false, reason: "parser_version_invalid", retryable: false };
    }
    const raw: RawSourceArticle = {
      canonicalUrl: request.canonicalUrl,
      sourceType: request.sourceType,
      parserVersion,
      ...(typeof result.sourceId === "string" && result.sourceId !== ""
        ? { sourceId: result.sourceId }
        : request.sourceId ? { sourceId: request.sourceId } : {}),
      ...(typeof result.publisher === "string" && result.publisher.trim() !== "" ? { publisher: result.publisher } : {}),
      ...(result.role ? { role: result.role } : {}),
      ...(Array.isArray(result.roleScope) ? { roleScope: result.roleScope.filter((scope) => typeof scope === "string") } : {}),
      ...(result.originFamily !== undefined ? { originFamily: result.originFamily } : {}),
      ...(result.lineage ? { lineage: result.lineage } : {}),
      ...(result.originalUrl !== undefined ? { originalUrl: result.originalUrl } : {}),
      publishedAt: finiteNumberOrNull(result.publishedAt),
      applicableAt: finiteNumberOrNull(result.applicableAt),
      ...(Array.isArray(result.claims) ? { claims: result.claims } : {}),
      ...(Array.isArray(result.laterResults) ? { laterResults: result.laterResults } : {}),
      ...(typeof result.html === "string" ? { html: result.html } : {}),
      ...(typeof result.text === "string" ? { text: result.text } : {}),
      ...(Array.isArray(result.paragraphs) ? { paragraphs: result.paragraphs } : {}),
      ...(result.bytes instanceof Uint8Array ? { bytes: result.bytes } : {}),
    };
    const cursor = typeof result.cursor === "string" && result.cursor.length > 0 && result.cursor.length <= 1_024
      ? result.cursor
      : null;
    const incompleteReason = stableReason(result.incompleteReason);
    const tooLarge = bodyByteLength(result) > this.#maxBodyBytes;
    if (result.truncated === true || !hasFullBody(result) || tooLarge) {
      // An excerpt-only read cannot establish a full-body version. Marking it
      // incomplete is safe: SourceRuntime never compares or accepts it.
      const reason = incompleteReason ?? (tooLarge ? "body_too_large" : null);
      return {
        ok: true, value: raw, truncated: true,
        ...(reason !== null ? { reason } : {}),
        ...(cursor !== null ? { cursor } : {}),
      };
    }
    return { ok: true, value: raw };
  }

  #checkQuery(query: AllowedSourceQuery, now: number): string | null {
    if (typeof query.grantRevision !== "string" || query.grantRevision.trim().length === 0) {
      return "grant_revision_missing";
    }
    if (!Array.isArray(query.terms) || query.terms.length === 0) return "empty_query";
    for (const raw of query.terms) {
      if (typeof raw !== "string") return "invalid_term";
      const term = raw.normalize("NFKC").replace(/\s+/gu, " ").trim();
      if (!term || term.length > 200 || /[\u0000-\u001f\u007f]/u.test(term)) return "invalid_term";
      const key = normalizeKey(term);
      if (this.#containsPrivateText(key)) return "private_owner_text";
      if (this.#allowedTerms !== null && !this.#allowedTerms.has(key)) return "term_not_allowed";
    }
    if (!Array.isArray(query.origins) || query.origins.length === 0) return "out_of_scope_source";
    for (const raw of query.origins) {
      const origin = canonicalOrigin(raw);
      if (!origin) return "invalid_origin";
      if (this.#allowedOrigins.size > 0 && !this.#allowedOrigins.has(origin)) return "out_of_scope_source";
    }
    if (!Array.isArray(query.sourceTypes) || query.sourceTypes.length === 0) return "unsupported_source_type";
    for (const type of query.sourceTypes) {
      if (!SOURCE_TYPES.includes(type)) return "unsupported_source_type";
      if (this.#allowedSourceTypes.size > 0 && !this.#allowedSourceTypes.has(type)) return "unsupported_source_type";
    }
    const window = query.applicableWindow;
    if (window !== null) {
      if (typeof window !== "object" || !Number.isFinite(window.from) || !Number.isFinite(window.to)
        || window.from >= window.to) {
        return "invalid_time_window";
      }
    }
    const grant = this.#grant("search", null, query.grantRevision, now);
    if (grant !== null) return grant;
    return null;
  }

  #checkRead(request: SourceAdapterReadRequest, now: number): string | null {
    if (request === null || typeof request !== "object") return "invalid_request";
    const url = validateSourceUrl(request.canonicalUrl);
    if (!url.ok) return url.reason;
    if (this.#allowedOrigins.size > 0 && !this.#allowedOrigins.has(url.origin)) return "out_of_scope_source";
    if (!SOURCE_TYPES.includes(request.sourceType)) return "unsupported_source_type";
    if (this.#allowedSourceTypes.size > 0 && !this.#allowedSourceTypes.has(request.sourceType)) {
      return "unsupported_source_type";
    }
    const sourceId = typeof request.sourceId === "string" ? request.sourceId.trim() : "";
    if (sourceId !== "" && this.#allowedSourceIds.size > 0 && !this.#allowedSourceIds.has(sourceId)) {
      return "source_not_allowed";
    }
    if (request.purpose !== "read" && request.purpose !== "recheck") return "invalid_request";
    if (!validRoundId(request.roundId)) return "invalid_request";
    const grant = this.#grant(request.purpose === "recheck" ? "recheck" : "read", request.canonicalUrl, null, now);
    if (grant !== null) return grant;
    return null;
  }

  #grant(
    action: HostGrantCheckInput["action"],
    canonicalUrl: string | null,
    grantRevision: string | null,
    now: number,
  ): string | null {
    if (!this.#checkGrant) return null;
    let decision: { readonly allowed: boolean; readonly reason?: string | null };
    try {
      decision = this.#checkGrant({ action, canonicalUrl, grantRevision, now });
    } catch {
      return "grant_check_failed";
    }
    if (decision.allowed === true) return null;
    return typeof decision.reason === "string" && decision.reason.length > 0 ? decision.reason : "grant_denied";
  }

  #containsPrivateText(termKey: string): boolean {
    if (termKey.length < 2) return false;
    return this.#privateOwnerText.some((text) => text.includes(termKey) || termKey.includes(text));
  }

  async #bounded<T>(
    timeoutMs: number,
    signal: AbortSignal,
    run: (inner: AbortSignal) => Promise<T>,
  ): Promise<BoundedOutcome<T>> {
    signal.throwIfAborted();
    const controller = new AbortController();
    const onAbort = (): void => { controller.abort(signal.reason); };
    signal.addEventListener("abort", onAbort, { once: true });
    let onCallerAbort: (() => void) | undefined;
    const callerAbort = new Promise<"aborted">((resolve) => {
      onCallerAbort = () => { resolve("aborted"); };
      signal.addEventListener("abort", onCallerAbort, { once: true });
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      signal.removeEventListener("abort", onAbort);
      if (onCallerAbort) signal.removeEventListener("abort", onCallerAbort);
    };
    let work: Promise<T>;
    try {
      work = run(controller.signal);
    } catch (error) {
      cleanup();
      if (signal.aborted) throw error;
      return { kind: "failed" };
    }
    // Avoid an unhandled rejection if the timeout wins the race and the
    // injected port later rejects after its abort signal fired.
    work.catch(() => {});
    const wrapped = work.then(
      (value): BoundedOutcome<T> => ({ kind: "ok", value }),
      (): BoundedOutcome<T> => ({ kind: "failed" }),
    );
    const timeout = new Promise<BoundedOutcome<T>>((resolve) => {
      timer = setTimeout(() => {
        controller.abort(new Error("timeout"));
        resolve({ kind: "timeout" });
      }, timeoutMs);
    });
    try {
      const outcome = await Promise.race([wrapped, timeout, callerAbort]);
      if (signal.aborted) signal.throwIfAborted();
      return outcome === "aborted" ? { kind: "failed" } : outcome;
    } finally {
      cleanup();
    }
  }
}

/** Create the reusable host source adapter from injected host ports. */
export function createHostSourceAdapter(options: HostSourceAdapterOptions): HostSourceAdapter {
  return new HostSourceAdapter(options);
}

// Keep the shared parser-version constant visible to callers that compare
// records created before/after a host reader upgrade.
export { SOURCE_PARSER_VERSION };
