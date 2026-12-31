import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, InterestBook, ResearchBook, researchDigest,
  type ControlCatalog, type DelegationDecisionRecord, type RegistrationRecord,
  type ResearchRegistrationPlan, type ResearchRules, type ResearchSourceContext,
  type ResearchSourceProvider,
} from "../index.ts";
import { ensureBudget, usage } from "../budget/index.ts";
import {
  LocalSourceAdapter, SourcePolicy, SourceRuntime, budgetSourceMeter, controlBookGrant,
  type LocalPageFixture, type SourceAdapterReadRequest, type SourceCheckPlan,
} from "../../src/sources/index.ts";
import { fixedClock, newStore } from "./store-support.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const FI = Date.parse("2027-01-04T02:00:00Z");
const ALPHA = "https://alpha.example.org";
const BETA = "https://beta.example.org";

const CATALOG: ControlCatalog = {
  targets: [{ id: "project-a" }, { id: "project-b" }],
  globalTargets: [], newSlots: [],
};

function fixtureHtml(paragraphs: readonly string[]): string {
  return '<!doctype html><html><head><title>Titan fixture</title></head><body><article>'
    + paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join("") + "</article></body></html>";
}

function sourcePage(url: string, options: {
  sourceId: string; family: string | null; paragraphs: readonly string[];
  claims?: readonly { id: string; text: string; quote: string }[];
  onRead?: (request: SourceAdapterReadRequest, readNumber: number) => void;
}): LocalPageFixture {
  return {
    canonicalUrl: url, sourceId: options.sourceId, publisher: options.sourceId, role: "publisher",
    roleScope: [], lineage: "original", originFamily: options.family, originalUrl: null,
    sourceType: "page", publishedAt: FI - HOUR, applicableAt: FI - HOUR,
    parserVersion: "parser-v1", html: fixtureHtml(options.paragraphs),
    claims: options.claims ?? [], onRead: options.onRead,
  };
}

