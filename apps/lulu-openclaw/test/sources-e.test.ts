import assert from "node:assert/strict";
import test from "node:test";
import {
  SourcePolicy, SourceRuntime, createGuardedFullTextRead, createHostSourceAdapter, normalizeSourceArticle,
  noopSourceMeter, summarizeIndependence, verifiedLaterResults,
  type FullTextClaimExtractionInput, type FullTextFetch, type FullTextFetchRequest, type FullTextFetchResponse,
  type HostRead, type HostReadResult, type HostSourceMetadata, type HostWebSearch, type RawSourceClaim,
  type SourceAdapter, type SourceAdapterReadRequest, type SourceCheckPlan, type SourceMeter, type SourceMeterAction,
  type SourceMeterDecision, type SourceMeterHandle, type SourceMeterOutcome, type SourceRecord, type SourceSearchPayload,
  type AllowedSourceQuery,
} from "../src/sources/index.ts";
import { matchClaimVerdict } from "../core/index.ts";
import { startAt } from "../core/test/store-support.ts";

const NOW = startAt; // 2027-01-04 10:00 Asia/Shanghai, fixed
const HOUR = 3_600_000;
const ALPHA = "https://alpha.example.org";
const BETA = "https://beta.example.org";
const PRIVATE = "owner-private-sentinel-9421";
const TERM = "project-alpha release notes";
const CLAIM = "Project Alpha 2.1 is stable";
const URL_OLD = ALPHA + "/release/2-0";
const URL_NEW = ALPHA + "/release/2-1";
const URL_REPOST = ALPHA + "/repost/2-1";
const URL_EVIL = "https://evil.example.org/release/2-1";
const URL_B1 = BETA + "/advisory/a-1";
const URL_UNKNOWN = BETA + "/advisory/rumor";
const signal = new AbortController().signal;

const META: Readonly<Record<string, HostSourceMetadata>> = {
  [URL_OLD]: {
    sourceId: "source-alpha-archive", publisher: "alpha.example.org", role: "publisher",
    originFamily: "fam-alpha-archive", lineage: "original", sourceType: "page",
    publishedAt: NOW - HOUR, applicableAt: NOW - HOUR, identityVerified: true,
  },
  [URL_NEW]: {
    sourceId: "source-alpha-notes", publisher: "alpha.example.org", role: "publisher",
    originFamily: "fam-alpha-notes", lineage: "original", sourceType: "page",
    publishedAt: NOW - HOUR, applicableAt: NOW - HOUR, identityVerified: true,
  },
  [URL_REPOST]: {
    sourceId: "source-alpha-repost", publisher: "alpha.example.org", role: "repost",
    originFamily: "fam-alpha-notes", lineage: "repost", originalUrl: URL_NEW, sourceType: "page",
    publishedAt: NOW - HOUR, applicableAt: NOW - HOUR, identityVerified: true,
  },
  [URL_B1]: {
    sourceId: "source-beta-advisory", publisher: "beta.example.org", role: "official",
    roleScope: ["project-alpha-security"], originFamily: "fam-beta-advisory", lineage: "original",
    sourceType: "page", publishedAt: NOW - HOUR, applicableAt: NOW - HOUR, identityVerified: true,
  },
  // No verified publisher identity: an unknown/organic hit is never admitted.
  [URL_UNKNOWN]: {
    publisher: "unknown", role: "unknown", lineage: "unknown", originFamily: null,
    sourceType: "page", publishedAt: NOW - HOUR, applicableAt: NOW - HOUR, identityVerified: false,
  },
};

function metadata(url: string): HostSourceMetadata | null {
  return META[url] ?? null;
}

function html(paragraphs: readonly string[]): string {
  return '<!doctype html><html><head><title>Project Alpha fixture</title>'
    + '<meta property="article:published_time" content="' + new Date(NOW - HOUR).toISOString() + '">'
    + "</head><body><article>"
    + paragraphs.map((paragraph) => "<p>" + paragraph + "</p>").join("")
    + "</article><footer>Navigation only</footer></body></html>";
}

interface PageFixture {
  readonly html?: string;
  readonly status?: number;
  readonly contentType?: string;
  readonly finalUrl?: string;
  readonly title?: string;
  readonly excerpt?: string;
}

function guardFetch(pages: Map<string, PageFixture>, calls: FullTextFetchRequest[]): FullTextFetch {
  return async (request) => {
    calls.push(request);
    const page = pages.get(request.url);
    if (!page) {
      return {
        response: new Response("", { status: 404, headers: { "content-type": "text/html" } }),
        finalUrl: request.url, release: async () => {},
      };
    }
    return {
      response: new Response(page.html ?? "", {
        status: page.status ?? 200,
        headers: { "content-type": page.contentType ?? "text/html; charset=utf-8" },
      }),
      finalUrl: page.finalUrl ?? request.url,
      release: async () => {},
    };
  };
}

/** Deterministic scripted claim extractor; no model or socket. */
function scriptedExtractor(input: FullTextClaimExtractionInput): readonly RawSourceClaim[] {
  const claims: RawSourceClaim[] = [];
  if (input.text.includes("refutes: " + CLAIM)) {
    claims.push({ id: "refute-1", text: "refutes: " + CLAIM, quote: "refutes: " + CLAIM });
  } else if (input.text.includes(CLAIM)) {
    claims.push({ id: "claim-1", text: CLAIM, quote: CLAIM });
  }
  return claims;
}

