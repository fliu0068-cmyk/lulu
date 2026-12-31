import assert from "node:assert/strict";
import test from "node:test";
import { ControlBook } from "../core/index.ts";
import { configureBudget, usage } from "../core/budget/index.ts";
import { newStore, startAt } from "../core/test/store-support.ts";
import { prePublicationRecheck, researchWithSources } from "../src/research.ts";
import {
  HOST_SOURCE_PARSER_VERSION, LocalSourceAdapter, SourcePolicy, SourceRuntime, budgetSourceMeter,
  controlBookGrant, createHostSourceAdapter, locateQuote, normalizeSourceArticle, roleApplies,
  summarizeIndependence, verifiedLaterResults,
  type LocalCandidateFixture, type LocalPageFixture, type SourceCheckPlan, type SourceMeter, type SourceMeterAction,
  type HostRead, type HostSourceMetadata, type HostWebSearch, type SourcePolicyOptions, type SourceRecord,
} from "../src/sources/index.ts";

const signal = new AbortController().signal;
const NOW = startAt;
const HOUR = 3_600_000;
const ALPHA = "https://alpha.example.org";
const BETA = "https://beta.example.org";
const GAMMA = "https://gamma.example.org";
const OFFICIAL = "https://official.example.org";
const EXTRA = "https://extra.example.org";
const URL_A = ALPHA + "/articles/a";
const URL_B = BETA + "/articles/b";
const URL_C = GAMMA + "/articles/c";

const A_PARAS = [
  "Alpha report says the Titan observatory confirmed a new signal in the lab.",
  "The middle section explains the calibration run and the public data release.",
  "The final paragraph notes the tail result: the sensor was recalibrated on Monday. Additional tail detail: the public log lists three sites.",
] as const;

const A_CLAIMS = [
  { id: "claim-a-1", text: "The Titan signal was confirmed.", quote: "the Titan observatory confirmed a new signal" },
  { id: "claim-a-2", text: "The sensor was recalibrated on Monday.", quote: "the sensor was recalibrated on Monday" },
] as const;

const B_PARAS = [
  "Beta report introduces the Titan materials update for independent reviewers.",
  "The appendix contains the measurement notes and the public reference table.",
] as const;

const B_CLAIMS = [
  { id: "claim-b-1", text: "Beta published an independent Titan update.", quote: "Beta report introduces the Titan materials update" },
] as const;

const C_PARAS = [
  "Gamma independent analysis confirms the Titan result with a separate instrument.",
  "The closing paragraph lists the raw observation window and the archive location.",
] as const;

function html(paragraphs: readonly string[], options: { nav?: boolean } = {}): string {
  const nav = options.nav ? '<nav><a href="/home">Home</a><a href="/topics">Topics</a></nav>' : "";
  const articleNav = options.nav ? '<nav class="breadcrumb"><a href="/">Home</a></nav>' : "";
  const footer = options.nav ? "<footer>Site footer and copyright</footer>" : "";
  return '<!doctype html><html><head><title>Titan fixture</title></head><body>'
    + '<header><a href="/">Site header</a></header>' + nav
    + "<article>" + articleNav + paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join("") + "</article>"
    + footer + "</body></html>";
}

function articlePage(
  url: string,
  paragraphs: readonly string[],
  overrides: Partial<LocalPageFixture> = {},
): LocalPageFixture {
  return {
    canonicalUrl: url,
    sourceId: "source-alpha",
    publisher: "Alpha News",
    role: "publisher",
    roleScope: [],
    lineage: "original",
    originFamily: "fam-alpha",
    originalUrl: null,
    sourceType: "page",
    publishedAt: NOW - HOUR,
    applicableAt: NOW - HOUR,
    parserVersion: "parser-v1",
    html: html(paragraphs),
    claims: [],
    ...overrides,
  };
}

function candidate(url: string, overrides: Partial<LocalCandidateFixture> = {}): LocalCandidateFixture {
  return {
    canonicalUrl: url,
    sourceId: "source-alpha",
    publisher: "Alpha News",
    role: "publisher",
    lineage: "original",
    originFamily: "fam-alpha",
    sourceType: "page",
    publishedAt: NOW - HOUR,
    applicableAt: NOW - HOUR,
    matchTerms: ["Titan"],
    ...overrides,
  };
}

