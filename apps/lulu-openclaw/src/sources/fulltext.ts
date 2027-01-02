// Controlled full-text read port for W07 host wiring (C08/W07, X08).
//
// `guardedRead` in src/research.ts still returns only title/excerpt metadata.
// This helper is the full-body replacement for that host read port: it accepts
// an *injected* SSRF-guarded fetch (the host's `fetchWithSsrFGuard` in
// production; a local synthetic fixture or loopback-only server in tests),
// never performs a direct network call of its own, refuses redirects, enforces
// the read window/size/abort limits and returns either a complete body
// (`bytes`) or a stable incomplete/failure reason. It does not bypass W07:
// `createHostSourceAdapter` still validates canonical URL, source identity,
// allow lists, source types, terms/private text and grants before/after I/O,
// and `SourceRuntime` still meters every search/read/recheck and normalizes
// the returned body into a complete verified `SourceRecord`.
import type { HostRead, HostReadResult, HostSourceMetadata } from "./host.ts";
import type { RawSourceClaim } from "./types.ts";
import { validateSourceUrl } from "./url.ts";
import { plainText } from "./version.ts";

export const FULL_TEXT_MAX_BYTES = 384 * 1024;
const FULL_TEXT_TIMEOUT_MS = 8_000;
const MAX_FULL_TEXT_BYTES = 8 * 1024 * 1024;
const MAX_FULL_TEXT_TIMEOUT_MS = 60_000;

/** Structural subset of the host `fetchWithSsrFGuard` options. */
export interface FullTextFetchRequest {
  readonly url: string;
  readonly signal: AbortSignal;
  readonly requireHttps: true;
  readonly maxRedirects: 0;
  readonly timeoutMs: number;
  readonly pinDns: true;
  readonly beforeRequest: () => void;
  readonly init: {
    readonly credentials: "omit";
    readonly headers: { readonly Accept: string; readonly "Cache-Control": string };
  };
}

/** Structural subset of the host guarded fetch result. */
export interface FullTextFetchResponse {
  readonly response: Response;
  readonly finalUrl: string;
  readonly release: () => Promise<void>;
}

/**
 * Injected full-body fetch port. In production bind `fetchWithSsrFGuard`
 * (see `guardedFullRead` in src/research.ts); tests inject local fixtures.
 */
export type FullTextFetch = (options: FullTextFetchRequest) => Promise<FullTextFetchResponse>;

/**
 * Complete-body claim extraction input. The extractor is a host-injected port
 * (a deterministic scripted extractor in synthetic tests, a governed model or
 * rules port in a real deployment). It never opens a socket and its text is
 * untrusted: every returned quote is located in the exact normalized body by
 * `normalizeSourceArticle`, and a missing/ambiguous quote rejects the read as
 * `source_error` (`quote_unlocatable`) instead of being accepted.
 */
export interface FullTextClaimExtractionInput {
  readonly url: string;
  readonly title?: string;
  readonly contentType: "html" | "text";
  /** Decoded complete body (only complete bodies reach extraction). */
  readonly text: string;
}

/** Host-injected claim extraction port; no I/O in this module. */
export type FullTextClaimExtractor = (input: FullTextClaimExtractionInput) => readonly RawSourceClaim[];

export interface GuardedFullTextReadOptions {
  readonly fetch: FullTextFetch;
  /** Maximum decoded body bytes. Default 384 KiB, max 8 MiB. */
  readonly maxBytes?: number;
  /** Per-read timeout in milliseconds. Default 8000, max 60000. */
  readonly timeoutMs?: number;
  readonly now?: () => number;
  /** Parser version stamped on the returned body; defaults to the host adapter's version. */
  readonly parserVersion?: string;
  /** Optional host registry metadata preserved on the read (identity/role/origin family/time). */
  readonly metadata?: (canonicalUrl: string) => HostSourceMetadata | null;
  /**
   * Optional claim extraction over the complete decoded body. Without it the
   * read still yields a verified full-body version but no claim quotes, so no
   * W08 evidence/verdict can be derived from it.
   */
  readonly extractClaims?: FullTextClaimExtractor;
}

function positiveInteger(value: number | undefined, fallback: number, name: string, max: number): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > max) {
    throw new TypeError(`Invalid full-text reader option: ${name}`);
  }
  return resolved;
}

