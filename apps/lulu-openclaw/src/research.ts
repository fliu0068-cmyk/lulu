import { createHash } from "node:crypto";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { Original } from "../core/types.ts";
import type { Source } from "./config.ts";
import { record } from "./model.ts";
import { createGuardedFullTextRead } from "./sources/index.ts";
import type {
  GuardedFullTextReadOptions, HostRead, SourceCheckPlan, SourceGroupResult, SourceRecheckResult,
  SourceRecord, SourceRuntime,
} from "./sources/index.ts";

type Search = OpenClawPluginApi["runtime"]["webSearch"]["search"];
type Read = (url: string, signal: AbortSignal) => Promise<Original | null>;

export function candidateUrl(origin: string, raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > 1024 || !raw.startsWith(origin + "/")
    || !/^https:\/\/[a-z0-9.-]+\/[a-zA-Z0-9/_~.-]+$/u.test(raw)) return;
  const url = URL.parse(raw);
  if (url?.origin === origin && raw === url.href && !url.username && !url.password) return raw;
}

// Search is a pointer only. No conversation text, model-generated query,
// recognition excerpt or arbitrary off-origin URL crosses this boundary.
export function research(sources: readonly Source[], search: Search, read: Read = guardedRead) {
  return async (interest: { topic: string }, signal: AbortSignal) => {
    const source = sources.find((s) => s.topic === interest.topic);
    if (!source) return null;
    const query = source.query ?? source.topic;
    signal.throwIfAborted();
    const { result } = await search({
      args: { query: query + " site:" + new URL(source.origin).hostname, count: 5 },
      signal, assertCurrent: () => signal.throwIfAborted(),
    });
    signal.throwIfAborted();
    if (!Array.isArray(result.results)) return null;
    for (const row of result.results.slice(0, 5)) {
      const url = candidateUrl(source.origin, record(row) ? row.url : undefined);
      if (!url) continue;
      const original = await read(url, signal);
      signal.throwIfAborted();
      if (!original || original.url !== url) continue;
      const text = (original.title + " " + original.excerpt).normalize("NFKC").toLowerCase();
      if (text.includes(query.normalize("NFKC").toLowerCase())) return original;
    }
    return null;
  };
}

const maxBytes = 384 * 1024;
async function readText(response: Response, signal: AbortSignal) {
  if (!response.body || Number(response.headers.get("content-length")) > maxBytes) return;
  const stream = response.body.getReader();
  try {
    let length = 0;
    let text = "";
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await stream.read();
      if (done) return text + decoder.decode();
      length += value.byteLength;
      if (length > maxBytes) return;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await stream.cancel().catch(() => {});
    stream.releaseLock();
  }
}

