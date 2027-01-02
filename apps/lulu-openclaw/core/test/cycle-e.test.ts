import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, InterestBook, LayerStore, ResearchBook,
  buildPublicResearchCatalog, createCatalogRegistrationPlan,
  type ControlCatalog, type PublicResearchCatalog, type ResearchRules, type ResearchSourceProvider,
} from "../index.ts";
import { ensureBudget, reserve, usage } from "../budget/index.ts";
import {
  LocalSourceAdapter, SourcePolicy, SourceRuntime, budgetSourceMeter, controlBookGrant,
  type LocalCandidateFixture, type LocalPageFixture, type SourceAdapterReadRequest, type SourceCheckPlan,
} from "../../src/sources/index.ts";
import { fixedClock, newStore } from "./store-support.ts";

const HOUR = 3_600_000;
const DAY = 86_400_000;
const FI = Date.parse("2027-01-04T02:00:00Z");
const ALPHA = "https://alpha.example.org";
const BETA = "https://beta.example.org";
const TERM_RELEASE = "project-alpha release notes";
const TERM_SECURITY = "project-alpha security advisories";
const CLAIM_RELEASE = "Project Alpha 2.1 is stable";
const CLAIM_SECURITY = "Project Alpha advisory A-1 is published";
const OWNER_RELEASE = "请查一下公开项目甲的发布说明更新，先别推送";
const OWNER_SECURITY = "请查一下公开项目甲的安全公告更新，先别推送";

const URL_A1 = ALPHA + "/release/2-0";
const URL_A2 = ALPHA + "/release/2-1";
const URL_B1 = BETA + "/advisory/a-1";
const URL_B2 = BETA + "/advisory/rumor";

const W03_CATALOG: ControlCatalog = {
  targets: [{ id: "project-alpha-release" }, { id: "project-alpha-security" }],
  globalTargets: [], newSlots: [],
};

function makeCatalog(options: { singleSourceOk?: boolean } = {}): PublicResearchCatalog {
  return buildPublicResearchCatalog({
    targets: [
      {
        targetId: "project-alpha-release", label: "Project Alpha release notes",
        hypothesis: "Project Alpha 2.1 is publicly described as stable",
        claims: [{ claimRef: "c1", text: CLAIM_RELEASE }],
        ...(options.singleSourceOk ? { singleSourceOk: true } : {}),
      },
      {
        targetId: "project-alpha-security", label: "Project Alpha security advisories",
        hypothesis: "Project Alpha publishes verifiable security advisories",
        claims: [{ claimRef: "c1", text: CLAIM_SECURITY }],
        ...(options.singleSourceOk ? { singleSourceOk: true } : {}),
      },
    ],
    publicScope: [TERM_RELEASE, TERM_SECURITY],
    sources: [
      { topic: "project-alpha release notes", origin: ALPHA, query: "release note" },
      { topic: "project-alpha security advisories", origin: BETA, query: "security advisory" },
    ],
  });
}

function html(paragraphs: readonly string[]): string {
  return '<!doctype html><html><head><title>Project Alpha fixture</title>'
    + '<meta property="article:published_time" content="' + new Date(FI - HOUR).toISOString() + '">'
    + "</head><body><article>"
    + paragraphs.map((paragraph) => "<p>" + paragraph + "</p>").join("")
    + "</article></body></html>";
}

function page(url: string, options: {
  sourceId: string; family: string | null; claimText: string; tail: string;
  lineage?: "original" | "repost" | "unknown"; role?: "publisher" | "official" | "repost" | "unknown";
  roleScope?: readonly string[];
}): LocalPageFixture {
  return {
    canonicalUrl: url, sourceId: options.sourceId, publisher: options.sourceId,
    role: options.role ?? "publisher", roleScope: options.roleScope ?? [],
    lineage: options.lineage ?? "original", originFamily: options.family, originalUrl: null,
    sourceType: "page", publishedAt: FI - HOUR, applicableAt: FI - HOUR, parserVersion: "parser-v1",
    html: html([options.claimText, options.tail]),
    claims: [{ id: "src-1", text: options.claimText, quote: options.claimText }],
  };
}

function candidate(url: string, options: {
  sourceId?: string; family?: string | null; terms: readonly string[];
  identityVerified?: boolean; role?: "publisher" | "official" | "repost" | "unknown";
}): LocalCandidateFixture {
  return {
    canonicalUrl: url,
    ...(options.sourceId !== undefined ? { sourceId: options.sourceId } : {}),
    ...(options.sourceId !== undefined ? { publisher: options.sourceId } : {}),
    role: options.role ?? "publisher", lineage: "original", originFamily: options.family ?? null,
    sourceType: "page", publishedAt: FI - HOUR, applicableAt: FI - HOUR,
    ...(options.identityVerified !== undefined ? { identityVerified: options.identityVerified } : {}),
    matchTerms: options.terms,
  };
}

function delegate(controls: ControlBook, now: number, target: string, text: string, messageId?: string) {
  return controls.observe({
    sourceNamespace: "pet", sourceMessageId: messageId ?? "msg:" + target + ":" + now,
    contentFingerprint: "fp:" + target + ":" + now, receivedAt: now, text,
    incidentId: "inc:" + target + ":" + now, catalog: W03_CATALOG,
    delegations: [{ target, purpose: "research", quote: text, term: "short" }],
  });
}

function stopResearch(controls: ControlBook, now: number, target: string, text: string) {
  return controls.observe({
    sourceNamespace: "pet", sourceMessageId: "stop:" + target + ":" + now,
    contentFingerprint: "stop:" + target + ":" + now, receivedAt: now, text,
    incidentId: "inc:stop:" + target + ":" + now, catalog: W03_CATALOG,
    controls: [{ kind: "stop", target, purpose: "research", quote: text }],
  });
}

