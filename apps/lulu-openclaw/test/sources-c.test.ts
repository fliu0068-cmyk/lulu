import assert from "node:assert/strict";
import test from "node:test";
import { ControlBook } from "../core/index.ts";
import { usage } from "../core/budget/index.ts";
import { newStore, startAt } from "../core/test/store-support.ts";
import { fullTextRead } from "../src/research.ts";
import {
  SourcePolicy, SourceRuntime, budgetSourceMeter, controlBookGrant, createGuardedFullTextRead,
  createHostSourceAdapter, fingerprintText, normalizeSourceArticle,
  type FullTextFetch, type FullTextFetchResponse, type GuardedFullTextReadOptions, type HostRead,
  type HostSourceMetadata, type HostWebSearch, type RawSourceClaim, type SourceCheckPlan,
  type SourceMeter, type SourceMeterHandle, type SourceMeterOutcome, type SourcePolicyOptions,
  type SourceRecord,
} from "../src/sources/index.ts";

const signal = new AbortController().signal;
const NOW = startAt;
const HOUR = 3_600_000;
const ALPHA = "https://alpha.example.org";
const BETA = "https://beta.example.org";
const URL_A = ALPHA + "/articles/a";
const URL_B = BETA + "/articles/b";
const URL_C = ALPHA + "/articles/c";
const PRIVATE = "owner-private-sentinel-7319";

const A_V1 = [
  "Alpha report says the Titan observatory confirmed a new signal in the lab.",
  "The middle section explains the calibration run and the public data release.",
  "The final paragraph notes the tail result: the sensor was recalibrated on Monday. Additional tail detail: the public log lists three sites.",
] as const;

const A_V2 = [
  A_V1[0],
  A_V1[1],
  "The final paragraph was revised: the sensor now reports a different calibration window. Additional tail detail: the public log lists four sites.",
] as const;

const A_CLAIMS: readonly RawSourceClaim[] = [
  { id: "claim-a-1", text: "The Titan signal was confirmed.", quote: "the Titan observatory confirmed a new signal" },
  { id: "claim-a-2", text: "The sensor was recalibrated on Monday.", quote: "the sensor was recalibrated on Monday" },
];

const REGISTRY: Readonly<Record<string, HostSourceMetadata>> = {
  [URL_A]: {
    sourceId: "source-alpha", publisher: "Alpha News", role: "publisher", lineage: "original",
    originFamily: "fam-alpha", sourceType: "page", publishedAt: NOW - HOUR, applicableAt: NOW - HOUR,
    identityVerified: true,
  },
  [URL_B]: {
    sourceId: "source-beta", publisher: "Beta News", role: "publisher", lineage: "original",
    originFamily: "fam-beta", sourceType: "page", publishedAt: NOW - HOUR, applicableAt: NOW - HOUR,
    identityVerified: true,
  },
  [URL_C]: {
    sourceId: "source-alpha", publisher: "Alpha News", role: "publisher", lineage: "original",
    originFamily: "fam-alpha", sourceType: "page", publishedAt: NOW - HOUR, applicableAt: NOW - HOUR,
    identityVerified: true,
  },
};

function metadataFor(url: string): HostSourceMetadata | null {
  return REGISTRY[url] ?? null;
}

function html(paragraphs: readonly string[]): string {
  const published = new Date(NOW - HOUR).toISOString();
  return '<!doctype html><html><head><title>Titan fixture</title>'
    + `<meta property="article:published_time" content="${published}">`
    + "</head><body><article>"
    + paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join("")
    + "</article></body></html>";
}

