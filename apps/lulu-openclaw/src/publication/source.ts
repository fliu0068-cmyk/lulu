// W07-backed pre-publication re-read for the OpenClaw plugin.
//
// Every factual candidate re-reads its originals through `SourceRuntime.recheck`
// with a fresh W04 `external_read` reservation. The production adapter below is
// the only network-touching part of W11: it uses the same SSRF-guarded HTTPS
// fetch and strict UTF-8/size limits as the preview `guardedRead`, but keeps the
// raw HTML so W07 can compare the complete normalized body (including a changed
// tail). Search is not part of a re-read and is refused.

import { createHash } from "node:crypto";
import type { ControlBook } from "../../core/controls/index.ts";
import type { LayerStore } from "../../core/store/index.ts";
import type { OpeningReadRef } from "../../core/openings/index.ts";
import type { Source } from "../config.ts";
import {
  SOURCE_PARSER_VERSION, SourcePolicy, SourceRuntime, budgetSourceMeter, controlBookGrant,
  isSelfConsistentRecord,
  type HostSourceMetadata, type SourceAdapter, type SourceRecord, type SourceRecheckResult,
} from "../sources/index.ts";
import type { PublicationRecheck, PublicationRecheckRequest } from "./types.ts";

const MAX_BYTES = 384 * 1024;

async function readText(response: Response, signal: AbortSignal): Promise<string | null> {
  if (!response.body || Number(response.headers.get("content-length")) > MAX_BYTES) return null;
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
      if (length > MAX_BYTES) return null;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await stream.cancel().catch(() => {});
    stream.releaseLock();
  }
}

async function guardedHtml(url: string, signal: AbortSignal): Promise<string | null> {
  signal.throwIfAborted();
  const { fetchWithSsrFGuard } = await import("openclaw/plugin-sdk/ssrf-runtime");
  const request = await fetchWithSsrFGuard({
    url, signal, requireHttps: true, maxRedirects: 0, timeoutMs: 8_000,
    pinDns: true, capture: false, beforeRequest: () => signal.throwIfAborted(),
    init: { credentials: "omit", headers: { Accept: "text/html", "Cache-Control": "no-cache" } },
  });
  try {
    const response = request.response;
    if (response.status !== 200 || request.finalUrl !== url
      || !/^text\/html(?:;|$)/iu.test(response.headers.get("content-type") ?? "")) return null;
    const html = await readText(response, signal);
    signal.throwIfAborted();
    return html || null;
  } finally {
    await request.release();
  }
}

export interface PublicationSourceOptions {
  readonly store: LayerStore;
  readonly controls: Pick<ControlBook, "evaluate">;
  readonly now: () => number;
  readonly sources: readonly Source[];
  readonly jobId?: string;
  /**
   * Optional host-verified metadata resolver for the re-read. Defaults to the
   * same origin-derived identity as the host source registry (configured
   * public sources only). It never admits a new publisher or expands access.
   */
  readonly metadata?: (canonicalUrl: string) => HostSourceMetadata | null;
}

/**
 * Build the W11 re-read hook from the configured public sources. Allowed
 * origins come from those sources; the exact known article URL is the only
 * allowed target, and the W03 research grant is checked for each read.
 */
