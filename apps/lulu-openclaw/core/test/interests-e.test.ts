import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, InterestBook, OwnResearchCycleBook, ReflectionBook, ResearchBook, ResearchReflectionAdapter,
  LayerStore, ownResearchQuestionId,
  type ApprovedOwnCatalogInput, type ResearchSourceContext, type ResearchSourceProvider,
} from "../index.ts";
import { ensureBudget, usage } from "../budget/index.ts";
import {
  LocalSourceAdapter, SourcePolicy, SourceRuntime, budgetSourceMeter, controlBookGrant,
  type LocalPageFixture, type SourceCheckPlan,
} from "../../src/sources/index.ts";
import { fixedClock, newStore, startAt, hour } from "./store-support.ts";

// L10-0101-E step 3 (E0/E1 synthetic): W06 own ideas from an approved public
// catalog, stable W08 registration, bounded trial query, evidence update,
// withdrawal and disable. No owner grant bytes are borrowed, no owner scope is
// mutated and nothing is read from the network.

const DAY = 86_400_000;
const FI = startAt;
const BETA = "https://beta.example.org";

type Row = Record<string, unknown>;

function fixtureHtml(paragraphs: readonly string[]): string {
  return '<!doctype html><html><head><title>Own research fixture</title></head><body><article>'
    + paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join("") + "</article></body></html>";
}

function sourcePage(url: string, options: {
  sourceId: string; family: string | null; paragraphs: readonly string[];
  claims?: readonly { id: string; text: string; quote: string }[];
}): LocalPageFixture {
  return {
    canonicalUrl: url, sourceId: options.sourceId, publisher: options.sourceId, role: "publisher", roleScope: [],
    lineage: "original", originFamily: options.family, originalUrl: null, sourceType: "page",
    publishedAt: FI - hour, applicableAt: FI - hour, parserVersion: "parser-v1",
    html: fixtureHtml(options.paragraphs), claims: options.claims ?? [],
  };
}

function sourceCandidate(url: string, options: { sourceId: string; family: string | null; terms: readonly string[] }) {
  return {
    canonicalUrl: url, sourceId: options.sourceId, publisher: options.sourceId,
    role: "publisher" as const, lineage: "original" as const, originFamily: options.family,
    sourceType: "page" as const, publishedAt: FI - hour, applicableAt: FI - hour, matchTerms: options.terms,
  };
}

function ownRig(t: TestContext, options: {
  claimText?: string; sourceClaimText?: string; sources?: boolean;
  catalog?: () => ApprovedOwnCatalogInput | null; enabled?: () => boolean;
  scope?: string; binding?: string;
} = {}) {
  const env = newStore(t, { clock: fixedClock(FI), ...(options.scope ? { scope: options.scope } : {}), ...(options.binding ? { binding: options.binding } : {}) });
  env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const controls = new ControlBook(env.store, { now: env.now });
  const interests = new InterestBook(env.store, { now: env.now, timeZone: "Asia/Shanghai" });
  const claimText = options.claimText ?? "Beta published an independent Titan update.";
  const sourceClaimText = options.sourceClaimText ?? claimText;
  const luluUrl = BETA + "/articles/lulu";
  const adapter = new LocalSourceAdapter({
    candidates: [sourceCandidate(luluUrl, { sourceId: "source-beta", family: "fam-beta", terms: ["Titan"] })],
    pages: [sourcePage(luluUrl, {
      sourceId: "source-beta", family: "fam-beta", paragraphs: [sourceClaimText],
      claims: [{ id: "b1", text: sourceClaimText, quote: sourceClaimText }],
    })],
  });
  const sources: ResearchSourceProvider = (context: ResearchSourceContext) => ({
    async check(plan, signal) {
      const policy = new SourcePolicy({
        subject: plan.subject, grantRevision: plan.grantRevision, grantTarget: context.grantTarget,
        allowedTerms: context.plan.terms, allowedSourceTypes: context.plan.sourceTypes,
        allowedOrigins: context.plan.origins, allowedSourceIds: context.plan.sourceIds,
        allowedTargets: context.plan.targets.map((target) => target.canonicalUrl),
        readWindow: context.plan.readWindow, applicableWindow: context.plan.applicableWindow,
        evaluateGrant: controlBookGrant(controls), now: env.now,
      });
      const runtime = new SourceRuntime({
        adapter, policy, meter: budgetSourceMeter(env.store, {}), now: env.now, jobId: context.invocationId,
      });
      return runtime.check(plan as unknown as SourceCheckPlan, signal);
    },
  });
  const reflection = new ReflectionBook(env.store, { now: env.now });
  const research = new ResearchBook(env.store, {
    now: env.now, controls, interests, sources, reflection: new ResearchReflectionAdapter(reflection),
  });
  let enabled = options.enabled ?? (() => true);
  const cycle = new OwnResearchCycleBook({
    now: env.now, interests, research, enabled: () => enabled(),
    catalog: options.catalog ?? (() => null),
  });
  return { ...env, controls, interests, reflection, research, cycle, adapter, claimText, luluUrl, setEnabled: (value: boolean) => { enabled = () => value; } };
}

