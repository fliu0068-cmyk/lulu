import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, InterestBook, ResearchBook,
  buildPublicResearchCatalog, createCatalogRegistrationPlan, resolveCatalogRegistrationPlan,
  type ControlCatalog, type DelegationDecisionRecord, type PublicResearchCatalog, type PublicResearchDimension,
  type RegistrationRecord, type ResearchSourceProvider,
} from "../index.ts";
import { ensureBudget } from "../budget/index.ts";
import { fixedClock, newStore } from "./store-support.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const FI = Date.parse("2027-01-04T02:00:00Z");
const ALPHA = "https://alpha.example.org";
const BETA = "https://beta.example.org";
const GAMMA = "https://gamma.example.org";

const TARGETS = ["project-alpha-release", "project-alpha-security", "project-alpha-unknown"] as const;
const W03_CATALOG: ControlCatalog = {
  targets: TARGETS.map((id) => ({ id })), globalTargets: [], newSlots: [],
};

// Owner-literal delegation sentences are Chinese; the public catalog is in
// English/ASCII so the public terms are not a substring of the private quote.
const OWNER_RELEASE = "请查一下公开项目甲的发布说明更新，先别推送";
const OWNER_SECURITY = "请查一下公开项目甲的安全公告更新，先别推送";
const OWNER_UNKNOWN = "请查一下公开项目甲的未编目更新";

function makeCatalog(): PublicResearchCatalog {
  return buildPublicResearchCatalog({
    targets: [
      { targetId: "project-alpha-release", label: "Project Alpha release notes", project: "project-alpha" },
      { targetId: "project-alpha-security", label: "Project Alpha security advisories", project: "project-alpha" },
    ],
    publicScope: [
      "project-alpha release notes",
      "project-alpha security advisories",
      "project alpha",
    ],
    sources: [
      { topic: "project-alpha release notes", origin: ALPHA, query: "release note" },
      { topic: "project-alpha security advisories", origin: BETA, query: "advisory" },
    ],
  });
}

function noopProvider(calls: { n: number }): ResearchSourceProvider {
  return () => ({
    async check(plan) {
      calls.n += 1;
      return {
        questionId: plan.questionId, roundId: plan.roundId, subject: plan.subject,
        grantRevision: plan.grantRevision, claimIds: plan.claimIds ?? [], sourcePlan: [],
        items: [], candidates: [], refusals: [],
        search: { state: "no_match", reason: null, cursor: null, truncated: false },
        cursor: null, gap: [], excludedHypotheses: [], nextReason: null, nextDue: null,
        budgetRefs: [], complete: true,
      };
    },
  });
}

interface RigOptions {
  readonly catalog?: PublicResearchCatalog;
  readonly at?: number;
  readonly calls?: { n: number };
}

function makeRig(t: TestContext, options: RigOptions = {}) {
  const env = newStore(t, { clock: fixedClock(options.at ?? FI) });
  const calls = options.calls ?? { n: 0 };
  env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const build = (store: typeof env.store) => {
    const controls = new ControlBook(store, { now: env.now });
    const interests = new InterestBook(store, { now: env.now });
    const book = new ResearchBook(store, {
      now: env.now, controls, interests, sources: noopProvider(calls),
      ...(options.catalog ? { registrationPlan: createCatalogRegistrationPlan(options.catalog) } : {}),
      registrationHolder: "e-research-test",
    });
    return { controls, interests, book };
  };
  const built = build(env.store);
  const restart = () => {
    env.store.close();
    const store = env.open();
    const next = build(store);
    t.after(() => { try { store.close(); } catch { /* already closed */ } });
    return { store, ...next };
  };
  return { ...env, ...built, calls, restart };
}

function delegate(controls: ControlBook, now: number, target: string, text: string, options: {
  term?: string; timeQuote?: string; sourceQuote?: string; planRevision?: string;
  messageId?: string; purpose?: "research" | "opening";
} = {}) {
  const purpose = options.purpose ?? "research";
  return controls.observe({
    sourceNamespace: "pet",
    sourceMessageId: options.messageId ?? ("msg:" + target + ":" + purpose + ":" + now),
    contentFingerprint: "fp:" + target + ":" + purpose + ":" + now,
    receivedAt: now, text, incidentId: "inc:" + target + ":" + purpose + ":" + now, catalog: W03_CATALOG,
    delegations: [{
      target, purpose, quote: text, term: options.term ?? "short",
      ...(options.timeQuote ? { time_quote: options.timeQuote } : {}),
      ...(options.sourceQuote ? { source_quote: options.sourceQuote } : {}),
      ...(options.planRevision ? { planRevision: options.planRevision } : {}),
    }],
  });
}