interface ServeOptions {
  readonly status?: number;
  readonly contentType?: string;
  readonly finalUrl?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

function serve(url: string, body: string, options: ServeOptions = {}): FullTextFetchResponse {
  const headers = new Headers({ "content-type": options.contentType ?? "text/html; charset=utf-8" });
  for (const [name, value] of Object.entries(options.headers ?? {})) headers.set(name, value);
  return {
    response: new Response(body, { status: options.status ?? 200, headers }),
    finalUrl: options.finalUrl ?? url,
    release: async () => {},
  };
}

function fetchPort(
  handler: (url: string) => FullTextFetchResponse | Promise<FullTextFetchResponse>,
): { fetch: FullTextFetch; calls: string[] } {
  const calls: string[] = [];
  const fetch: FullTextFetch = async (params) => {
    calls.push(params.url);
    return handler(params.url);
  };
  return { fetch, calls };
}

function fullReader(
  handler: (url: string) => FullTextFetchResponse | Promise<FullTextFetchResponse>,
  overrides: Partial<Omit<GuardedFullTextReadOptions, "fetch">> = {},
): { port: { fetch: FullTextFetch; calls: string[] }; full: HostRead } {
  const port = fetchPort(handler);
  const full = createGuardedFullTextRead({
    fetch: port.fetch,
    parserVersion: "host-parser-v1",
    metadata: metadataFor,
    now: () => NOW,
    ...overrides,
  });
  return { port, full };
}

function withClaims(
  read: HostRead,
  claimsFor: (url: string) => readonly RawSourceClaim[],
): HostRead {
  return async (url, readSignal) => {
    const result = await read(url, readSignal);
    if (!result) return null;
    const claims = claimsFor(url);
    return claims.length > 0 ? { ...result, claims } : result;
  };
}

function basePolicy(overrides: Partial<SourcePolicyOptions> = {}): SourcePolicy {
  return new SourcePolicy({
    subject: "Q",
    grantRevision: "g1",
    allowedTerms: ["Titan"],
    allowedSourceTypes: ["page"],
    allowedOrigins: [ALPHA, BETA],
    allowedSourceIds: ["source-alpha", "source-beta"],
    allowedTargets: [],
    privateOwnerText: [],
    now: () => NOW,
    ...overrides,
  });
}

let roundSeq = 0;
function makePlan(overrides: Partial<SourceCheckPlan> = {}): SourceCheckPlan {
  roundSeq += 1;
  return {
    questionId: "Q",
    roundId: `c-round-${roundSeq}`,
    subject: "Q",
    grantRevision: "g1",
    query: { terms: ["Titan"], sourceTypes: ["page"] },
    ...overrides,
  };
}

const emptySearch = (async () => ({ result: { results: [] } })) as unknown as HostWebSearch;
const searchWithCandidate = (async () => ({
  result: { results: [{ url: URL_A, title: "Alpha Titan report" }] },
})) as unknown as HostWebSearch;

function recordFrom(
  url: string,
  paragraphs: readonly string[],
  claims: readonly RawSourceClaim[],
  parserVersion = "host-parser-v1",
): SourceRecord {
  const metadata = REGISTRY[url]!;
  return normalizeSourceArticle({
    canonicalUrl: url,
    sourceId: metadata.sourceId,
    publisher: metadata.publisher,
    role: metadata.role,
    lineage: metadata.lineage,
    originFamily: metadata.originFamily,
    sourceType: metadata.sourceType,
    publishedAt: metadata.publishedAt,
    applicableAt: metadata.applicableAt,
    parserVersion,
    html: html(paragraphs),
    claims,
  }, {
    fetchedAt: NOW - 1_000,
    parserVersion,
    sourceType: "page",
  });
}

function snapshot(store: ReturnType<typeof newStore>["store"]) {
  let result: ReturnType<typeof usage> | undefined;
  store.transaction((tx) => { result = usage(tx); });
  assert.notEqual(result, undefined);
  return result!;
}

test("X08 full text: complete read carries canonical locator, version, quote spans, integrity flags and per-action external_read metering", async (t) => {
  const env = newStore(t);
  let current = html(A_V1);
  let claimsForRead: readonly RawSourceClaim[] = A_CLAIMS;
  const { port, full } = fullReader(() => serve(URL_A, current));
  const read = withClaims(full, () => claimsForRead);
  const adapter = createHostSourceAdapter({
    search: searchWithCandidate,
    read,
    identify: (input) => metadataFor(input.canonicalUrl),
    allowedOrigins: [ALPHA],
    allowedSourceTypes: ["page"],
    allowedSourceIds: ["source-alpha"],
    allowedTerms: ["Titan"],
    privateOwnerText: [PRIVATE],
  });
  const runtime = new SourceRuntime({
    adapter,
    policy: basePolicy({ allowedOrigins: [ALPHA], allowedSourceIds: ["source-alpha"] }),
    meter: budgetSourceMeter(env.store, { jobId: "c-w07-full" }),
    now: () => NOW,
    jobId: "c-w07-full",
  });
  const group = await runtime.check(makePlan({
    query: { terms: ["Titan"], sourceTypes: ["page"], origins: [ALPHA] },
  }), signal);
  assert.deepEqual(group.items.map((item) => item.state), ["found"]);
  const record = group.items[0]!.record!;
  assert.equal(record.canonicalUrl, URL_A);
  assert.equal(record.origin, ALPHA);
  assert.equal(record.sourceId, "source-alpha");
  assert.equal(record.publisher, "Alpha News");
  assert.equal(record.role, "publisher");
  assert.equal(record.originFamily, "fam-alpha");
  assert.equal(record.sourceType, "page");
  assert.equal(record.parserVersion, "host-parser-v1");
  assert.equal(record.completeness, "complete");
  assert.equal(record.integrity, "verified");
  assert.equal(record.fetchedAt, NOW);
  assert.equal(record.publishedAt, NOW - HOUR);
  assert.equal(record.applicableAt, NOW - HOUR);
  assert.equal(record.version, `${record.parserVersion}:${record.contentFingerprint}`);
  assert.equal(record.contentFingerprint, fingerprintText(record.normalizedText));
  assert.ok(record.normalizedText.includes(A_V1[2]!), "the full tail participates in the content version");
  assert.notEqual(record.contentFingerprint, fingerprintText(record.excerpt),
    "the version is not a title/first-paragraph fingerprint");
  for (const span of record.quotes) {
    assert.equal(record.normalizedText.slice(span.start, span.end), span.text);
  }
  assert.ok(record.quotes.some((span) => span.claimId === "claim-a-2"
    && span.text === "the sensor was recalibrated on Monday"));
  assert.equal(snapshot(env.store).byMeter.external_read.used, 2, "one search + one first read");
  assert.equal(group.budgetRefs.length, 2);
  assert.deepEqual(port.calls, [URL_A]);
  assert.equal(JSON.stringify(group).includes(PRIVATE), false);

  // A complete unchanged re-read is the only verified/unchanged result.
  let used = snapshot(env.store).byMeter.external_read.used;
  const unchanged = await runtime.recheck({
    roundId: "c-recheck-same", known: record,
    requiredQuotes: [A_CLAIMS[0]!.quote, A_CLAIMS[1]!.quote],
  }, signal);
  assert.equal(unchanged.state, "unchanged");
  assert.equal(unchanged.decision, "verified");
  assert.equal(unchanged.usable, true);
  assert.equal(unchanged.invalidatesDraft, false);
  assert.equal(unchanged.record?.version, record.version);
  assert.equal(unchanged.budgetRefs.length, 1);
  assert.equal(snapshot(env.store).byMeter.external_read.used, used + 1, "recheck is its own external_read");

  // Same first paragraph, different tail: the old draft is invalidated.
  used = snapshot(env.store).byMeter.external_read.used;
  current = html(A_V2);
  claimsForRead = [A_CLAIMS[0]!]; // the removed tail sentence is no longer a valid claim quote
  const changed = await runtime.recheck({
    roundId: "c-recheck-changed", known: record,
    requiredQuotes: [A_CLAIMS[0]!.quote, A_CLAIMS[1]!.quote],
  }, signal);
  assert.equal(changed.state, "found");
  assert.equal(changed.decision, "changed");
  assert.equal(changed.usable, false);
  assert.equal(changed.invalidatesDraft, true);
  assert.equal(changed.reason, "quote_removed");
  assert.equal(changed.record?.normalizedText.split("\n")[0], A_V1[0]);
  assert.ok(changed.record?.normalizedText.includes(A_V2[2]!));
  assert.notEqual(changed.record?.contentFingerprint, record.contentFingerprint);
  assert.equal(changed.record?.completeness, "complete");
  assert.equal(snapshot(env.store).byMeter.external_read.used, used + 1);

  // A tail-only substantive edit is detected even when no cited quote was
  // removed and the first paragraph is byte-for-byte identical.
  const knownNoTailClaim = recordFrom(URL_A, A_V1, [A_CLAIMS[0]!]);
  const tailEdit = await runtime.recheck({
    roundId: "c-recheck-tail", known: knownNoTailClaim, requiredQuotes: [A_CLAIMS[0]!.quote],
  }, signal);
  assert.equal(tailEdit.state, "found");
  assert.equal(tailEdit.decision, "changed");
  assert.equal(tailEdit.reason, "substantive_change");
  assert.equal(tailEdit.usable, false);
  assert.equal(tailEdit.invalidatesDraft, true);
  assert.equal(tailEdit.record?.normalizedText.split("\n")[0], A_V1[0]);
});

test("X08 summary-only, nonexistent, unsupported and oversized full text stay incomplete with gaps", async (t) => {
  const policy = basePolicy({ allowedOrigins: [ALPHA], allowedSourceIds: ["source-alpha"], allowedTargets: [URL_A] });
  const plan = () => makePlan({ query: undefined, targets: [{ canonicalUrl: URL_A, sourceType: "page" }] });

  // The W13 guardedRead shape (title + excerpt only) is never a full body.
  const excerptOnly: HostRead = async (url) => ({
    url, title: "Alpha Titan report", excerpt: A_V1[0], sourceId: "source-alpha",
  });
  const summary = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: emptySearch, read: excerptOnly }), policy, now: () => NOW,
  }).check(plan(), signal);
  assert.equal(summary.items[0]!.state, "incomplete");
  assert.equal(summary.items[0]!.reason, "truncated");
  assert.equal(summary.items[0]!.record, null);
  assert.equal(summary.items[0]!.usable, false);
  assert.ok(summary.gap.some((entry) => entry.scope === "article" && entry.state === "incomplete"
    && entry.reason === "truncated"));
  assert.equal(summary.complete, false);

  const knownA = recordFrom(URL_A, A_V1, A_CLAIMS);
  const summaryRecheck = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: emptySearch, read: excerptOnly }), policy, now: () => NOW,
  }).recheck({
    known: knownA, requiredQuotes: [A_CLAIMS[0]!.quote, A_CLAIMS[1]!.quote],
  }, signal);
  assert.equal(summaryRecheck.state, "incomplete");
  assert.equal(summaryRecheck.decision, "incomplete");
  assert.equal(summaryRecheck.usable, false);
  assert.equal(summaryRecheck.invalidatesDraft, false);
  assert.equal(summaryRecheck.record, null);
  assert.equal(summaryRecheck.gap, "truncated");

  // 404 / unsupported media type / oversized body are incomplete, never found.
  const notFound = fullReader((url) => serve(url, "", { status: 404 }));
  const missing = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: emptySearch, read: notFound.full }), policy, now: () => NOW,
  }).check(plan(), signal);
  assert.equal(missing.items[0]!.state, "incomplete");
  assert.equal(missing.items[0]!.reason, "not_found");
  assert.equal(missing.items[0]!.record, null);
  assert.ok(missing.gap.some((entry) => entry.target === URL_A && entry.state === "incomplete"
    && entry.reason === "not_found"));

  const unsupported = fullReader((url) => serve(url, '{"ok":true}', { contentType: "application/json" }));
  const unsupportedGroup = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: emptySearch, read: unsupported.full }), policy, now: () => NOW,
  }).check(plan(), signal);
  assert.equal(unsupportedGroup.items[0]!.state, "incomplete");
  assert.equal(unsupportedGroup.items[0]!.reason, "unsupported_content_type");
  assert.equal(unsupportedGroup.items[0]!.record, null);
  assert.ok(unsupportedGroup.gap.some((entry) => entry.state === "incomplete"
    && entry.reason === "unsupported_content_type"));

  const oversized = fullReader((url) => serve(url, html(A_V1)), { maxBytes: 64 });
  const oversizedGroup = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: emptySearch, read: oversized.full }), policy, now: () => NOW,
  }).check(plan(), signal);
  assert.equal(oversizedGroup.items[0]!.state, "incomplete");
  assert.equal(oversizedGroup.items[0]!.reason, "body_too_large");
  assert.equal(oversizedGroup.items[0]!.record, null);
  assert.ok(oversizedGroup.gap.some((entry) => entry.state === "incomplete"
    && entry.reason === "body_too_large"));

  // The host adapter enforces its own defensive body limit even when the
  // injected reader bypasses the full-text helper.
  const rawOversized: HostRead = async (url) => ({
    url, html: html(A_V1), sourceId: "source-alpha",
  });
  const adapterLimited = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: emptySearch, read: rawOversized, maxBodyBytes: 64 }),
    policy, now: () => NOW,
  }).check(plan(), signal);
  assert.equal(adapterLimited.items[0]!.state, "incomplete");
  assert.equal(adapterLimited.items[0]!.reason, "body_too_large");
  assert.equal(adapterLimited.items[0]!.record, null);

  // An explicitly truncated host body remains incomplete with its cursor.
  const truncated: HostRead = async (url) => ({
    url, html: html(A_V1), truncated: true, cursor: "chunk-2", sourceId: "source-alpha",
  });
  const truncatedGroup = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: emptySearch, read: truncated }), policy, now: () => NOW,
  }).check(plan(), signal);
  assert.equal(truncatedGroup.items[0]!.state, "incomplete");
  assert.equal(truncatedGroup.items[0]!.reason, "truncated");
  assert.equal(truncatedGroup.items[0]!.record, null);
  assert.notEqual(truncatedGroup.items[0]!.cursor, null);
  assert.equal(truncatedGroup.complete, false);
});