function recordingMeter() {
  const begun: SourceMeterAction[] = [];
  const settled: { handle: SourceMeterHandle; outcome: SourceMeterOutcome }[] = [];
  const meter: SourceMeter = {
    begin(action) {
      begun.push(action);
      return {
        allowed: true,
        handle: { kind: action.kind, jobId: action.jobId, stepId: action.stepId, meter: "external_read" },
      };
    },
    settle(handle, outcome) {
      settled.push({ handle, outcome });
    },
  };
  return { meter, begun, settled };
}

interface SearchCall {
  readonly args: { readonly query: string; readonly count: number };
  readonly signal: AbortSignal;
}

function searchStub(responses: { results: { url: string; title?: string }[]; truncated?: boolean; cursor?: string }[]) {
  const calls: SearchCall[] = [];
  const search = (async (params: { args: { query: string; count: number }; signal: AbortSignal }) => {
    calls.push({ args: params.args, signal: params.signal });
    const next = responses.shift() ?? { results: [] };
    return { result: next };
  }) as unknown as HostWebSearch;
  return { search, calls };
}

function hostAdapter(read: HostRead, search: HostWebSearch, options: {
  origins?: readonly string[]; sourceIds?: readonly string[]; terms?: readonly string[]; allowedTypes?: readonly ("page")[];
} = {}) {
  return createHostSourceAdapter({
    search, read, identify: (input) => metadata(input.canonicalUrl), parserVersion: "e-parser-v1", now: () => NOW,
    allowedOrigins: options.origins ?? [ALPHA],
    allowedSourceTypes: options.allowedTypes ?? ["page"],
    allowedSourceIds: options.sourceIds ?? ["source-alpha-archive", "source-alpha-notes", "source-alpha-repost"],
    allowedTerms: options.terms ?? [TERM],
    privateOwnerText: [PRIVATE],
    searchCount: 5,
  });
}

function policy(options: Partial<ConstructorParameters<typeof SourcePolicy>[0]> = {}) {
  return new SourcePolicy({
    subject: "Q", grantRevision: "grant:e1",
    allowedTerms: [TERM], allowedSourceTypes: ["page"], allowedOrigins: [ALPHA],
    allowedSourceIds: ["source-alpha-archive", "source-alpha-notes", "source-alpha-repost"],
    allowedTargets: [], readWindow: null, applicableWindow: null,
    privateOwnerText: [PRIVATE], now: () => NOW,
    ...options,
  });
}