// Only simple standalone articles with a literal title, date and paragraph
// qualify. Opaque widgets, login pages and script-generated text do not.
export function article(url: string, html: string, now: number): Original | null {
  const plain = (v: string) => v.replace(/\s+/gu, " ").trim();
  const document = html.replace(/<!--[\s\S]*?-->|<(script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");
  const canonical = Array.from(document.matchAll(/<link\b[^>]*\brel=["']canonical["'][^>]*>/giu));
  if (canonical.length !== 1 || /\bhref=["']([^"']+)["']/iu.exec(canonical[0][0])?.[1] !== url) return null;
  const title = plain(/<title\b[^>]*>([^<]+)<\/title\s*>/iu.exec(document)?.[1] ?? "");
  const date = /<time\b[^>]*\bdatetime=["']([^"']+)["']/iu.exec(document)?.[1];
  const body = /<article\b[^>]*>([\s\S]*?)<\/article\s*>/iu.exec(document)?.[1];
  if (!title || !date || !body || !/^\d{4}-\d\d-\d\d(?:T.*)?$/u.test(date)
    || !Number.isFinite(Date.parse(date)) || Date.parse(date) > now) return null;
  const excerpt = Array.from(body.matchAll(/<p\b[^>]*>([^<]{40,1800})<\/p\s*>/giu))
    .map((m) => plain(m[1])).find((s) => s.length >= 40);
  if (!excerpt) return null;
  const version = createHash("sha256").update(JSON.stringify([url, title, date, excerpt])).digest("hex");
  return { url, title, version, excerpt, fetchedAt: now };
}

export async function guardedRead(url: string, signal: AbortSignal): Promise<Original | null> {
  const { fetchWithSsrFGuard } = await import("openclaw/plugin-sdk/ssrf-runtime");
  signal.throwIfAborted();
  const request = await fetchWithSsrFGuard({
    url, signal, requireHttps: true, maxRedirects: 0, timeoutMs: 8_000,
    pinDns: true, capture: false, beforeRequest: () => signal.throwIfAborted(),
    init: { credentials: "omit", headers: { Accept: "text/html", "Cache-Control": "no-cache" } },
  });
  try {
    const r = request.response;
    if (r.status !== 200 || request.finalUrl !== url
      || !/^text\/html(?:;|$)/iu.test(r.headers.get("content-type") ?? "")) return null;
    const html = await readText(r, signal);
    signal.throwIfAborted();
    return html ? article(url, html, Date.now()) : null;
  } finally {
    await request.release();
  }
}

/**
 * W07 full-body read port for `createHostSourceAdapter({ read })`.
 *
 * `guardedRead` above stays excerpt-only. This helper binds the locked host
 * SSRF guard (`fetchWithSsrFGuard`) as the injected fetch port of the bounded
 * full-text reader; it never falls back to an unguarded direct fetch. The
 * adapter/runtime still enforce canonical URL, allow lists, source type,
 * terms/private text, time windows, live W03 grants and W04 `external_read`
 * metering. A missing/truncated/summary-only body is `incomplete`, never
 * `found`/`unchanged`.
 */
export function guardedFullRead(options: Omit<GuardedFullTextReadOptions, "fetch"> = {}): HostRead {
  return createGuardedFullTextRead({
    ...options,
    fetch: async (params) => {
      const { fetchWithSsrFGuard } = await import("openclaw/plugin-sdk/ssrf-runtime");
      return fetchWithSsrFGuard(params);
    },
  });
}

/** Alias for the full-body guarded read port. */
export function fullTextRead(options: Omit<GuardedFullTextReadOptions, "fetch"> = {}): HostRead {
  return guardedFullRead(options);
}

// ---- Layer-10 W07 opt-in source path --------------------------------------
//
// The preview `research` function above is untouched: it still returns the
// first verified `Original` or `null`. W08/W11 explicitly opt in to the
// per-article C08 adapter path below. Failures, truncation, expired grants and
// budget exhaustion are never collapsed into `null`/no-change here.

/** Run a W07 source plan for an interest; `null` means the interest has no plan. */
export function researchWithSources(
  runtime: SourceRuntime,
  plan: (interest: { topic: string }) => SourceCheckPlan | null,
): (interest: { topic: string }, signal: AbortSignal) => Promise<SourceGroupResult | null> {
  return async (interest, signal) => {
    const request = plan(interest);
    if (!request) return null;
    return runtime.check(request, signal);
  };
}

/**
 * W11 hook: authoritative pre-publication re-read of the exact known record.
 * It always calls the adapter and consumes a fresh `external_read` unit.
 */
export function prePublicationRecheck(
  runtime: SourceRuntime,
): (
  known: SourceRecord,
  signal: AbortSignal,
  options?: { roundId?: string; requiredQuotes?: readonly string[] },
) => Promise<SourceRecheckResult> {
  return (known, signal, options = {}) => runtime.recheck({
    known,
    ...(options.roundId !== undefined ? { roundId: options.roundId } : {}),
    ...(options.requiredQuotes !== undefined ? { requiredQuotes: options.requiredQuotes } : {}),
  }, signal);
}