test("X08 no_match only after a complete scoped check; source_error is distinct", async () => {
  const policy = basePolicy({ allowedOrigins: [ALPHA], allowedSourceIds: ["source-alpha"] });
  const empty = await new SourceRuntime({
    adapter: createHostSourceAdapter({
      search: emptySearch, read: async () => { throw new Error("read must not be called"); },
    }),
    policy, now: () => NOW,
  }).check(makePlan({ query: { terms: ["Titan"], sourceTypes: ["page"], origins: [ALPHA] } }), signal);
  assert.equal(empty.search?.state, "no_match");
  assert.equal(empty.items[0]!.state, "no_match");
  assert.equal(empty.items[0]!.record, null);
  assert.equal(empty.complete, true);

  const failedRead: HostRead = async () => { throw new Error("synthetic network failure"); };
  const failed = await new SourceRuntime({
    adapter: createHostSourceAdapter({
      search: searchWithCandidate, read: failedRead, identify: (input) => metadataFor(input.canonicalUrl),
    }),
    policy, now: () => NOW,
  }).check(makePlan({ query: { terms: ["Titan"], sourceTypes: ["page"], origins: [ALPHA] } }), signal);
  assert.equal(failed.items[0]!.state, "source_error");
  assert.equal(failed.items[0]!.reason, "read_failed");
  assert.equal(failed.items[0]!.record, null);
  assert.notEqual(failed.items[0]!.state, "no_match");
  assert.notEqual(failed.items[0]!.state, "revoked");
});