function decodeStrict(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function extractTitle(document: string): string | undefined {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/iu.exec(document);
  if (!match) return undefined;
  const title = plainText(match[1] ?? "").replace(/\s+/gu, " ").trim();
  if (!title) return undefined;
  return title.length > 300 ? title.slice(0, 300).trimEnd() : title;
}

function extractPublishedAt(document: string, now: number): number | undefined {
  const time = /<time\b[^>]*\bdatetime\s*=\s*["']([^"']+)["'][^>]*>/iu.exec(document)?.[1];
  const metaTag = /<meta\b[^>]*\b(?:property|name)\s*=\s*["'](?:article:published_time|date|pubdate)["'][^>]*>/iu.exec(document)?.[0];
  const meta = metaTag ? /\bcontent\s*=\s*["']([^"']+)["']/iu.exec(metaTag)?.[1] : undefined;
  for (const raw of [time, meta]) {
    if (!raw || !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/u.test(raw)) continue;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed <= now) return parsed;
  }
  return undefined;
}

function supportedContentType(value: string | null): boolean {
  const type = (value ?? "").split(";")[0]!.trim().toLowerCase();
  return type === "text/html" || type === "application/xhtml+xml" || type === "text/plain";
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The body is being discarded; a failed cancel cannot expose content.
  }
}

type BoundedBody =
  | { readonly kind: "ok"; readonly bytes: Uint8Array }
  | { readonly kind: "too_large" }
  | { readonly kind: "empty" };

async function readBoundedBody(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<BoundedBody> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) {
      await discardBody(response);
      return { kind: "too_large" };
    }
  }
  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) return { kind: "too_large" };
    return buffer.byteLength === 0 ? { kind: "empty" } : { kind: "ok", bytes: buffer };
  }
  const reader = response.body.getReader();
  try {
    let total = 0;
    const chunks: Uint8Array[] = [];
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { kind: "too_large" };
      }
      chunks.push(value);
    }
    if (total === 0) return { kind: "empty" };
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { kind: "ok", bytes };
  } finally {
    reader.releaseLock();
  }
}

function readMetadata(
  provider: GuardedFullTextReadOptions["metadata"],
  canonicalUrl: string,
): HostSourceMetadata | null {
  if (!provider) return null;
  try {
    const metadata = provider(canonicalUrl);
    return metadata !== null && typeof metadata === "object" ? metadata : null;
  } catch {
    return null;
  }
}

/**
 * Create the full-body `HostRead` port. The caller must supply the fetch
 * port; this function never calls global fetch or opens a socket itself.
 */