function catalog(options: { entries?: ApprovedOwnCatalogInput["entries"]; version?: string; catalogId?: string } = {}): ApprovedOwnCatalogInput {
  return {
    catalogId: options.catalogId ?? "public-starter",
    version: options.version ?? "v1",
    approved: true,
    entries: options.entries ?? [{
      entryId: "entry:stars",
      label: "Titan",
      hypothesis: "Titan has independent public material",
      claims: [{ claimRef: "c1", text: "Beta published an independent Titan update." }],
      publicTerms: ["Titan"],
      origins: [BETA],
      sourceIds: ["source-beta"],
      novelty: 0.7,
      expiresAt: FI + 7 * DAY,
      materialRef: { id: "public-starter", version: "v1" },
    }],
  };
}

function addRoot(store: LayerStore, rootId: string, options: {
  rootType?: string; purpose?: string; subjectId?: string; factId?: string; expiresAt?: number;
} = {}) {
  return store.transaction((tx) => {
    const result = tx.recordContribution({
      rootType: options.rootType ?? "research_source", rootId, rootVersion: "v1",
      purpose: options.purpose ?? "research", subjectId: options.subjectId ?? "Q",
      factId: options.factId ?? "c1", signal: "supports", occurredAt: FI,
      expiresAt: options.expiresAt ?? FI + 10 * DAY,
    });
    assert.equal(result.outcome, "applied", JSON.stringify(result));
    return result.evidence!;
  });
}