test("X08 restricted redirects and out-of-scope reads are refused before any full-text fetch", async () => {
  const port = fetchPort((url) => serve(url, html(A_V1)));
  const full = createGuardedFullTextRead({
    fetch: port.fetch, parserVersion: "host-parser-v1", metadata: metadataFor, now: () => NOW,
  });
  const adapter = createHostSourceAdapter({
    search: emptySearch, read: full,
    allowedOrigins: [ALPHA], allowedSourceTypes: ["page"], allowedSourceIds: ["source-alpha"],
    allowedTerms: ["Titan"], privateOwnerText: [PRIVATE],
  });
  const baseRequest = {
    canonicalUrl: URL_B, sourceType: "page" as const, sourceId: "source-beta",
    purpose: "read" as const, roundId: "restricted-round",
  };
  assert.deepEqual(await adapter.read(baseRequest, signal),
    { ok: false, reason: "out_of_scope_source", retryable: false });
  assert.equal(port.calls.length, 0);

  const privatePath = await adapter.read({
    ...baseRequest, canonicalUrl: ALPHA + "/private/x", sourceId: "source-alpha",
  }, signal);
  assert.equal(privatePath.ok, false);
  if (!privatePath.ok) assert.equal(privatePath.reason, "private_path");
  assert.equal(port.calls.length, 0);

  const policy = basePolicy({ allowedOrigins: [ALPHA], allowedSourceIds: ["source-alpha"] });
  const outOfScope = await new SourceRuntime({ adapter, policy, now: () => NOW }).check(makePlan({
    query: undefined, targets: [{ canonicalUrl: URL_B, sourceType: "page", sourceId: "source-beta" }],
  }), signal);
  assert.equal(outOfScope.items[0]!.state, "source_error");
  assert.equal(outOfScope.items[0]!.reason, "out_of_scope_source");
  assert.equal(outOfScope.items[0]!.record, null);
  assert.ok(outOfScope.refusals.some((refusal) => refusal.target === URL_B
    && refusal.reason === "out_of_scope_source" && refusal.beforeAdapterIo));
  assert.equal(port.calls.length, 0);

  const free = await new SourceRuntime({
    adapter, policy, now: () => NOW,
  }).check(makePlan({
    query: undefined, targets: [{ canonicalUrl: URL_A, sourceType: "page" }],
  }), signal);
  assert.equal(free.items[0]!.state, "source_error");
  assert.equal(free.items[0]!.reason, "free_generated_address");
  assert.equal(free.items[0]!.record, null);
  assert.equal(port.calls.length, 0);

  // A differing final URL is never accepted; only the requested URL is fetched.
  const redirectPort = fetchPort((url) => serve(url, html(A_V1), { finalUrl: URL_B }));
  const redirectFull = createGuardedFullTextRead({
    fetch: redirectPort.fetch, parserVersion: "host-parser-v1", metadata: metadataFor, now: () => NOW,
  });
  const redirected = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: emptySearch, read: redirectFull }),
    policy: basePolicy({ allowedOrigins: [ALPHA], allowedSourceIds: ["source-alpha"], allowedTargets: [URL_A] }),
    now: () => NOW,
  }).check(makePlan({
    query: undefined, targets: [{ canonicalUrl: URL_A, sourceType: "page" }],
  }), signal);
  assert.equal(redirected.items[0]!.state, "source_error");
  assert.equal(redirected.items[0]!.reason, "redirect_refused");
  assert.equal(redirected.items[0]!.record, null);
  assert.deepEqual(redirectPort.calls, [URL_A], "the redirect target is never fetched");

  const statusRedirectPort = fetchPort((url) => serve(url, "", {
    status: 302, headers: { location: URL_B },
  }));
  const statusRedirectFull = createGuardedFullTextRead({
    fetch: statusRedirectPort.fetch, parserVersion: "host-parser-v1", metadata: metadataFor, now: () => NOW,
  });
  const statusRedirected = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: emptySearch, read: statusRedirectFull }),
    policy: basePolicy({ allowedOrigins: [ALPHA], allowedSourceIds: ["source-alpha"], allowedTargets: [URL_A] }),
    now: () => NOW,
  }).check(makePlan({
    query: undefined, targets: [{ canonicalUrl: URL_A, sourceType: "page" }],
  }), signal);
  assert.equal(statusRedirected.items[0]!.state, "source_error");
  assert.equal(statusRedirected.items[0]!.reason, "redirect_refused");
  assert.equal(statusRedirected.items[0]!.record, null);
  assert.deepEqual(statusRedirectPort.calls, [URL_A]);
});