function basePolicy(overrides: Partial<SourcePolicyOptions> = {}): SourcePolicy {
  return new SourcePolicy({
    subject: "Q",
    grantRevision: "g1",
    allowedTerms: ["Titan"],
    allowedSourceTypes: ["page"],
    allowedOrigins: [ALPHA, BETA, GAMMA],
    allowedSourceIds: ["source-alpha", "source-beta", "source-gamma"],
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
    roundId: `round-${roundSeq}`,
    subject: "Q",
    grantRevision: "g1",
    query: { terms: ["Titan"], sourceTypes: ["page"] },
    ...overrides,
  };
}

function recordFrom(page: LocalPageFixture, fetchedAt = NOW - 1000): SourceRecord {
  return normalizeSourceArticle({
    canonicalUrl: page.canonicalUrl!,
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
    claims: page.claims,
    laterResults: page.laterResults,
  }, {
    fetchedAt,
    parserVersion: page.parserVersion ?? "parser-v1",
    sourceType: page.sourceType ?? "page",
  });
}

function twoArticleFixture() {
  const aV1 = articlePage(URL_A, A_PARAS, { claims: A_CLAIMS });
  const bPage = articlePage(URL_B, B_PARAS, {
    sourceId: "source-beta", publisher: "Beta News", originFamily: "fam-beta", claims: B_CLAIMS,
  });
  const candidates = [
    candidate(URL_A),
    candidate(URL_B, { sourceId: "source-beta", publisher: "Beta News", originFamily: "fam-beta" }),
  ];
  return { aV1, bPage, candidates };
}

function snapshot(store: ReturnType<typeof newStore>["store"]) {
  let result: ReturnType<typeof usage> | undefined;
  store.transaction((tx) => { result = usage(tx); });
  assert.notEqual(result, undefined);
  return result!;
}

test("IR-03.a: A unchanged does not hide new B; each read is separate and budget short preserves cursor", async (t) => {
  const fixture = twoArticleFixture();
  const knownA = recordFrom(fixture.aV1);
  const adapter = new LocalSourceAdapter({ pages: [fixture.aV1, fixture.bPage], candidates: fixture.candidates });
  const runtime = new SourceRuntime({ adapter, policy: basePolicy(), now: () => NOW });
  const full = await runtime.check(makePlan({
    targets: [
      { canonicalUrl: URL_A, sourceType: "page", known: knownA },
      { canonicalUrl: URL_B, sourceType: "page" },
    ],
  }), signal);
  assert.deepEqual(full.items.map((item) => item.state), ["unchanged", "found"]);
  assert.equal(full.items[0]!.verifiedVersion, knownA.version);
  assert.equal(full.items[0]!.usable, true);
  assert.equal(full.items[1]!.comparison, "new");
  assert.equal(full.items[1]!.originFamily, "fam-beta");
  assert.equal(full.items[1]!.record?.sourceId, "source-beta");
  assert.equal(full.cursor, null);
  assert.equal(full.complete, true);
  assert.equal(full.search?.state, "ok");
  assert.equal(adapter.searchLog.length, 1);
  assert.equal(adapter.readLog.length, 2);
  assert.deepEqual(adapter.readLog.map((read) => read.canonicalUrl), [URL_A, URL_B]);
  assert.ok(adapter.readLog.every((read) => read.purpose === "read"));

  // Only two network units remain: search (1) + A read (1) consume them.
  const env = newStore(t);
  const budgetAdapter = new LocalSourceAdapter({ pages: [fixture.aV1, fixture.bPage], candidates: fixture.candidates });
  const meter = budgetSourceMeter(env.store, {
    jobId: "research-round", config: { limits: { externalRead: 2 } },
  });
  const budgetRuntime = new SourceRuntime({
    adapter: budgetAdapter, policy: basePolicy(), meter, now: () => NOW, jobId: "research-round",
  });
  const plan = makePlan({
    roundId: "budget-round",
    targets: [
      { canonicalUrl: URL_A, sourceType: "page", known: knownA },
      { canonicalUrl: URL_B, sourceType: "page" },
    ],
  });
  const short = await budgetRuntime.check(plan, signal);
  assert.deepEqual(short.items.map((item) => item.state), ["unchanged", "incomplete"]);
  assert.equal(short.items[1]!.reason, "budget:limit_external_read");
  assert.ok(short.cursor);
  assert.equal(short.complete, false);
  assert.ok(short.gap.some((entry) => entry.target === URL_B && entry.state === "incomplete"));
  assert.equal(budgetAdapter.searchLog.length, 1);
  assert.equal(budgetAdapter.readLog.length, 1, "B must not be read without a reservation");
  assert.equal(snapshot(env.store).byMeter.external_read.used, 2);

  env.store.transaction((tx) => configureBudget(tx, { limits: { externalRead: 3 } }));
  const resumed = await new SourceRuntime({
    adapter: budgetAdapter, policy: basePolicy(),
    meter: budgetSourceMeter(env.store, { jobId: "research-round" }), now: () => NOW, jobId: "research-round",
  }).check({ ...plan, cursor: short.cursor }, signal);
  assert.deepEqual(resumed.items.map((item) => item.state), ["found"]);
  assert.equal(resumed.items[0]!.canonicalUrl, URL_B);
  assert.equal(resumed.cursor, null);
  assert.equal(budgetAdapter.searchLog.length, 1, "resume does not repeat the completed search");
  assert.equal(budgetAdapter.readLog.length, 2, "A is not re-read; B is read once");
  assert.equal(budgetAdapter.readLog[1]!.canonicalUrl, URL_B);
  assert.equal(snapshot(env.store).byMeter.external_read.used, 3);
});

test("IR-03.c: timeout, truncation, no result, identical original and in-flight revocation stay distinct", async (t) => {
  const knownA = recordFrom(articlePage(URL_A, A_PARAS, { claims: A_CLAIMS }));

  // timeout -> source_error
  const timeoutPage = articlePage(URL_A, A_PARAS, {
    claims: A_CLAIMS, outcomes: [{ kind: "failure", reason: "timeout" }],
  });
  const timeoutAdapter = new LocalSourceAdapter({ pages: [timeoutPage] });
  const env = newStore(t);
  const timeoutRuntime = new SourceRuntime({
    adapter: timeoutAdapter, policy: basePolicy({ allowedTargets: [URL_A] }),
    meter: budgetSourceMeter(env.store, { jobId: "timeout-round" }), now: () => NOW, jobId: "timeout-round",
  });
  const timeout = await timeoutRuntime.check(makePlan({
    query: undefined,
    targets: [{ canonicalUrl: URL_A, sourceType: "page" }],
    known: { [URL_A]: knownA },
  }), signal);
  assert.equal(timeout.items[0]!.state, "source_error");
  assert.equal(timeout.items[0]!.reason, "timeout");
  assert.equal(timeout.items[0]!.record, null);
  assert.equal(timeout.items[0]!.usable, false);
  assert.equal(timeout.cursor, null);
  assert.equal(timeout.complete, true);
  assert.ok(timeout.gap.some((entry) => entry.target === URL_A && entry.state === "source_error"));
  assert.equal(timeoutAdapter.readLog.length, 1);
  assert.equal(snapshot(env.store).byMeter.external_read.used, 1, "a timed-out read still consumes one unit");

  // truncation -> incomplete with cursor
  const truncationPage = articlePage(URL_A, A_PARAS, {
    claims: A_CLAIMS, outcomes: [{ kind: "page", truncated: true, cursor: "chunk-2" }],
  });
  const truncationAdapter = new LocalSourceAdapter({ pages: [truncationPage] });
  const truncation = await new SourceRuntime({
    adapter: truncationAdapter, policy: basePolicy({ allowedTargets: [URL_A] }), now: () => NOW,
  }).check(makePlan({
    query: undefined, targets: [{ canonicalUrl: URL_A, sourceType: "page" }],
  }), signal);
  assert.equal(truncation.items[0]!.state, "incomplete");
  assert.equal(truncation.items[0]!.reason, "truncated");
  assert.equal(truncation.items[0]!.record, null);
  assert.ok(truncation.cursor);
  assert.equal(truncation.complete, false);
  assert.equal(truncationAdapter.readLog.length, 1);

  // complete scope with no qualifying item -> no_match
  const emptyAdapter = new LocalSourceAdapter({ candidates: [] });
  const none = await new SourceRuntime({
    adapter: emptyAdapter, policy: basePolicy(), now: () => NOW,
  }).check(makePlan(), signal);
  assert.equal(none.items.length, 1);
  assert.equal(none.items[0]!.state, "no_match");
  assert.equal(none.items[0]!.reason, "no_qualifying_result");
  assert.equal(none.cursor, null);
  assert.equal(none.complete, true);
  assert.equal(emptyAdapter.searchLog.length, 1);
  assert.equal(emptyAdapter.readLog.length, 0);

  // identical complete original -> unchanged
  const samePage = articlePage(URL_A, A_PARAS, { claims: A_CLAIMS });
  const sameAdapter = new LocalSourceAdapter({ pages: [samePage] });
  const same = await new SourceRuntime({
    adapter: sameAdapter, policy: basePolicy({ allowedTargets: [URL_A] }), now: () => NOW,
  }).check(makePlan({
    query: undefined, targets: [{ canonicalUrl: URL_A, sourceType: "page", known: knownA }],
  }), signal);
  assert.deepEqual(same.items.map((item) => item.state), ["unchanged"]);
  assert.equal(same.items[0]!.comparison, "same");
  assert.equal(same.items[0]!.record?.version, knownA.version);
  assert.equal(same.items[0]!.usable, true);
  assert.equal(same.items[0]!.invalidatesDraft, false);

  // in-flight grant expiry using the real W03 control book -> revoked, no content
  const env2 = newStore(t);
  const book = new ControlBook(env2.store, { now: env2.now });
  const granted = book.grant({
    target: "Q", purpose: "research",
    evidence: { eventId: "seed:Q:research", quote: "授权 Q research" },
    expiresAt: env2.clock.at + 1000,
  });
  assert.equal(granted.result, "applied");
  const revokingPage = articlePage(URL_A, A_PARAS, {
    claims: A_CLAIMS,
    onRead: () => { env2.clock.at += 2000; },
  });
  const revokeAdapter = new LocalSourceAdapter({ pages: [revokingPage] });
  const revokeRuntime = new SourceRuntime({
    adapter: revokeAdapter,
    policy: basePolicy({
      allowedTargets: [URL_A], evaluateGrant: controlBookGrant(book), now: env2.now,
    }),
    now: env2.now,
  });
  const revoked = await revokeRuntime.check(makePlan({
    query: undefined, targets: [{ canonicalUrl: URL_A, sourceType: "page" }],
  }), signal);
  assert.equal(revoked.items[0]!.state, "revoked");
  assert.equal(revoked.items[0]!.reason, "grant_expired");
  assert.equal(revoked.items[0]!.record, null);
  assert.equal(revoked.items[0]!.usable, false);
  assert.equal(revoked.items[0]!.invalidatesDraft, true);
  assert.equal(revokeAdapter.readLog.length, 1);
  assert.ok(revoked.gap.some((entry) => entry.state === "revoked"));

  // A failure in one article does not let B's success erase the gap.
  const mixFixture = twoArticleFixture();
  const mixA = articlePage(URL_A, A_PARAS, {
    claims: A_CLAIMS, outcomes: [{ kind: "failure", reason: "timeout" }],
  });
  const mixAdapter = new LocalSourceAdapter({ pages: [mixA, mixFixture.bPage], candidates: mixFixture.candidates });
  const mix = await new SourceRuntime({
    adapter: mixAdapter, policy: basePolicy(), now: () => NOW,
  }).check(makePlan({
    targets: [
      { canonicalUrl: URL_A, sourceType: "page" },
      { canonicalUrl: URL_B, sourceType: "page" },
    ],
  }), signal);
  assert.deepEqual(mix.items.map((item) => item.state), ["source_error", "found"]);
  assert.ok(mix.gap.some((entry) => entry.target === URL_A && entry.state === "source_error"));
  assert.equal(mix.items[1]!.state, "found");
});

test("P06.a: repost family counts once; unknown origin adds none; official role is scoped; only verified later results qualify", () => {
  const storyBody = ["A shared Titan story body for origin-family fixtures."];
  const reposts = Array.from({ length: 5 }, (_, index) => recordFrom(articlePage(
    `https://repost${index}.example.org/copies/story-${index}`, storyBody, {
      sourceId: `repost-${index}`, publisher: `Repost ${index}`, role: "repost", lineage: "repost",
      originFamily: "fam-story", originalUrl: ALPHA + "/articles/original",
      publishedAt: NOW - 2 * HOUR, applicableAt: NOW - 2 * HOUR,
    },
  )));
  const unknownOrigin = recordFrom(articlePage(ALPHA + "/articles/unknown-origin", ["Unknown origin Titan story."], {
    sourceId: "unknown-source", publisher: "Unknown", role: "unknown", lineage: "unknown", originFamily: null,
  }));
  const officialRecord = recordFrom(articlePage(OFFICIAL + "/notices/official", ["Official notice about Titan."], {
    sourceId: "official-source", publisher: "Official Agency", role: "official", roleScope: ["health"],
    originFamily: "fam-official",
  }));
  const laterRecord = recordFrom(articlePage(URL_C, ["Later independent result about Titan."], {
    sourceId: "source-later", publisher: "Later Journal", originFamily: "fam-later",
    laterResults: [
      { id: "later-correction", kind: "correction", observedAt: NOW + HOUR, verified: true, claimIds: ["claim-1"] },
      { id: "later-no-reply", kind: "no_reply", observedAt: NOW + HOUR, verified: true },
      { id: "later-preference", kind: "preference", observedAt: NOW + HOUR, verified: false },
    ],
  }));

  assert.ok(reposts.every((record) => record.originFamily === "fam-story" && record.lineage === "repost"));
  const repostSummary = summarizeIndependence(reposts);
  assert.equal(repostSummary.independentSupports, 1, "five reposts under one family count once");
  assert.deepEqual(repostSummary.families, ["fam-story"]);
  assert.equal(repostSummary.unknownOriginCount, 0);

  const all = summarizeIndependence([...reposts, unknownOrigin, officialRecord, laterRecord], { domain: "finance" });
  assert.deepEqual(all.families, ["fam-story", "fam-official", "fam-later"]);
  assert.equal(all.independentSupports, 3);
  assert.equal(all.unknownOriginCount, 1, "unknown origin adds no independent support");
  const officialEntry = all.entries.find((entry) => entry.sourceId === "official-source");
  assert.equal(officialEntry?.roleApplicable, false, "official role has no cross-domain privilege");
  assert.equal(roleApplies(officialRecord, "finance"), false);
  assert.equal(roleApplies(officialRecord, "health"), true);
  assert.equal(unknownOrigin.originFamily, null);

  const later = verifiedLaterResults([unknownOrigin, laterRecord, officialRecord]);
  assert.deepEqual(later.map((entry) => entry.resultId), ["later-correction"]);
  assert.equal(later[0]!.sourceId, "source-later");
  assert.equal(later[0]!.originFamily, "fam-later");
  assert.deepEqual(later[0]!.claimIds, ["claim-1"]);
});

test("P06.b: only permitted public queries and objects are read; refusals happen before adapter I/O", async () => {
  const fixture = twoArticleFixture();

  // 1. permitted new source on an allowed origin with a verified identity
  const newBAdapter = new LocalSourceAdapter({
    pages: [fixture.bPage],
    candidates: [candidate(URL_B, { sourceId: "source-beta", publisher: "Beta News", originFamily: "fam-beta" })],
  });
  const permitted = await new SourceRuntime({
    adapter: newBAdapter,
    policy: basePolicy({ allowedOrigins: [ALPHA, BETA], allowedSourceIds: ["source-alpha", "source-beta"] }),
    now: () => NOW,
  }).check(makePlan(), signal);
  assert.deepEqual(permitted.items.map((item) => item.state), ["found"]);
  assert.equal(permitted.items[0]!.canonicalUrl, URL_B);
  assert.equal(newBAdapter.searchLog.length, 1);
  assert.equal(newBAdapter.readLog.length, 1);
  assert.deepEqual(newBAdapter.searchLog[0]!.terms, ["Titan"]);

  // 2. site needing an extra grant: candidate refused before read; direct read refused
  const extraUrl = EXTRA + "/articles/extra";
  const extraAdapter = new LocalSourceAdapter({
    pages: [articlePage(extraUrl, ["Extra site story about Titan."], {
      sourceId: "source-extra", publisher: "Extra", originFamily: "fam-extra",
    })],
    candidates: [candidate(extraUrl, { sourceId: "source-extra", publisher: "Extra", originFamily: "fam-extra" })],
  });
  const extraRuntime = new SourceRuntime({ adapter: extraAdapter, policy: basePolicy(), now: () => NOW });
  const extraResult = await extraRuntime.check(makePlan(), signal);
  assert.equal(extraAdapter.searchLog.length, 1);
  assert.equal(extraAdapter.readLog.length, 0);
  assert.ok(extraResult.refusals.some((refusal) => refusal.target === extraUrl
    && refusal.reason === "out_of_scope_source" && refusal.beforeAdapterIo));
  assert.ok(extraResult.candidates.some((entry) => entry.candidate.canonicalUrl === extraUrl
    && !entry.verified && entry.reason === "out_of_scope_source" && !entry.read));
  const directExtra = await extraRuntime.read({
    roundId: "direct-extra", canonicalUrl: extraUrl, sourceType: "page",
  }, signal);
  assert.equal(directExtra.state, "source_error");
  assert.equal(directExtra.reason, "out_of_scope_source");
  assert.equal(extraAdapter.readLog.length, 0);

  // 3. private owner words never reach search
  const privateAdapter = new LocalSourceAdapter({
    pages: [fixture.bPage],
    candidates: [candidate(URL_B, { sourceId: "source-beta", originFamily: "fam-beta" })],
  });
  const privateRuntime = new SourceRuntime({
    adapter: privateAdapter,
    policy: basePolicy({
      allowedTerms: ["Titan", "体检报告"],
      privateOwnerText: ["我最近体检报告有一些问题，想让你查查"],
    }),
    now: () => NOW,
  });
  const privateResult = await privateRuntime.check(makePlan({
    query: { terms: ["体检报告"], sourceTypes: ["page"] },
  }), signal);
  assert.equal(privateAdapter.searchLog.length, 0);
  assert.equal(privateAdapter.readLog.length, 0);
  assert.ok(privateResult.refusals.some((refusal) => refusal.reason === "private_owner_text"
    && refusal.beforeAdapterIo));
  assert.equal(privateResult.items[0]!.state, "source_error");
  assert.equal(privateResult.items[0]!.reason, "private_owner_text");

  // 4. freely generated address (in-scope origin but not from search/host) refused
  const freeUrl = ALPHA + "/articles/made-up-by-model";
  const freeAdapter = new LocalSourceAdapter({
    pages: [articlePage(freeUrl, A_PARAS, { claims: A_CLAIMS })],
  });
  const free = await new SourceRuntime({
    adapter: freeAdapter, policy: basePolicy({ allowedTargets: [] }), now: () => NOW,
  }).check(makePlan({
    query: undefined, targets: [{ canonicalUrl: freeUrl, sourceType: "page" }],
  }), signal);
  assert.equal(free.items[0]!.state, "source_error");
  assert.equal(free.items[0]!.reason, "free_generated_address");
  assert.equal(freeAdapter.readLog.length, 0);
  assert.ok(free.refusals.some((refusal) => refusal.target === freeUrl
    && refusal.reason === "free_generated_address" && refusal.beforeAdapterIo));

  // 5. abnormal redirect is refused; the redirect target is never read
  const redirectUrl = ALPHA + "/articles/redirect";
  const redirectAdapter = new LocalSourceAdapter({
    pages: [articlePage(redirectUrl, A_PARAS, {
      claims: A_CLAIMS, outcomes: [{ kind: "failure", reason: "redirect_refused" }],
    })],
  });
  const redirected = await new SourceRuntime({
    adapter: redirectAdapter, policy: basePolicy({ allowedTargets: [redirectUrl] }), now: () => NOW,
  }).check(makePlan({
    query: undefined, targets: [{ canonicalUrl: redirectUrl, sourceType: "page" }],
  }), signal);
  assert.equal(redirected.items[0]!.state, "source_error");
  assert.equal(redirected.items[0]!.reason, "redirect_refused");
  assert.equal(redirected.items[0]!.record, null);
  assert.equal(redirectAdapter.readLog.length, 1);
  assert.deepEqual(redirectAdapter.readLog.map((read) => read.canonicalUrl), [redirectUrl]);

  // A returned page whose canonical URL differs from the requested object is
  // refused rather than accepted as a redirect.
  const mismatchUrl = ALPHA + "/articles/mismatch";
  const mismatchAdapter = new LocalSourceAdapter();
  mismatchAdapter.setPage(mismatchUrl, { ...articlePage(URL_B, A_PARAS, { claims: A_CLAIMS }) });
  const mismatch = await new SourceRuntime({
    adapter: mismatchAdapter, policy: basePolicy({ allowedTargets: [mismatchUrl] }), now: () => NOW,
  }).check(makePlan({
    query: undefined, targets: [{ canonicalUrl: mismatchUrl, sourceType: "page" }],
  }), signal);
  assert.equal(mismatch.items[0]!.state, "source_error");
  assert.equal(mismatch.items[0]!.reason, "canonical_mismatch");
  assert.equal(mismatchAdapter.readLog.length, 1);

  // 6. private path, unsupported type and out-of-scope query never touch an adapter
  const privatePathUrl = ALPHA + "/private/notes";
  const privatePathAdapter = new LocalSourceAdapter({
    pages: [articlePage(privatePathUrl, A_PARAS, { claims: A_CLAIMS })],
  });
  const privatePath = await new SourceRuntime({
    adapter: privatePathAdapter, policy: basePolicy({ allowedTargets: [privatePathUrl] }), now: () => NOW,
  }).check(makePlan({
    query: undefined, targets: [{ canonicalUrl: privatePathUrl, sourceType: "page" }],
  }), signal);
  assert.equal(privatePath.items[0]!.state, "source_error");
  assert.equal(privatePath.items[0]!.reason, "private_path");
  assert.equal(privatePathAdapter.readLog.length, 0);

  const typeAdapter = new LocalSourceAdapter({ pages: [fixture.bPage] });
  const wrongType = await new SourceRuntime({
    adapter: typeAdapter, policy: basePolicy({ allowedTargets: [URL_B] }), now: () => NOW,
  }).check(makePlan({
    query: undefined, targets: [{ canonicalUrl: URL_B, sourceType: "paper" }],
  }), signal);
  assert.equal(wrongType.items[0]!.state, "source_error");
  assert.equal(wrongType.items[0]!.reason, "unsupported_source_type");
  assert.equal(typeAdapter.readLog.length, 0);

  const queryAdapter = new LocalSourceAdapter({ candidates: [candidate(URL_A)] });
  const outOfScopeQuery = await new SourceRuntime({
    adapter: queryAdapter, policy: basePolicy(), now: () => NOW,
  }).check(makePlan({
    query: { terms: ["Titan"], origins: [EXTRA], sourceTypes: ["page"] },
  }), signal);
  assert.equal(queryAdapter.searchLog.length, 0);
  assert.ok(outOfScopeQuery.refusals.some((refusal) => refusal.reason === "out_of_scope_source"
    && refusal.beforeAdapterIo));
  assert.equal(outOfScopeQuery.items[0]!.state, "source_error");
  assert.equal(outOfScopeQuery.items[0]!.reason, "out_of_scope_source");

  // 7. unknown dynamically discovered source stays a candidate, never read
  const unknownAdapter = new LocalSourceAdapter({
    pages: [fixture.aV1],
    candidates: [candidate(URL_A, { sourceId: undefined, identityVerified: false })],
  });
  const unknownResult = await new SourceRuntime({
    adapter: unknownAdapter, policy: basePolicy(), now: () => NOW,
  }).check(makePlan(), signal);
  assert.equal(unknownAdapter.readLog.length, 0);
  assert.ok(unknownResult.candidates.some((entry) => entry.candidate.canonicalUrl === URL_A
    && !entry.verified && entry.reason === "source_unverified"));
  assert.equal(unknownResult.complete, false);
  assert.ok(unknownResult.gap.some((entry) => entry.scope === "candidate" && entry.state === "incomplete"));
});

test("P06.d: navigation is not a new fact; tail edits, removed quotes and parser changes invalidate the old draft", async () => {
  const knownA = recordFrom(articlePage(URL_A, A_PARAS, { claims: A_CLAIMS }));

  // navigation/boilerplate-only change -> unchanged
  const navPage = articlePage(URL_A, A_PARAS, { claims: A_CLAIMS, html: html(A_PARAS, { nav: true }) });
  const navAdapter = new LocalSourceAdapter({ pages: [navPage] });
  const nav = await new SourceRuntime({
    adapter: navAdapter, policy: basePolicy({ allowedTargets: [URL_A] }), now: () => NOW,
  }).check(makePlan({
    query: undefined, targets: [{ canonicalUrl: URL_A, sourceType: "page", known: knownA }],
  }), signal);
  assert.equal(nav.items[0]!.state, "unchanged");
  assert.equal(nav.items[0]!.comparison, "same");
  assert.equal(nav.items[0]!.record?.version, knownA.version);
  assert.equal(nav.items[0]!.invalidatesDraft, false);

  // substantive final-paragraph change with the first paragraph unchanged -> new version
  const tailParagraph = "The final paragraph notes the tail result: the sensor was recalibrated on Monday. Additional tail detail: the public log lists four sites.";
  const tailPage = articlePage(URL_A, [A_PARAS[0], A_PARAS[1], tailParagraph], { claims: A_CLAIMS });
  const tailAdapter = new LocalSourceAdapter({ pages: [tailPage] });
  const tail = await new SourceRuntime({
    adapter: tailAdapter, policy: basePolicy({ allowedTargets: [URL_A] }), now: () => NOW,
  }).check(makePlan({
    query: undefined, targets: [{ canonicalUrl: URL_A, sourceType: "page", known: knownA }],
  }), signal);
  assert.equal(tail.items[0]!.state, "found");
  assert.equal(tail.items[0]!.comparison, "changed");
  assert.equal(tail.items[0]!.reason, "substantive_change");
  assert.equal(tail.items[0]!.invalidatesDraft, true);
  assert.notEqual(tail.items[0]!.record?.version, knownA.version);
  assert.ok(tail.items[0]!.record?.normalizedText.startsWith(A_PARAS[0]!));
  assert.equal(tail.items[0]!.previousVersion, knownA.version);

  // removed cited sentence -> found new version but old quote is gone (old draft invalid)
  const removedPage = articlePage(URL_A, [
    A_PARAS[0], A_PARAS[1], "Additional tail detail: the public log lists three sites.",
  ], { claims: [A_CLAIMS[0]!] });
  const removedAdapter = new LocalSourceAdapter({ pages: [removedPage] });
  const removed = await new SourceRuntime({
    adapter: removedAdapter, policy: basePolicy({ allowedTargets: [URL_A] }), now: () => NOW,
  }).check(makePlan({
    query: undefined, targets: [{ canonicalUrl: URL_A, sourceType: "page", known: knownA }],
  }), signal);
  assert.equal(removed.items[0]!.state, "found");
  assert.equal(removed.items[0]!.reason, "quote_removed");
  assert.equal(removed.items[0]!.invalidatesDraft, true);
  assert.equal(locateQuote(removed.items[0]!.record!.normalizedText, "the sensor was recalibrated on Monday"), null);

  // parser-version incomparability -> invalid, old draft loses eligibility
  const parserPage = articlePage(URL_A, A_PARAS, { claims: A_CLAIMS, parserVersion: "parser-v2" });
  const parserAdapter = new LocalSourceAdapter({ pages: [parserPage] });
  const parser = await new SourceRuntime({
    adapter: parserAdapter, policy: basePolicy({ allowedTargets: [URL_A] }), now: () => NOW,
  }).check(makePlan({
    query: undefined, targets: [{ canonicalUrl: URL_A, sourceType: "page", known: knownA }],
  }), signal);
  assert.equal(parser.items[0]!.state, "source_error");
  assert.equal(parser.items[0]!.reason, "parser_incomparable");
  assert.equal(parser.items[0]!.comparison, "incomparable");
  assert.equal(parser.items[0]!.record, null);
  assert.equal(parser.items[0]!.invalidatesDraft, true);
  assert.equal(parser.items[0]!.usable, false);
});

test("W07/W11 pre-publication re-read detects a changed tail and an incomparable parser, never a cache hit", async (t) => {
  const knownA = recordFrom(articlePage(URL_A, A_PARAS, { claims: A_CLAIMS }));
  const adapter = new LocalSourceAdapter({ pages: [articlePage(URL_A, A_PARAS, { claims: A_CLAIMS })] });
  const env = newStore(t);
  const runtime = new SourceRuntime({
    adapter,
    policy: basePolicy({ allowedTargets: [URL_A] }),
    meter: budgetSourceMeter(env.store, { jobId: "pub-1" }),
    now: () => NOW,
    jobId: "pub-1",
  });
  const recheck = prePublicationRecheck(runtime);

  const first = await recheck(knownA, signal, { roundId: "pub-check-1" });
  assert.equal(first.state, "unchanged");
  assert.equal(first.decision, "verified");
  assert.equal(first.usable, true);
  assert.equal(first.invalidatesDraft, false);
  assert.equal(first.record?.version, knownA.version);
  assert.equal(adapter.readLog.length, 1);
  assert.equal(adapter.readLog[0]!.purpose, "recheck");
  assert.equal(snapshot(env.store).byMeter.external_read.used, 1);

  // Change only the substantive tail before publication; the first paragraph is unchanged.
  const tailParagraph = "The final paragraph notes the tail result: the sensor was recalibrated on Monday. Additional tail detail: the public log lists four sites.";
  adapter.setPage(URL_A, articlePage(URL_A, [A_PARAS[0], A_PARAS[1], tailParagraph], { claims: A_CLAIMS }));
  const changed = await recheck(knownA, signal, { roundId: "pub-check-2" });
  assert.equal(changed.state, "found");
  assert.equal(changed.decision, "changed");
  assert.equal(changed.usable, false);
  assert.equal(changed.invalidatesDraft, true);
  assert.equal(changed.reason, "substantive_change");
  assert.notEqual(changed.record?.version, knownA.version);
  assert.equal(changed.previousVersion, knownA.version);
  assert.equal(adapter.readLog.length, 2, "the re-read is always authoritative, never a cache hit");
  assert.equal(snapshot(env.store).byMeter.external_read.used, 2);

  // Parser-version incomparability is an invalid re-read, not an unchanged one.
  adapter.setPage(URL_A, articlePage(URL_A, [A_PARAS[0], A_PARAS[1], tailParagraph], {
    claims: A_CLAIMS, parserVersion: "parser-v2",
  }));
  const invalid = await recheck(knownA, signal, { roundId: "pub-check-3" });
  assert.equal(invalid.state, "source_error");
  assert.equal(invalid.decision, "invalid");
  assert.equal(invalid.reason, "parser_incomparable");
  assert.equal(invalid.usable, false);
  assert.equal(invalid.invalidatesDraft, true);
  assert.equal(invalid.record, null);
  assert.equal(adapter.readLog.length, 3);
  assert.equal(snapshot(env.store).byMeter.external_read.used, 3);
});

test("W07 metering hook reserves search, first read and re-read separately and settles every action", async () => {
  const fixture = twoArticleFixture();
  const knownA = recordFrom(fixture.aV1);
  const adapter = new LocalSourceAdapter({ pages: [fixture.aV1, fixture.bPage], candidates: fixture.candidates });
  const actions: SourceMeterAction[] = [];
  const settled: { stepId: string; outcome: string; reason: string | null }[] = [];
  const meter: SourceMeter = {
    begin(action) {
      actions.push(action);
      return {
        allowed: true,
        handle: { kind: action.kind, jobId: action.jobId, stepId: action.stepId, meter: "external_read" },
      };
    },
    settle(handle, outcome) {
      settled.push({ stepId: handle.stepId, outcome: outcome.outcome, reason: outcome.reason ?? null });
    },
  };
  const runtime = new SourceRuntime({
    adapter, policy: basePolicy(), meter, now: () => NOW, jobId: "meter-job",
  });
  const group = await runtime.check(makePlan({
    targets: [
      { canonicalUrl: URL_A, sourceType: "page", known: knownA },
      { canonicalUrl: URL_B, sourceType: "page" },
    ],
  }), signal);
  assert.deepEqual(actions.map((action) => action.kind), ["search", "read", "read"]);
  assert.equal(actions[0]!.jobId, "meter-job");
  assert.equal(new Set(actions.map((action) => action.stepId)).size, 3);
  assert.equal(settled.length, 3);
  assert.ok(settled.every((entry) => entry.outcome === "accepted"));
  assert.equal(group.budgetRefs.length, 3);

  const recheck = await runtime.recheck({ roundId: "recheck-1", known: knownA }, signal);
  assert.equal(recheck.decision, "verified");
  assert.deepEqual(actions.map((action) => action.kind), ["search", "read", "read", "recheck"]);
  assert.equal(new Set(actions.map((action) => action.stepId)).size, 4);
  assert.equal(settled.length, 4);
  assert.equal(recheck.budgetRefs.length, 1);
  assert.equal(adapter.searchLog.length, 1);
  assert.deepEqual(adapter.readLog.map((read) => read.purpose), ["read", "read", "recheck"]);
});

test("W07 budget hook refuses before adapter I/O when no external_read units remain", async (t) => {
  const fixture = twoArticleFixture();
  const env = newStore(t);
  const adapter = new LocalSourceAdapter({ pages: [fixture.bPage], candidates: fixture.candidates });
  const runtime = new SourceRuntime({
    adapter,
    policy: basePolicy(),
    meter: budgetSourceMeter(env.store, { jobId: "empty", config: { limits: { externalRead: 0 } } }),
    now: () => NOW,
    jobId: "empty",
  });
  const result = await runtime.check(makePlan({
    query: { terms: ["Titan"], sourceTypes: ["page"] },
    targets: [{ canonicalUrl: URL_B, sourceType: "page" }],
  }), signal);
  assert.equal(adapter.searchLog.length, 0);
  assert.equal(adapter.readLog.length, 0);
  assert.ok(result.items.length > 0);
  assert.ok(result.items.every((item) => item.state === "incomplete"));
  assert.ok(result.items[0]!.reason?.startsWith("budget:"), "zero quota is disabled/refused, not no-change");
  assert.ok(result.cursor);
  assert.equal(result.complete, false);
  assert.ok(result.gap.some((entry) => entry.state === "incomplete"));
  assert.equal(snapshot(env.store).byMeter.external_read.used, 0);
});

test("W07 time window: a closed read window is incomplete with a cursor, never no-change", async () => {
  const fixture = twoArticleFixture();
  const adapter = new LocalSourceAdapter({ pages: [fixture.bPage], candidates: fixture.candidates });
  const runtime = new SourceRuntime({
    adapter,
    policy: basePolicy({
      allowedTargets: [URL_A, URL_B],
      readWindow: { from: NOW - HOUR, to: NOW },
    }),
    now: () => NOW,
  });
  const result = await runtime.check(makePlan({
    query: undefined,
    targets: [
      { canonicalUrl: URL_A, sourceType: "page" },
      { canonicalUrl: URL_B, sourceType: "page" },
    ],
  }), signal);
  assert.deepEqual(result.items.map((item) => item.state), ["incomplete", "incomplete"]);
  assert.equal(result.items[0]!.reason, "outside_read_window");
  assert.ok(result.cursor);
  assert.equal(result.complete, false);
  assert.equal(adapter.readLog.length, 0);
  assert.ok(result.refusals.some((refusal) => refusal.reason === "outside_read_window"
    && refusal.beforeAdapterIo));
  assert.ok(result.gap.some((entry) => entry.state === "incomplete"));
});

test("W07 opt-in research path returns a C08 group while the preview path remains unchanged", async () => {
  const fixture = twoArticleFixture();
  const adapter = new LocalSourceAdapter({ pages: [fixture.aV1, fixture.bPage], candidates: fixture.candidates });
  const runtime = new SourceRuntime({ adapter, policy: basePolicy(), now: () => NOW });
  const run = researchWithSources(runtime, (interest) => interest.topic === "Q" ? makePlan() : null);
  const result = await run({ topic: "Q" }, signal);
  assert.ok(result);
  assert.equal(result.items.some((item) => item.state === "found"), true);
  assert.equal(await run({ topic: "unknown" }, signal), null);
  assert.equal(adapter.searchLog.length, 1);
});

// ---------------------------------------------------------------------------
// W07 host source adapter: injected search/read fixtures only (no network)

test("W07 host adapter: controlled search/read succeeds with full-body versions, quote spans and W04 metering", async (t) => {
  const calls: { search: { query: string; count: number }[]; read: string[] } = { search: [], read: [] };
  const search = (async (params: { args: { query: string; count?: number }; signal: AbortSignal }) => {
    calls.search.push({ query: params.args.query, count: params.args.count ?? 0 });
    return {
      result: {
        results: [
          { url: URL_A, title: "Alpha Titan report" },
          { url: URL_B, title: "Beta Titan report" },
          { url: URL_A, title: "duplicate row" },
          { url: "https://outside.example.org/articles/x", title: "out of scope" },
          { url: "https://alpha.example.org/private/secret", title: "private path" },
        ],
      },
    };
  }) as unknown as HostWebSearch;
  const read: HostRead = async (url, readSignal) => {
    readSignal.throwIfAborted();
    calls.read.push(url);
    if (url === URL_A) {
      return {
        url, html: html(A_PARAS), claims: A_CLAIMS, sourceId: "source-alpha", publisher: "Alpha News",
        role: "publisher", lineage: "original", originFamily: "fam-alpha",
        publishedAt: NOW - HOUR, applicableAt: NOW - HOUR,
      };
    }
    if (url === URL_B) {
      return {
        url, html: html(B_PARAS), claims: B_CLAIMS, sourceId: "source-beta", publisher: "Beta News",
        role: "publisher", lineage: "original", originFamily: "fam-beta",
        publishedAt: NOW - HOUR, applicableAt: NOW - HOUR,
      };
    }
    return null;
  };
  const identify = (input: { canonicalUrl: string; origin: string }): HostSourceMetadata | null => {
    if (input.canonicalUrl === URL_A) {
      return {
        sourceId: "source-alpha", publisher: "Alpha News", role: "publisher", originFamily: "fam-alpha",
        lineage: "original", sourceType: "page", publishedAt: NOW - HOUR, applicableAt: NOW - HOUR,
        identityVerified: true,
      };
    }
    if (input.canonicalUrl === URL_B) {
      return {
        sourceId: "source-beta", publisher: "Beta News", originFamily: "fam-beta", lineage: "original",
        sourceType: "page", publishedAt: NOW - HOUR, applicableAt: NOW - HOUR, identityVerified: true,
      };
    }
    return null;
  };
  const adapter = createHostSourceAdapter({ search, read, identify });
  const env = newStore(t);
  const runtime = new SourceRuntime({
    adapter,
    policy: basePolicy({ allowedOrigins: [ALPHA, BETA], allowedSourceIds: ["source-alpha", "source-beta"] }),
    meter: budgetSourceMeter(env.store, { jobId: "host-round" }),
    now: () => NOW,
    jobId: "host-round",
  });
  const group = await runtime.check(makePlan({
    query: { terms: ["Titan"], sourceTypes: ["page"], origins: [ALPHA, BETA] },
  }), signal);
  assert.deepEqual(group.items.map((item) => item.state), ["found", "found"]);
  assert.equal(group.complete, true);
  assert.equal(group.cursor, null);
  assert.equal(group.search?.state, "ok");
  assert.equal(calls.search.length, 1);
  assert.equal(calls.search[0]!.query, "Titan (site:alpha.example.org OR site:beta.example.org)");
  assert.equal(calls.search[0]!.count, 5);
  assert.deepEqual(calls.read, [URL_A, URL_B], "off-scope, private-path and duplicate rows are never read");
  assert.deepEqual(
    group.candidates.map((entry) => [entry.candidate.canonicalUrl, entry.verified, entry.read]),
    [[URL_A, true, true], [URL_B, true, true]],
  );
  const recordA = group.items[0]!.record!;
  assert.equal(recordA.sourceId, "source-alpha");
  assert.equal(recordA.originFamily, "fam-alpha");
  assert.equal(recordA.role, "publisher");
  assert.equal(recordA.parserVersion, HOST_SOURCE_PARSER_VERSION);
  assert.ok(recordA.version.startsWith(HOST_SOURCE_PARSER_VERSION + ":"));
  assert.equal(recordA.normalizedText, [A_PARAS[0], A_PARAS[1], A_PARAS[2]].join("\n"));
  assert.ok(recordA.normalizedText.includes(A_PARAS[2]!), "the full body, including the tail, is versioned");
  assert.equal(recordA.claims.length, 2);
  assert.equal(recordA.quotes.length, 2);
  for (const span of recordA.quotes) {
    assert.equal(recordA.normalizedText.slice(span.start, span.end), span.text, "quote spans index the exact version");
  }
  assert.ok(recordA.quotes.some((span) => span.claimId === "claim-a-2"
    && span.text === "the sensor was recalibrated on Monday"));
  assert.equal(snapshot(env.store).byMeter.external_read.used, 3, "one search plus two reads");
  assert.equal(group.budgetRefs.length, 3);
});

test("W07 host adapter: timeouts and errors are source_error, complete emptiness is no_match, truncation keeps an incomplete cursor", async (t) => {
  const policy = basePolicy({ allowedOrigins: [ALPHA], allowedSourceIds: ["source-alpha"] });
  const query = { terms: ["Titan"], sourceTypes: ["page"] as const, origins: [ALPHA] };

  const timeoutSearch = ((params: { signal: AbortSignal }) => new Promise((_, reject) => {
    params.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  })) as unknown as HostWebSearch;
  const env = newStore(t);
  const timeout = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: timeoutSearch, read: async () => null, timeoutMs: 30 }),
    policy,
    meter: budgetSourceMeter(env.store, { jobId: "host-timeout" }),
    now: () => NOW,
    jobId: "host-timeout",
  }).check(makePlan({ query }), signal);
  assert.equal(timeout.search?.state, "source_error");
  assert.equal(timeout.search?.reason, "timeout");
  assert.equal(timeout.items[0]!.state, "source_error");
  assert.equal(timeout.items[0]!.reason, "timeout");
  assert.equal(timeout.items[0]!.record, null);
  assert.equal(timeout.items[0]!.usable, false);
  assert.ok(timeout.gap.some((entry) => entry.scope === "search" && entry.state === "source_error"));
  assert.equal(snapshot(env.store).byMeter.external_read.used, 1, "a timed-out search still consumes one unit");

  let errorCalls = 0;
  const errorSearch = (async () => {
    errorCalls += 1;
    throw new Error("synthetic search backend failure");
  }) as unknown as HostWebSearch;
  const errored = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: errorSearch, read: async () => null }), policy, now: () => NOW,
  }).check(makePlan({ query }), signal);
  assert.equal(errorCalls, 1);
  assert.equal(errored.search?.state, "source_error");
  assert.equal(errored.search?.reason, "search_failed");
  assert.notEqual(errored.search?.state, "no_match");
  assert.equal(errored.items[0]!.state, "source_error");
  assert.equal(errored.items[0]!.record, null);

  const emptySearch = (async () => ({ result: { results: [] } })) as unknown as HostWebSearch;
  const none = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: emptySearch, read: async () => null }), policy, now: () => NOW,
  }).check(makePlan({ query }), signal);
  assert.equal(none.search?.state, "no_match");
  assert.equal(none.items[0]!.state, "no_match");
  assert.equal(none.items[0]!.record, null);
  assert.equal(none.cursor, null);
  assert.equal(none.complete, true);

  let truncatedReads = 0;
  const truncatedSearch = (async () => ({
    result: { results: [{ url: URL_A, title: "Alpha" }], truncated: true, cursor: "page-2" },
  })) as unknown as HostWebSearch;
  const truncated = await new SourceRuntime({
    adapter: createHostSourceAdapter({
      search: truncatedSearch,
      read: async () => { truncatedReads += 1; return null; },
    }),
    policy, now: () => NOW,
  }).check(makePlan({ query }), signal);
  assert.equal(truncated.search?.state, "incomplete");
  assert.equal(truncated.search?.reason, "truncated");
  assert.equal(truncated.search?.truncated, true);
  assert.equal(truncated.search?.cursor, "page-2");
  assert.notEqual(truncated.cursor, null, "an incomplete search stores a resumable cursor");
  assert.equal(truncated.complete, false);
  assert.equal(truncatedReads, 0, "a truncated search is not treated as a complete candidate list");
  assert.ok(truncated.gap.some((entry) => entry.scope === "search" && entry.state === "incomplete"));

  // More rows than the requested count is also truncated: never no_match.
  let overReads = 0;
  const overSearch = (async () => ({
    result: { results: [{ url: URL_A, title: "Alpha" }, { url: "https://alpha.example.org/articles/a2", title: "second" }] },
  })) as unknown as HostWebSearch;
  const over = await new SourceRuntime({
    adapter: createHostSourceAdapter({
      search: overSearch, read: async () => { overReads += 1; return null; }, searchCount: 1,
    }),
    policy, now: () => NOW,
  }).check(makePlan({ query }), signal);
  assert.equal(over.search?.state, "incomplete");
  assert.equal(over.search?.reason, "truncated");
  assert.notEqual(over.cursor, null);
  assert.equal(over.complete, false);
  assert.equal(overReads, 0);

  // Caller abort rejects promptly even if the injected port ignores its signal.
  const controller = new AbortController();
  let sawAbort = false;
  const hangingSearch = ((params: { signal: AbortSignal }) => new Promise(() => {
    params.signal.addEventListener("abort", () => { sawAbort = true; }, { once: true });
  })) as unknown as HostWebSearch;
  const hanging = createHostSourceAdapter({ search: hangingSearch, read: async () => null, timeoutMs: 1_000 });
  const started = Date.now();
  const pending = hanging.search({
    terms: ["Titan"], sourceTypes: ["page"], origins: [ALPHA], applicableWindow: null, grantRevision: "g1",
  }, controller.signal);
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(pending);
  assert.equal(sawAbort, true);
  assert.ok(Date.now() - started < 500, "caller abort is observed without waiting for the adapter timeout");
});