export function createGuardedFullTextRead(options: GuardedFullTextReadOptions): HostRead {
  if (typeof options?.fetch !== "function") {
    throw new TypeError("Full-text reader needs an injected guarded fetch function");
  }
  const maxBytes = positiveInteger(options.maxBytes, FULL_TEXT_MAX_BYTES, "maxBytes", MAX_FULL_TEXT_BYTES);
  const timeoutMs = positiveInteger(options.timeoutMs, FULL_TEXT_TIMEOUT_MS, "timeoutMs", MAX_FULL_TEXT_TIMEOUT_MS);
  const now = options.now ?? (() => Date.now());
  const parserVersion = options.parserVersion;
  if (parserVersion !== undefined
    && (typeof parserVersion !== "string" || parserVersion.trim().length === 0 || parserVersion.length > 128)) {
    throw new TypeError("Invalid full-text reader option: parserVersion");
  }
  const metadataProvider = options.metadata;
  const fetchPort = options.fetch;
  const extractClaims = options.extractClaims;
  if (extractClaims !== undefined && typeof extractClaims !== "function") {
    throw new TypeError("Invalid full-text reader option: extractClaims");
  }

  return async (url, signal) => {
    signal.throwIfAborted();
    const checked = validateSourceUrl(url);
    if (!checked.ok) return null;

    const controller = new AbortController();
    const onAbort = (): void => { controller.abort(signal.reason); };
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => { controller.abort(new Error("timeout")); }, timeoutMs);
    let fetched: FullTextFetchResponse | null = null;
    try {
      try {
        fetched = await fetchPort({
          url: checked.url,
          signal: controller.signal,
          requireHttps: true,
          maxRedirects: 0,
          timeoutMs,
          pinDns: true,
          beforeRequest: () => { controller.signal.throwIfAborted(); },
          init: {
            credentials: "omit",
            headers: { Accept: "text/html, application/xhtml+xml, text/plain", "Cache-Control": "no-cache" },
          },
        });
      } catch (error) {
        if (signal.aborted) throw error;
        if (controller.signal.aborted) return { url, failureReason: "timeout" };
        return null;
      }
      if (fetched === null || typeof fetched !== "object" || !(fetched.response instanceof Response)) {
        return { url, failureReason: "read_failed" };
      }
      const { response, finalUrl } = fetched;
      if (signal.aborted) signal.throwIfAborted();
      if (finalUrl !== checked.url) {
        await discardBody(response);
        return { url: finalUrl, failureReason: "redirect_refused" };
      }
      if (response.status === 404 || response.status === 410) {
        await discardBody(response);
        return { url: checked.url, truncated: true, incompleteReason: "not_found" };
      }
      if (response.status >= 300 && response.status < 400) {
        await discardBody(response);
        return { url: checked.url, failureReason: "redirect_refused" };
      }
      if (response.status !== 200) {
        await discardBody(response);
        return { url: checked.url, failureReason: "http_status" };
      }
      if (!supportedContentType(response.headers.get("content-type"))) {
        await discardBody(response);
        return { url: checked.url, truncated: true, incompleteReason: "unsupported_content_type" };
      }

      let body: BoundedBody;
      try {
        body = await readBoundedBody(response, maxBytes, controller.signal);
      } catch (error) {
        if (signal.aborted) throw error;
        if (controller.signal.aborted) return { url: checked.url, failureReason: "timeout" };
        return null;
      }
      if (body.kind === "too_large") {
        return { url: checked.url, truncated: true, incompleteReason: "body_too_large" };
      }
      if (body.kind === "empty") {
        return { url: checked.url, truncated: true, incompleteReason: "empty_body" };
      }

      const decoded = decodeStrict(body.bytes);
      const title = decoded === null ? undefined : extractTitle(decoded);
      const extractedPublishedAt = decoded === null ? undefined : extractPublishedAt(decoded, now());
      const metadata = readMetadata(metadataProvider, checked.url);
      const publishedAt = metadata?.publishedAt ?? extractedPublishedAt ?? null;
      const applicableAt = metadata?.applicableAt ?? metadata?.publishedAt ?? extractedPublishedAt ?? null;
      let claims: RawSourceClaim[] | undefined;
      if (extractClaims !== undefined && decoded !== null) {
        const contentType = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase() === "text/plain"
          ? "text" : "html";
        let extracted: readonly RawSourceClaim[];
        try {
          extracted = extractClaims({
            url: checked.url, ...(title !== undefined ? { title } : {}), contentType, text: decoded,
          });
        } catch {
          return { url: checked.url, failureReason: "extraction_failed" };
        }
        if (!Array.isArray(extracted) || extracted.length > 32) {
          return { url: checked.url, failureReason: "extraction_failed" };
        }
        const normalizedClaims: RawSourceClaim[] = [];
        for (const claim of extracted) {
          if (claim === null || typeof claim !== "object"
            || typeof claim.id !== "string" || !claim.id.trim() || claim.id.length > 80
            || typeof claim.text !== "string" || !claim.text.trim() || claim.text.length > 2_000
            || typeof claim.quote !== "string" || !claim.quote.trim() || claim.quote.length > 2_000) {
            return { url: checked.url, failureReason: "extraction_failed" };
          }
          normalizedClaims.push({ id: claim.id.trim(), text: claim.text.trim(), quote: claim.quote });
        }
        claims = normalizedClaims;
      }
      return {
        url: checked.url,
        ...(title !== undefined ? { title } : {}),
        bytes: body.bytes,
        ...(parserVersion !== undefined ? { parserVersion } : {}),
        ...(metadata?.sourceId ? { sourceId: metadata.sourceId } : {}),
        ...(metadata?.publisher ? { publisher: metadata.publisher } : {}),
        ...(metadata?.role ? { role: metadata.role } : {}),
        ...(metadata?.roleScope ? { roleScope: [...metadata.roleScope] } : {}),
        ...(metadata && metadata.originFamily !== undefined ? { originFamily: metadata.originFamily } : {}),
        ...(metadata?.lineage ? { lineage: metadata.lineage } : {}),
        ...(metadata && metadata.originalUrl !== undefined ? { originalUrl: metadata.originalUrl } : {}),
        ...(metadata?.sourceType ? { sourceType: metadata.sourceType } : {}),
        publishedAt,
        applicableAt,
        ...(claims !== undefined ? { claims } : {}),
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (fetched !== null) await fetched.release().catch(() => {});
    }
  };
}

/** Alias matching the W07 "guarded full read" naming. */
export const guardedFullRead = createGuardedFullTextRead;