test("X08 read-mid revocation settles external_read once and discards returned full text", async (t) => {
  const env = newStore(t);
  const book = new ControlBook(env.store, { now: env.now });
  const plan = () => makePlan({
    query: undefined, targets: [{ canonicalUrl: URL_A, sourceType: "page" }],
  });

  // No live W03 grant: revoked before any fetch or budget unit.
  const deniedPort = fetchPort((url) => serve(url, html(A_V1)));
  const deniedFull = createGuardedFullTextRead({
    fetch: deniedPort.fetch, parserVersion: "host-parser-v1", metadata: metadataFor, now: env.now,
  });
  const denied = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: emptySearch, read: deniedFull }),
    policy: basePolicy({
      allowedOrigins: [ALPHA], allowedSourceIds: ["source-alpha"], allowedTargets: [URL_A],
      evaluateGrant: controlBookGrant(book), now: env.now,
    }),
    meter: budgetSourceMeter(env.store, { jobId: "c-denied" }),
    now: env.now,
    jobId: "c-denied",
  }).check(plan(), signal);
  assert.equal(denied.items[0]!.state, "revoked");
  assert.equal(denied.items[0]!.reason, "grant_missing");
  assert.equal(denied.items[0]!.record, null);
  assert.equal(denied.items[0]!.invalidatesDraft, true);
  assert.equal(deniedPort.calls.length, 0);
  assert.equal(snapshot(env.store).byMeter.external_read.used, 0);

  const granted = book.grant({
    target: "Q", purpose: "research",
    evidence: { eventId: "seed:c-w07:Q:research", quote: "授权 Q research" },
    expiresAt: env.clock.at + 1_000,
  });
  assert.equal(granted.result, "applied");

  const port = fetchPort((url) => {
    env.clock.at += 2_000; // the grant expires while the full-text read is in flight
    return serve(url, html(A_V1));
  });
  const full = createGuardedFullTextRead({
    fetch: port.fetch, parserVersion: "host-parser-v1", metadata: metadataFor, now: env.now,
  });
  const budgets = budgetSourceMeter(env.store, { jobId: "c-revoked" });
  const begins: SourceMeterHandle[] = [];
  const settles: { handle: SourceMeterHandle; outcome: SourceMeterOutcome }[] = [];
  const meter: SourceMeter = {
    begin(action) {
      const decision = budgets.begin(action);
      if (decision.allowed) begins.push(decision.handle);
      return decision;
    },
    settle(handle, outcome) {
      settles.push({ handle, outcome });
      budgets.settle(handle, outcome);
    },
  };
  const group = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: emptySearch, read: full }),
    policy: basePolicy({
      allowedOrigins: [ALPHA], allowedSourceIds: ["source-alpha"], allowedTargets: [URL_A],
      evaluateGrant: controlBookGrant(book), now: env.now,
    }),
    meter,
    now: env.now,
    jobId: "c-revoked",
  }).check(plan(), signal);
  assert.equal(group.items[0]!.state, "revoked");
  assert.equal(group.items[0]!.reason, "grant_expired");
  assert.equal(group.items[0]!.record, null, "no host-returned content is accepted after revocation");
  assert.equal(group.items[0]!.usable, false);
  assert.equal(group.items[0]!.invalidatesDraft, true);
  assert.ok(group.gap.some((entry) => entry.scope === "article" && entry.state === "revoked"));
  assert.equal(begins.length, 1);
  assert.equal(settles.length, 1, "the single started external_read is settled exactly once");
  assert.equal(settles[0]!.outcome.outcome, "stale");
  assert.equal(settles[0]!.outcome.reason, "grant_expired");
  assert.equal(snapshot(env.store).byMeter.external_read.used, 1);
  assert.deepEqual(port.calls, [URL_A]);
  const serialized = JSON.stringify(group);
  assert.equal(serialized.includes("the Titan observatory confirmed"), false);
  assert.equal(serialized.includes("the sensor was recalibrated"), false);
  assert.equal(serialized.includes(PRIVATE), false);
});