test("W07 host adapter: read timeout, read_failed, canonical mismatch, truncation and excerpt-only reads never become found", async (t) => {
  const policy = basePolicy({
    allowedOrigins: [ALPHA], allowedSourceIds: ["source-alpha"], allowedTargets: [URL_A],
  });
  const plan = () => makePlan({
    query: undefined, targets: [{ canonicalUrl: URL_A, sourceType: "page" }],
  });
  const env = newStore(t);
  const meter = () => budgetSourceMeter(env.store, { jobId: "host-read" });

  const timeoutRead = ((_url: string, readSignal: AbortSignal) => new Promise((_, reject) => {
    readSignal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  })) as HostRead;
  const timedOut = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: async () => { throw new Error("unused"); }, read: timeoutRead, timeoutMs: 30 }),
    policy, meter: meter(), now: () => NOW, jobId: "host-read",
  }).check(plan(), signal);
  assert.equal(timedOut.items[0]!.state, "source_error");
  assert.equal(timedOut.items[0]!.reason, "timeout");
  assert.equal(timedOut.items[0]!.record, null);
  assert.equal(timedOut.cursor, null);

  const nullRead: HostRead = async () => null;
  const failed = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: async () => { throw new Error("unused"); }, read: nullRead }),
    policy, meter: meter(), now: () => NOW, jobId: "host-read",
  }).check(plan(), signal);
  assert.equal(failed.items[0]!.state, "source_error");
  assert.equal(failed.items[0]!.reason, "read_failed");
  assert.equal(failed.items[0]!.record, null);

  const wrongUrlRead: HostRead = async () => ({ url: URL_B, html: html(A_PARAS) });
  const mismatch = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: async () => { throw new Error("unused"); }, read: wrongUrlRead }),
    policy, now: () => NOW,
  }).check(plan(), signal);
  assert.equal(mismatch.items[0]!.state, "source_error");
  assert.equal(mismatch.items[0]!.reason, "canonical_mismatch");
  assert.equal(mismatch.items[0]!.record, null);

  const truncatedRead: HostRead = async () => ({
    url: URL_A, html: html(A_PARAS), truncated: true, cursor: "chunk-2", sourceId: "source-alpha",
  });
  const truncated = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: async () => { throw new Error("unused"); }, read: truncatedRead }),
    policy, now: () => NOW,
  }).check(plan(), signal);
  assert.equal(truncated.items[0]!.state, "incomplete");
  assert.equal(truncated.items[0]!.reason, "truncated");
  assert.equal(truncated.items[0]!.record, null);
  assert.notEqual(truncated.cursor, null);
  assert.equal(truncated.complete, false);

  // The W13 guardedRead prototype returns only a title/excerpt. That is not
  // the full body and must never become a found/unchanged version.
  const excerptOnly: HostRead = async () => ({
    url: URL_A, title: "Alpha Titan report", excerpt: A_PARAS[0], sourceId: "source-alpha",
  });
  const excerpt = await new SourceRuntime({
    adapter: createHostSourceAdapter({ search: async () => { throw new Error("unused"); }, read: excerptOnly }),
    policy, now: () => NOW,
  }).check(plan(), signal);
  assert.equal(excerpt.items[0]!.state, "incomplete");
  assert.equal(excerpt.items[0]!.reason, "truncated");
  assert.equal(excerpt.items[0]!.record, null);
  assert.equal(excerpt.items[0]!.usable, false);
  assert.equal(excerpt.complete, false);
});