function provider(store: LayerStore, controls: ControlBook, adapter: LocalSourceAdapter, now: () => number): ResearchSourceProvider {
  return (context) => ({
    async check(plan, signal) {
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
      return runtime.check(plan as unknown as SourceCheckPlan, signal);
    },
  });
}

interface RigOptions {
  readonly catalog: PublicResearchCatalog;
  readonly adapter?: LocalSourceAdapter;
  readonly rules?: Partial<ResearchRules>;
  readonly at?: number;
  readonly wrapProvider?: (inner: ResearchSourceProvider, state: { calls: number }) => ResearchSourceProvider;
}

function makeRig(t: TestContext, options: RigOptions) {
  const env = newStore(t, { clock: fixedClock(options.at ?? FI) });
  env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const adapter = options.adapter ?? new LocalSourceAdapter();
  const state = { calls: 0 };
  const build = (store: LayerStore) => {
    const controls = new ControlBook(store, { now: env.now });
    const interests = new InterestBook(store, { now: env.now });
    let sources = provider(store, controls, adapter, env.now);
    if (options.wrapProvider) {
      const inner = sources;
      sources = options.wrapProvider(inner, state);
    }
    const book = new ResearchBook(store, {
      now: env.now, controls, interests, sources,
      registrationPlan: createCatalogRegistrationPlan(options.catalog),
      registrationHolder: "e-cycle-test", rules: options.rules,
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
  return { ...env, ...built, adapter, restart, providerState: state };
}

function budgetOf(store: LayerStore) {
  return store.transaction((tx) => usage(tx));
}

function fillBudget(store: LayerStore, meter: "external_read" | "opening_model" | "research_model", count: number, prefix: string): void {
  store.transaction((tx) => {
    for (let index = 0; index < count; index += 1) {
      const result = reserve(tx, { jobId: prefix, stepId: "step-" + index, meter, kind: "seed" });
      assert.equal(result.outcome, "applied", JSON.stringify(result));
    }
  });
}

function tableCount(store: LayerStore, sql: string): number {
  const row = store.db.prepare(sql).get() as { n: number };
  return Number(row.n);
}

test("E step2 X01/IR-01.a: two delegations become two per-question plans; each searches only its own public terms/origin, reads per document and asserts only verified support; no opening", async (t) => {
  const adapter = new LocalSourceAdapter({
    candidates: [
      candidate(URL_A1, { sourceId: "source-alpha-archive", family: "fam-alpha-archive", terms: [TERM_RELEASE] }),
      candidate(URL_A2, { sourceId: "source-alpha-notes", family: "fam-alpha-notes", terms: [TERM_RELEASE] }),
      candidate(URL_B1, { sourceId: "source-beta-advisory", family: "fam-beta-advisory", terms: [TERM_SECURITY] }),
      // Unknown/rumor publisher: a search hit that must stay an unverified
      // candidate and must never be read or used as evidence.
      candidate(URL_B2, { terms: [TERM_SECURITY], identityVerified: false }),
    ],
    pages: [
      page(URL_A1, {
        sourceId: "source-alpha-archive", family: "fam-alpha-archive", claimText: CLAIM_RELEASE,
        tail: "The archived 2.0 note already names the 2.1 schedule.",
      }),
      page(URL_A2, {
        sourceId: "source-alpha-notes", family: "fam-alpha-notes", claimText: CLAIM_RELEASE,
        tail: "The 2.1 release note adds the stable deployment window.",
      }),
      page(URL_B1, {
        sourceId: "source-beta-advisory", family: "fam-beta-advisory", claimText: CLAIM_SECURITY,
        tail: "Advisory A-1 lists the affected public component.",
      }),
      page(URL_B2, {
        sourceId: "source-beta-rumor", family: "fam-beta-rumor", claimText: CLAIM_SECURITY,
        tail: "An unverified post repeats the advisory claim.",
      }),
    ],
  });
  const rig = makeRig(t, { catalog: makeCatalog(), adapter });
  const t0 = rig.clock.at;
  assert.equal(delegate(rig.controls, t0, "project-alpha-release", OWNER_RELEASE).results[0]?.result, "applied");
  assert.equal(delegate(rig.controls, t0, "project-alpha-security", OWNER_SECURITY, "msg:security").results[0]?.result, "applied");
  assert.equal(rig.controls.registrations().length, 2);

  const first = await rig.book.cycle();
  assert.equal(first.wake, "processed");
  assert.deepEqual(first.registrations?.map((entry) => entry.outcome), ["registered", "registered"], JSON.stringify(first.registrations));
  assert.equal(rig.book.questions().length, 2);
  const idA = rig.book.delegationQuestionId("project-alpha-release");
  const idB = rig.book.delegationQuestionId("project-alpha-security");
  const qA = rig.book.question(idA)!;
  const qB = rig.book.question(idB)!;
  assert.deepEqual([...qA.sourcePlan.terms], [TERM_RELEASE]);
  assert.deepEqual([...qA.sourcePlan.origins], [ALPHA]);
  assert.deepEqual([...qB.sourcePlan.terms], [TERM_SECURITY]);
  assert.deepEqual([...qB.sourcePlan.origins], [BETA]);
  assert.equal(qA.planRevision !== qB.planRevision, true);

  // Exact adapter inputs: each question searches only its own public term and
  // origin (no cross-question term/origin, no owner sentence).
  assert.equal(adapter.searchLog.length, 2);
  const searchA = adapter.searchLog.find((entry) => entry.terms.includes(TERM_RELEASE))!;
  const searchB = adapter.searchLog.find((entry) => entry.terms.includes(TERM_SECURITY))!;
  assert.ok(searchA && searchB);
  assert.deepEqual([...searchA.terms], [TERM_RELEASE]);
  assert.deepEqual([...searchA.origins], [ALPHA]);
  assert.deepEqual([...searchA.sourceTypes], ["page"]);
  assert.deepEqual([...searchB.terms], [TERM_SECURITY]);
  assert.deepEqual([...searchB.origins], [BETA]);
  for (const entry of adapter.searchLog) {
    assert.equal(JSON.stringify(entry).includes("请查一下"), false, "owner sentence never reaches search");
    assert.equal(entry.terms.includes(TERM_RELEASE) && entry.terms.includes(TERM_SECURITY), false);
  }
  // Per-document reads: one bounded read for each question in the first wake.
  assert.equal(adapter.readLog.length, 2);
  assert.deepEqual(adapter.readLog.map((entry) => entry.canonicalUrl).sort(), [URL_A1, URL_B1].sort());
  const readA1 = adapter.readLog.find((entry) => entry.canonicalUrl === URL_A1)!;
  assert.equal(readA1.sourceId, "source-alpha-archive");
  assert.equal(readA1.purpose, "read");
  assert.equal(readA1.roundId.startsWith("r-"), true);

  // The first independent family only yields `partial`; the finding is not an
  // assertive support yet.
  const claimA1 = rig.book.claims(idA)[0]!;
  const claimB1 = rig.book.claims(idB)[0]!;
  assert.equal(claimA1.status, "partial");
  assert.deepEqual([...claimA1.independentFamilies], ["fam-alpha-archive"]);
  assert.equal(claimB1.status, "partial");
  assert.deepEqual([...claimB1.independentFamilies], ["fam-beta-advisory"]);
  const findingA1 = rig.book.findings(idA, { currentOnly: true })[0]!;
  assert.match(findingA1.summary, /c1 partial: Project Alpha 2\.1 is stable/);
  assert.equal(findingA1.summary.includes("c1 support:"), false);
  // The unverified hit is never read and never becomes evidence; the gap is
  // preserved instead of treating the question as resolved.
  assert.equal(adapter.readLog.some((entry) => entry.canonicalUrl === URL_B2), false);
  assert.equal(rig.book.evidence(idB, { currentOnly: true }).some((link) => link.canonicalUrl === URL_B2), false);
  assert.ok(rig.book.gaps(idB, { openOnly: true }).some((gap) =>
    gap.scope === "candidate" && gap.target === URL_B2 && gap.reason === "source_unverified"));
  // Plan vs discovered facts: plan rows are still only the catalog plan; the
  // discovered records live in documents/evidence.
  assert.equal(tableCount(rig.store, "SELECT count(*) AS n FROM research_source_plan"), 2);
  assert.equal(tableCount(rig.store, "SELECT count(*) AS n FROM research_document WHERE state = 'current'"), 2);
  assert.equal(tableCount(rig.store, "SELECT count(*) AS n FROM research_evidence_link WHERE state = 'current'"), 2);
  const used = budgetOf(rig.store);
  assert.equal(used.byMeter.external_read.used, 4);
  assert.equal(used.byMeter.opening_model.used, 0);
  assert.equal(used.byMeter.opening_attempt.used, 0);
  assert.equal(used.byMeter.research_model.used, 0);
  // Only-check: research never creates an opening candidate, proposal or
  // attempt row (opening tables may exist from shared schema state, but stay
  // empty without an opening path).
  for (const table of ["opening_candidate", "opening_proposal", "opening_attempt_link"]) {
    const exists = tableCount(rig.store,
      "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = '" + table + "'");
    if (exists > 0) assert.equal(tableCount(rig.store, "SELECT count(*) AS n FROM " + table), 0, table);
  }

  // The release question resumes its own saved cursor at the incomplete retry
  // time and reads only the remaining document; no second public search.
  rig.clock.at = t0 + 31 * 60_000;
  const second = await rig.book.cycle();
  assert.equal(second.wake, "processed");
  assert.equal(adapter.searchLog.filter((entry) => entry.terms.includes(TERM_RELEASE)).length, 1,
    "resuming the cursor must not repeat the public search");
  const readsA = adapter.readLog.filter((entry) => entry.canonicalUrl.startsWith(ALPHA)).map((entry) => entry.canonicalUrl);
  assert.deepEqual(readsA, [URL_A1, URL_A2]);
  const claimA2 = rig.book.claims(idA)[0]!;
  assert.equal(claimA2.status, "support");
  assert.deepEqual([...claimA2.independentFamilies].sort(), ["fam-alpha-archive", "fam-alpha-notes"]);
  assert.equal(rig.book.question(idA)!.status, "closed");
  const findingA2 = rig.book.findings(idA, { currentOnly: true })[0]!;
  assert.match(findingA2.summary, /c1 support: Project Alpha 2\.1 is stable/);
  assert.ok(findingA2.version > findingA1.version);
  // Evidence for A is per-document, not per-site: two same-origin documents
  // with distinct source ids/versions both remain locatable.
  const evidenceA = rig.book.evidence(idA, { currentOnly: true });
  assert.deepEqual(evidenceA.map((link) => link.canonicalUrl).sort(), [URL_A1, URL_A2].sort());
  assert.equal(new Set(evidenceA.map((link) => link.version)).size, 2);
  assert.equal(adapter.readLog.some((entry) => entry.canonicalUrl === URL_B2), false);
  assert.equal(budgetOf(rig.store).byMeter.opening_model.used, 0);
  assert.equal(budgetOf(rig.store).byMeter.opening_attempt.used, 0);

  // Now stop research on the security dimension only. The already closed
  // release finding/evidence is untouched; the next wake invalidates B and
  // performs no source I/O at all.
  assert.equal(stopResearch(rig.controls, t0 + 31 * 60_000 + 100, "project-alpha-security", "停止安全公告研究").results[0]?.result, "applied");
  const readsBeforeStop = adapter.readLog.length;
  const searchesBeforeStop = adapter.searchLog.length;
  rig.clock.at = t0 + 62 * 60_000;
  const third = await rig.book.cycle();
  assert.equal(third.wake, "idle", "revocation invalidates before any NEW due work; no step is started");
  assert.equal(adapter.readLog.length, readsBeforeStop);
  assert.equal(adapter.searchLog.length, searchesBeforeStop);
  assert.equal(rig.book.question(idB)!.grantState, "revoked");
  assert.equal(rig.book.claims(idB)[0]!.status, "unknown", "revoked evidence leaves no assertive claim state");
  assert.equal(rig.book.evidence(idB, { currentOnly: true }).length, 0);
  assert.equal(rig.book.findings(idB, { currentOnly: true }).length, 0);
  assert.equal(rig.book.question(idB)!.status, "waiting");
  assert.equal(rig.book.claims(idA)[0]!.status, "support");
  assert.equal(rig.book.evidence(idA, { currentOnly: true }).length, 2);
  assert.equal(rig.book.findings(idA, { currentOnly: true }).length, 1);

  // Restart: the durable finding is readable, the revoked dimension stays
  // unread, and the completed round is not replayed.
  const restarted = rig.restart();
  const readsBefore = adapter.readLog.length;
  const searchesBefore = adapter.searchLog.length;
  const fourth = await restarted.book.cycle();
  assert.equal(fourth.wake, "idle");
  assert.equal(adapter.readLog.length, readsBefore);
  assert.equal(adapter.searchLog.length, searchesBefore);
  assert.equal(restarted.book.claims(idA)[0]!.status, "support");
  assert.equal(restarted.book.claims(idB)[0]!.status, "unknown");
  assert.equal(restarted.book.evidence(idA, { currentOnly: true }).length, 2);
  assert.equal(restarted.book.evidence(idB, { currentOnly: true }).length, 0);
  assert.equal(restarted.book.question(idA)!.status, "closed");
});

test("E step2 IR-04.c: one external_read unit lets only one question step; the other keeps its saved priority and is re-authorized and completed next day", async (t) => {
  const adapter = new LocalSourceAdapter({
    candidates: [
      candidate(URL_A1, { sourceId: "source-alpha-archive", family: "fam-alpha-archive", terms: [TERM_RELEASE] }),
      candidate(URL_B1, { sourceId: "source-beta-advisory", family: "fam-beta-advisory", terms: [TERM_SECURITY] }),
    ],
    pages: [
      page(URL_A1, {
        sourceId: "source-alpha-archive", family: "fam-alpha-archive", claimText: CLAIM_RELEASE,
        tail: "The release archive is the only required document.",
      }),
      page(URL_B1, {
        sourceId: "source-beta-advisory", family: "fam-beta-advisory", claimText: CLAIM_SECURITY,
        tail: "The advisory page is the only required document.",
      }),
    ],
  });
  const rig = makeRig(t, { catalog: makeCatalog({ singleSourceOk: true }), adapter });
  const t0 = rig.clock.at;
  fillBudget(rig.store, "external_read", 11, "seed-ext");
  assert.equal(budgetOf(rig.store).byMeter.external_read.remaining, 1);
  assert.equal(delegate(rig.controls, t0, "project-alpha-release", OWNER_RELEASE).results[0]?.result, "applied");
  assert.equal(delegate(rig.controls, t0, "project-alpha-security", OWNER_SECURITY, "msg:security").results[0]?.result, "applied");
  const idA = rig.book.delegationQuestionId("project-alpha-release");
  const idB = rig.book.delegationQuestionId("project-alpha-security");

  const dayOne = await rig.book.cycle();
  assert.equal(dayOne.registrations?.length, 2);
  assert.deepEqual(dayOne.registrations?.map((entry) => entry.outcome), ["registered", "registered"]);
  assert.equal(dayOne.steps.filter((step) => step.action === "source").length, 1);
  assert.equal(dayOne.steps.filter((step) => step.action === "budget").length, 1);
  const sourceStep = dayOne.steps.find((step) => step.action === "source")!;
  const budgetStep = dayOne.steps.find((step) => step.action === "budget")!;
  assert.equal(sourceStep.outcome, "incomplete");
  assert.match(sourceStep.reason ?? "", /^budget:/);
  assert.equal(budgetStep.reason, "external_read_exhausted");
  assert.equal(budgetOf(rig.store).byMeter.external_read.used, 12);
  assert.equal(adapter.searchLog.length, 1, "only the first question got its search unit");
  assert.equal(adapter.readLog.length, 0, "no read unit remained");
  const blocked = rig.book.question(budgetStep.questionId)!;
  assert.equal(blocked.opportunities, 0);
  assert.equal(blocked.savedReason, "external_read_exhausted");
  assert.equal(blocked.savedPriority, blocked.priorityValue);
  const dayOneEnd = budgetOf(rig.store).day!.endsAt;
  assert.equal(blocked.nextDue, dayOneEnd);
  const partial = rig.book.question(sourceStep.questionId)!;
  assert.ok(partial.cursor, "the budget refusal keeps a resumable cursor");
  assert.equal(rig.book.claims(idA)[0]!.status !== "support" && rig.book.claims(idB)[0]!.status !== "support", true);
  assert.equal(budgetOf(rig.store).byMeter.opening_model.used, 0);
  assert.equal(budgetOf(rig.store).byMeter.opening_attempt.used, 0);

  // Next day: budget resets, both questions are re-authorized and finish. The
  // saved question goes first because it was never opportuned.
  rig.clock.at = dayOneEnd;
  const dayTwo = await rig.book.cycle();
  assert.equal(dayTwo.steps.filter((step) => step.action === "source").length, 2);
  assert.equal(dayTwo.steps[0]!.questionId, budgetStep.questionId);
  assert.equal(rig.book.claims(idA)[0]!.status, "support");
  assert.equal(rig.book.claims(idB)[0]!.status, "support");
  assert.equal(rig.book.question(idA)!.status, "closed");
  assert.equal(rig.book.question(idB)!.status, "closed");
  assert.equal(rig.book.findings(idA, { currentOnly: true })[0]!.summary.includes("c1 support:"), true);
  assert.equal(rig.book.findings(idB, { currentOnly: true })[0]!.summary.includes("c1 support:"), true);
  assert.equal(adapter.searchLog.length, 2, "the budget-interrupted question resumes from its searchDone cursor");
  assert.equal(adapter.readLog.length, 2);
  assert.equal(budgetOf(rig.store).byMeter.external_read.used, 3, "usage is scoped to the new quota day");
  assert.equal(budgetOf(rig.store).byMeter.opening_model.used, 0);
  assert.equal(budgetOf(rig.store).byMeter.opening_attempt.used, 0);
  // The closed questions do not repeat on the next wake.
  const after = await rig.book.cycle();
  assert.equal(after.steps.length, 0);
  assert.equal(adapter.searchLog.length, 2);
  assert.equal(adapter.readLog.length, 2);
});

test("E step2 interruption: a crashed started round is marked interrupted without content or replay; an aborted check restarts fresh and never duplicates evidence", async (t) => {
  const adapter = new LocalSourceAdapter({
    candidates: [
      candidate(URL_A1, { sourceId: "source-alpha-archive", family: "fam-alpha-archive", terms: [TERM_RELEASE] }),
      candidate(URL_B1, { sourceId: "source-beta-advisory", family: "fam-beta-advisory", terms: [TERM_SECURITY] }),
    ],
    pages: [
      page(URL_A1, {
        sourceId: "source-alpha-archive", family: "fam-alpha-archive", claimText: CLAIM_RELEASE,
        tail: "Recovery reads this document once after the interrupted round.",
      }),
      page(URL_B1, {
        sourceId: "source-beta-advisory", family: "fam-beta-advisory", claimText: CLAIM_SECURITY,
        tail: "Recovery reads this document once after the aborted check.",
      }),
    ],
  });
  const rig = makeRig(t, { catalog: makeCatalog({ singleSourceOk: true }), adapter });
  const t0 = rig.clock.at;
  assert.equal(delegate(rig.controls, t0, "project-alpha-release", OWNER_RELEASE).results[0]?.result, "applied");
  const registered = rig.book.processRegistrations({
    holder: "e-cycle-test", now: t0, plan: createCatalogRegistrationPlan(makeCatalog({ singleSourceOk: true })),
  });
  assert.equal(registered[0]!.outcome, "registered", JSON.stringify(registered[0]));
  const idA = rig.book.delegationQuestionId("project-alpha-release");
  const question = rig.book.question(idA)!;
  // Simulate a process crash after the round was committed as `started` and
  // before the source result was applied: a started round, an open round id
  // and an opaque cursor are on disk.
  rig.store.transaction((tx) => {
    tx.db.prepare(`INSERT INTO research_round(round_id, question_id, round_number, status, outcome, subject,
      grant_revision, claim_ids_json, source_plan_json, plan_json, cursor_before, excluded_json, gap_json,
      budget_refs_json, started_at, items_json, version)
      VALUES (?, ?, 1, 'started', 'not_authorized', ?, ?, ?, ?, ?, NULL, ?, '[]', '[]', ?, '[]', 1)`).run(
      "r-crash", idA, question.subjectRef, question.grantRevision, JSON.stringify(["c1"]),
      JSON.stringify(["term:" + TERM_RELEASE]),
      JSON.stringify({ action: "search", query: { terms: [TERM_RELEASE], origins: [ALPHA], sourceTypes: ["page"] }, maxReads: 1 }),
      JSON.stringify([]), t0,
    );
    tx.db.prepare(`INSERT INTO research_cursor(question_id, round_id, cursor, saved_at, version)
      VALUES (?, 'r-crash', 'opaque-old-cursor', ?, 1)`).run(idA, t0);
    tx.db.prepare(`UPDATE research_question SET open_round_id = 'r-crash', round_counter = 1, cursor = 'opaque-old-cursor',
      cursor_round_id = 'r-crash', opportunities = 1, search_attempts = 1, last_search_at = ?, next_due = ?,
      grant_revision = ?, grant_state = 'valid' WHERE question_id = ?`).run(t0, t0, question.grantRevision, idA);
  });
  assert.equal(rig.book.question(idA)!.openRoundId, "r-crash");

  // Restart: recovered as interrupted, its cursor is dropped, no source call
  // and no late content are produced; the round is not replayed.
  const restarted = rig.restart();
  const recovered = await restarted.book.cycle();
  assert.equal(recovered.wake, "idle");
  assert.equal(adapter.searchLog.length, 0);
  assert.equal(adapter.readLog.length, 0);
  const crashRound = restarted.book.rounds(idA).find((round) => round.roundId === "r-crash")!;
  assert.equal(crashRound.status, "interrupted");
  assert.equal(crashRound.outcome, "interrupted");
  assert.equal(crashRound.finishedAt, t0);
  const afterRecovery = restarted.book.question(idA)!;
  assert.equal(afterRecovery.openRoundId, null);
  assert.equal(afterRecovery.cursor, null);
  assert.equal(afterRecovery.lastReason, "interrupted");
  assert.equal(afterRecovery.nextDue, t0 + 30 * 60_000);
  assert.equal(restarted.book.evidence(idA).length, 0);
  assert.equal(restarted.book.findings(idA, { currentOnly: true }).length, 0);
  assert.equal(budgetOf(restarted.store).byMeter.external_read.used, 0);

  // The public search refresh interval bounds the same query. After it, a
  // fresh round starts (never the old cursor/plan id), reads and verifies the
  // document once.
  rig.clock.at = t0 + DAY + 1;
  const resumed = await restarted.book.cycle();
  assert.equal(resumed.wake, "processed");
  assert.equal(adapter.searchLog.length, 1);
  assert.equal(adapter.readLog.length, 1);
  assert.equal(adapter.readLog[0]!.canonicalUrl, URL_A1);
  const freshRound = restarted.book.rounds(idA).find((round) => round.status === "completed")!;
  assert.notEqual(freshRound.roundId, "r-crash");
  assert.equal(freshRound.roundNumber, 2);
  assert.equal(restarted.book.claims(idA)[0]!.status, "support");
  assert.equal(restarted.book.question(idA)!.status, "closed");
  assert.equal(restarted.book.evidence(idA, { currentOnly: true }).length, 1);
  assert.equal(restarted.book.findings(idA, { currentOnly: true }).length, 1);
  assert.equal(restarted.book.rounds(idA).filter((round) => round.roundId === "r-crash").length, 1);

  // A second delegation whose check is aborted mid-flight (owner/process
  // abort) records `interrupted`, writes no content, then recovers as a new
  // round; the earlier question's evidence is untouched.
  const abortController = new AbortController();
  const abortRig = makeRig(t, {
    catalog: makeCatalog({ singleSourceOk: true }), adapter: new LocalSourceAdapter({
      candidates: [candidate(URL_B1, { sourceId: "source-beta-advisory", family: "fam-beta-advisory", terms: [TERM_SECURITY] })],
      pages: [page(URL_B1, {
        sourceId: "source-beta-advisory", family: "fam-beta-advisory", claimText: CLAIM_SECURITY,
        tail: "Recovery reads this document once after the aborted check.",
      })],
    }),
    wrapProvider: (inner, state) => (context) => {
      const port = inner(context);
      return {
        async check(plan, signal) {
          state.calls += 1;
          if (state.calls === 1) {
            abortController.abort("simulated-interruption");
            throw new Error("interrupted");
          }
          return port.check(plan, signal);
        },
      };
    },
  });
  const b0 = abortRig.clock.at;
  assert.equal(delegate(abortRig.controls, b0, "project-alpha-security", OWNER_SECURITY).results[0]?.result, "applied");
  const aborted = await abortRig.book.cycle(abortController.signal);
  assert.equal(aborted.wake, "processed");
  assert.equal(abortRig.providerState.calls, 1);
  assert.equal(aborted.steps[0]!.action, "source");
  assert.equal(aborted.steps[0]!.outcome, "interrupted");
  const idB = abortRig.book.delegationQuestionId("project-alpha-security");
  const interruptedRound = abortRig.book.rounds(idB)[0]!;
  assert.equal(interruptedRound.status, "interrupted");
  assert.equal(interruptedRound.outcome, "interrupted");
  assert.equal(abortRig.book.question(idB)!.openRoundId, null);
  assert.equal(abortRig.book.question(idB)!.cursor, null);
  assert.equal(abortRig.book.evidence(idB).length, 0);
  assert.equal(abortRig.adapter.searchLog.length, 0);
  // The aborted search still consumed the public query's refresh window; a
  // new wake after that window re-authorizes and starts a new round.
  abortRig.clock.at = b0 + DAY + 1;
  const recoveredB = await abortRig.book.cycle();
  assert.equal(recoveredB.wake, "processed");
  assert.equal(abortRig.providerState.calls, 2);
  assert.equal(abortRig.adapter.searchLog.length, 1);
  assert.equal(abortRig.adapter.readLog.length, 1);
  assert.equal(abortRig.book.claims(idB)[0]!.status, "support");
  assert.equal(abortRig.book.evidence(idB, { currentOnly: true }).length, 1);
  assert.equal(abortRig.book.rounds(idB).filter((round) => round.status === "interrupted").length, 1);
  assert.equal(abortRig.book.rounds(idB).filter((round) => round.status === "completed").length, 1);
});

test("E step3 revoke: stop after a closed all-resolved question invalidates its current evidence/claims/findings without resurrecting it; a still-valid closed control stays unchanged and replay is idempotent", async (t) => {
  const adapter = new LocalSourceAdapter({
    candidates: [
      candidate(URL_A1, { sourceId: "source-alpha-archive", family: "fam-alpha-archive", terms: [TERM_RELEASE] }),
      candidate(URL_B1, { sourceId: "source-beta-advisory", family: "fam-beta-advisory", terms: [TERM_SECURITY] }),
    ],
    pages: [
      page(URL_A1, {
        sourceId: "source-alpha-archive", family: "fam-alpha-archive", claimText: CLAIM_RELEASE,
        tail: "The closed release question learned this from a verified full-text read.",
      }),
      page(URL_B1, {
        sourceId: "source-beta-advisory", family: "fam-beta-advisory", claimText: CLAIM_SECURITY,
        tail: "The closed security question learned this from a verified full-text read.",
      }),
    ],
  });
  const rig = makeRig(t, { catalog: makeCatalog({ singleSourceOk: true }), adapter });
  const t0 = rig.clock.at;
  assert.equal(delegate(rig.controls, t0, "project-alpha-release", OWNER_RELEASE).results[0]?.result, "applied");
  assert.equal(delegate(rig.controls, t0, "project-alpha-security", OWNER_SECURITY, "msg:security").results[0]?.result, "applied");
  const first = await rig.book.cycle();
  assert.deepEqual(first.registrations?.map((entry) => entry.outcome), ["registered", "registered"]);
  const idA = rig.book.delegationQuestionId("project-alpha-release");
  const idB = rig.book.delegationQuestionId("project-alpha-security");
  for (const id of [idA, idB]) {
    assert.equal(rig.book.question(id)!.status, "closed");
    assert.equal(rig.book.question(id)!.grantState, "valid");
    assert.equal(rig.book.claims(id)[0]!.status, "support");
    assert.equal(rig.book.evidence(id, { currentOnly: true }).length, 1);
    assert.equal(rig.book.findings(id, { currentOnly: true }).length, 1);
  }
  const searches = adapter.searchLog.length;
  const reads = adapter.readLog.length;
  const findingA = rig.book.findings(idA, { currentOnly: true })[0]!;
  const findingB = rig.book.findings(idB, { currentOnly: true })[0]!;
  const evidenceVersionA = rig.book.evidence(idA, { currentOnly: true })[0]!;
  const evidenceVersionB = rig.book.evidence(idB, { currentOnly: true })[0]!;

  // Control wake while both grants are still valid: neither closed question is
  // re-opened, re-read or stripped of its legitimate finished evidence.
  rig.clock.at = t0 + 2 * HOUR;
  const control = await rig.book.cycle();
  assert.equal(control.steps.length, 0);
  assert.equal(adapter.searchLog.length, searches);
  assert.equal(adapter.readLog.length, reads);
  for (const [id, finding, evidence] of [
    [idA, findingA, evidenceVersionA], [idB, findingB, evidenceVersionB],
  ] as const) {
    assert.equal(rig.book.question(id)!.status, "closed");
    assert.equal(rig.book.question(id)!.grantState, "valid");
    assert.equal(rig.book.claims(id)[0]!.status, "support");
    assert.equal(rig.book.evidence(id, { currentOnly: true }).length, 1);
    assert.equal(rig.book.findings(id, { currentOnly: true })[0]!.version, finding.version);
    assert.equal(rig.book.evidence(id, { currentOnly: true })[0]!.version, evidence.version);
    assert.equal(rig.book.evidence(id, { currentOnly: true })[0]!.verdict, "supports");
  }
  assert.equal(rig.book.gaps(idA, { openOnly: true }).length, 0);
  assert.equal(tableCount(rig.store, "SELECT count(*) AS n FROM research_invalidation"), 0);

  // Owner stops research on the security question only. The next wake must
  // invalidate that closed question's current evidence/claims/findings (not
  // just prevent future reads), keep it closed, and leave the still-valid
  // closed release question untouched.
  assert.equal(stopResearch(rig.controls, t0 + 2 * HOUR + 100, "project-alpha-security", "停止安全公告研究").results[0]?.result, "applied");
  rig.clock.at = t0 + 2 * HOUR + 1_000;
  const afterStop = await rig.book.cycle();
  assert.equal(afterStop.steps.length, 0);
  assert.equal(adapter.searchLog.length, searches, "no new search after the stop");
  assert.equal(adapter.readLog.length, reads, "no new read after the stop");
  const revoked = rig.book.question(idB)!;
  assert.equal(revoked.status, "closed", "a revoked closed question is not resurrected as waiting");
  assert.equal(revoked.grantState, "revoked");
  assert.equal(revoked.lastReason, "restricted:stop");
  assert.equal(rig.book.claims(idB)[0]!.status, "unknown", "the revoked claim view is no longer assertive");
  assert.equal(rig.book.evidence(idB, { currentOnly: true }).length, 0);
  assert.equal(rig.book.evidence(idB).length, 1);
  assert.equal(rig.book.evidence(idB)[0]!.state, "invalid");
  assert.equal(rig.book.findings(idB, { currentOnly: true }).length, 0);
  assert.equal(rig.book.findings(idB).length, 1);
  assert.equal(rig.book.findings(idB)[0]!.state, "invalid");
  assert.equal(tableCount(rig.store,
    "SELECT count(*) AS n FROM research_document WHERE question_id = '" + idB + "' AND state = 'invalid' AND record_json = '{}'"), 1);
  assert.equal(tableCount(rig.store,
    "SELECT count(*) AS n FROM research_invalidation WHERE question_id = '" + idB + "'"), 1);
  assert.equal(tableCount(rig.store,
    "SELECT count(*) AS n FROM research_invalidation WHERE question_id = '" + idB + "' AND reason = 'restricted:stop'"), 1);
  // The control (release) remains supported with current evidence/finding.
  const controlAfter = rig.book.question(idA)!;
  assert.equal(controlAfter.status, "closed");
  assert.equal(controlAfter.grantState, "valid");
  assert.equal(rig.book.claims(idA)[0]!.status, "support");
  assert.equal(rig.book.evidence(idA, { currentOnly: true }).length, 1);
  assert.equal(rig.book.evidence(idA, { currentOnly: true })[0]!.version, evidenceVersionA.version);
  assert.equal(rig.book.findings(idA, { currentOnly: true }).length, 1);
  assert.equal(rig.book.findings(idA, { currentOnly: true })[0]!.version, findingA.version);
  assert.equal(tableCount(rig.store,
    "SELECT count(*) AS n FROM research_invalidation WHERE question_id = '" + idA + "'"), 0);

  // Replays at the same and later times do not run a second invalidation, do
  // not perform source I/O and do not resurrect old content.
  for (const at of [t0 + 2 * HOUR + 2_000, t0 + DAY + 2 * HOUR]) {
    rig.clock.at = at;
    const replay = await rig.book.cycle();
    assert.equal(replay.steps.length, 0);
    assert.equal(adapter.searchLog.length, searches);
    assert.equal(adapter.readLog.length, reads);
    assert.equal(rig.book.question(idB)!.status, "closed");
    assert.equal(rig.book.question(idB)!.grantState, "revoked");
    assert.equal(rig.book.claims(idB)[0]!.status, "unknown");
    assert.equal(rig.book.evidence(idB, { currentOnly: true }).length, 0);
    assert.equal(rig.book.findings(idB, { currentOnly: true }).length, 0);
    assert.equal(tableCount(rig.store,
      "SELECT count(*) AS n FROM research_invalidation WHERE question_id = '" + idB + "'"), 1,
    "grant_state revoked makes repeated sweeps/replays idempotent");
    assert.equal(rig.book.claims(idA)[0]!.status, "support");
    assert.equal(rig.book.evidence(idA, { currentOnly: true }).length, 1);
    assert.equal(rig.book.findings(idA, { currentOnly: true }).length, 1);
  }
});

test("E step3 expiry: a closed question with current evidence is invalidated when its fixed-term grant expires; the still-valid control is unchanged and later sweeps are idempotent with no new reads", async (t) => {
  const adapter = new LocalSourceAdapter({
    candidates: [
      candidate(URL_A1, { sourceId: "source-alpha-archive", family: "fam-alpha-archive", terms: [TERM_RELEASE] }),
      candidate(URL_B1, { sourceId: "source-beta-advisory", family: "fam-beta-advisory", terms: [TERM_SECURITY] }),
    ],
    pages: [
      page(URL_A1, {
        sourceId: "source-alpha-archive", family: "fam-alpha-archive", claimText: CLAIM_RELEASE,
        tail: "The closed release question learned this from a verified full-text read.",
      }),
      page(URL_B1, {
        sourceId: "source-beta-advisory", family: "fam-beta-advisory", claimText: CLAIM_SECURITY,
        tail: "The closed security question learned this from a verified full-text read.",
      }),
    ],
  });
  const rig = makeRig(t, { catalog: makeCatalog({ singleSourceOk: true }), adapter });
  const t0 = rig.clock.at;
  // Both short delegations expire at t0 + 7 days.
  assert.equal(delegate(rig.controls, t0, "project-alpha-release", OWNER_RELEASE).results[0]?.result, "applied");
  assert.equal(delegate(rig.controls, t0, "project-alpha-security", OWNER_SECURITY, "msg:security").results[0]?.result, "applied");
  const first = await rig.book.cycle();
  assert.deepEqual(first.registrations?.map((entry) => entry.outcome), ["registered", "registered"]);
  const idA = rig.book.delegationQuestionId("project-alpha-release");
  const idB = rig.book.delegationQuestionId("project-alpha-security");
  for (const id of [idA, idB]) {
    assert.equal(rig.book.question(id)!.status, "closed");
    assert.equal(rig.book.claims(id)[0]!.status, "support");
    assert.equal(rig.book.evidence(id, { currentOnly: true }).length, 1);
    assert.equal(rig.book.findings(id, { currentOnly: true }).length, 1);
  }
  const searches = adapter.searchLog.length;
  const reads = adapter.readLog.length;
  // Before the short-term expiry (6 days, boundary excluded): the closed
  // question keeps its evidence, claims and finding untouched.
  rig.clock.at = t0 + 6 * DAY;
  const beforeExpiry = await rig.book.cycle();
  assert.equal(beforeExpiry.steps.length, 0);
  assert.equal(adapter.searchLog.length, searches);
  assert.equal(adapter.readLog.length, reads);
  for (const id of [idA, idB]) {
    assert.equal(rig.book.question(id)!.status, "closed");
    assert.equal(rig.book.question(id)!.grantState, "valid");
    assert.equal(rig.book.claims(id)[0]!.status, "support");
    assert.equal(rig.book.evidence(id, { currentOnly: true }).length, 1);
    assert.equal(rig.book.findings(id, { currentOnly: true }).length, 1);
  }
  assert.equal(tableCount(rig.store, "SELECT count(*) AS n FROM research_invalidation"), 0);

  // After expiry: W03 evaluate reports grant_expired; the sweep invalidates
  // both closed questions' current evidence/claims/findings with no new
  // queries/reads and no extension or renewal of the expired grants.
  rig.clock.at = t0 + 7 * DAY + HOUR;
  const afterExpiry = await rig.book.cycle();
  assert.equal(afterExpiry.steps.length, 0);
  assert.equal(adapter.searchLog.length, searches);
  assert.equal(adapter.readLog.length, reads);
  for (const id of [idA, idB]) {
    const expired = rig.book.question(id)!;
    assert.equal(expired.status, "closed");
    assert.equal(expired.grantState, "revoked");
    assert.equal(expired.lastReason, "grant_expired");
    assert.equal(rig.book.claims(id)[0]!.status, "unknown");
    assert.equal(rig.book.evidence(id, { currentOnly: true }).length, 0);
    assert.equal(rig.book.evidence(id)[0]!.state, "invalid");
    assert.equal(rig.book.findings(id, { currentOnly: true }).length, 0);
    assert.equal(tableCount(rig.store,
      "SELECT count(*) AS n FROM research_invalidation WHERE question_id = '" + id + "' AND reason = 'grant_expired'"), 1);
  }
  assert.equal(rig.controls.evaluate({
    target: "project-alpha-release", purpose: "research", now: rig.clock.at,
  }).allowed, false);
  assert.equal(rig.controls.registrationForTarget("project-alpha-release")!.state, "registered",
    "the closed/expired research does not renew or extend the W03 grant");
  // Later replays/sweeps are idempotent: no second invalidation row, no I/O,
  // and the revoked closed questions stay closed/unreadable.
  for (const at of [rig.clock.at + 2 * HOUR, rig.clock.at + DAY]) {
    rig.clock.at = at;
    const replay = await rig.book.cycle();
    assert.equal(replay.steps.length, 0);
    assert.equal(adapter.searchLog.length, searches);
    assert.equal(adapter.readLog.length, reads);
    for (const id of [idA, idB]) {
      assert.equal(rig.book.question(id)!.status, "closed");
      assert.equal(rig.book.question(id)!.grantState, "revoked");
      assert.equal(rig.book.claims(id)[0]!.status, "unknown");
      assert.equal(rig.book.evidence(id, { currentOnly: true }).length, 0);
      assert.equal(rig.book.findings(id, { currentOnly: true }).length, 0);
      assert.equal(tableCount(rig.store,
        "SELECT count(*) AS n FROM research_invalidation WHERE question_id = '" + id + "'"), 1);
    }
  }
});