test("E step2 W07: the injected host search stub receives the exact public query/count and hits; complete guarded full text is extracted into located quotes; per-document versions and re-read flags are independent of the site", async () => {
  const pages = new Map<string, PageFixture>([
    [URL_OLD, { html: html([CLAIM, "The archived 2.0 note names the 2.1 schedule."]) }],
    [URL_NEW, { html: html([CLAIM, "The 2.1 release note adds the stable deployment window."]) }],
    [URL_REPOST, { html: html(["Repost of the 2.1 release note.", CLAIM, "The repost keeps the same origin family."]) }],
  ]);
  const fetchCalls: FullTextFetchRequest[] = [];
  const fetchPort = guardFetch(pages, fetchCalls);
  const read = createGuardedFullTextRead({
    fetch: fetchPort, metadata, parserVersion: "e-parser-v1", now: () => NOW, extractClaims: scriptedExtractor,
  });
  const { search, calls } = searchStub([{
    results: [
      { url: URL_OLD, title: "Project Alpha 2.0 notes" },
      { url: URL_NEW, title: "Project Alpha 2.1 notes" },
      { url: URL_EVIL, title: "Out-of-scope copy" },
      { url: URL_REPOST, title: "Repost of 2.1 notes" },
      { url: URL_OLD, title: "Duplicate hit" },
    ],
  }]);
  const adapter = hostAdapter(read, search);
  const meter = recordingMeter();
  const runtime = new SourceRuntime({ adapter, policy: policy(), meter: meter.meter, now: () => NOW, jobId: "e-src-1" });
  const plan: SourceCheckPlan = {
    questionId: "Q", roundId: "r-1", subject: "Q", grantRevision: "grant:e1", claimIds: ["c1"],
    query: { terms: [TERM], sourceTypes: ["page"], origins: [ALPHA], applicableWindow: null }, maxReads: 1,
  };

  const first = await runtime.check(plan, signal);
  // Exact host search stub parameters: public query + site restriction + count.
  assert.equal(calls.length, 1);
  assert.deepEqual({ ...calls[0]!.args }, { query: TERM + " site:alpha.example.org", count: 5 });
  assert.deepEqual(Object.keys(calls[0]!.args).sort(), ["count", "query"]);
  assert.equal(calls[0]!.signal.aborted, false);
  assert.equal(JSON.stringify(calls[0]!.args).includes("请查一下"), false);
  assert.equal(JSON.stringify(calls[0]!.args).includes(PRIVATE), false);
  // Out-of-origin and duplicate hits are dropped; verified ALPHA hits remain.
  assert.deepEqual(first.candidates.map((entry) => entry.candidate.canonicalUrl), [URL_OLD, URL_NEW, URL_REPOST]);
  assert.ok(first.candidates.every((entry) => entry.verified));
  assert.equal(first.candidates.some((entry) => entry.candidate.canonicalUrl === URL_EVIL), false);
  assert.equal(first.items[0]!.state, "found");
  assert.equal(first.items[0]!.usable, true);
  assert.deepEqual(first.items.slice(1).map((item) => item.state), ["incomplete", "incomplete"]);
  assert.ok(first.cursor, "the unread documents stay behind a resumable cursor");
  // Guarded full-text fetch parameters for the exact first document.
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0]!.url, URL_OLD);
  assert.equal(fetchCalls[0]!.requireHttps, true);
  assert.equal(fetchCalls[0]!.maxRedirects, 0);
  assert.equal(fetchCalls[0]!.pinDns, true);
  assert.equal(fetchCalls[0]!.init.credentials, "omit");
  assert.match(fetchCalls[0]!.init.headers.Accept, /text\/html/);
  const recordOld = first.items[0]!.record as SourceRecord;
  assert.equal(recordOld.canonicalUrl, URL_OLD);
  assert.equal(recordOld.sourceId, "source-alpha-archive");
  assert.equal(recordOld.parserVersion, "e-parser-v1");
  assert.ok(recordOld.version.startsWith("e-parser-v1:"));
  assert.equal(recordOld.role, "publisher");
  assert.equal(recordOld.lineage, "original");
  assert.equal(recordOld.publishedAt, NOW - HOUR);
  assert.equal(recordOld.applicableAt, NOW - HOUR);
  assert.equal(recordOld.fetchedAt, NOW);
  assert.ok(recordOld.normalizedText.includes("archived 2.0 note"));
  assert.equal(recordOld.normalizedText.includes("Navigation only"), false, "boilerplate is not part of the body");
  assert.equal(recordOld.quotes.length, 1);
  assert.equal(recordOld.quotes[0]!.text, CLAIM);
  assert.equal(recordOld.normalizedText.slice(recordOld.quotes[0]!.start, recordOld.quotes[0]!.end), CLAIM);
  assert.deepEqual(recordOld.claims.map((claim) => claim.id), ["claim-1"]);
  // Search and first read are metered separately; the meter saw exactly both.
  assert.deepEqual(meter.begun.map((entry) => entry.kind), ["search", "read"]);
  assert.equal(meter.settled.length, 2);
  assert.equal(first.budgetRefs.length, 2);
  assert.equal(first.budgetRefs.some((ref) => ref.includes(":search:")), true);
  assert.equal(first.budgetRefs.some((ref) => ref.includes(":read:")), true);

  // Resume the same round: the search is not repeated, the second document on
  // the same site is read as its own identity and version.
  const second = await runtime.check({ ...plan, cursor: first.cursor }, signal);
  assert.equal(calls.length, 1, "completed search is not repeated when resuming the cursor");
  assert.equal(fetchCalls[1]!.url, URL_NEW);
  const recordNew = second.items[0]!.record as SourceRecord;
  assert.equal(second.items[0]!.state, "found");
  assert.equal(recordNew.sourceId, "source-alpha-notes");
  assert.notEqual(recordNew.version, recordOld.version);
  assert.ok(second.cursor);
  const third = await runtime.check({ ...plan, cursor: second.cursor }, signal);
  assert.equal(calls.length, 1);
  assert.equal(fetchCalls[2]!.url, URL_REPOST);
  const recordRepost = third.items[0]!.record as SourceRecord;
  assert.equal(recordRepost.role, "repost");
  assert.equal(recordRepost.lineage, "repost");
  assert.equal(recordRepost.originFamily, "fam-alpha-notes");
  assert.equal(recordRepost.originalUrl, URL_NEW);
  assert.equal(recordRepost.canonicalUrl, URL_REPOST);
  assert.equal(meter.begun.filter((entry) => entry.kind === "read").length, 3);

  // Pre-publication re-read is document-scoped: each known document is fetched
  // by its own canonical URL; unchanged is verified, and only the changed
  // document invalidates its draft.
  const recheckOld = await runtime.recheck({ known: recordOld, requiredQuotes: [CLAIM] }, signal);
  assert.equal(recheckOld.decision, "verified");
  assert.equal(recheckOld.usable, true);
  assert.equal(recheckOld.verifiedVersion, recordOld.version);
  assert.equal(fetchCalls[3]!.url, URL_OLD);
  pages.set(URL_NEW, { html: html([CLAIM, "The 2.1 release note changed its final paragraph: a new deployment window."]) });
  const recheckNew = await runtime.recheck({ known: recordNew, requiredQuotes: [CLAIM] }, signal);
  assert.equal(recheckNew.decision, "changed");
  assert.equal(recheckNew.reason, "substantive_change");
  assert.equal(recheckNew.usable, false);
  assert.equal(recheckNew.invalidatesDraft, true);
  assert.equal(recheckNew.previousVersion, recordNew.version);
  assert.equal(fetchCalls[4]!.url, URL_NEW);
  // The old page on the same site is still verified; no site-wide invalidation.
  const recheckOldAgain = await runtime.recheck({ known: recordOld }, signal);
  assert.equal(recheckOldAgain.decision, "verified");
  assert.equal(recheckOldAgain.usable, true);
  assert.equal(fetchCalls[5]!.url, URL_OLD);
  // A parser version change makes even an identical body incomparable/invalid.
  const v2Read = createGuardedFullTextRead({
    fetch: guardFetch(pages, []), metadata, parserVersion: "e-parser-v2", now: () => NOW, extractClaims: scriptedExtractor,
  });
  const v2Runtime = new SourceRuntime({
    adapter: hostAdapter(v2Read, search), policy: policy(), meter: noopSourceMeter, now: () => NOW, jobId: "e-src-v2",
  });
  const parserChanged = await v2Runtime.recheck({ known: recordOld }, signal);
  assert.equal(parserChanged.decision, "invalid");
  assert.equal(parserChanged.reason, "parser_incomparable");
  assert.equal(parserChanged.invalidatesDraft, true);
  assert.equal(parserChanged.usable, false);
  // Removing the key sentence yields quote_removed and still invalidates the
  // old draft; the read is never accepted as a quiet "no match".
  pages.set(URL_NEW, { html: html(["Project Alpha 2.1 is delayed.", "The release note no longer states the earlier claim."]) });
  const quoteRemoved = await runtime.recheck({
    known: recordNew, requiredQuotes: [CLAIM],
  }, signal);
  assert.equal(quoteRemoved.decision, "changed");
  assert.equal(quoteRemoved.reason, "quote_removed");
  assert.equal(quoteRemoved.invalidatesDraft, true);
  assert.equal(quoteRemoved.usable, false);
});