test("W07 host adapter: denied, out-of-scope and private terms are refused before any host I/O; unknown dynamic candidates are never read", async () => {
  let searchCalls = 0;
  let readCalls = 0;
  const readingSearch = (async () => {
    searchCalls += 1;
    return { result: { results: [] } };
  }) as unknown as HostWebSearch;
  const readingRead: HostRead = async (url) => {
    readCalls += 1;
    return { url, html: html(A_PARAS), claims: [], sourceId: "source-alpha" };
  };
  const direct = createHostSourceAdapter({
    search: readingSearch,
    read: readingRead,
    allowedOrigins: [ALPHA],
    allowedSourceTypes: ["page"],
    allowedSourceIds: ["source-alpha"],
    allowedTerms: ["Titan"],
    privateOwnerText: ["secret owner phrase"],
  });
  const query = {
    terms: ["Titan"], sourceTypes: ["page"] as const, origins: [ALPHA], applicableWindow: null, grantRevision: "g1",
  };
  assert.deepEqual(await direct.search({ ...query, origins: [BETA] }, signal),
    { ok: false, reason: "out_of_scope_source", retryable: false });
  assert.deepEqual(await direct.search({ ...query, terms: ["Other"] }, signal),
    { ok: false, reason: "term_not_allowed", retryable: false });
  assert.deepEqual(await direct.search({ ...query, terms: ["owner phrase"] }, signal),
    { ok: false, reason: "private_owner_text", retryable: false });
  assert.deepEqual(await direct.search({ ...query, terms: [] }, signal),
    { ok: false, reason: "empty_query", retryable: false });
  assert.deepEqual(await direct.read({
    canonicalUrl: "https://alpha.example.org/private/x", sourceType: "page", sourceId: "source-alpha",
    purpose: "read", roundId: "r1",
  }, signal), { ok: false, reason: "private_path", retryable: false });
  assert.deepEqual(await direct.read({
    canonicalUrl: URL_B, sourceType: "page", sourceId: "source-alpha", purpose: "read", roundId: "r1",
  }, signal), { ok: false, reason: "out_of_scope_source", retryable: false });
  assert.deepEqual(await direct.read({
    canonicalUrl: URL_A, sourceType: "page", sourceId: "source-other", purpose: "read", roundId: "r1",
  }, signal), { ok: false, reason: "source_not_allowed", retryable: false });
  assert.deepEqual(await direct.read({
    canonicalUrl: URL_A, sourceType: "release", sourceId: "source-alpha", purpose: "read", roundId: "r1",
  }, signal), { ok: false, reason: "unsupported_source_type", retryable: false });
  assert.equal(searchCalls, 0, "no refused query reached the host search port");
  assert.equal(readCalls, 0, "no refused read reached the host reader");
  const allowedRead = await direct.read({
    canonicalUrl: URL_A, sourceType: "page", sourceId: "source-alpha", purpose: "read", roundId: "r1",
  }, signal);
  assert.equal(allowedRead.ok, true);
  assert.equal(readCalls, 1);

  const deniedGrant = createHostSourceAdapter({
    search: readingSearch, read: readingRead, checkGrant: () => ({ allowed: false, reason: "grant_expired" }),
  });
  assert.deepEqual(await deniedGrant.search(query, signal),
    { ok: false, reason: "grant_expired", retryable: false });
  assert.equal(searchCalls, 0, "a denied grant refuses before any host search I/O");

  // Through the W07 policy/runtime: a private term and an unlisted term are
  // refused before adapter I/O; an unknown dynamic candidate is never read.
  let policySearchCalls = 0;
  let policyReadCalls = 0;
  const dynamicSearch = (async () => {
    policySearchCalls += 1;
    return {
      result: {
        results: [
          { url: URL_A, title: "Alpha Titan report" },
          { url: URL_C, title: "Unknown Gamma Titan report" },
        ],
      },
    };
  }) as unknown as HostWebSearch;
  const dynamicRead: HostRead = async (url) => {
    policyReadCalls += 1;
    return { url, html: html(A_PARAS), claims: [], sourceId: "source-alpha" };
  };
  const identifyA = (input: { canonicalUrl: string; origin: string }): HostSourceMetadata | null =>
    input.canonicalUrl === URL_A
      ? {
        sourceId: "source-alpha", publisher: "Alpha News", originFamily: "fam-alpha", lineage: "original",
        sourceType: "page", publishedAt: NOW - HOUR, applicableAt: NOW - HOUR, identityVerified: true,
      }
      : null;
  const adapter = createHostSourceAdapter({
    search: dynamicSearch,
    read: dynamicRead,
    identify: identifyA,
    allowedOrigins: [ALPHA, GAMMA],
    allowedSourceTypes: ["page"],
    allowedTerms: ["Titan", "owner phrase"],
    privateOwnerText: ["secret owner phrase"],
  });
  const policy = basePolicy({
    allowedOrigins: [ALPHA, GAMMA], allowedSourceIds: ["source-alpha"], allowedTargets: [],
    allowedTerms: ["Titan", "owner phrase"], privateOwnerText: ["secret owner phrase"],
  });
  const runtime = new SourceRuntime({ adapter, policy, now: () => NOW });
  const group = await runtime.check(makePlan({
    query: { terms: ["Titan"], sourceTypes: ["page"], origins: [ALPHA, GAMMA] },
  }), signal);
  assert.equal(policySearchCalls, 1);
  assert.deepEqual(policyReadCalls, 1, "only the verified candidate is read");
  assert.deepEqual(group.items.map((item) => [item.state, item.canonicalUrl]), [["found", URL_A]]);
  const candidateA = group.candidates.find((entry) => entry.candidate.canonicalUrl === URL_A);
  const candidateC = group.candidates.find((entry) => entry.candidate.canonicalUrl === URL_C);
  assert.equal(candidateA?.verified, true);
  assert.equal(candidateA?.read, true);
  assert.equal(candidateC?.verified, false, "unknown dynamic source stays unverified");
  assert.equal(candidateC?.read, false);
  assert.equal(candidateC?.reason, "source_unverified");
  assert.equal(candidateC?.candidate.identityVerified, false);
  assert.equal(group.complete, false);
  assert.ok(group.gap.some((entry) => entry.scope === "candidate" && entry.target === URL_C
    && entry.state === "incomplete" && entry.reason === "source_unverified"));

  const privateQuery = await runtime.check(makePlan({
    query: { terms: ["owner phrase"], sourceTypes: ["page"], origins: [ALPHA, GAMMA] },
  }), signal);
  assert.equal(privateQuery.search?.state, "source_error");
  assert.equal(privateQuery.search?.reason, "private_owner_text");
  assert.ok(privateQuery.refusals.some((entry) => entry.stage === "query" && entry.reason === "private_owner_text"
    && entry.beforeAdapterIo === true));
  assert.equal(policySearchCalls, 1, "the private query reached no adapter");
  const unlistedQuery = await runtime.check(makePlan({
    query: { terms: ["Other"], sourceTypes: ["page"], origins: [ALPHA, GAMMA] },
  }), signal);
  assert.equal(unlistedQuery.search?.state, "source_error");
  assert.equal(unlistedQuery.search?.reason, "term_not_allowed");
  assert.equal(policySearchCalls, 1, "the unlisted term reached no adapter");
});