test("E2/own research: approved catalog → own idea → stable W08 question → trial query → evidence update → withdrawal, without borrowing an owner grant", async (t) => {
  const rig = ownRig(t, { catalog: () => catalog() });
  const { store, controls, interests, research, cycle, adapter } = rig;
  // An unrelated owner research grant and watch exist. They must not be used
  // or mutated by the own-question lifecycle.
  const ownerGrant = controls.grant({
    target: "project-a", purpose: "research",
    evidence: { eventId: "grant:project-a", quote: "授权 project-a research" },
    expiresAt: rig.now() + 45 * DAY,
  });
  assert.equal(ownerGrant.result, "applied");
  const ownerText = "关注 project-a 的research用途";
  controls.observe({
    sourceNamespace: "pet", sourceMessageId: "watch:project-a", contentFingerprint: "fp:watch:project-a",
    receivedAt: rig.now(), text: ownerText, incidentId: "inc:watch:project-a",
    controls: [{ kind: "watch", target: "project-a", purpose: "research", quote: ownerText }],
    catalog: { targets: [{ id: "project-a", label: "project-a" }], globalTargets: [], newSlots: [] },
  });
  const grantsBefore = JSON.stringify(controls.grants());
  const subscriptionsBefore = JSON.stringify(controls.subscriptions());
  const ownerTopicsBefore = JSON.stringify(interests.topics({ subject: "owner" }));

  // First wake: the approved catalog produces one of Lulu's own ideas and one
  // stable lulu_own question. Without an idea-scoped research grant W08 denies
  // it; nothing is read and no grant/owner scope is created or borrowed.
  const first = await cycle.run();
  assert.equal(first.ideasCreated, 1, JSON.stringify(first));
  assert.equal(first.questionsRegistered, 1, JSON.stringify(first));
  assert.equal(first.readSteps, 1);
  const ideas = interests.currentOwnIdeas({ now: rig.now() });
  assert.equal(ideas.length, 1);
  const idea = ideas[0]!;
  assert.equal(idea.label, "Titan");
  assert.equal(idea.origin, "approved_catalog:public-starter");
  assert.equal(idea.catalogId, "public-starter");
  assert.equal(idea.entryId, "entry:stars");
  assert.deepEqual(idea.materialRefs, [{ id: "public-starter", version: "v1" }]);
  assert.equal(idea.expiresAt, FI + 7 * DAY);
  assert.equal(idea.supportEvidence.length, 0);
  const questionId = ownResearchQuestionId(rig.store.state().scopeRef, rig.store.state().bindingEpoch, idea.ideaId);
  const question = research.question(questionId)!;
  assert.equal(question.subjectKind, "lulu_own");
  assert.equal(question.subjectRef, idea.ideaId);
  assert.equal(question.grantTarget, idea.ideaId);
  assert.equal(question.planRevision, "public-starter@v1");
  assert.equal(adapter.searchLog.length, 0, "no idea grant → no source call");
  assert.equal(adapter.readLog.length, 0);
  assert.equal(JSON.stringify(controls.grants()), grantsBefore, "no grant created or mutated");
  assert.equal(JSON.stringify(controls.subscriptions()), subscriptionsBefore);
  assert.equal(JSON.stringify(interests.topics({ subject: "owner" })), ownerTopicsBefore);
  assert.equal(controls.registrations().length, 0, "not an owner delegation");
  assert.equal(controls.delegationDecisions().length, 0);
  assert.equal(interests.topics({ subject: "lulu" }).length, 1);

  // The host (not the cycle) has pre-approved this catalog entry with an
  // idea-scoped research grant. Only then does the existing W08 path read.
  const ideaGrant = controls.grant({
    target: idea.ideaId, purpose: "research",
    evidence: { eventId: "approve:entry:stars", quote: "同意探索目录条目星象" },
    expiresAt: rig.now() + 7 * DAY,
  });
  assert.equal(ideaGrant.result, "applied");
  rig.clock.at += hour + 1; // grant retry interval
  const second = await cycle.run();
  assert.equal(second.evidenceUpdates, 1, JSON.stringify(second));
  assert.ok(second.readSteps >= 1);
  assert.equal(adapter.searchLog.length, 1);
  assert.equal(adapter.readLog.length, 1);
  assert.equal(adapter.readLog[0]!.canonicalUrl, rig.luluUrl);
  const w08Evidence = research.evidence(questionId, { currentOnly: true }).filter((link) => link.evidenceId);
  assert.equal(w08Evidence.length, 1);
  const updated = interests.currentOwnIdeas({ now: rig.now() })[0]!;
  assert.equal(updated.ideaId, idea.ideaId);
  assert.equal(updated.supportEvidence.length, 1);
  assert.equal(updated.supportEvidence[0]!.evidenceId, w08Evidence[0]!.evidenceId);
  assert.equal(updated.supportEvidence[0]!.kind, "gap_filled");
  assert.equal(updated.expiresAt, FI + 7 * DAY, "a new basis version never extends the idea expiry");
  assert.equal(updated.lastProgressAt, rig.now());
  // The same real W08 evidence root is the W09 line: an experience can be
  // declared against it and W09 attribution names the actual root.
  const round = research.rounds(questionId)[0]!;
  const attribution = rig.reflection.attribution(`${questionId}:${round.roundId}`);
  assert.equal(attribution.attribution.length, 1);
  assert.ok(attribution.attribution[0]!.progress);
  assert.deepEqual(attribution.attribution[0]!.evidenceRoots!.map((root) => root.evidenceId), [w08Evidence[0]!.evidenceId]);
  const experience = rig.reflection.declareExperience({
    experienceId: "exp-from-own-research", goal: "verify Titan updates", conditions: { domain: "science" },
    baselineAction: "read_once", chosenAction: "read_primary", actualAction: "read_primary",
    result: { outcome: "improved", verified: true }, influence: ["tool_preference"],
    stage: "trial", supportGroups: [[w08Evidence[0]!.evidenceId!]],
  });
  assert.equal(experience.outcome, "applied", JSON.stringify(experience));
  assert.equal(experience.experience!.stage, "trial");

  // Replaying the same catalog/round is stable: one idea, one question, one
  // evidence sample, no extra read and no extra progress.
  const searchAfter = adapter.searchLog.length;
  const third = await cycle.run();
  assert.equal(third.ideasCreated, 0);
  assert.equal(third.evidenceUpdates, 0);
  assert.equal(adapter.searchLog.length, searchAfter);
  assert.equal(interests.ownIdeas({ catalogId: "public-starter" }).length, 1);
  assert.equal(research.questions().length, 1);
  assert.equal(interests.currentOwnIdeas({ now: rig.now() })[0]!.supportEvidence.length, 1);
  assert.equal(JSON.stringify(controls.registrations()), "[]");

  // Withdrawing the idea-scoped research permission: W08 invalidates the old
  // evidence on the next cycle, W06 drops the invalid basis and archives the
  // idea, W09 hides the dependent experience before reconcile. No reads remain
  // and nothing resumes on later wakes or catalog replays.
  const stopText = "停止 " + idea.ideaId + " 的research用途";
  const stopped = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "stop:own-research", contentFingerprint: "fp:stop:own-research",
    receivedAt: rig.now(), text: stopText, incidentId: "inc:stop:own-research",
    controls: [{ kind: "stop", target: idea.ideaId, purpose: "research", quote: stopText }],
    catalog: { targets: [{ id: idea.ideaId, label: idea.label }], globalTargets: [], newSlots: [] },
  });
  assert.equal(stopped.results[0]?.result, "applied", JSON.stringify(stopped));
  const readsBeforeWithdrawal = adapter.searchLog.length;
  const readLogBeforeWithdrawal = adapter.readLog.length;
  rig.clock.at += 2 * hour;
  const withdrawn = await cycle.run();
  assert.equal(adapter.searchLog.length, readsBeforeWithdrawal);
  assert.equal(adapter.readLog.length, readLogBeforeWithdrawal);
  assert.ok(withdrawn.revoked >= 1, JSON.stringify(withdrawn));
  assert.equal(research.question(questionId)!.grantState, "revoked");
  const archived = interests.ownIdea(idea.ideaId, { now: rig.now() })!;
  assert.equal(archived.state, "archived");
  assert.equal(interests.currentOwnIdeas({ now: rig.now() }).length, 0);
  assert.equal(rig.reflection.experience("exp-from-own-research", { now: rig.now() }), undefined);
  assert.equal(rig.reflection.applyExperience({ experienceId: "exp-from-own-research", now: rig.now() }).applied, false);
  rig.reflection.reconcile(rig.now());
  assert.equal(rig.reflection.experience("exp-from-own-research", { now: rig.now() }), undefined);
  // Later wakes/replays cannot resurrect the idea or ask again.
  rig.clock.at += hour;
  const replay = await cycle.run();
  assert.equal(replay.ideasCreated, 0);
  assert.equal(adapter.searchLog.length, readsBeforeWithdrawal);
  assert.equal(interests.ownIdeas({ catalogId: "public-starter" }).length, 0);
  assert.equal(interests.ownIdea(idea.ideaId, { now: rig.now() })!.state, "archived");
  assert.equal(research.questions().length, 1);
  // Only the two explicit synthetic grants exist; no W09/W06 path created one.
  assert.deepEqual(controls.grants().map((grant) => grant.targetId).sort(), ["project-a", idea.ideaId].sort());
  assert.equal(usage(store.transaction((tx) => tx)).byMeter.opening_attempt.used, 0);
  assert.equal(store.attempts().length, 0);
  assert.equal(store.drafts().length, 0);
});