test("E step2 W07: excerpt-only, unknown publisher, out-of-window articles and extraction failures never become found; the full-body positive case still succeeds", async () => {
  // (a) Excerpt-only host read: no record, incomplete with a gap.
  const excerptRead: HostRead = async (url) => ({ url, title: "Summary", excerpt: "Only a summary, not the body." });
  const { search: emptySearch } = searchStub([]);
  const excerptRuntime = new SourceRuntime({
    adapter: hostAdapter(excerptRead, emptySearch, {
      sourceIds: ["source-alpha-archive"], terms: [TERM],
    }),
    policy: policy({ allowedTargets: [URL_OLD] }), meter: noopSourceMeter, now: () => NOW, jobId: "e-summary",
  });
  const summary = await excerptRuntime.check({
    questionId: "Q", roundId: "r-summary", subject: "Q", grantRevision: "grant:e1",
    targets: [{ canonicalUrl: URL_OLD, sourceType: "page", sourceId: "source-alpha-archive" }],
  }, signal);
  assert.equal(summary.items[0]!.state, "incomplete");
  assert.equal(summary.items[0]!.record, null);
  assert.equal(summary.items[0]!.usable, false);
  assert.equal(summary.complete, false);
  assert.equal(summary.gap.some((gap) => gap.scope === "article" && gap.state === "incomplete"), true);
  // Same reader shape with a complete body is accepted: the check is not a
  // blanket rejection of all reads.
  const fullRead: HostRead = async (url) => ({
    url, title: "Project Alpha fixture", html: html([CLAIM, "A complete body is available for verification."]),
    claims: [{ id: "claim-1", text: CLAIM, quote: CLAIM }],
  });
  const fullRuntime = new SourceRuntime({
    adapter: hostAdapter(fullRead, emptySearch, { sourceIds: ["source-alpha-archive"], terms: [TERM] }),
    policy: policy({ allowedTargets: [URL_OLD] }), meter: noopSourceMeter, now: () => NOW, jobId: "e-full",
  });
  const full = await fullRuntime.check({
    questionId: "Q", roundId: "r-full", subject: "Q", grantRevision: "grant:e1",
    targets: [{ canonicalUrl: URL_OLD, sourceType: "page", sourceId: "source-alpha-archive" }],
  }, signal);
  assert.equal(full.items[0]!.state, "found");
  assert.equal(full.items[0]!.usable, true);
  assert.equal((full.items[0]!.record as SourceRecord).quotes[0]!.text, CLAIM);

  // (b) Unknown publisher hit: stays an unverified candidate, never read; with
  // only such hits the search is incomplete, not a successful no_match.
  const pages = new Map<string, PageFixture>([[URL_B1, { html: html([CLAIM, "The advisory page body."]) }]]);
  const fetchCalls: FullTextFetchRequest[] = [];
  const readBeta = createGuardedFullTextRead({
    fetch: guardFetch(pages, fetchCalls), metadata, parserVersion: "e-parser-v1", now: () => NOW,
    extractClaims: scriptedExtractor,
  });
  assert.equal(META[URL_UNKNOWN]!.sourceId, undefined);
  const onlyUnknown = searchStub([{ results: [{ url: URL_UNKNOWN, title: "Rumour" }] }]);
  const unknownRuntime = new SourceRuntime({
    adapter: hostAdapter(readBeta, onlyUnknown.search, {
      origins: [BETA], sourceIds: ["source-beta-advisory"], terms: [TERM],
    }),
    policy: policy({
      allowedOrigins: [BETA], allowedSourceIds: ["source-beta-advisory"], allowedTerms: [TERM],
    }),
    meter: noopSourceMeter, now: () => NOW, jobId: "e-unknown",
  });
  const unknown = await unknownRuntime.check({
    questionId: "Q", roundId: "r-unknown", subject: "Q", grantRevision: "grant:e1",
    query: { terms: [TERM], sourceTypes: ["page"], origins: [BETA], applicableWindow: null },
  }, signal);
  assert.equal(unknown.search?.state, "incomplete");
  assert.equal(unknown.search?.reason, "source_unverified");
  assert.equal(unknown.candidates.length, 1);
  assert.equal(unknown.candidates[0]!.verified, false);
  assert.equal(unknown.candidates[0]!.read, false);
  assert.equal(unknown.candidates[0]!.reason, "source_unverified");
  assert.equal(unknown.items.some((item) => item.state === "found"), false);
  assert.equal(unknown.complete, false);
  assert.equal(unknown.gap.some((gap) => gap.scope === "candidate" && gap.target === URL_UNKNOWN
    && gap.reason === "source_unverified"), true);
  assert.equal(fetchCalls.length, 0, "an unverified publisher is never fetched");
  // A verified BETA hit alongside an unverified one is read; the unverified hit
  // still leaves a gap and is not admitted.
  const mixedSearch = searchStub([{ results: [{ url: URL_B1 }, { url: URL_UNKNOWN }] }]);
  const mixedRuntime = new SourceRuntime({
    adapter: hostAdapter(readBeta, mixedSearch.search, {
      origins: [BETA], sourceIds: ["source-beta-advisory"], terms: [TERM],
    }),
    policy: policy({
      allowedOrigins: [BETA], allowedSourceIds: ["source-beta-advisory"], allowedTerms: [TERM],
    }),
    meter: noopSourceMeter, now: () => NOW, jobId: "e-mixed",
  });
  const mixed = await mixedRuntime.check({
    questionId: "Q", roundId: "r-mixed", subject: "Q", grantRevision: "grant:e1",
    query: { terms: [TERM], sourceTypes: ["page"], origins: [BETA], applicableWindow: null },
  }, signal);
  assert.equal(mixed.items[0]!.state, "found");
  assert.equal(mixed.items[0]!.record!.sourceId, "source-beta-advisory");
  assert.equal(mixed.items[0]!.record!.role, "official");
  assert.deepEqual(mixed.items[0]!.record!.roleScope, ["project-alpha-security"]);
  assert.equal(mixed.complete, false);
  assert.equal(fetchCalls.map((request) => request.url).join(","), URL_B1);
  assert.equal(mixed.candidates.find((entry) => entry.candidate.canonicalUrl === URL_UNKNOWN)!.verified, false);

  // (c) Applicable time window: an old article is out of scope (not read),
  // while an in-window article is admitted.
  const windowPolicy = policy({
    allowedOrigins: [BETA], allowedSourceIds: ["source-beta-advisory"], allowedTerms: [TERM],
    applicableWindow: { from: NOW - 2 * HOUR, to: NOW + HOUR },
  });
  const oldPages = new Map<string, PageFixture>([[
    URL_B1, { html: html([CLAIM, "An old article body, still within the site."]) },
  ]]);
  const oldMeta: Readonly<Record<string, HostSourceMetadata>> = {
    [URL_B1]: { ...META[URL_B1]!, publishedAt: NOW - 10 * HOUR, applicableAt: NOW - 10 * HOUR },
  };
  const oldRead = createGuardedFullTextRead({
    fetch: guardFetch(oldPages, []), metadata: (url) => oldMeta[url] ?? null,
    parserVersion: "e-parser-v1", now: () => NOW, extractClaims: scriptedExtractor,
  });
  const oldSearch = searchStub([{ results: [{ url: URL_B1 }] }]);
  const oldRuntime = new SourceRuntime({
    adapter: createHostSourceAdapter({
      search: oldSearch.search, read: oldRead, identify: (input) => oldMeta[input.canonicalUrl] ?? null,
      parserVersion: "e-parser-v1", now: () => NOW, allowedOrigins: [BETA], allowedSourceTypes: ["page"],
      allowedTerms: [TERM], privateOwnerText: [PRIVATE],
    }),
    policy: windowPolicy, meter: noopSourceMeter, now: () => NOW, jobId: "e-window",
  });
  const old = await oldRuntime.check({
    questionId: "Q", roundId: "r-window", subject: "Q", grantRevision: "grant:e1",
    query: { terms: [TERM], sourceTypes: ["page"], origins: [BETA], applicableWindow: null },
  }, signal);
  assert.equal(old.search?.state, "no_match");
  assert.equal(old.search?.reason, "no_qualifying_result");
  assert.equal(old.candidates[0]!.verified, false);
  assert.equal(old.candidates[0]!.reason, "out_of_time_scope");
  assert.equal(old.items.some((item) => item.state === "found"), false);
  // The out-of-window hit is a refused candidate, not a qualifying in-scope
  // item: the group reports no_match with no record (never `found` and never
  // "no change" content); the candidate and refusal remain observable.
  assert.equal(old.complete, true);
  assert.equal(old.items[0]!.record, null);

  // (d) Extraction failures: a thrown scripted extractor and an extracted
  // quote that does not exist in the exact body both yield source_error, no
  // record and no usable quote.
  const fullBodyPages = new Map<string, PageFixture>([[
    URL_OLD, { html: html([CLAIM, "A complete body for extraction failure checks."]) },
  ]]);
  const throwingRead = createGuardedFullTextRead({
    fetch: guardFetch(fullBodyPages, []), metadata, parserVersion: "e-parser-v1", now: () => NOW,
    extractClaims: () => { throw new Error("scripted extractor failure"); },
  });
  const throwingRuntime = new SourceRuntime({
    adapter: hostAdapter(throwingRead, emptySearch, { sourceIds: ["source-alpha-archive"], terms: [TERM] }),
    policy: policy({ allowedTargets: [URL_OLD] }), meter: noopSourceMeter, now: () => NOW, jobId: "e-extract-throw",
  });
  const thrown = await throwingRuntime.check({
    questionId: "Q", roundId: "r-throw", subject: "Q", grantRevision: "grant:e1",
    targets: [{ canonicalUrl: URL_OLD, sourceType: "page", sourceId: "source-alpha-archive" }],
  }, signal);
  assert.equal(thrown.items[0]!.state, "source_error");
  assert.equal(thrown.items[0]!.reason, "extraction_failed");
  assert.equal(thrown.items[0]!.record, null);
  assert.equal(thrown.items[0]!.usable, false);
  const absentQuoteRead = createGuardedFullTextRead({
    fetch: guardFetch(fullBodyPages, []), metadata, parserVersion: "e-parser-v1", now: () => NOW,
    extractClaims: () => [{ id: "bad-quote", text: CLAIM, quote: "This sentence is not in the page." }],
  });
  const absentRuntime = new SourceRuntime({
    adapter: hostAdapter(absentQuoteRead, emptySearch, { sourceIds: ["source-alpha-archive"], terms: [TERM] }),
    policy: policy({ allowedTargets: [URL_OLD] }), meter: noopSourceMeter, now: () => NOW, jobId: "e-extract-quote",
  });
  const absent = await absentRuntime.check({
    questionId: "Q", roundId: "r-quote", subject: "Q", grantRevision: "grant:e1",
    targets: [{ canonicalUrl: URL_OLD, sourceType: "page", sourceId: "source-alpha-archive" }],
  }, signal);
  assert.equal(absent.items[0]!.state, "source_error");
  assert.equal(absent.items[0]!.reason, "quote_unlocatable");
  assert.equal(absent.items[0]!.record, null);
  assert.equal(absent.items[0]!.usable, false);
});