test("W07 host adapter: repost origin-family metadata is preserved and same-family reposts count as one support", async () => {
  const readRepost: HostRead = async (url) => {
    if (url === URL_B) {
      return {
        url, html: html(B_PARAS), claims: B_CLAIMS, sourceId: "source-beta", publisher: "Beta News",
        publishedAt: NOW - HOUR, applicableAt: NOW - HOUR,
      };
    }
    return {
      url,
      html: html(url === URL_A ? A_PARAS : C_PARAS),
      claims: url === URL_A ? A_CLAIMS : [],
      sourceId: url === URL_A ? "source-alpha" : "source-gamma",
      publisher: url === URL_A ? "Alpha News" : "Gamma Wire",
      role: "repost",
      lineage: "repost",
      originFamily: "fam-wire",
      originalUrl: "https://origin.example.org/articles/original",
      publishedAt: NOW - HOUR,
      applicableAt: NOW - HOUR,
    };
  };
  const adapter = createHostSourceAdapter({
    search: (async () => ({ result: { results: [] } })) as unknown as HostWebSearch,
    read: readRepost,
  });
  const runtime = new SourceRuntime({
    adapter,
    policy: basePolicy({
      allowedOrigins: [ALPHA, BETA, GAMMA],
      allowedSourceIds: ["source-alpha", "source-beta", "source-gamma"],
      allowedTargets: [URL_A, URL_B, URL_C],
    }),
    now: () => NOW,
  });
  const group = await runtime.check(makePlan({
    query: undefined,
    targets: [
      { canonicalUrl: URL_A, sourceType: "page" },
      { canonicalUrl: URL_C, sourceType: "page" },
      { canonicalUrl: URL_B, sourceType: "page" },
    ],
  }), signal);
  assert.deepEqual(group.items.map((item) => item.state), ["found", "found", "found"]);
  const [recordA, recordC, recordB] = group.items.map((item) => item.record!) as [SourceRecord, SourceRecord, SourceRecord];
  for (const record of [recordA, recordC]) {
    assert.equal(record.originFamily, "fam-wire");
    assert.equal(record.lineage, "repost");
    assert.equal(record.role, "repost");
    assert.equal(record.originalUrl, "https://origin.example.org/articles/original");
  }
  assert.equal(recordB.originFamily, null);
  assert.equal(recordB.lineage, "unknown");
  const summary = summarizeIndependence([recordA, recordC, recordB], { domain: "health" });
  assert.deepEqual(summary.families, ["fam-wire"]);
  assert.equal(summary.independentSupports, 1, "two same-family reposts count once; an unknown origin adds none");
  assert.equal(summary.unknownOriginCount, 1);
  assert.equal(summary.entries.length, 3);
  assert.equal(summary.entries[2]!.independent, false);
  assert.equal(summary.entries[0]!.lineage, "repost");
});