test("E2/own research: disabling the cycle withdraws managed ideas permanently and later wakes stay inert", async (t) => {
  let enabled = true;
  const rig = ownRig(t, { catalog: () => catalog(), enabled: () => enabled });
  await rig.cycle.run();
  const idea = rig.interests.currentOwnIdeas({ now: rig.now() })[0]!;
  assert.ok(idea);
  // A second catalog entry for the disabled test.
  const secondCatalog = catalog({
    entries: [{
      entryId: "entry:moon", label: "Moon", hypothesis: "Moon has public material",
      claims: [{ claimRef: "c1", text: "Moon has public material" }],
      publicTerms: ["Moon"], origins: [BETA], expiresAt: FI + 7 * DAY,
    }],
  });
  void secondCatalog;
  enabled = false;
  const disabled = await rig.cycle.run();
  assert.equal(disabled.wake, "disabled");
  assert.equal(disabled.revoked, 1);
  assert.equal(rig.adapter.searchLog.length, 0);
  assert.equal(rig.interests.currentOwnIdeas({ now: rig.now() }).length, 0);
  assert.equal(rig.interests.ownIdea(idea.ideaId, { now: rig.now() })!.state, "archived");
  enabled = true;
  const resumed = await rig.cycle.run();
  assert.equal(resumed.ideasCreated, 0);
  assert.equal(resumed.revoked, 0);
  assert.equal(rig.interests.currentOwnIdeas({ now: rig.now() }).length, 0);
  assert.equal(rig.interests.ownIdea(idea.ideaId, { now: rig.now() })!.state, "archived");
  assert.equal(rig.adapter.searchLog.length, 0);
  assert.equal(rig.interests.ownIdeas({ catalogId: "public-starter" }).length, 0);
});