test("X08 parser version changes and unlocatable quotes are source_error/invalid", async () => {
  const policy = basePolicy({ allowedOrigins: [ALPHA], allowedSourceIds: ["source-alpha"], allowedTargets: [URL_A] });
  const plan = () => makePlan({
    query: undefined, targets: [{ canonicalUrl: URL_A, sourceType: "page" }],
  });
  const { full } = fullReader((url) => serve(url, html(A_V1)));
  const unique = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: emptySearch, read: withClaims(full, () => A_CLAIMS) }),
    policy, now: () => NOW,
  }).check(plan(), signal);
  assert.equal(unique.items[0]!.state, "found");
  assert.equal(unique.items[0]!.record!.quotes.length, 2);
  assert.equal(unique.items[0]!.record!.quotes[1]!.text, "the sensor was recalibrated on Monday");

  const missingQuote = withClaims(full, () => [
    { id: "bad", text: "Missing", quote: "this sentence does not exist in the article" },
  ]);
  const missing = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: emptySearch, read: missingQuote }), policy, now: () => NOW,
  }).check(plan(), signal);
  assert.equal(missing.items[0]!.state, "source_error");
  assert.equal(missing.items[0]!.reason, "quote_unlocatable");
  assert.equal(missing.items[0]!.record, null);

  const repeated = [
    A_V1[0],
    "A repeated sentence appears in the body.",
    "A repeated sentence appears in the body.",
  ] as const;
  const duplicateFull = fullReader((url) => serve(url, html(repeated))).full;
  const duplicate = await new SourceRuntime({
    adapter: createHostSourceAdapter({
      search: emptySearch,
      read: withClaims(duplicateFull, () => [
        { id: "dup", text: "Duplicated", quote: "A repeated sentence appears in the body." },
      ]),
    }),
    policy, now: () => NOW,
  }).check(plan(), signal);
  assert.equal(duplicate.items[0]!.state, "source_error");
  assert.equal(duplicate.items[0]!.reason, "quote_unlocatable");
  assert.equal(duplicate.items[0]!.record, null);

  const v2Full = fullReader((url) => serve(url, html(A_V1)), { parserVersion: "host-parser-v2" }).full;
  const known = unique.items[0]!.record!;
  const incompatible = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: emptySearch, read: withClaims(v2Full, () => A_CLAIMS) }),
    policy, now: () => NOW,
  }).recheck({ known, requiredQuotes: [A_CLAIMS[0]!.quote, A_CLAIMS[1]!.quote] }, signal);
  assert.equal(incompatible.state, "source_error");
  assert.equal(incompatible.decision, "invalid");
  assert.equal(incompatible.usable, false);
  assert.equal(incompatible.invalidatesDraft, true);
  assert.equal(incompatible.record, null);
  assert.equal(incompatible.reason, "parser_incomparable");
});