export function publicationRecheck(options: PublicationSourceOptions): PublicationRecheck {
  const origins = [...new Set(options.sources.map((source) => source.origin))];
  const terms = [...new Set(options.sources.map((source) => source.query ?? source.topic).filter((term) => term.trim()))];
  const registry = new Map<string, HostSourceMetadata>();
  for (const source of options.sources) {
    let origin: string;
    try {
      origin = new URL(source.origin).origin;
    } catch {
      continue;
    }
    if (registry.has(origin)) continue;
    registry.set(origin, {
      sourceId: "pub-" + createHash("sha256").update(origin).digest("hex").slice(0, 16),
      publisher: new URL(origin).hostname,
      role: "publisher",
      originFamily: origin,
      sourceType: "page",
      identityVerified: true,
    });
  }
  const metadataFor = options.metadata ?? ((canonicalUrl: string): HostSourceMetadata | null => {
    try {
      return registry.get(new URL(canonicalUrl).origin) ?? null;
    } catch {
      return null;
    }
  });
  const adapter: SourceAdapter = {
    id: "lulu-openclaw-publication-read",
    async search() {
      return { ok: false, reason: "search_not_configured" };
    },
    async read(request, signal) {
      let html: string | null;
      try {
        html = await guardedHtml(request.canonicalUrl, signal);
      } catch {
        return { ok: false, reason: signal.aborted ? "aborted" : "read_failed" };
      }
      if (!html) return { ok: false, reason: "not_readable" };
      const metadata = metadataFor(request.canonicalUrl);
      return {
        ok: true,
        value: {
          canonicalUrl: request.canonicalUrl,
          ...(metadata?.sourceId ?? request.sourceId
            ? { sourceId: metadata?.sourceId ?? request.sourceId ?? undefined }
            : {}),
          ...(metadata?.publisher ? { publisher: metadata.publisher } : {}),
          ...(metadata?.role ? { role: metadata.role } : {}),
          ...(metadata?.roleScope ? { roleScope: [...metadata.roleScope] } : {}),
          ...(metadata && metadata.originFamily !== undefined ? { originFamily: metadata.originFamily } : {}),
          ...(metadata?.lineage ? { lineage: metadata.lineage } : {}),
          ...(metadata && metadata.originalUrl !== undefined ? { originalUrl: metadata.originalUrl } : {}),
          ...(metadata && metadata.publishedAt !== undefined ? { publishedAt: metadata.publishedAt } : {}),
          ...(metadata && metadata.applicableAt !== undefined ? { applicableAt: metadata.applicableAt } : {}),
          sourceType: metadata?.sourceType ?? request.sourceType,
          parserVersion: SOURCE_PARSER_VERSION,
          html,
        },
      };
    },
  };
  let sequence = 0;
  return async (request: PublicationRecheckRequest, signal: AbortSignal): Promise<SourceRecheckResult> => {
    sequence += 1;
    const jobId = (options.jobId ?? "publication") + "-" + sequence;
    const policy = new SourcePolicy({
      subject: "publication", grantRevision: "publication",
      allowedTerms: terms, allowedSourceTypes: ["page", "release", "paper", "subscription"],
      allowedOrigins: origins, allowedSourceIds: [], allowedTargets: [request.known.canonicalUrl],
      grantTarget: request.target, evaluateGrant: controlBookGrant(options.controls), now: options.now,
    });
    const runtime = new SourceRuntime({
      adapter, policy, meter: budgetSourceMeter(options.store, { jobId }),
      now: options.now, jobId,
    });
    return runtime.recheck({
      known: request.known, roundId: request.roundId, requiredQuotes: request.requiredQuotes,
    }, signal);
  };
}

/**
 * Resolve a W08 research document kept by the research package into the exact
 * W07 record W11 must re-read. Missing tables, stale versions or inconsistent
 * records return null (the draft is then discarded, never guessed).
 */
export function researchSourceResolver(store: LayerStore): (read: OpeningReadRef) => SourceRecord | null {
  return (read) => store.transaction((tx) => {
    const table = tx.db.prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'research_document'",
    ).get();
    if (!table) return null;
    const row = tx.db.prepare(
      `SELECT record_json FROM research_document
       WHERE (source_id = ? OR canonical_url = ?) AND version = ? AND state = 'current'
       ORDER BY updated_at DESC LIMIT 1`,
    ).get(read.sourceId, read.sourceId, read.version) as { readonly record_json?: unknown } | undefined;
    if (!row || typeof row.record_json !== "string") return null;
    try {
      const record = JSON.parse(row.record_json) as SourceRecord;
      if (!record || record.sourceId !== read.sourceId || record.version !== read.version) return null;
      return isSelfConsistentRecord(record) ? record : null;
    } catch {
      return null;
    }
  });
}