function stopPurpose(controls: ControlBook, now: number, target: string, purpose: "research" | "opening", text: string) {
  return controls.observe({
    sourceNamespace: "pet", sourceMessageId: "stop:" + target + ":" + purpose + ":" + now,
    contentFingerprint: "stop:" + target + ":" + purpose + ":" + now, receivedAt: now, text,
    incidentId: "inc:stop:" + target + ":" + purpose + ":" + now, catalog: W03_CATALOG,
    controls: [{ kind: "stop", target, purpose, quote: text }],
  });
}

function fakeDecision(overrides: Partial<DelegationDecisionRecord> = {}): DelegationDecisionRecord {
  return {
    decisionId: "decision-test", decisionKey: "decision-test", eventId: "event-test", incidentId: null,
    targetId: "project-alpha-release", purpose: "research", action: "delegate",
    termKind: "fixed", termSource: "default_short", expiresAt: FI + 7 * DAY, nextReviewAt: null,
    basis: null, timeQuote: null, sourceQuote: null, quoteSpan: OWNER_RELEASE,
    meaningFingerprint: "meaning", result: "applied", reason: null, grantId: "grant-test", grantRevision: 1,
    registrationId: "reg-test", receivedAt: FI, effectiveVersion: 1, createdAt: FI, updatedAt: FI,
    ...overrides,
  };
}

function fakeRegistration(overrides: Partial<RegistrationRecord> = {}): RegistrationRecord {
  return {
    registrationId: "reg-test", registrationKey: "key-test", scopeRef: "scope-owner-a", bindingEpoch: "b1",
    decisionId: "decision-test", targetId: "project-alpha-release", purpose: "research",
    grantRevision: 1, policyRevision: 1, planRevision: "0", questionId: null, state: "pending",
    claimEpoch: 0, claimedBy: null, claimExpiresAt: null, nextDue: FI, attempts: 0, reason: null,
    createdAt: FI, updatedAt: FI, ...overrides,
  };
}

function tableCount(store: { db: { prepare: (sql: string) => { get: () => unknown } } }, table: string): number {
  const row = store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number };
  return Number(row.n);
}

test("E step2 catalog: two dimensions of one project get separate public terms/sources; ambiguous scope is dropped", () => {
  const catalog = buildPublicResearchCatalog({
    targets: [
      { targetId: "project-alpha-release", label: "Project Alpha release notes", project: "project-alpha" },
      { targetId: "project-alpha-security", label: "Project Alpha security advisories", project: "project-alpha" },
    ],
    publicScope: [
      "project-alpha release notes",
      "project-alpha security advisories",
      "project alpha",
    ],
    sources: [
      { topic: "project-alpha release notes", origin: ALPHA, query: "release note" },
      { topic: "project-alpha security advisories", origin: BETA, query: "advisory" },
      { topic: "unrelated topic", origin: GAMMA, query: "other" },
    ],
  });
  assert.deepEqual([...catalog.allowedTerms], [
    "project-alpha release notes", "project-alpha security advisories", "project alpha",
  ]);
  assert.deepEqual([...catalog.allowedOrigins].sort(), [ALPHA, BETA, GAMMA].sort());
  const release = catalog.targets.find((target) => target.targetId === "project-alpha-release")!;
  const security = catalog.targets.find((target) => target.targetId === "project-alpha-security")!;
  assert.equal(release.dimensions.length, 1);
  assert.equal(security.dimensions.length, 1);
  const releaseDimension = release.dimensions[0]!;
  const securityDimension = security.dimensions[0]!;
  assert.deepEqual([...releaseDimension.terms], ["project-alpha release notes"]);
  assert.deepEqual([...releaseDimension.origins], [ALPHA]);
  assert.deepEqual([...securityDimension.terms], ["project-alpha security advisories"]);
  assert.deepEqual([...securityDimension.origins], [BETA]);
  // "project alpha" matches both targets equally: dropped, never sent to both.
  assert.equal(releaseDimension.terms.includes("project alpha"), false);
  assert.equal(securityDimension.terms.includes("project alpha"), false);
  // Unrelated sources are not attached to either target.
  assert.equal(releaseDimension.origins.includes(GAMMA), false);
  assert.equal(securityDimension.origins.includes(GAMMA), false);
  // Signals of two different public dimensions are not shared.
  assert.notEqual(releaseDimension.hypothesis, securityDimension.hypothesis);
  assert.notEqual(releaseDimension.claims[0]!.text, securityDimension.claims[0]!.text);
  // The project grouping is preserved without merging the dimensions.
  assert.equal(release.project, "project-alpha");
  assert.equal(security.project, "project-alpha");
});