function sourceProvider(
  store: ReturnType<typeof newStore>["store"], controls: ControlBook, adapter: LocalSourceAdapter,
  now: () => number,
): ResearchSourceProvider {
  return (context: ResearchSourceContext) => ({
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

function makeRig(t: TestContext, options: {
  at?: number; adapter?: LocalSourceAdapter; rules?: Partial<ResearchRules>;
  externalRead?: number; registrationPlan?: (registration: RegistrationRecord, decision: DelegationDecisionRecord | null) => ResearchRegistrationPlan | null;
} = {}) {
  const env = newStore(t, { clock: fixedClock(options.at ?? FI) });
  const controls = new ControlBook(env.store, { now: env.now });
  const interests = new InterestBook(env.store, { now: env.now });
  const budget = { timeZone: "Asia/Shanghai", limits: { externalRead: options.externalRead ?? 12 }, maxClockAdvanceMs: 60 * DAY };
  env.store.transaction((tx) => ensureBudget(tx, budget));
  const adapter = options.adapter ?? new LocalSourceAdapter();
  const book = new ResearchBook(env.store, {
    now: env.now, controls, interests, budget, rules: options.rules,
    sources: sourceProvider(env.store, controls, adapter, env.now),
    registrationPlan: options.registrationPlan,
  });
  return { ...env, controls, interests, adapter, book };
}

function delegate(controls: ControlBook, now: number, target: string, options: {
  term: string; text: string; timeQuote?: string; planRevision?: string; messageId?: string;
} = { term: "short", text: "帮我查公开项目乙的官方更新" }) {
  return controls.observe({
    sourceNamespace: "pet", sourceMessageId: options.messageId ?? ("msg:" + target + ":" + now),
    contentFingerprint: "fp:" + target + ":" + now, receivedAt: now, text: options.text,
    incidentId: "inc:" + target + ":" + now, catalog: CATALOG,
    delegations: [{
      target, purpose: "research", quote: options.text, term: options.term,
      ...(options.timeQuote ? { time_quote: options.timeQuote } : {}),
      planRevision: options.planRevision ?? "p1",
    }],
  });
}

function planFor(target: string, options: {
  claims?: { claimRef: string; text: string }[]; targets: string[]; origins?: string[];
} = { targets: [] }): (registration: RegistrationRecord, decision: DelegationDecisionRecord | null) => ResearchRegistrationPlan {
  return (registration) => ({
    hypothesis: "Public research on " + target,
    label: target + " public research",
    claims: options.claims ?? [{ claimRef: "c1", text: "public " + target + " release is stable" }],
    sourcePlan: { terms: [], origins: options.origins ?? [ALPHA], targets: options.targets.map((url) => ({ canonicalUrl: url })) },
    planRevision: registration.planRevision !== "0" ? registration.planRevision : "p1",
  });
}

function stop(controls: ControlBook, now: number, target: string, purpose: "research" | "opening", quote: string) {
  return controls.observe({
    sourceNamespace: "pet", sourceMessageId: "stop:" + target + ":" + purpose + ":" + now,
    contentFingerprint: "stop:" + target + ":" + purpose + ":" + now, receivedAt: now, text: quote,
    incidentId: "inc:stop:" + target + ":" + purpose + ":" + now, catalog: CATALOG,
    controls: [{ kind: "stop", target, purpose, quote }],
  });
}

function budgetOf(store: ReturnType<typeof newStore>["store"]) {
  return store.transaction((tx) => usage(tx));
}

test("X01/X03 W08: cycle consumes a delegation todo, researches without opening budget, keeps research after an opening stop, then stops all new reads after withdrawal", async (t) => {
  const claimText = "public project-a release is stable";
  const url1 = ALPHA + "/project-a-1";
  const url2 = ALPHA + "/project-a-2";
  const adapter = new LocalSourceAdapter({
    pages: [
      sourcePage(url1, { sourceId: "source-alpha", family: "fam-alpha", paragraphs: [claimText], claims: [{ id: "a1", text: claimText, quote: claimText }] }),
      sourcePage(url2, { sourceId: "source-alpha", family: "fam-alpha", paragraphs: [claimText + " (follow-up)"], claims: [{ id: "a2", text: claimText, quote: claimText }] }),
    ],
  });
  const rig = makeRig(t, { adapter, registrationPlan: planFor("project-a", { targets: [url1, url2] }) });
  const t0 = rig.clock.at;
  const delegated = delegate(rig.controls, t0, "project-a", {
    term: "fixed", timeQuote: "未来两周", text: "未来两周帮我查公开项目甲的官方更新", planRevision: "p1",
  });
  assert.equal(delegated.results[0]?.result, "applied", JSON.stringify(delegated.results[0]));
  const first = await rig.book.cycle();
  assert.equal(first.registrations?.[0]?.outcome, "registered", JSON.stringify(first.registrations));
  const questionId = rig.book.delegationQuestionId("project-a");
  assert.equal(first.registrations?.[0]?.questionId, questionId);
  assert.equal(first.steps.length, 1, JSON.stringify(first.steps));
  assert.equal(first.steps[0]!.outcome, "incomplete", "one of two known targets is read and the round resumes");
  assert.equal(rig.adapter.readLog.length, 1);
  assert.equal(rig.adapter.readLog[0]!.canonicalUrl, url1);
  assert.equal(rig.book.claims(questionId)[0]!.status, "partial");
  assert.equal(rig.book.findings(questionId, { currentOnly: true }).length, 1);
  assert.equal(budgetOf(rig.store).byMeter.opening_model.used, 0);
  assert.equal(budgetOf(rig.store).byMeter.opening_attempt.used, 0);
  assert.equal(budgetOf(rig.store).byMeter.external_read.used, 1);

  // Stopping openings does not stop an independent research grant.
  const stoppedOpening = stop(rig.controls, t0 + HOUR / 2, "project-a", "opening", "先别推");
  assert.equal(stoppedOpening.results[0]?.result, "applied", JSON.stringify(stoppedOpening.results[0]));
  assert.equal(rig.controls.evaluate({ target: "project-a", purpose: "research", now: t0 + HOUR / 2 }).allowed, true);
  rig.clock.at = t0 + HOUR;
  const second = await rig.book.cycle();
  assert.equal(second.steps.length, 1, JSON.stringify(second.steps));
  assert.equal(second.steps[0]!.outcome, "found");
  assert.equal(rig.adapter.readLog.length, 2);
  assert.equal(budgetOf(rig.store).byMeter.opening_model.used, 0);
  assert.equal(budgetOf(rig.store).byMeter.opening_attempt.used, 0);

  // Withdrawal after the handoff stops every new read/candidate/opening.
  const roundsBefore = rig.book.rounds(questionId).length;
  const candidatesBefore = JSON.stringify(rig.book.rounds(questionId).map((round) => round.candidates));
  const stoppedResearch = stop(rig.controls, t0 + HOUR + 100, "project-a", "research", "别再查了");
  assert.equal(stoppedResearch.results[0]?.result, "applied");
  assert.equal(rig.controls.registrationForTarget("project-a")!.state, "withdrawn");
  rig.clock.at = t0 + 2 * HOUR;
  const after = await rig.book.cycle();
  assert.equal(rig.adapter.readLog.length, 2, "no new reads after withdrawal");
  assert.equal(rig.book.rounds(questionId).length, roundsBefore, "no new round/candidate after withdrawal");
  assert.equal(JSON.stringify(rig.book.rounds(questionId).map((round) => round.candidates)), candidatesBefore);
  assert.equal(after.steps.every((step) => step.action === "denied" || step.action === "wait"), true);
  assert.equal(budgetOf(rig.store).byMeter.opening_model.used, 0);
  assert.equal(budgetOf(rig.store).byMeter.opening_attempt.used, 0);
  assert.equal(rig.controls.evaluate({ target: "project-a", purpose: "research", now: t0 + 2 * HOUR }).allowed, false);
  assert.equal(rig.book.question(questionId)!.grantState, "revoked");
});

test("X07 schedule: split children share one root fairness step; an independent question still runs and the W04 daily external budget is unchanged", async (t) => {
  const claim1 = "public project-a release is stable";
  const claim2 = "public project-a release is fast";
  const independentClaim = "public project-b release is stable";
  const a1 = ALPHA + "/project-a-1";
  const a2 = ALPHA + "/project-a-2";
  const b1 = BETA + "/project-b-1";
  const adapter = new LocalSourceAdapter({
    pages: [
      sourcePage(a1, { sourceId: "source-alpha", family: "fam-alpha", paragraphs: [claim1], claims: [{ id: "a1", text: claim1, quote: claim1 }] }),
      sourcePage(a2, { sourceId: "source-alpha", family: "fam-alpha", paragraphs: [claim2], claims: [{ id: "a2", text: claim2, quote: claim2 }] }),
      sourcePage(b1, { sourceId: "source-beta", family: "fam-beta", paragraphs: [independentClaim], claims: [{ id: "b1", text: independentClaim, quote: independentClaim }] }),
    ],
  });
  const rig = makeRig(t, { adapter, externalRead: 2 });
  const t0 = rig.clock.at;
  delegate(rig.controls, t0, "project-a", {
    term: "fixed", timeQuote: "未来两周", text: "未来两周帮我查公开项目甲的官方更新", planRevision: "p1",
  });
  const parentPlan = planFor("project-a", {
    claims: [{ claimRef: "c1", text: claim1 }, { claimRef: "c2", text: claim2 }], targets: [a1, a2],
  });
  const parentId = rig.book.delegationQuestionId("project-a");
  const consumedParent = rig.book.processRegistrations({ target: "project-a", now: t0, plan: parentPlan });
  assert.equal(consumedParent[0]!.outcome, "registered", JSON.stringify(consumedParent[0]));
  const split = rig.book.splitQuestion(parentId, {
    reason: "two claim gaps", children: [
      { gapRef: "gap:c1", hypothesis: "project-a stability", claims: [{ claimRef: "c1", text: claim1 }], sourcePlan: { terms: [], origins: [ALPHA], targets: [{ canonicalUrl: a1 }] } },
      { gapRef: "gap:c2", hypothesis: "project-a performance", claims: [{ claimRef: "c2", text: claim2 }], sourcePlan: { terms: [], origins: [ALPHA], targets: [{ canonicalUrl: a2 }] } },
    ],
  });
  assert.equal(split.outcome, "applied", JSON.stringify(split));
  const childIds = [...split.questionIds];
  assert.equal(childIds.length, 2);

  delegate(rig.controls, t0 + 1, "project-b", { term: "short", text: "帮我查公开项目乙的官方更新", planRevision: "p1" });
  const independentId = rig.book.delegationQuestionId("project-b");
  const consumedIndependent = rig.book.processRegistrations({
    target: "project-b", now: t0 + 1, plan: planFor("project-b", { targets: [b1], origins: [BETA] }),
  });
  assert.equal(consumedIndependent[0]!.outcome, "registered", JSON.stringify(consumedIndependent[0]));

  rig.clock.at = t0 + 1_000;
  const wake = await rig.book.cycle();
  const sourceSteps = wake.steps.filter((step) => step.action === "source");
  assert.equal(sourceSteps.length, 2, JSON.stringify(wake.steps));
  const childSteps = sourceSteps.filter((step) => childIds.includes(step.questionId));
  assert.equal(childSteps.length, 1, "only one child of the root takes the shared step");
  assert.ok(sourceSteps.some((step) => step.questionId === independentId), "independent question still runs");
  assert.equal(rig.adapter.readLog.length, 2);
  assert.equal(budgetOf(rig.store).byMeter.external_read.used, 2, "split does not add quota");
  const served = childIds.find((id) => childSteps[0]!.questionId === id)!;
  const waiting = childIds.find((id) => id !== served)!;
  assert.equal(rig.book.question(served)!.opportunities, 1);
  assert.equal(rig.book.question(waiting)!.opportunities, 0, "the sibling stays due without extra opportunities");

  // Next day the never-opportuned sibling is served; the daily budget resets
  // to the same configured cap, never to a per-child quota.
  rig.clock.at = t0 + DAY + 1_000;
  const nextDay = await rig.book.cycle();
  const nextSource = nextDay.steps.filter((step) => step.action === "source");
  assert.equal(nextSource.length, 1, JSON.stringify(nextDay.steps));
  assert.equal(nextSource[0]!.questionId, waiting);
  assert.equal(rig.adapter.readLog.length, 3);
  assert.equal(budgetOf(rig.store).byMeter.external_read.used, 1);
});

test("X07 finish: a question finished during a read rejects the late result and excludes stale outputs", async (t) => {
  const claimText = "public project-a release is stable";
  const url = ALPHA + "/project-a-1";
  let onReadAction: () => void = () => {};
  const adapter = new LocalSourceAdapter({
    pages: [sourcePage(url, {
      sourceId: "source-alpha", family: "fam-alpha", paragraphs: [claimText],
      claims: [{ id: "a1", text: claimText, quote: claimText }],
      onRead: () => onReadAction(),
    })],
  });
  const rig = makeRig(t, { adapter });
  const t0 = rig.clock.at;
  delegate(rig.controls, t0, "project-a", {
    term: "fixed", timeQuote: "未来两周", text: "未来两周帮我查公开项目甲的官方更新", planRevision: "p1",
  });
  const questionId = rig.book.delegationQuestionId("project-a");
  const consumed = rig.book.processRegistrations({ target: "project-a", now: t0, plan: planFor("project-a", { targets: [url] }) });
  assert.equal(consumed[0]!.outcome, "registered", JSON.stringify(consumed[0]));
  onReadAction = () => {
    const finished = rig.book.finishQuestion(questionId, { reason: "owner finished", now: rig.clock.at });
    assert.equal(finished.outcome, "applied", JSON.stringify(finished));
  };
  const cycle = await rig.book.cycle();
  assert.equal(rig.adapter.readLog.length, 1);
  assert.equal(rig.book.question(questionId)!.status, "closed");
  assert.equal(rig.book.evidence(questionId, { currentOnly: true }).length, 0, "no late evidence");
  assert.equal(rig.book.findings(questionId, { currentOnly: true }).length, 0, "no stale finding");
  assert.equal(rig.book.claims(questionId)[0]!.status, "unknown");
  const rounds = rig.book.rounds(questionId);
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0]!.status, "revoked");
  assert.equal(rounds[0]!.outcome, "revoked");
  assert.equal(rounds[0]!.items.length, 0);
  assert.equal(cycle.steps[0]!.outcome, "revoked");

  rig.clock.at = t0 + HOUR;
  const after = await rig.book.cycle();
  assert.equal(after.steps.length, 0);
  assert.equal(rig.adapter.readLog.length, 1);
});

test("X07 merge: preserved sources from both members recompute independent support under the merged question", async (t) => {
  const claimText = "public project-a release is stable";
  const a1 = ALPHA + "/project-a-1";
  const a2 = ALPHA + "/project-a-2";
  const adapter = new LocalSourceAdapter({
    pages: [
      sourcePage(a1, { sourceId: "source-alpha", family: "fam-alpha", paragraphs: [claimText], claims: [{ id: "a1", text: claimText, quote: claimText }] }),
      sourcePage(a2, { sourceId: "source-beta", family: "fam-beta", paragraphs: [claimText + " independently confirmed"], claims: [{ id: "a2", text: claimText, quote: claimText }] }),
    ],
  });
  const rig = makeRig(t, { adapter });
  const t0 = rig.clock.at;
  delegate(rig.controls, t0, "project-a", {
    term: "fixed", timeQuote: "未来两周", text: "未来两周帮我查公开项目甲的官方更新", planRevision: "p1",
  });
  const primaryId = rig.book.delegationQuestionId("project-a");
  const consumed = rig.book.processRegistrations({ target: "project-a", now: t0, plan: planFor("project-a", { targets: [a1, a2] }) });
  assert.equal(consumed[0]!.outcome, "registered", JSON.stringify(consumed[0]));
  const secondary = rig.book.registerQuestion({
    questionId: "merge-secondary", subjectKind: "owner_watch", subjectRef: "project-a", grantTarget: "project-a",
    label: "same subject secondary", hypothesis: "same subject secondary",
    claims: [{ claimRef: "c1", text: claimText }],
    sourcePlan: { terms: [], origins: [ALPHA], targets: [{ canonicalUrl: a2 }, { canonicalUrl: a1 }] },
  });
  assert.equal(secondary.outcome, "applied");
  const cycle = await rig.book.cycle();
  assert.equal(cycle.steps.length, 2, JSON.stringify(cycle.steps));
  assert.deepEqual(rig.adapter.readLog.map((entry) => entry.canonicalUrl).sort(), [a1, a2].sort());
  assert.equal(rig.book.claims(primaryId)[0]!.status, "partial");
  assert.equal(rig.book.claims("merge-secondary")[0]!.status, "partial");

  const merged = rig.book.mergeQuestions(primaryId, {
    questionIds: ["merge-secondary"], reason: "shared source origin and target scope",
  });
  assert.equal(merged.outcome, "applied", JSON.stringify(merged));
  assert.equal(rig.book.question(primaryId)!.sourcePlan.targets.length, 2);
  assert.equal(rig.book.question("merge-secondary")!.status, "superseded");
  assert.equal(rig.book.claims(primaryId)[0]!.status, "support", "two independent families after merge");
  const links = rig.book.evidence(primaryId, { currentOnly: true });
  assert.equal(links.length, 2);
  assert.deepEqual([...new Set(links.map((link) => link.originFamily))].sort(), ["fam-alpha", "fam-beta"]);
  assert.equal(rig.book.findings(primaryId, { currentOnly: true }).length, 1);
});

test("X05 W08: an expired fixed delegation causes no execution and never renews or extends evidence retention", async (t) => {
  const claimText = "public project-a release is stable";
  const url = ALPHA + "/project-a-1";
  const adapter = new LocalSourceAdapter({
    pages: [sourcePage(url, {
      sourceId: "source-alpha", family: "fam-alpha", paragraphs: [claimText],
      claims: [{ id: "a1", text: claimText, quote: claimText }],
    })],
  });
  const rig = makeRig(t, { adapter });
  const t0 = rig.clock.at;
  delegate(rig.controls, t0, "project-a", {
    term: "fixed", timeQuote: "未来两周", text: "未来两周帮我查公开项目甲的官方更新", planRevision: "p1",
  });
  const questionId = rig.book.delegationQuestionId("project-a");
  const consumed = rig.book.processRegistrations({ target: "project-a", now: t0, plan: planFor("project-a", { targets: [url] }) });
  assert.equal(consumed[0]!.outcome, "registered", JSON.stringify(consumed[0]));
  const first = await rig.book.cycle();
  assert.equal(first.steps.length, 1);
  assert.equal(first.steps[0]!.outcome, "found");
  const grantBefore = rig.controls.grants().find((grant) => grant.targetId === "project-a" && grant.purpose === "research")!;
  assert.equal(grantBefore.expiresAt, t0 + 14 * DAY);
  const rootId = "research:" + researchDigest(questionId, url).slice(0, 40);
  const evidence = rig.store.transaction((tx) => tx.currentEvidenceByKey(
    "research_source", rootId, "research", questionId, "c1",
  ));
  assert.ok(evidence, "first read created W01 evidence");
  const retentionBefore = evidence.expiresAt;
  assert.equal(retentionBefore, t0 + 30 * DAY);
  const readCount = rig.adapter.readLog.length;
  const usedBefore = budgetOf(rig.store).byMeter.external_read.used;
  const roundsBefore = rig.book.rounds(questionId).length;

  rig.clock.at = t0 + 14 * DAY; // explicit boundary is exclusive
  const expired = await rig.book.cycle();
  assert.equal(rig.adapter.readLog.length, readCount, "no execution at/after the fixed boundary");
  assert.equal(budgetOf(rig.store).byMeter.external_read.used, 0, "the new quota day starts with the same cap and no reads");
  assert.equal(rig.book.rounds(questionId).length, roundsBefore);
  assert.equal(expired.steps.some((step) => step.action === "source"), false);
  assert.equal(rig.controls.evaluate({ target: "project-a", purpose: "research", now: rig.clock.at }).reason, "grant_expired");
  assert.notEqual(rig.book.question(questionId)!.grantState, "valid");
  const grantAfter = rig.controls.grants().find((grant) => grant.targetId === "project-a" && grant.purpose === "research")!;
  assert.equal(grantAfter.expiresAt, t0 + 14 * DAY, "expiry is not extended");
  assert.equal(grantAfter.version, grantBefore.version, "no background renewal/version");
  const retentionRow = rig.store.db.prepare("SELECT state, expires_at FROM evidence_use WHERE id = ?").get(evidence.id) as
    { state: string; expires_at: number | null } | undefined;
  assert.ok(retentionRow);
  assert.equal(retentionRow.expires_at, retentionBefore, "inferred retention is not extended");
  assert.notEqual(retentionRow.state, "current");

  rig.clock.at = t0 + 15 * DAY;
  await rig.book.cycle();
  assert.equal(rig.adapter.readLog.length, readCount);
  assert.equal(rig.controls.grants().find((grant) => grant.targetId === "project-a" && grant.purpose === "research")!.expiresAt, t0 + 14 * DAY);
});

test("X05 W08: an ongoing review/downgrade keeps scheduling its terms, never renews silently, and cancellation stops reads without extending retention", async (t) => {
  const claimText = "public project-a release is stable";
  const urls = [ALPHA + "/project-a-1", ALPHA + "/project-a-2", ALPHA + "/project-a-3"];
  const adapter = new LocalSourceAdapter({
    pages: urls.map((url, index) => sourcePage(url, {
      sourceId: "source-alpha", family: "fam-alpha", paragraphs: [claimText + " edition " + index],
      claims: [{ id: "a" + index, text: claimText, quote: claimText }],
    })),
  });
  const rig = makeRig(t, { adapter });
  const t0 = rig.clock.at;
  delegate(rig.controls, t0, "project-a", {
    term: "until_cancelled", text: "一直帮我查公开项目甲的官方更新，直到我说停", planRevision: "p1",
  });
  const questionId = rig.book.delegationQuestionId("project-a");
  const consumed = rig.book.processRegistrations({ target: "project-a", now: t0, plan: planFor("project-a", { targets: urls }) });
  assert.equal(consumed[0]!.outcome, "registered", JSON.stringify(consumed[0]));
  const first = await rig.book.cycle();
  assert.equal(first.steps.length, 1);
  const grantBefore = rig.controls.grants().find((grant) => grant.targetId === "project-a" && grant.purpose === "research")!;
  assert.equal(grantBefore.termKind, "until_cancelled");
  assert.equal(grantBefore.expiresAt, null);
  assert.equal(grantBefore.version, 1);
  const rootId = "research:" + researchDigest(questionId, urls[0]!).slice(0, 40);
  const evidence = rig.store.transaction((tx) => tx.currentEvidenceByKey(
    "research_source", rootId, "research", questionId, "c1",
  ));
  assert.ok(evidence);
  const retentionBefore = evidence.expiresAt;
  assert.equal(retentionBefore, t0 + 30 * DAY);

  // At the independent review date the W08 scheduler re-authorizes; the
  // grant is still valid and the next known target is read normally.
  rig.clock.at = t0 + 30 * DAY;
  const reviewed = await rig.book.cycle();
  assert.equal(reviewed.steps.length, 1, JSON.stringify(reviewed.steps));
  assert.equal(reviewed.steps[0]!.outcome, "incomplete");
  assert.equal(rig.adapter.readLog.length, 2);
  const downgraded = rig.controls.reviewDelegation({
    target: "project-a", purpose: "research", action: "downgrade",
    review_interval_ms: 60 * DAY, now: rig.clock.at,
  });
  assert.equal(downgraded.result, "applied", JSON.stringify(downgraded));
  const afterReview = rig.controls.grants().find((grant) => grant.targetId === "project-a" && grant.purpose === "research")!;
  assert.equal(afterReview.expiresAt, null);
  assert.equal(afterReview.version, 1, "review/downgrade never renews the grant");
  assert.ok((afterReview.nextReviewAt ?? 0) > t0 + 30 * DAY);
  const revised = rig.book.reviseQuestion(questionId, {
    reason: "ongoing_review_new_evidence", hypothesis: "Updated public hypothesis", now: rig.clock.at,
  });
  assert.equal(revised.outcome, "applied", JSON.stringify(revised));
  assert.equal(rig.book.question(questionId)!.revision, 2);
  const afterRevise = rig.controls.grants().find((grant) => grant.targetId === "project-a" && grant.purpose === "research")!;
  assert.equal(afterRevise.expiresAt, null);
  assert.equal(afterRevise.version, 1);
  assert.equal(afterRevise.nextReviewAt, afterReview.nextReviewAt);

  rig.clock.at = t0 + 30 * DAY + HOUR;
  const next = await rig.book.cycle();
  assert.equal(next.steps.length, 1, JSON.stringify(next.steps));
  assert.equal(next.steps[0]!.outcome, "found");
  assert.equal(rig.adapter.readLog.length, 3);
  assert.equal(rig.controls.grants().find((grant) => grant.targetId === "project-a" && grant.purpose === "research")!.expiresAt, null);

  // Cancellation stops scheduling and invalidates old evidence; retention is
  // the value fixed at write time and is never extended.
  stop(rig.controls, rig.clock.at + 100, "project-a", "research", "停止研究项目甲");
  const readsAtStop = rig.adapter.readLog.length;
  rig.clock.at = t0 + 30 * DAY + 2 * HOUR;
  const stopped = await rig.book.cycle();
  assert.equal(rig.adapter.readLog.length, readsAtStop, "no reads after cancellation");
  assert.equal(stopped.steps.some((step) => step.action === "source"), false);
  assert.equal(rig.controls.evaluate({ target: "project-a", purpose: "research", now: rig.clock.at }).allowed, false);
  const retained = rig.store.db.prepare("SELECT state, expires_at FROM evidence_use WHERE id = ?").get(evidence.id) as
    { state: string; expires_at: number | null } | undefined;
  assert.ok(retained);
  assert.equal(retained.expires_at, retentionBefore, "inferred retention is not extended");
  assert.notEqual(retained.state, "current");
  const revisedAfterCancel = rig.book.reviseQuestion(questionId, { reason: "after_cancel", now: rig.clock.at });
  assert.equal(revisedAfterCancel.outcome, "denied");
  assert.equal(rig.book.question(questionId)!.revision, 2);
});
