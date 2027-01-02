import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, InterestBook, LayerStore, ResearchBook,
  buildPublicResearchCatalog, createCatalogRegistrationPlan,
  type ControlCatalog, type PublicResearchCatalog, type ResearchRules, type ResearchSourceProvider,
} from "../core/index.ts";
import { ensureBudget, usage } from "../core/budget/index.ts";
import { fixedClock, newStore } from "../core/test/store-support.ts";
import { prePublicationRecheck } from "../src/research.ts";
import {
  SourcePolicy, SourceRuntime, budgetSourceMeter, controlBookGrant, createGuardedFullTextRead, createHostSourceAdapter,
  type FullTextClaimExtractionInput, type FullTextFetch, type FullTextFetchRequest, type HostSourceMetadata,
  type HostWebSearch, type RawSourceClaim, type SourceCheckPlan,
} from "../src/sources/index.ts";

const HOUR = 3_600_000;
const FI = Date.parse("2027-01-04T02:00:00Z");
const ALPHA = "https://alpha.example.org";
const BETA = "https://beta.example.org";
const TERM_RELEASE = "project-alpha release notes";
const TERM_SECURITY = "project-alpha security advisories";
const TERM_A = "project-alpha release timeline";
const TERM_B = "project-alpha deployment notice";
const CLAIM_RELEASE = "Project Alpha 2.1 is stable";
const CLAIM_SECURITY = "Project Alpha advisory A-1 is published";
const CLAIM_A = "Project Alpha 2.1 shipped on Monday";
const CLAIM_B = "Project Alpha 2.1 uses the new signer";
const OWNER_RELEASE = "请查一下公开项目甲的发布说明更新，先别推送";
const OWNER_SECURITY = "请查一下公开项目甲的安全公告更新，先别推送";
const OWNER_A = "请查一下公开项目甲的时间线说明，先别推送";
const OWNER_B = "请查一下公开项目甲的部署通知，先别推送";
const signal = new AbortController().signal;

const W03_CATALOG: ControlCatalog = {
  targets: [
    { id: "project-alpha-release" }, { id: "project-alpha-security" },
    { id: "project-alpha-timeline" }, { id: "project-alpha-deploy" },
  ],
  globalTargets: [], newSlots: [],
};

function makeCatalog(options: { sameEvent?: boolean } = {}): PublicResearchCatalog {
  if (options.sameEvent) {
    return buildPublicResearchCatalog({
      targets: [
        {
          targetId: "project-alpha-timeline", label: "Project Alpha release timeline",
          hypothesis: "Project Alpha 2.1 shipped on Monday", claims: [{ claimRef: "c1", text: CLAIM_A }],
          singleSourceOk: true,
        },
        {
          targetId: "project-alpha-deploy", label: "Project Alpha deployment notice",
          hypothesis: "Project Alpha 2.1 uses the new signer", claims: [{ claimRef: "c1", text: CLAIM_B }],
          singleSourceOk: true,
        },
      ],
      publicScope: [TERM_A, TERM_B],
      sources: [
        { topic: "project-alpha release timeline", origin: ALPHA, query: "timeline" },
        { topic: "project-alpha deployment notice", origin: ALPHA, query: "deploy" },
      ],
    });
  }
  return buildPublicResearchCatalog({
    targets: [
      {
        targetId: "project-alpha-release", label: "Project Alpha release notes",
        hypothesis: "Project Alpha 2.1 is publicly described as stable",
        claims: [{ claimRef: "c1", text: CLAIM_RELEASE }],
      },
      {
        targetId: "project-alpha-security", label: "Project Alpha security advisories",
        hypothesis: "Project Alpha publishes verifiable security advisories",
        claims: [{ claimRef: "c1", text: CLAIM_SECURITY }],
        // The official source's role is scoped to this public question domain.
        domain: "project-alpha-security",
      },
    ],
    publicScope: [TERM_RELEASE, TERM_SECURITY],
    sources: [
      { topic: "project-alpha release notes", origin: ALPHA, query: "release note" },
      { topic: "project-alpha security advisories", origin: BETA, query: "advisory" },
    ],
  });
}

function html(paragraphs: readonly string[]): string {
  return '<!doctype html><html><head><title>Project Alpha fixture</title>'
    + '<meta property="article:published_time" content="' + new Date(FI - HOUR).toISOString() + '">'
    + "</head><body><article>"
    + paragraphs.map((paragraph) => "<p>" + paragraph + "</p>").join("")
    + "</article><footer>site navigation</footer></body></html>";
}