test("E step2 W07: budget refusal/incomplete cursor, truncated search recovery and in-flight revocation keep distinct states; a revoked read is settled once and never accepted", async () => {
  const pages = new Map<string, PageFixture>([
    [URL_OLD, { html: html([CLAIM, "The archived page on the same site."]) }],
    [URL_NEW, { html: html([CLAIM, "The newer page on the same site."]) }],
  ]);
  const read = createGuardedFullTextRead({
    fetch: guardFetch(pages, []), metadata, parserVersion: "e-parser-v1", now: () => NOW, extractClaims: scriptedExtractor,
  });
  const plan: SourceCheckPlan = {
    questionId: "Q", roundId: "r-budget", subject: "Q", grantRevision: "grant:e1",
    query: { terms: [TERM], sourceTypes: ["page"], origins: [ALPHA], applicableWindow: null }, maxReads: 1,
  };

  // (a) The meter allows the search but refuses the article read before any
  // full-text fetch; the group is incomplete with a cursor, then recovers.
  const begun: SourceMeterAction[] = [];
  const settled: { handle: SourceMeterHandle; outcome: SourceMeterOutcome }[] = [];
  const denyRead: SourceMeter = {
    begin(action): SourceMeterDecision {
      begun.push(action);
      if (action.kind !== "search") return { allowed: false, reason: "external_read_exhausted" };
      return {
        allowed: true,
        handle: { kind: action.kind, jobId: action.jobId, stepId: action.stepId, meter: "external_read" },
      };
    },
    settle(handle: SourceMeterHandle, outcome: SourceMeterOutcome): void { settled.push({ handle, outcome }); },
  };
  const limitedFetch: FullTextFetchRequest[] = [];
  const limitedRead = createGuardedFullTextRead({
    fetch: guardFetch(pages, limitedFetch), metadata, parserVersion: "e-parser-v1", now: () => NOW,
    extractClaims: scriptedExtractor,
  });
  const limitedSearch = searchStub([{ results: [{ url: URL_OLD }, { url: URL_NEW }] }]);
  const limitedRuntime = new SourceRuntime({
    adapter: hostAdapter(limitedRead, limitedSearch.search), policy: policy(),
    meter: denyRead, now: () => NOW, jobId: "e-budget",
  });
  const denied = await limitedRuntime.check(plan, signal);
  assert.deepEqual(begun.map((action) => action.kind), ["search", "read"]);
  assert.equal(limitedFetch.length, 0, "a denied meter prevents article I/O");
  assert.equal(settled.length, 1, "the completed search is settled once; the denied read has no handle");
  assert.equal(denied.items.length, 2, "the refused article and the remaining queued article are both incomplete");
  assert.equal(denied.items[0]!.state, "incomplete");
  assert.equal(denied.items[0]!.reason, "budget:external_read_exhausted");
  assert.equal(denied.items[0]!.record, null);
  assert.equal(denied.complete, false);
  assert.ok(denied.cursor);
  assert.equal(denied.gap.some((gap) => gap.scope === "article" && gap.state === "incomplete"), true);
  // Recovery with budget restored resumes the same round/cursor without a new
  // search and reads the first document.
  const recoveredFetch: FullTextFetchRequest[] = [];
  const recoveredRead = createGuardedFullTextRead({
    fetch: guardFetch(pages, recoveredFetch), metadata, parserVersion: "e-parser-v1", now: () => NOW,
    extractClaims: scriptedExtractor,
  });
  const recoveredSearch = searchStub([]);
  const recoveredRuntime = new SourceRuntime({
    adapter: hostAdapter(recoveredRead, recoveredSearch.search), policy: policy(),
    meter: noopSourceMeter, now: () => NOW, jobId: "e-budget-recovered",
  });
  const recovered = await recoveredRuntime.check({ ...plan, cursor: denied.cursor }, signal);
  assert.equal(recoveredSearch.calls.length, 0, "the completed search is not re-run on recovery");
  assert.equal(recoveredFetch[0]!.url, URL_OLD);
  assert.equal(recovered.items[0]!.state, "found");
  assert.equal(recovered.items[0]!.usable, true);

  // (b) Truncated search: no article reads on the truncated page; the cursor is
  // preserved and the next call (same exact public query) gets the next page
  // and only then reads. An incomplete search is never reported as no_match.
  const truncatedFetch: FullTextFetchRequest[] = [];
  const truncatedRead = createGuardedFullTextRead({
    fetch: guardFetch(pages, truncatedFetch), metadata, parserVersion: "e-parser-v1", now: () => NOW,
    extractClaims: scriptedExtractor,
  });
  const truncatedSearch = searchStub([
    { results: [{ url: URL_OLD }], truncated: true, cursor: "page-2" },
    { results: [{ url: URL_NEW }] },
  ]);
  const truncatedRuntime = new SourceRuntime({
    adapter: hostAdapter(truncatedRead, truncatedSearch.search), policy: policy(),
    meter: noopSourceMeter, now: () => NOW, jobId: "e-truncated",
  });
  const firstPage = await truncatedRuntime.check({ ...plan, roundId: "r-trunc" }, signal);
  assert.equal(truncatedSearch.calls.length, 1);
  assert.equal(firstPage.search?.state, "incomplete");
  assert.equal(firstPage.search?.reason, "truncated");
  assert.equal(firstPage.search?.truncated, true);
  assert.equal(firstPage.search?.cursor, "page-2");
  assert.equal(firstPage.items.length, 0, "no article is read while the search result is truncated");
  assert.equal(truncatedFetch.length, 0);
  assert.equal(firstPage.complete, false);
  assert.ok(firstPage.cursor);
  const secondPage = await truncatedRuntime.check({ ...plan, roundId: "r-trunc", cursor: firstPage.cursor }, signal);
  assert.equal(truncatedSearch.calls.length, 2);
  assert.deepEqual({ ...truncatedSearch.calls[1]!.args }, { query: TERM + " site:alpha.example.org", count: 5 });
  assert.equal(truncatedFetch[0]!.url, URL_NEW);
  assert.equal(secondPage.items[0]!.state, "found");
  assert.equal(secondPage.cursor, null);
  assert.equal(secondPage.complete, true);

  // (c) In-flight revocation: the grant is valid through the pre-read gate but
  // is denied when checked again after the full-text read; the returned body
  // is discarded, the item is `revoked`, and the read is settled once as stale
  // (still consuming the unit).
  let grants = 0;
  const revocationMeter = recordingMeter();
  const revokedFetch: FullTextFetchRequest[] = [];
  const revokedRead = createGuardedFullTextRead({
    fetch: guardFetch(pages, revokedFetch), metadata, parserVersion: "e-parser-v1", now: () => NOW,
    extractClaims: scriptedExtractor,
  });
  const revokedSearch = searchStub([{ results: [{ url: URL_OLD }] }]);
  const revokedRuntime = new SourceRuntime({
    adapter: hostAdapter(revokedRead, revokedSearch.search),
    policy: policy({
      evaluateGrant: () => {
        grants += 1;
        return grants <= 3
          ? { allowed: true, reason: null }
          : { allowed: false, reason: "grant_revoked" };
      },
    }),
    meter: revocationMeter.meter, now: () => NOW, jobId: "e-revoked",
  });
  const revoked = await revokedRuntime.check({ ...plan, roundId: "r-revoked" }, signal);
  assert.equal(revokedFetch.length, 1, "the in-flight read happened once");
  assert.equal(revoked.items[0]!.state, "revoked");
  assert.equal(revoked.items[0]!.reason, "grant_revoked");
  assert.equal(revoked.items[0]!.record, null);
  assert.equal(revoked.items[0]!.usable, false);
  assert.equal(revoked.items[0]!.invalidatesDraft, true);
  assert.equal(revoked.nextReason, "revoked");
  const readSettle = revocationMeter.settled.filter((entry) => entry.handle.kind === "read");
  assert.equal(readSettle.length, 1);
  assert.equal(readSettle[0]!.outcome.outcome, "stale");
  // An already expired grant makes zero adapter I/O and zero fetch I/O.
  const expiredSearch = searchStub([{ results: [{ url: URL_OLD }] }]);
  const expiredFetchCalls: FullTextFetchRequest[] = [];
  const expiredRuntime = new SourceRuntime({
    adapter: hostAdapter(createGuardedFullTextRead({
      fetch: guardFetch(pages, expiredFetchCalls), metadata, parserVersion: "e-parser-v1", now: () => NOW,
      extractClaims: scriptedExtractor,
    }), expiredSearch.search),
    policy: policy({ evaluateGrant: () => ({ allowed: false, reason: "grant_expired" }) }),
    meter: noopSourceMeter, now: () => NOW, jobId: "e-expired",
  });
  const expired = await expiredRuntime.check({ ...plan, roundId: "r-expired" }, signal);
  assert.equal(expiredSearch.calls.length, 0);
  assert.equal(expiredFetchCalls.length, 0);
  assert.equal(expired.search?.state, "revoked");
  assert.equal(expired.search?.reason, "grant_expired");
  assert.equal(expired.items[0]!.state, "revoked");
  assert.equal(expired.refusals.some((refusal) => refusal.beforeAdapterIo === true
    && refusal.reason === "grant_expired"), true);
});