test("E step2 X01: two owner delegations through real W03 registration produce two stable questions with distinct public plans", (t) => {
  const catalog = makeCatalog();
  const rig = makeRig(t, { catalog });
  const t0 = rig.clock.at;
  const first = delegate(rig.controls, t0, "project-alpha-release", OWNER_RELEASE);
  const second = delegate(rig.controls, t0 + 1_000, "project-alpha-security", OWNER_SECURITY);
  assert.equal(first.results[0]?.result, "applied", JSON.stringify(first.results[0]));
  assert.equal(second.results[0]?.result, "applied", JSON.stringify(second.results[0]));
  assert.equal(rig.controls.registrations().length, 2);
  for (const target of ["project-alpha-release", "project-alpha-security"]) {
    const registration = rig.controls.registrationForTarget(target)!;
    assert.equal(registration.state, "pending");
    assert.equal(registration.purpose, "research");
    assert.equal(rig.controls.evaluate({
      target, purpose: "research", now: t0 + 1_000,
    }).allowed, true, "research grant for " + target);
  }

  const plan = createCatalogRegistrationPlan(catalog);
  const consumed = rig.book.processRegistrations({ holder: "e-research-test", now: t0 + 1_000, plan });
  assert.equal(consumed.length, 2);
  assert.deepEqual(consumed.map((entry) => entry.outcome), ["registered", "registered"], JSON.stringify(consumed));
  const idA = rig.book.delegationQuestionId("project-alpha-release");
  const idB = rig.book.delegationQuestionId("project-alpha-security");
  assert.notEqual(idA, idB);
  assert.deepEqual(consumed.map((entry) => entry.questionId).sort(), [idA, idB].sort());
  assert.equal(rig.book.questions().length, 2);
  assert.equal(rig.calls.n, 0, "registration itself performs no source I/O");

  const a = rig.book.question(idA)!;
  const b = rig.book.question(idB)!;
  // Stable ids, owner_watch subject, grant target derived from the verified
  // registration (never hand-filled in a test-only question payload).
  assert.equal(a.subjectKind, "owner_watch");
  assert.equal(a.subjectRef, "project-alpha-release");
  assert.equal(a.grantTarget, "project-alpha-release");
  assert.equal(b.subjectKind, "owner_watch");
  assert.equal(b.subjectRef, "project-alpha-security");
  assert.equal(b.grantTarget, "project-alpha-security");
  assert.equal(a.registrationId, rig.controls.registrationForTarget("project-alpha-release")!.registrationId);
  assert.equal(a.delegationDecisionId, rig.controls.registrationForTarget("project-alpha-release")!.decisionId);
  assert.equal(a.delegatedGrantVersion, rig.controls.registrationForTarget("project-alpha-release")!.grantRevision);
  assert.equal(a.rootQuestionId, idA);
  assert.equal(a.revision, 1);

  // Per-question public terms/sources come from the catalog target, not a
  // single global list and not the owner sentence.
  assert.deepEqual([...a.sourcePlan.terms], ["project-alpha release notes"]);
  assert.deepEqual([...a.sourcePlan.origins], [ALPHA]);
  assert.deepEqual([...b.sourcePlan.terms], ["project-alpha security advisories"]);
  assert.deepEqual([...b.sourcePlan.origins], [BETA]);
  assert.equal(a.label, "Project Alpha release notes");
  assert.equal(b.label, "Project Alpha security advisories");
  assert.match(a.planRevision, /^public-/);
  assert.match(b.planRevision, /^public-/);
  assert.notEqual(a.planRevision, b.planRevision);
  assert.deepEqual(a.claims.map((claim) => claim.claimRef), ["public-update"]);
  assert.notEqual(a.claims[0]!.text, b.claims[0]!.text);
  assert.equal(a.claims[0]!.text.includes(OWNER_RELEASE), false);
  assert.equal(b.claims[0]!.text.includes(OWNER_SECURITY), false);
  const planA = JSON.stringify(a.sourcePlan);
  const planB = JSON.stringify(b.sourcePlan);
  assert.equal(planA.includes("security advisories"), false);
  assert.equal(planA.includes(BETA), false);
  assert.equal(planB.includes("release notes"), false);
  assert.equal(planB.includes(ALPHA), false);
  assert.equal(planA.includes("请查一下"), false);
  assert.equal(planB.includes("请查一下"), false);

  // Plan and discovered facts are separate: only the intended plan exists
  // before any source step; no document/evidence/finding has been fabricated.
  assert.equal(rig.book.evidence(idA).length, 0);
  assert.equal(rig.book.evidence(idB).length, 0);
  assert.equal(rig.book.findings(idA, { currentOnly: true }).length, 0);
  assert.equal(rig.book.findings(idB, { currentOnly: true }).length, 0);
  assert.equal(rig.book.rounds(idA).length, 0);
  assert.equal(rig.book.rounds(idB).length, 0);
  assert.equal(tableCount(rig.store, "research_question"), 2);
  assert.equal(tableCount(rig.store, "research_source_plan"), 2);
  assert.equal(tableCount(rig.store, "research_document"), 0);
  assert.equal(tableCount(rig.store, "research_evidence_link"), 0);
  assert.equal(tableCount(rig.store, "research_finding"), 0);

  // Replay: an already registered target is never handed off twice.
  const versionA = rig.book.question(idA)!.version;
  const replay = rig.book.processRegistrations({ holder: "e-research-test", now: t0 + 2_000, plan });
  assert.deepEqual(replay.map((entry) => entry.outcome), ["denied", "denied"], JSON.stringify(replay));
  assert.deepEqual(replay.map((entry) => entry.reason), ["already_registered", "already_registered"]);
  assert.equal(rig.book.questions().length, 2);
  assert.equal(rig.book.question(idA)!.version, versionA);

  // Re-delegating off the same owner event is a W03 duplicate and adds no
  // question; it cannot mint a second grant or registration.
  const duplicate = rig.controls.delegate({
    eventId: first.eventId!, target: "project-alpha-release", purpose: "research",
    quote: OWNER_RELEASE, term: "short", text: OWNER_RELEASE, catalog: W03_CATALOG,
  });
  assert.equal(duplicate.result, "duplicate", JSON.stringify(duplicate));
  assert.equal(rig.controls.registrations().length, 2);
  assert.equal(rig.book.questions().length, 2);

  // Replay after restart: the same stable question/plan is found; no second
  // question, no new source I/O, no plan drift.
  const restarted = rig.restart();
  const afterRestart = restarted.book.processRegistrations({
    holder: "e-research-test", now: t0 + 3_000, plan,
  });
  assert.deepEqual(afterRestart.map((entry) => entry.outcome), ["denied", "denied"]);
  assert.equal(restarted.book.questions().length, 2);
  const resumedA = restarted.book.question(idA)!;
  assert.equal(resumedA.planRevision, a.planRevision);
  assert.equal(resumedA.planDigest, a.planDigest);
  assert.deepEqual([...resumedA.sourcePlan.terms], ["project-alpha release notes"]);
  assert.equal(rig.calls.n, 0);
});