function metaFor(url: string, sourceId: string | undefined, family: string | null, extra: Partial<HostSourceMetadata> = {}): HostSourceMetadata {
  return {
    ...(sourceId !== undefined ? { sourceId } : {}),
    publisher: sourceId ?? "unknown", role: "publisher", lineage: "original",
    originFamily: family, sourceType: "page", publishedAt: FI - HOUR, applicableAt: FI - HOUR,
    identityVerified: sourceId !== undefined,
    ...extra,
  };
}

interface Fixture {
  readonly pages: Map<string, { html?: string; status?: number; contentType?: string; finalUrl?: string }>;
  readonly metadata: Map<string, HostSourceMetadata>;
  readonly fetchCalls: FullTextFetchRequest[];
  readonly searchCalls: { args: { query: string; count: number } }[];
  readonly fetchPort: FullTextFetch;
  readonly search: HostWebSearch;
  readonly extractor: (input: FullTextClaimExtractionInput) => readonly RawSourceClaim[];
  readonly read: ReturnType<typeof createGuardedFullTextRead>;
}

function makeFixture(options: { release?: readonly string[]; security?: readonly string[]; sameEvent?: boolean }): Fixture {
  const pages = new Map<string, { html?: string; status?: number; contentType?: string; finalUrl?: string }>();
  const metadata = new Map<string, HostSourceMetadata>();
  const fetchCalls: FullTextFetchRequest[] = [];
  const searchCalls: { args: { query: string; count: number } }[] = [];
  const fetchPort: FullTextFetch = async (request) => {
    fetchCalls.push(request);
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
  const extractor = (input: FullTextClaimExtractionInput): readonly RawSourceClaim[] => {
    const claims: RawSourceClaim[] = [];
    for (const claim of [CLAIM_RELEASE, CLAIM_SECURITY, CLAIM_A, CLAIM_B]) {
      if (input.text.includes("refutes: " + claim)) {
        claims.push({ id: "refute:" + claim, text: "refutes: " + claim, quote: "refutes: " + claim });
      } else if (input.text.includes(claim)) {
        claims.push({ id: "claim:" + claim, text: claim, quote: claim });
      }
    }
    return claims;
  };
  const search = (async (params: { args: { query: string; count: number } }) => {
    searchCalls.push({ args: { ...params.args } });
    const query = params.args.query;
    let urls: readonly string[] = [];
    if (options.sameEvent) urls = options.release ?? [];
    else if (query.startsWith(TERM_RELEASE)) urls = options.release ?? [];
    else if (query.startsWith(TERM_SECURITY)) urls = options.security ?? [];
    else if (query.startsWith(TERM_A)) urls = options.release ?? [];
    else if (query.startsWith(TERM_B)) urls = options.security ?? [];
    return { result: { results: urls.map((url) => ({ url })), truncated: false } };
  }) as unknown as HostWebSearch;
  const read = createGuardedFullTextRead({
    fetch: fetchPort, parserVersion: "e-host-parser-v1", now: () => FI,
    metadata: (url) => metadata.get(url) ?? null, extractClaims: extractor,
  });
  return { pages, metadata, fetchCalls, searchCalls, fetchPort, search, extractor, read };
}

function sourceProvider(
  store: LayerStore, controls: ControlBook, fixture: Fixture, now: () => number,
): ResearchSourceProvider {
  return (context) => ({
    async check(plan, stepSignal) {
      const adapter = createHostSourceAdapter({
        search: fixture.search, read: fixture.read,
        identify: (input) => fixture.metadata.get(input.canonicalUrl) ?? null,
        parserVersion: "e-host-parser-v1", now,
        allowedOrigins: context.plan.origins, allowedSourceTypes: context.plan.sourceTypes,
        allowedSourceIds: context.plan.sourceIds, allowedTerms: context.plan.terms,
        privateOwnerText: [], searchCount: 5,
      });
      const policy = new SourcePolicy({
        subject: plan.subject, grantRevision: plan.grantRevision, grantTarget: context.grantTarget,
        allowedTerms: context.plan.terms, allowedSourceTypes: context.plan.sourceTypes,
        allowedOrigins: context.plan.origins, allowedSourceIds: context.plan.sourceIds,
        allowedTargets: context.plan.targets.map((target) => target.canonicalUrl),
        readWindow: context.plan.readWindow, applicableWindow: context.plan.applicableWindow,
        evaluateGrant: controlBookGrant(controls), now,
      });
      const runtime = new SourceRuntime({
        adapter, policy, meter: budgetSourceMeter(store, {}), now, jobId: context.invocationId,
      });
      return runtime.check(plan as unknown as SourceCheckPlan, stepSignal);
    },
  });
}

function makeRig(t: TestContext, options: {
  catalog: PublicResearchCatalog; fixture: Fixture; rules?: Partial<ResearchRules>;
}) {
  const env = newStore(t, { clock: fixedClock(FI) });
  env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const build = (store: LayerStore) => {
    const controls = new ControlBook(store, { now: env.now });
    const interests = new InterestBook(store, { now: env.now });
    const book = new ResearchBook(store, {
      now: env.now, controls, interests,
      sources: sourceProvider(store, controls, options.fixture, env.now),
      registrationPlan: createCatalogRegistrationPlan(options.catalog),
      registrationHolder: "e-plugin-test", rules: options.rules,
    });
    return { controls, interests, book };
  };
  return { ...env, ...build(env.store) };
}

function delegate(controls: ControlBook, now: number, target: string, text: string) {
  return controls.observe({
    sourceNamespace: "pet", sourceMessageId: "msg:" + target + ":" + now,
    contentFingerprint: "fp:" + target + ":" + now, receivedAt: now, text,
    incidentId: "inc:" + target + ":" + now, catalog: W03_CATALOG,
    delegations: [{ target, purpose: "research", quote: text, term: "short" }],
  });
}

function budgetOf(store: LayerStore) {
  return store.transaction((tx) => usage(tx));
}

function count(store: LayerStore, sql: string): number {
  return Number((store.db.prepare(sql).get() as { n: number }).n);
}

test("E step2 integrated: two real W03 delegations become distinct public plans; the host search stub, guarded full text and scripted extractor feed independent evidence; refutation wins, single-family/unverified stays non-assertive; per-document pre-publication recheck; no opening", async (t) => {
  const URL_R1 = ALPHA + "/release/support-1";
  const URL_R2 = ALPHA + "/release/support-2";
  const URL_RC = ALPHA + "/release/correction";
  const URL_S1 = BETA + "/advisory/a-1";
  const URL_S2 = BETA + "/advisory/a-1-repost";
  const URL_SR = BETA + "/advisory/rumor";
  const fixture = makeFixture({
    release: [URL_R1, URL_R2, URL_RC],
    security: [URL_S1, URL_S2, URL_SR],
  });
  for (const [url, body] of [
    [URL_R1, [CLAIM_RELEASE, "Release note body: the 2.1 build is recorded as stable."]],
    [URL_R2, [CLAIM_RELEASE, "Second release note body: the stable channel lists 2.1."]],
    [URL_RC, ["refutes: " + CLAIM_RELEASE, "Correction body: the 2.1 build is not stable and the earlier note is withdrawn."]],
    [URL_S1, [CLAIM_SECURITY, "Advisory body: A-1 affects a public component."]],
    [URL_S2, ["Repost: " + CLAIM_SECURITY, "Repost body: same origin family as the advisory."]],
    [URL_SR, [CLAIM_SECURITY, "Rumour body from an unknown publisher."]],
  ] as const) {
    fixture.pages.set(url, { html: html([...body]) });
  }
  fixture.metadata.set(URL_R1, metaFor(URL_R1, "source-release-1", "fam-release-1"));
  fixture.metadata.set(URL_R2, metaFor(URL_R2, "source-release-2", "fam-release-2"));
  fixture.metadata.set(URL_RC, metaFor(URL_RC, "source-release-correction", "fam-release-correction"));
  fixture.metadata.set(URL_S1, metaFor(URL_S1, "source-security-1", "fam-security", {
    role: "official", roleScope: ["project-alpha-security"],
  }));
  fixture.metadata.set(URL_S2, metaFor(URL_S2, "source-security-repost", "fam-security", {
    role: "repost", lineage: "repost", originalUrl: URL_S1,
  }));
  fixture.metadata.set(URL_SR, metaFor(URL_SR, undefined, null, {
    publisher: "unknown", role: "unknown", lineage: "unknown", identityVerified: false,
  }));

  const rig = makeRig(t, {
    catalog: makeCatalog(), fixture, rules: { maxReadsPerRound: 4 },
  });
  const t0 = rig.clock.at;
  assert.equal(delegate(rig.controls, t0, "project-alpha-release", OWNER_RELEASE).results[0]?.result, "applied");
  assert.equal(delegate(rig.controls, t0, "project-alpha-security", OWNER_SECURITY).results[0]?.result, "applied");
  assert.equal(rig.controls.registrations().length, 2);

  const cycle = await rig.book.cycle();
  assert.equal(cycle.wake, "processed");
  assert.deepEqual(cycle.registrations?.map((entry) => entry.outcome), ["registered", "registered"], JSON.stringify(cycle.registrations));
  assert.equal(rig.book.questions().length, 2);
  const idR = rig.book.delegationQuestionId("project-alpha-release");
  const idS = rig.book.delegationQuestionId("project-alpha-security");
  const qR = rig.book.question(idR)!;
  const qS = rig.book.question(idS)!;
  // Per-question plans are distinct and public; before the read they held no
  // discovered facts (documents/evidence only exist after the source steps).
  assert.deepEqual([...qR.sourcePlan.terms], [TERM_RELEASE]);
  assert.deepEqual([...qR.sourcePlan.origins], [ALPHA]);
  assert.deepEqual([...qS.sourcePlan.terms], [TERM_SECURITY]);
  assert.deepEqual([...qS.sourcePlan.origins], [BETA]);
  assert.notEqual(qR.planRevision, qS.planRevision);

  // The real host search stub got the exact per-question public query/count;
  // no owner sentence, no extra query fields.
  assert.equal(fixture.searchCalls.length, 2);
  const searchR = fixture.searchCalls.find((call) => call.args.query.startsWith(TERM_RELEASE))!;
  const searchS = fixture.searchCalls.find((call) => call.args.query.startsWith(TERM_SECURITY))!;
  assert.deepEqual({ ...searchR.args }, { query: TERM_RELEASE + " site:alpha.example.org", count: 5 });
  assert.deepEqual({ ...searchS.args }, { query: TERM_SECURITY + " site:beta.example.org", count: 5 });
  for (const call of fixture.searchCalls) {
    assert.equal(JSON.stringify(call.args).includes("请查一下"), false);
  }

  // Per-document full-text reads: all three release documents and both real
  // security documents are fetched by exact canonical URL; the unknown
  // publisher hit is never fetched.
  const fetched = fixture.fetchCalls.map((call) => call.url);
  assert.deepEqual([...new Set(fetched)].sort(), [URL_R1, URL_R2, URL_RC, URL_S1, URL_S2].sort());
  assert.equal(fetched.includes(URL_SR), false);
  assert.equal(fixture.fetchCalls.every((call) => call.requireHttps && call.maxRedirects === 0 && call.pinDns), true);

  // Release: two independent supporting families plus one independent refuting
  // family. Refutation wins; the finding is never rendered as support.
  const claimR = rig.book.claims(idR)[0]!;
  assert.equal(claimR.status, "refute");
  assert.deepEqual([...claimR.independentFamilies].sort(), ["fam-release-1", "fam-release-2"]);
  assert.equal(rig.book.question(idR)!.status, "closed");
  const findingR = rig.book.findings(idR, { currentOnly: true })[0]!;
  assert.match(findingR.summary, /c1 refute: Project Alpha 2\.1 is stable/);
  assert.equal(findingR.summary.includes("c1 support:"), false);
  const evidenceR = rig.book.evidence(idR, { currentOnly: true });
  assert.deepEqual(evidenceR.map((link) => link.canonicalUrl).sort(), [URL_R1, URL_R2, URL_RC].sort());
  assert.equal(evidenceR.filter((link) => link.verdict === "refutes").length, 1);
  assert.equal(evidenceR.filter((link) => link.verdict === "supports").length, 2);
  assert.ok(evidenceR.every((link) => link.quote !== null && link.version.length > 0));

  // Security: the reprint shares the official source's family and counts once;
  // one family is only `partial`, so no assertive support/finding of support,
  // and the question stays open/waiting with the unverified-publisher gap.
  const claimS = rig.book.claims(idS)[0]!;
  assert.equal(claimS.status, "partial");
  assert.deepEqual([...claimS.independentFamilies], ["fam-security"]);
  assert.equal(rig.book.question(idS)!.status, "waiting");
  const findingS = rig.book.findings(idS, { currentOnly: true })[0]!;
  assert.match(findingS.summary, /c1 partial: Project Alpha advisory A-1 is published/);
  assert.equal(findingS.summary.includes("c1 support:"), false);
  const evidenceS = rig.book.evidence(idS, { currentOnly: true });
  assert.deepEqual(evidenceS.map((link) => link.canonicalUrl).sort(), [URL_S1, URL_S2].sort());
  assert.equal(evidenceS.some((link) => link.canonicalUrl === URL_SR), false);
  assert.ok(rig.book.gaps(idS, { openOnly: true }).some((gap) =>
    gap.scope === "candidate" && gap.target === URL_SR && gap.reason === "source_unverified"));
  // Per-question isolation: no release evidence/URL on the security question
  // and vice versa.
  assert.equal(evidenceS.some((link) => link.canonicalUrl.startsWith(ALPHA)), false);
  assert.equal(evidenceR.some((link) => link.canonicalUrl.startsWith(BETA)), false);
  assert.equal(count(rig.store, "SELECT count(*) AS n FROM research_document WHERE state = 'current'"), 5);
  assert.equal(count(rig.store, "SELECT count(*) AS n FROM research_source_plan"), 2);

  // Budget and only-check-no-push: 2 searches + 5 reads, zero opening spend,
  // zero opening candidate/proposal rows.
  const used = budgetOf(rig.store);
  assert.equal(used.byMeter.external_read.used, 7);
  assert.equal(used.byMeter.opening_model.used, 0);
  assert.equal(used.byMeter.opening_attempt.used, 0);
  assert.equal(used.byMeter.research_model.used, 0);
  for (const table of ["opening_candidate", "opening_proposal", "opening_attempt_link"]) {
    const exists = count(rig.store, "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = '" + table + "'");
    if (exists > 0) assert.equal(count(rig.store, "SELECT count(*) AS n FROM " + table), 0, table);
  }

  // Authoritative per-document pre-publication re-read through src/research.ts.
  // Fetch the exact records first via a controlled read, then recheck each
  // document: changing one tail invalidates only that draft.
  const recheckPolicy = new SourcePolicy({
    subject: "publication", grantRevision: "publication", grantTarget: "project-alpha-release",
    allowedTerms: [TERM_RELEASE], allowedSourceTypes: ["page"], allowedOrigins: [ALPHA],
    allowedSourceIds: ["source-release-1", "source-release-2"],
    allowedTargets: [URL_R1, URL_R2], evaluateGrant: controlBookGrant(rig.controls), now: rig.now,
  });
  const recheckAdapter = createHostSourceAdapter({
    search: fixture.search, read: fixture.read,
    identify: (input) => fixture.metadata.get(input.canonicalUrl) ?? null,
    parserVersion: "e-host-parser-v1", now: rig.now,
    allowedOrigins: [ALPHA], allowedSourceTypes: ["page"],
    allowedSourceIds: ["source-release-1", "source-release-2"], allowedTerms: [TERM_RELEASE],
    privateOwnerText: [], searchCount: 5,
  });
  const recheckRuntime = new SourceRuntime({
    adapter: recheckAdapter, policy: recheckPolicy, meter: budgetSourceMeter(rig.store, { jobId: "e-publication-recheck" }),
    now: rig.now, jobId: "e-publication-recheck",
  });
  const recordR1 = await recheckRuntime.read({
    roundId: "r-record-1", canonicalUrl: URL_R1, sourceType: "page", sourceId: "source-release-1", provenance: "known",
  }, signal);
  const recordR2 = await recheckRuntime.read({
    roundId: "r-record-2", canonicalUrl: URL_R2, sourceType: "page", sourceId: "source-release-2", provenance: "known",
  }, signal);
  assert.equal(recordR1.state, "found");
  assert.equal(recordR2.state, "found");
  const recheck = prePublicationRecheck(recheckRuntime);
  const verifiedR1 = await recheck(recordR1.record!, signal, { roundId: "pub-1", requiredQuotes: [CLAIM_RELEASE] });
  assert.equal(verifiedR1.decision, "verified");
  assert.equal(verifiedR1.usable, true);
  fixture.pages.set(URL_R2, {
    html: html([CLAIM_RELEASE, "Second release note body changed its final paragraph: the stable channel no longer lists 2.1."]),
  });
  const changedR2 = await recheck(recordR2.record!, signal, { roundId: "pub-2", requiredQuotes: [CLAIM_RELEASE] });
  assert.equal(changedR2.decision, "changed");
  assert.equal(changedR2.usable, false);
  assert.equal(changedR2.invalidatesDraft, true);
  const stillR1 = await recheck(recordR1.record!, signal, { roundId: "pub-3", requiredQuotes: [CLAIM_RELEASE] });
  assert.equal(stillR1.decision, "verified");
  assert.equal(stillR1.usable, true);
});

test("E step2 counterexamples only: the same event reached from two topics keeps separate per-question evidence/findings and research never injects W06 owner interests or opening state (no long-term cross-topic dedupe decision is made here)", async (t) => {
  const URL_SHARED = ALPHA + "/shared/event-1";
  const fixture = makeFixture({ sameEvent: true, release: [URL_SHARED], security: [URL_SHARED] });
  fixture.pages.set(URL_SHARED, { html: html([CLAIM_A, CLAIM_B, "One public event page serves both public dimensions."]) });
  fixture.metadata.set(URL_SHARED, metaFor(URL_SHARED, "source-shared", "fam-shared"));
  const rig = makeRig(t, { catalog: makeCatalog({ sameEvent: true }), fixture, rules: { maxReadsPerRound: 4 } });
  const t0 = rig.clock.at;
  assert.equal(delegate(rig.controls, t0, "project-alpha-timeline", OWNER_A).results[0]?.result, "applied");
  assert.equal(delegate(rig.controls, t0, "project-alpha-deploy", OWNER_B).results[0]?.result, "applied");
  const beforeInterests = rig.interests.currentInterests({ subject: "owner", now: rig.clock.at, includeTentative: true });
  assert.equal(beforeInterests.length, 0);
  const cycle = await rig.book.cycle();
  assert.deepEqual(cycle.registrations?.map((entry) => entry.outcome), ["registered", "registered"]);
  const idT = rig.book.delegationQuestionId("project-alpha-timeline");
  const idD = rig.book.delegationQuestionId("project-alpha-deploy");
  assert.equal(rig.book.claims(idT)[0]!.status, "support");
  assert.equal(rig.book.claims(idD)[0]!.status, "support");
  assert.equal(rig.book.question(idT)!.status, "closed");
  assert.equal(rig.book.question(idD)!.status, "closed");
  // Two independent questions may each hold their own evidence/document for the
  // same canonical URL/event; current code does not dedupe across topics. This
  // is recorded as counterexample evidence for the unresolved long-term
  // cross-topic same-event/substantive-update question, not a decision to
  // relax or change behavior.
  assert.equal(count(rig.store, "SELECT count(*) AS n FROM research_question"), 2);
  assert.equal(count(rig.store, "SELECT count(*) AS n FROM research_document WHERE canonical_url = '" + URL_SHARED + "'"), 2);
  assert.equal(rig.book.evidence(idT, { currentOnly: true }).length, 1);
  assert.equal(rig.book.evidence(idD, { currentOnly: true }).length, 1);
  assert.equal(rig.book.evidence(idT, { currentOnly: true })[0]!.canonicalUrl, URL_SHARED);
  assert.equal(rig.book.evidence(idD, { currentOnly: true })[0]!.canonicalUrl, URL_SHARED);
  assert.equal(rig.book.findings(idT, { currentOnly: true }).length, 1);
  assert.equal(rig.book.findings(idD, { currentOnly: true }).length, 1);
  // Research produced no W06 owner interest/idea, no W06 feedback/preference
  // and no opening candidate/proposal/attempt: findings do not leak into the
  // ordinary main-reply long-term preference path or opening path.
  assert.equal(rig.interests.currentInterests({ subject: "owner", now: rig.clock.at, includeTentative: true }).length, 0);
  assert.equal(rig.interests.currentOwnIdeas({ now: rig.clock.at }).length, 0);
  for (const table of ["opening_candidate", "opening_proposal", "opening_attempt_link"]) {
    const exists = count(rig.store, "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = '" + table + "'");
    if (exists > 0) assert.equal(count(rig.store, "SELECT count(*) AS n FROM " + table), 0, table);
  }
  assert.equal(budgetOf(rig.store).byMeter.opening_model.used, 0);
  assert.equal(budgetOf(rig.store).byMeter.opening_attempt.used, 0);
});