test("X08 multi-source: one source failure leaves other items' results intact; private words never leak", async (t) => {
  const env = newStore(t);
  const knownA = recordFrom(URL_A, A_V1, A_CLAIMS);
  const port = fetchPort((url) => {
    if (url === URL_A) return serve(url, html(A_V1));
    if (url === URL_B) throw new Error("synthetic host failure with " + PRIVATE);
    if (url === URL_C) return serve(url, "", { status: 404 });
    throw new Error("unexpected URL");
  });
  const full = createGuardedFullTextRead({
    fetch: port.fetch, parserVersion: "host-parser-v1", metadata: metadataFor, now: () => NOW,
  });
  const read = withClaims(full, (url) => url === URL_A ? A_CLAIMS : []);
  const adapter = createHostSourceAdapter({
    search: emptySearch, read,
    allowedOrigins: [ALPHA, BETA], allowedSourceTypes: ["page"],
    allowedSourceIds: ["source-alpha", "source-beta"], allowedTerms: ["Titan"], privateOwnerText: [PRIVATE],
  });
  const result = await new SourceRuntime({
    adapter,
    policy: basePolicy({
      allowedOrigins: [ALPHA, BETA], allowedSourceIds: ["source-alpha", "source-beta"],
      allowedTargets: [URL_A, URL_B, URL_C], privateOwnerText: [PRIVATE],
    }),
    meter: budgetSourceMeter(env.store, { jobId: "c-mixed" }),
    now: () => NOW,
    jobId: "c-mixed",
  }).check(makePlan({
    roundId: "c-mixed-round", query: undefined,
    targets: [
      {
        canonicalUrl: URL_A, sourceType: "page", known: knownA,
        requiredQuotes: [A_CLAIMS[0]!.quote, A_CLAIMS[1]!.quote],
      },
      { canonicalUrl: URL_B, sourceType: "page", sourceId: "source-beta" },
      { canonicalUrl: URL_C, sourceType: "page", sourceId: "source-alpha" },
    ],
  }), signal);
  assert.deepEqual(result.items.map((item) => item.state), ["unchanged", "source_error", "incomplete"]);
  assert.equal(result.items[0]!.record?.version, knownA.version);
  assert.equal(result.items[0]!.usable, true);
  assert.equal(result.items[1]!.state, "source_error");
  assert.equal(result.items[1]!.reason, "read_failed");
  assert.equal(result.items[1]!.record, null);
  assert.equal(result.items[2]!.state, "incomplete");
  assert.equal(result.items[2]!.reason, "not_found");
  assert.equal(result.items[2]!.record, null);
  assert.ok(result.gap.some((entry) => entry.target === URL_B && entry.state === "source_error"));
  assert.ok(result.gap.some((entry) => entry.target === URL_C && entry.state === "incomplete"));
  assert.equal(result.complete, false);
  assert.equal(snapshot(env.store).byMeter.external_read.used, 3);
  assert.deepEqual(port.calls, [URL_A, URL_B, URL_C]);
  assert.equal(JSON.stringify(result).includes(PRIVATE), false,
    "a thrown host error message never reaches results or logs");

  // A private owner term is refused before adapter I/O and is not echoed in
  // sourcePlan/refusals/diagnostics.
  const privatePort = fetchPort((url) => serve(url, html(A_V1)));
  const privateAdapter = createHostSourceAdapter({
    search: (async () => { throw new Error("search must not be called"); }) as unknown as HostWebSearch,
    read: createGuardedFullTextRead({ fetch: privatePort.fetch, metadata: metadataFor, now: () => NOW }),
    allowedOrigins: [ALPHA], allowedSourceTypes: ["page"], allowedSourceIds: ["source-alpha"],
    allowedTerms: ["Titan"], privateOwnerText: [PRIVATE],
  });
  const privateGroup = await new SourceRuntime({
    adapter: privateAdapter,
    policy: basePolicy({ allowedOrigins: [ALPHA], allowedSourceIds: ["source-alpha"], privateOwnerText: [PRIVATE] }),
    now: () => NOW,
  }).check(makePlan({ query: { terms: [PRIVATE], sourceTypes: ["page"], origins: [ALPHA] } }), signal);
  assert.ok(privateGroup.refusals.some((refusal) => refusal.reason === "private_owner_text"
    && refusal.beforeAdapterIo));
  assert.equal(privateGroup.items[0]!.state, "source_error");
  assert.equal(privateGroup.items[0]!.reason, "private_owner_text");
  assert.equal(JSON.stringify(privateGroup).includes(PRIVATE), false);
  assert.equal(privatePort.calls.length, 0);
});

test("W13 wiring helper is exported without opening a network connection", () => {
  assert.equal(typeof fullTextRead, "function");
  const port = fullTextRead(); // binds the host guard lazily; no fetch occurs here
  assert.equal(typeof port, "function");
});