test("E1/W06: own idea evidence supports joint progress, recalculation rebuilds or archives, and revoked evidence never resurrects", (t) => {
  const rig = ownRig(t);
  const { store, interests } = rig;
  const created = interests.recordOwnIdea({
    ideaId: "idea-own", label: "星象观测", origin: "approved_catalog:manual", novelty: 0.8,
    support: [], expiresAt: FI + 10 * DAY, materialRefs: [{ id: "catalog", version: "v1" }],
    gaps: ["moon_phase"], nextReviewCondition: "new public observation", reviewAt: FI + 5 * DAY,
  });
  assert.equal(created.outcome, "applied");
  assert.equal(created.idea!.materialRefs.length, 1);
  assert.deepEqual(created.idea!.gaps, ["moon_phase"]);
  const root1 = addRoot(store, "r1", { subjectId: "Q1", factId: "c1" });
  const root2 = addRoot(store, "r2", { subjectId: "Q1", factId: "c2" });
  const first = interests.recordIdeaEvidence({ ideaId: "idea-own", kind: "gap_filled", evidenceId: root1.id });
  assert.equal(first.outcome, "applied", JSON.stringify(first));
  assert.equal(first.idea!.supportEvidence.length, 1);
  assert.equal(first.idea!.lastProgressAt, FI);
  assert.equal(first.idea!.expiresAt, FI + 10 * DAY);
  const versionAfterFirst = first.idea!.version;
  const replay = interests.recordIdeaEvidence({ ideaId: "idea-own", kind: "gap_filled", evidenceId: root1.id });
  assert.equal(replay.outcome, "duplicate");
  assert.equal(replay.idea!.version, versionAfterFirst, "replaying the same evidence version adds nothing");
  const otherKind = interests.recordIdeaEvidence({ ideaId: "idea-own", kind: "counter_evidence", evidenceId: root1.id });
  assert.equal(otherKind.outcome, "invalid");
  assert.equal(otherKind.reason, "evidence_already_counted");
  const counter = interests.recordIdeaEvidence({ ideaId: "idea-own", kind: "counter_evidence", evidenceId: root2.id });
  assert.equal(counter.outcome, "applied");
  assert.equal(counter.idea!.supportEvidence.length, 2);
  assert.equal(interests.currentOwnIdeas({ now: FI }).length, 1);
  // Revoking one joint support hides the idea before recalculation; adding new
  // progress while the basis is invalid is refused.
  store.transaction((tx) => tx.revoke({ targetType: "evidence", targetId: root1.id, reason: "source_withdrawn" }));
  assert.equal(interests.currentOwnIdeas({ now: FI }).length, 0);
  const root3 = addRoot(store, "r3", { subjectId: "Q2", factId: "c1" });
  const blocked = interests.recordIdeaEvidence({ ideaId: "idea-own", kind: "gap_filled", evidenceId: root3.id });
  assert.equal(blocked.outcome, "invalid");
  assert.equal(blocked.reason, "idea_basis_invalid");
  // Recalculate drops only the invalidated root; the remaining independent
  // support keeps the idea current.
  const recomputed = interests.recalculateOwnIdeas(FI + 1);
  assert.equal(recomputed.changed, 1);
  const remaining = interests.currentOwnIdeas({ now: FI + 1 });
  assert.equal(remaining.length, 1);
  assert.deepEqual(remaining[0]!.supportEvidence.filter((entry) => entry.current).map((entry) => entry.evidenceId), [root2.id]);
  assert.equal(remaining[0]!.supportEvidence.filter((entry) => !entry.current).length, 1);
  // Losing the last support archives the idea and blocks resurrection by late
  // evidence or a same-id retry.
  store.transaction((tx) => tx.revoke({ targetType: "evidence", targetId: root2.id, reason: "source_withdrawn" }));
  assert.equal(interests.currentOwnIdeas({ now: FI + 1 }).length, 0);
  interests.recalculateOwnIdeas(FI + 2);
  const archived = interests.ownIdea("idea-own", { now: FI + 2 })!;
  assert.equal(archived.state, "archived");
  const late = interests.recordIdeaEvidence({ ideaId: "idea-own", kind: "gap_filled", evidenceId: root3.id });
  assert.equal(late.outcome, "invalid");
  assert.equal(late.reason, "idea_inactive");
  assert.equal(interests.currentOwnIdeas({ now: FI + 2 }).length, 0);
  // Revoking the root itself permanently blocks even a fresh evidence row.
  const root4 = addRoot(store, "r4", { subjectId: "Q3", factId: "c1" });
  store.transaction((tx) => tx.revoke({ targetType: "evidence_root", targetId: "r4", reason: "owner_forget" }));
  const lateRoot = store.transaction((tx) => tx.recordContribution({
    rootType: "research_source", rootId: "r4", rootVersion: "v2", purpose: "research",
    subjectId: "Q3", factId: "c1", signal: "supports", occurredAt: FI, expiresAt: FI + 5 * DAY,
  }));
  assert.equal(lateRoot.outcome, "invalid");
  assert.equal(lateRoot.reason, "root_revoked");
  void root4;
  // Self-certified reflection roots are not an independent basis for an idea.
  assert.equal(interests.recordOwnIdea({
    ideaId: "idea-self", label: "自证样本", origin: "approved_catalog:manual", novelty: 0.3,
    support: [], expiresAt: FI + 10 * DAY,
  }).outcome, "applied");
  const selfRoot = addRoot(store, "r-self", { rootType: "reflection_trial", subjectId: "Q4", factId: "c1" });
  const selfBasis = interests.recordIdeaEvidence({ ideaId: "idea-self", kind: "gap_filled", evidenceId: selfRoot.id });
  assert.equal(selfBasis.outcome, "invalid");
  assert.equal(selfBasis.reason, "idea_evidence_not_independent");
  assert.equal(interests.revokeOwnIdea("idea-self", "test_cleanup").outcome, "applied");
  // Explicit withdrawal tombstones an idea and stops catalog/evidence revival.
  const second = interests.recordOwnIdea({
    ideaId: "idea-stop", label: "月相", origin: "approved_catalog:manual", novelty: 0.5,
    support: [], expiresAt: FI + 10 * DAY,
  });
  assert.equal(second.outcome, "applied");
  const stopRoot = addRoot(store, "r5", { subjectId: "Q5", factId: "c1" });
  assert.equal(interests.recordIdeaEvidence({ ideaId: "idea-stop", kind: "gap_filled", evidenceId: stopRoot.id }).outcome, "applied");
  const withdrawn = interests.revokeOwnIdea("idea-stop", "owner_withdraw");
  assert.equal(withdrawn.outcome, "applied");
  assert.equal(withdrawn.idea!.state, "archived");
  assert.equal(interests.recordIdeaEvidence({ ideaId: "idea-stop", kind: "gap_filled", evidenceId: stopRoot.id }).reason, "idea_revoked");
  const recreate = interests.recordOwnIdea({
    ideaId: "idea-stop", label: "月相", origin: "approved_catalog:manual", novelty: 0.5,
    support: [], expiresAt: FI + 10 * DAY,
  });
  assert.equal(recreate.outcome, "invalid");
  assert.equal(recreate.reason, "idea_revoked");
  assert.equal(interests.currentOwnIdeas({ now: FI }).length, 0);
});