test("W07 host adapter: tail-only change, removed quote, parser change and pre-publication recheck use the full body", async (t) => {
  let body = html(A_PARAS);
  let parserVersion = "host-parser-v1";
  let claims: readonly { readonly id: string; readonly text: string; readonly quote: string }[] = A_CLAIMS;
  let readCalls = 0;
  const read: HostRead = async (url) => {
    readCalls += 1;
    return {
      url, html: body, claims, sourceId: "source-alpha", publisher: "Alpha News",
      role: "publisher", lineage: "original", originFamily: "fam-alpha",
      publishedAt: NOW - HOUR, applicableAt: NOW - HOUR, parserVersion,
    };
  };
  const adapter = createHostSourceAdapter({
    search: (async () => ({ result: { results: [] } })) as unknown as HostWebSearch,
    read,
  });
  const env = newStore(t);
  const policy = basePolicy({ allowedOrigins: [ALPHA], allowedSourceIds: ["source-alpha"], allowedTargets: [URL_A] });
  const runtime = new SourceRuntime({
    adapter, policy, meter: budgetSourceMeter(env.store, { jobId: "host-pub" }), now: () => NOW, jobId: "host-pub",
  });
  const first = await runtime.check(makePlan({
    query: undefined, targets: [{ canonicalUrl: URL_A, sourceType: "page" }],
  }), signal);
  assert.equal(first.items[0]!.state, "found");
  const known = first.items[0]!.record!;
  assert.equal(known.version, `host-parser-v1:${known.contentFingerprint}`);
  assert.ok(known.normalizedText.endsWith(A_PARAS[2]!));

  const recheck = prePublicationRecheck(runtime);
  const verified = await recheck(known, signal, { roundId: "host-check-1" });
  assert.equal(verified.state, "unchanged");
  assert.equal(verified.decision, "verified");
  assert.equal(verified.usable, true);
  assert.equal(verified.invalidatesDraft, false);
  assert.equal(readCalls, 2, "the pre-publication re-read is a fresh adapter read");
  assert.equal(snapshot(env.store).byMeter.external_read.used, 2);

  // Tail-only substantive edit: the first paragraph is unchanged, the version is not.
  const tailParagraph = A_PARAS[2]!.replace("three sites", "four sites");
  body = html([A_PARAS[0], A_PARAS[1], tailParagraph]);
  const changed = await recheck(known, signal, { roundId: "host-check-2" });
  assert.equal(changed.state, "found");
  assert.equal(changed.decision, "changed");
  assert.equal(changed.reason, "substantive_change");
  assert.equal(changed.usable, false);
  assert.equal(changed.invalidatesDraft, true);
  assert.notEqual(changed.record!.version, known.version);
  assert.ok(changed.record!.normalizedText.startsWith(A_PARAS[0]!), "the first paragraph alone did not decide the change");
  assert.ok(changed.record!.normalizedText.includes("four sites"));
  for (const span of changed.record!.quotes) {
    assert.equal(changed.record!.normalizedText.slice(span.start, span.end), span.text);
  }

  // Removed cited sentence: the old draft quote is gone from the new version.
  body = html([A_PARAS[0], A_PARAS[1], "Additional tail detail: the public log lists three sites."]);
  claims = [A_CLAIMS[0]!];
  const removed = await recheck(known, signal, {
    roundId: "host-check-3", requiredQuotes: ["the sensor was recalibrated on Monday"],
  });
  assert.equal(removed.state, "found");
  assert.equal(removed.decision, "changed");
  assert.equal(removed.reason, "quote_removed");
  assert.equal(removed.usable, false);
  assert.equal(removed.invalidatesDraft, true);
  assert.equal(locateQuote(removed.record!.normalizedText, "the sensor was recalibrated on Monday"), null);

  // Parser-version change makes the old record incomparable, not unchanged.
  body = html(A_PARAS);
  claims = A_CLAIMS;
  parserVersion = "host-parser-v2";
  const invalid = await recheck(known, signal, { roundId: "host-check-4" });
  assert.equal(invalid.state, "source_error");
  assert.equal(invalid.decision, "invalid");
  assert.equal(invalid.reason, "parser_incomparable");
  assert.equal(invalid.usable, false);
  assert.equal(invalid.invalidatesDraft, true);
  assert.equal(invalid.record, null);
  assert.equal(readCalls, 5);
  assert.equal(snapshot(env.store).byMeter.external_read.used, 5, "every recheck is separately metered");
});