test("E step2: unknown target, ambiguous/unlisted dimensions, out-of-scope terms/origins and private text block with no question or I/O", (t) => {
  const catalog = makeCatalog();
  const rig = makeRig(t, { catalog });
  const t0 = rig.clock.at;
  // (a) Verified W03 target absent from the public research catalog.
  const unknown = delegate(rig.controls, t0, "project-alpha-unknown", OWNER_UNKNOWN);
  assert.equal(unknown.results[0]?.result, "applied");
  const blocked = rig.book.processRegistrations({ holder: "e-research-test", now: t0, plan: createCatalogRegistrationPlan(catalog) });
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0]!.outcome, "blocked", JSON.stringify(blocked[0]));
  assert.equal(blocked[0]!.reason, "plan_unavailable");
  assert.equal(rig.book.questions().length, 0);
  assert.equal(rig.calls.n, 0);
  assert.equal(rig.controls.registrationForTarget("project-alpha-unknown")!.state, "pending");

  // A real registration/decision for the direct resolver checks below.
  const known = delegate(rig.controls, t0 + 1_000, "project-alpha-release", OWNER_RELEASE);
  assert.equal(known.results[0]?.result, "applied");
  const registration = rig.controls.registrationForTarget("project-alpha-release")!;
  const decision = rig.controls.delegationDecisions({ targetId: "project-alpha-release", purpose: "research" })[0]!;
  const release = catalog.targets.find((target) => target.targetId === "project-alpha-release")!;
  const baseDimension = release.dimensions[0]!;

  // (b) Ambiguous dimension selection: the public catalog has two dimensions
  // and the verified delegation carries no public source selector.
  const ambiguous: PublicResearchCatalog = {
    ...catalog,
    targets: [{
      targetId: "project-alpha-release",
      dimensions: [
        { ...baseDimension, selectors: ["发布说明"] },
        {
          dimensionId: "security", hypothesis: "Project Alpha security advisories are public",
          claims: [{ claimRef: "public-update", text: "Project Alpha security advisories have verifiable public updates" }],
          terms: ["project-alpha security advisories"], origins: [BETA], selectors: ["安全公告"],
        },
      ],
    }],
  };
  const ambiguousResult = resolveCatalogRegistrationPlan(ambiguous, registration, { ...decision, sourceQuote: null });
  assert.deepEqual(ambiguousResult, { ok: false, reason: "dimension_ambiguous" });
  // With a verified owner source quote naming exactly one public alias, the
  // program selects that dimension; the quote itself is not emitted.
  const selected = resolveCatalogRegistrationPlan(ambiguous, registration, { ...decision, sourceQuote: "安全公告" });
  assert.equal(selected.ok, true);
  if (selected.ok) {
    assert.equal(selected.dimensionId, "security");
    assert.deepEqual([...(selected.plan.sourcePlan.terms ?? [])], ["project-alpha security advisories"]);
    assert.equal(JSON.stringify(selected.plan).includes("安全公告"), false);
  }
  // A pinned planRevision selects the matching public dimension; an unknown
  // pinned revision with several dimensions is refused, never guessed.
  const pinned = resolveCatalogRegistrationPlan(ambiguous, { ...registration, planRevision: "security" }, decision);
  assert.equal(pinned.ok, true);
  if (pinned.ok) assert.equal(pinned.dimensionId, "security");
  const unknownPinned = resolveCatalogRegistrationPlan(ambiguous, { ...registration, planRevision: "p9" }, decision);
  assert.deepEqual(unknownPinned, { ok: false, reason: "dimension_unknown" });

  // (c) Out-of-scope catalog content is refused by the resolver.
  const dimensionCases: { name: string; dimension: PublicResearchDimension; reason: string }[] = [
    {
      name: "term outside configured public scope",
      dimension: { ...baseDimension, terms: ["project-alpha release notes", "unlisted private scope"] },
      reason: "term_not_in_public_scope",
    },
    {
      name: "origin outside curated public sources",
      dimension: { ...baseDimension, origins: ["https://evil.example.org"] },
      reason: "origin_not_in_public_scope",
    },
    {
      name: "empty public scope",
      dimension: { ...baseDimension, terms: [], targets: [] },
      reason: "empty_public_scope",
    },
    {
      name: "private source type",
      dimension: { ...baseDimension, sourceTypes: ["paper"] },
      reason: "source_type_not_allowed",
    },
    {
      name: "target outside allowed origin",
      dimension: {
        ...baseDimension,
        targets: [{ canonicalUrl: BETA + "/advisory/1", sourceType: "page", sourceId: null }],
      },
      reason: "target_origin_not_in_scope",
    },
    {
      name: "window wider than host bound",
      dimension: { ...baseDimension, readWindow: { from: t0 - DAY, to: t0 + 30 * DAY } },
      reason: "read_window_out_of_scope",
    },
    {
      name: "invalid window",
      dimension: { ...baseDimension, applicableWindow: { from: t0 + 1, to: t0 } },
      reason: "invalid_window",
    },
  ];
  for (const entry of dimensionCases) {
    const bounded: PublicResearchCatalog = {
      ...catalog,
      readWindow: { from: t0, to: t0 + 7 * DAY },
      allowedSourceTypes: ["page"],
      targets: [{ targetId: "project-alpha-release", dimensions: [entry.dimension] }],
    };
    const result = resolveCatalogRegistrationPlan(bounded, registration, decision);
    assert.deepEqual(result, { ok: false, reason: entry.reason }, entry.name);
  }
  // Private owner text copied into a catalog term is refused even when the
  // term is listed in the public scope.
  const privateCatalog: PublicResearchCatalog = {
    ...catalog,
    allowedTerms: [...catalog.allowedTerms, "公开项目甲的发布说明更新"],
    targets: [{
      targetId: "project-alpha-release",
      dimensions: [{ ...baseDimension, terms: ["公开项目甲的发布说明更新"] }],
    }],
  };
  const privateResult = resolveCatalogRegistrationPlan(privateCatalog, registration, {
    ...decision, quoteSpan: "请查一下公开项目甲的发布说明更新",
  });
  assert.deepEqual(privateResult, { ok: false, reason: "private_owner_text" });
  // A public claim/hypothesis that repeats the verified owner sentence is
  // refused too (the catalog validator never trusts its own input).
  const copiedCatalog: PublicResearchCatalog = {
    ...catalog,
    targets: [{
      targetId: "project-alpha-release",
      dimensions: [{ ...baseDimension, hypothesis: "请查一下公开项目甲的发布说明更新" }],
    }],
  };
  assert.deepEqual(resolveCatalogRegistrationPlan(copiedCatalog, registration, decision),
    { ok: false, reason: "private_owner_text" });
  assert.equal(rig.book.questions().length, 0);
  assert.equal(rig.calls.n, 0);
  // The plan hook maps every refusal to null; processRegistrations leaves the
  // todo pending and creates nothing.
  const blockedToo = rig.book.processRegistrations({
    holder: "e-research-test", now: t0 + 2_000, plan: () => null,
  });
  assert.ok(blockedToo.length >= 1);
  assert.ok(blockedToo.every((entry) => entry.outcome === "blocked" && entry.reason === "plan_unavailable"),
    JSON.stringify(blockedToo));
  assert.equal(rig.book.questions().length, 0);
  assert.equal(rig.calls.n, 0);
});