test("E step2 W07 source rules: roles, publication/applicable/fetched times, quote spans, versions, reprint family and conflict metadata are preserved (counterexample notes only; no unknown-publisher admission)", () => {
  const build = (url: string, options: {
    sourceId: string; role?: "publisher" | "official" | "repost" | "unknown"; roleScope?: readonly string[];
    family: string | null; lineage?: "original" | "repost" | "unknown"; originalUrl?: string | null;
    claimText?: string; quote?: string; extraParagraph?: string; laterResults?: SourceRecord["laterResults"];
  }): SourceRecord => normalizeSourceArticle({
    canonicalUrl: url, sourceId: options.sourceId, publisher: options.sourceId,
    role: options.role ?? "publisher", roleScope: options.roleScope ?? [],
    lineage: options.lineage, originFamily: options.family, originalUrl: options.originalUrl ?? null,
    sourceType: "page", publishedAt: NOW - 2 * HOUR, applicableAt: NOW - HOUR,
    paragraphs: [options.claimText ?? CLAIM, options.extraParagraph ?? "Public body paragraph two."],
    claims: [{ id: "c1", text: options.claimText ?? CLAIM, quote: options.quote ?? options.claimText ?? CLAIM }],
    ...(options.laterResults ? { laterResults: options.laterResults } : {}),
  }, { fetchedAt: NOW, parserVersion: "e-parser-v1" });

  const official = build(ALPHA + "/release/2-1", {
    sourceId: "source-official", role: "official", roleScope: ["project-alpha-release"],
    family: "fam-release", lineage: "original",
  });
  assert.equal(official.role, "official");
  assert.deepEqual(official.roleScope, ["project-alpha-release"]);
  assert.equal(official.publishedAt, NOW - 2 * HOUR);
  assert.equal(official.applicableAt, NOW - HOUR);
  assert.equal(official.fetchedAt, NOW);
  assert.equal(official.originalUrl, null);
  assert.equal(official.completeness, "complete");
  assert.equal(official.integrity, "verified");
  assert.ok(official.version.startsWith("e-parser-v1:"));
  assert.equal(official.quotes[0]!.kind, "claim");
  assert.equal(official.quotes[0]!.claimId, "c1");
  assert.equal(official.normalizedText.slice(official.quotes[0]!.start, official.quotes[0]!.end),
    official.quotes[0]!.text);
  const reprint = build(ALPHA + "/repost/2-1", {
    sourceId: "source-reprint", role: "repost", family: "fam-release", lineage: "repost",
    originalUrl: official.canonicalUrl, extraParagraph: "Reprint preface: this copy names its canonical source.",
  });
  assert.equal(reprint.role, "repost");
  assert.equal(reprint.lineage, "repost");
  assert.equal(reprint.originFamily, official.originFamily);
  assert.equal(reprint.originalUrl, official.canonicalUrl);
  assert.notEqual(reprint.version, official.version, "a separate document has its own body version");
  const unknown = build(ALPHA + "/organic/1", {
    sourceId: "source-organic", family: null, lineage: "unknown",
  });
  assert.equal(unknown.originFamily, null);
  assert.equal(unknown.lineage, "unknown");
  const outOfScopeOfficial = build(ALPHA + "/finance/1", {
    sourceId: "source-finance", role: "official", roleScope: ["finance"], family: "fam-finance",
  });
  const refuting = build(ALPHA + "/correction/1", {
    sourceId: "source-correction", family: "fam-correction", claimText: "refutes: " + CLAIM,
  });
  // Conflict is not erased at the source layer: the authoritative matcher sees
  // an explicit refutation and keeps the quote locatable.
  assert.equal(refuting.claims[0]!.text, "refutes: " + CLAIM);
  assert.equal(refuting.normalizedText.slice(refuting.quotes[0]!.start, refuting.quotes[0]!.end),
    "refutes: " + CLAIM);
  assert.equal(matchClaimVerdict(CLAIM, refuting.claims[0]!.text), "refutes");

  const summary = summarizeIndependence([official, reprint, unknown, outOfScopeOfficial], {
    domain: "project-alpha-release",
  });
  assert.deepEqual([...summary.families], ["fam-release", "fam-finance"]);
  assert.equal(summary.independentSupports, 2, "the reprint and its original are one family; unknown adds none");
  assert.equal(summary.unknownOriginCount, 1);
  const byId = new Map(summary.entries.map((entry) => [entry.sourceId, entry]));
  assert.equal(byId.get("source-official")!.roleApplicable, true);
  assert.equal(byId.get("source-reprint")!.roleApplicable, true);
  assert.equal(byId.get("source-organic")!.independent, false);
  assert.equal(byId.get("source-finance")!.roleApplicable, false, "official role does not apply outside its scope");

  // Later edits: only explicitly verified, evidence-like results qualify for
  // reputation; a verified preference or unverified retraction never counts.
  const edited = build(ALPHA + "/release/2-1", {
    sourceId: "source-official", role: "official", roleScope: ["project-alpha-release"],
    family: "fam-release", lineage: "original", extraParagraph: "The final paragraph was revised with a new deployment window.",
    laterResults: [
      { id: "l1", kind: "confirmation", observedAt: NOW, verified: true, claimIds: ["c1"] },
      { id: "l2", kind: "preference", observedAt: NOW, verified: true },
      { id: "l3", kind: "retraction", observedAt: NOW, verified: false },
    ],
  });
  assert.notEqual(edited.version, official.version, "a tail revision changes the body version");
  assert.equal(edited.publishedAt, official.publishedAt, "editing does not rewrite the publication time");
  const later = verifiedLaterResults([edited]);
  assert.deepEqual(later.map((result) => result.resultId), ["l1"]);
  assert.equal(later[0]!.kind, "confirmation");
});