test("E1/W06: catalog admission bounds, replay stability, stop permanence and cross-store isolation", async (t) => {
  const rig = ownRig(t, { catalog: () => catalog() });
  // Not approved, too long a horizon, or missing public scope are refused.
  const unapproved = rig.interests.importApprovedCatalog({ ...catalog({ catalogId: "bad" }), approved: false as unknown as true });
  assert.equal(unapproved.outcomes[0]!.outcome, "invalid");
  assert.equal(unapproved.outcomes[0]!.reason, "catalog_not_approved");
  const horizon = rig.interests.importApprovedCatalog(catalog({
    catalogId: "far", entries: [{ entryId: "far", label: "Far", expiresAt: FI + 31 * DAY }],
  }));
  assert.equal(horizon.outcomes[0]!.outcome, "invalid");
  assert.equal(horizon.outcomes[0]!.reason, "catalog_horizon_exceeded");
  const imported = rig.interests.importApprovedCatalog(catalog());
  assert.equal(imported.outcomes[0]!.outcome, "applied");
  const ideaId = imported.outcomes[0]!.ideaId;
  const again = rig.interests.importApprovedCatalog(catalog({ version: "v2" }));
  assert.equal(again.outcomes[0]!.outcome, "duplicate");
  assert.equal(again.outcomes[0]!.ideaId, ideaId, "the same catalog entry keeps one stable idea id");
  assert.equal(rig.interests.currentOwnIdeas({ now: FI }).length, 1);
  assert.equal(rig.interests.currentOwnIdeas({ now: FI })[0]!.expiresAt, FI + 7 * DAY, "replay never extends expiry");
  // A stopped idea is not recreated by a replay of the same entry.
  assert.equal(rig.interests.revokeOwnIdea(ideaId, "catalog_withdrawn").outcome, "applied");
  const afterStop = rig.interests.importApprovedCatalog(catalog());
  assert.equal(afterStop.outcomes[0]!.outcome, "stopped");
  assert.equal(afterStop.outcomes[0]!.ideaId, ideaId);
  // Another owner/binding store cannot see the first store's ideas, questions
  // or evidence even with an identical approved catalog.
  const other = ownRig(t, { catalog: () => catalog(), scope: "scope-owner-b", binding: "b2" });
  assert.equal(other.interests.currentOwnIdeas({ now: FI }).length, 0);
  assert.equal(other.research.questions().length, 0);
  const otherImport = other.interests.importApprovedCatalog(catalog());
  assert.equal(otherImport.outcomes[0]!.outcome, "applied");
  assert.notEqual(otherImport.outcomes[0]!.ideaId, ideaId);
  assert.equal(other.research.questions().length, 0);
  const otherWake = await other.cycle.run();
  assert.equal(otherWake.ideasCreated, 0, "the explicit import already created the other store's idea");
  assert.equal(other.adapter.searchLog.length, 0, "no grant in the other store → no reads");
  assert.equal(other.research.questions().length, 1);
  assert.equal(rig.research.questions().length, 0, "the first store never saw the other question");
  const otherState = other.store.transaction((tx) => tx.db.prepare(
    "SELECT count(*) AS n FROM research_question WHERE 1 = 1",
  ).get() as Row);
  assert.equal(Number(otherState.n), 1);
});