test("E step2: only opening delegations never register; stopping opening keeps research; expired/stale grants and late research cancellation register nothing", async (t) => {
  const catalog = makeCatalog();
  // Opening-only delegation: no research registration, no research grant.
  const openingRig = makeRig(t, { catalog });
  const o0 = openingRig.clock.at;
  const opening = delegate(openingRig.controls, o0, "project-alpha-release", "有影响升级的变化就告诉我", {
    purpose: "opening",
  });
  assert.equal(opening.results[0]?.result, "applied", JSON.stringify(opening.results[0]));
  assert.equal(openingRig.controls.registrations().length, 0);
  assert.equal(openingRig.controls.evaluate({
    target: "project-alpha-release", purpose: "research", now: o0,
  }).allowed, false);
  assert.deepEqual(openingRig.book.processRegistrations({
    holder: "e-research-test", now: o0, plan: createCatalogRegistrationPlan(catalog),
  }), []);
  assert.equal(openingRig.book.questions().length, 0);
  assert.equal(openingRig.calls.n, 0);

  // Research + opening on the same target, then stop only the opening purpose:
  // the research registration is still consumed and research runs.
  const rig = makeRig(t, { catalog });
  const t0 = rig.clock.at;
  assert.equal(delegate(rig.controls, t0, "project-alpha-release", OWNER_RELEASE).results[0]?.result, "applied");
  assert.equal(delegate(rig.controls, t0 + 100, "project-alpha-release", "有升级变化就告诉我", {
    purpose: "opening", messageId: "msg:opening:release",
  }).results[0]?.result, "applied");
  const stoppedOpening = stopPurpose(rig.controls, t0 + 200, "project-alpha-release", "opening", "先别推");
  assert.equal(stoppedOpening.results[0]?.result, "applied");
  assert.equal(rig.controls.evaluate({
    target: "project-alpha-release", purpose: "opening", now: t0 + 300,
  }).allowed, false);
  assert.equal(rig.controls.registrationForTarget("project-alpha-release")!.state, "pending");
  const consumed = rig.book.processRegistrations({
    holder: "e-research-test", now: t0 + 300, plan: createCatalogRegistrationPlan(catalog),
  });
  assert.equal(consumed.length, 1);
  assert.equal(consumed[0]!.outcome, "registered", JSON.stringify(consumed[0]));
  const questionId = rig.book.delegationQuestionId("project-alpha-release");
  const cycle = await rig.book.cycle();
  assert.equal(cycle.wake, "processed");
  assert.ok(rig.calls.n > 0, "research still calls its source provider after opening is stopped");
  assert.equal(rig.book.question(questionId)!.grantState, "valid");

  // Stop research after the question exists: no new source I/O; old evidence
  // is invalidated if any; the question is not executable.
  const callsBefore = rig.calls.n;
  const stoppedResearch = stopPurpose(rig.controls, t0 + 1_000, "project-alpha-release", "research", "研究也停掉");
  assert.equal(stoppedResearch.results[0]?.result, "applied");
  const afterStop = await rig.book.cycle();
  assert.equal(rig.calls.n, callsBefore, "no read after research is cancelled");
  assert.ok(afterStop.steps.every((step) => step.action !== "source"));
  assert.equal(rig.book.question(questionId)!.grantState, "revoked");
  assert.equal(rig.book.evidence(questionId, { currentOnly: true }).length, 0);

  // Expired grant before consumption: W03 marks the todo expired and no
  // question is created.
  const expiredRig = makeRig(t, { catalog });
  const e0 = expiredRig.clock.at;
  assert.equal(delegate(expiredRig.controls, e0, "project-alpha-security", OWNER_SECURITY, {
    term: "short",
  }).results[0]?.result, "applied");
  const expired = expiredRig.book.processRegistrations({
    holder: "e-research-test", now: e0 + 8 * DAY, plan: createCatalogRegistrationPlan(catalog),
  });
  assert.equal(expired[0]!.outcome, "denied", JSON.stringify(expired[0]));
  assert.equal(expired[0]!.reason, "grant_expired");
  assert.equal(expiredRig.controls.registrationForTarget("project-alpha-security")!.state, "expired");
  assert.equal(expiredRig.book.questions().length, 0);
  assert.equal(expiredRig.calls.n, 0);

  // Cancelled before consumption: withdrawn, no question, no read.
  const cancelledRig = makeRig(t, { catalog });
  const c0 = cancelledRig.clock.at;
  assert.equal(delegate(cancelledRig.controls, c0, "project-alpha-release", OWNER_RELEASE).results[0]?.result, "applied");
  const cancelled = stopPurpose(cancelledRig.controls, c0 + 100, "project-alpha-release", "research", "取消研究");
  assert.equal(cancelled.results[0]?.result, "applied");
  const afterCancel = cancelledRig.book.processRegistrations({
    holder: "e-research-test", now: c0 + 200, plan: createCatalogRegistrationPlan(catalog),
  });
  assert.equal(afterCancel[0]!.outcome, "denied", JSON.stringify(afterCancel[0]));
  assert.equal(afterCancel[0]!.reason, "withdrawn");
  assert.equal(cancelledRig.book.questions().length, 0);
  assert.equal(cancelledRig.calls.n, 0);

  // Wrong-purpose registration records are never consumed as research.
  const wrong = resolveCatalogRegistrationPlan(catalog, fakeRegistration({ purpose: "opening" }), fakeDecision());
  assert.deepEqual(wrong, { ok: false, reason: "purpose_not_research" });
  // A target that is not in the catalog has no public plan.
  assert.deepEqual(resolveCatalogRegistrationPlan(catalog, fakeRegistration({
    targetId: "project-not-in-catalog",
  }), fakeDecision()), { ok: false, reason: "target_not_in_catalog" });
});