test("W07 host adapter: an in-flight grant expiry is revoked and host-returned content is discarded", async (t) => {
  const env = newStore(t);
  const book = new ControlBook(env.store, { now: env.now });
  const granted = book.grant({
    target: "Q", purpose: "research",
    evidence: { eventId: "seed:host:Q:research", quote: "授权 Q research" },
    expiresAt: env.clock.at + 1_000,
  });
  assert.equal(granted.result, "applied");
  const read: HostRead = async (url) => {
    env.clock.at += 2_000; // the research grant expires while the host read is in flight
    return {
      url, html: html(A_PARAS), claims: A_CLAIMS, sourceId: "source-alpha",
      lineage: "original", originFamily: "fam-alpha", parserVersion: "host-parser-v1",
    };
  };
  const adapter = createHostSourceAdapter({
    search: (async () => ({ result: { results: [] } })) as unknown as HostWebSearch,
    read,
  });
  const runtime = new SourceRuntime({
    adapter,
    policy: basePolicy({
      allowedOrigins: [ALPHA], allowedSourceIds: ["source-alpha"], allowedTargets: [URL_A],
      evaluateGrant: controlBookGrant(book), now: env.now,
    }),
    now: env.now,
  });
  const group = await runtime.check(makePlan({
    query: undefined, targets: [{ canonicalUrl: URL_A, sourceType: "page" }],
  }), signal);
  assert.equal(group.items[0]!.state, "revoked");
  assert.equal(group.items[0]!.reason, "grant_expired");
  assert.equal(group.items[0]!.record, null, "no host-returned content is accepted after revocation");
  assert.equal(group.items[0]!.usable, false);
  assert.equal(group.items[0]!.invalidatesDraft, true);
  assert.ok(group.gap.some((entry) => entry.scope === "article" && entry.state === "revoked"));
});
