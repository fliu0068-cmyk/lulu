import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, ReflectionBook, ResearchBook, ResearchReflectionAdapter,
  SOURCE_ORDERING_GOAL, SOURCE_ORDERING_ORIGIN, LayerStore,
  type ResearchSourceContext, type ResearchSourceProvider,
} from "../index.ts";
import { ensureBudget, usage } from "../budget/index.ts";
import {
  LocalSourceAdapter, SourcePolicy, SourceRuntime, budgetSourceMeter, controlBookGrant,
  type LocalPageFixture, type SourceCheckPlan,
} from "../../src/sources/index.ts";
import { fixedClock, newStore, startAt, hour } from "./store-support.ts";

// L10-0101-E step 3 (E0/E1 synthetic): real W08 records → W09 trajectories,
// counter-evidence, late valid revision, withdrawal propagation and disabled
// reads. Fixed clock, temporary W01 SQLite and local synthetic sources only.

const DAY = 86_400_000;
const FI = startAt;
const BETA = "https://beta.example.org";

type Row = Record<string, unknown>;

function fixtureHtml(paragraphs: readonly string[]): string {
  return '<!doctype html><html><head><title>E2E fixture</title></head><body><article>'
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

function reflectionRig(t: TestContext, options: {
  claimText?: string; sourceClaimText?: string; reflectionMode?: "enabled" | "disabled";
} = {}) {
  const env = newStore(t, { clock: fixedClock(FI) });
  env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const controls = new ControlBook(env.store, { now: env.now });
  const claimText = options.claimText ?? "Beta published an independent Titan update.";
  const sourceClaimText = options.sourceClaimText ?? claimText;
  const beta = BETA + "/articles/b";
  const adapter = new LocalSourceAdapter({
    candidates: [sourceCandidate(beta, { sourceId: "source-beta", family: "fam-beta", terms: ["Titan"] })],
    pages: [sourcePage(beta, {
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
  const reflection = new ReflectionBook(env.store, {
    now: env.now, ...(options.reflectionMode ? { experienceMode: options.reflectionMode } : {}),
  });
  const reflectionPort = new ResearchReflectionAdapter(reflection);
  const book = new ResearchBook(env.store, { now: env.now, controls, sources, reflection: reflectionPort });
  return { ...env, controls, adapter, reflection, reflectionPort, book, claimText, beta };
}

function addGrant(controls: ControlBook, now: () => number, target: string, purpose: "research" = "research") {
  const result = controls.grant({
    target, purpose, evidence: { eventId: "grant:" + target + ":" + purpose, quote: "授权 " + target + " " + purpose },
    expiresAt: now() + 45 * DAY,
  });
  assert.equal(result.result, "applied", JSON.stringify(result));
}

function addWatch(controls: ControlBook, now: () => number, target: string) {
  const text = "关注 " + target + " 的research用途";
  const result = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "watch:" + target + ":" + now(),
    contentFingerprint: "fp:watch:" + target, receivedAt: now(), text,
    incidentId: "inc:watch:" + target,
    controls: [{ kind: "watch", target, purpose: "research", quote: text }],
    catalog: { targets: [{ id: target, label: target }], globalTargets: [], newSlots: [] },
  });
  assert.equal(result.results[0]?.result, "applied", JSON.stringify(result));
}

function stopResearch(controls: ControlBook, now: () => number, target: string) {
  const text = "停止 " + target + " 的research用途";
  const result = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "stop:" + target + ":" + now(),
    contentFingerprint: "fp:stop:" + target, receivedAt: now(), text,
    incidentId: "inc:stop:" + target,
    controls: [{ kind: "stop", target, purpose: "research", quote: text }],
    catalog: { targets: [{ id: target, label: target }], globalTargets: [], newSlots: [] },
  });
  assert.equal(result.results[0]?.result, "applied", JSON.stringify(result));
}

function registerQuestion(rig: ReturnType<typeof reflectionRig>, questionId = "Q") {
  const registered = rig.book.registerQuestion({
    questionId, subjectKind: "owner_watch", subjectRef: questionId,
    hypothesis: "Beta published an independent Titan update.",
    claims: [{ claimRef: "c1", text: rig.claimText }],
    sourcePlan: {
      terms: ["Titan"], origins: [BETA], sourceIds: ["source-beta"], domain: "science",
      readWindow: { from: FI - hour, to: FI + 3 * hour },
    },
  });
  assert.equal(registered.outcome, "applied", JSON.stringify(registered));
}

test("E3/lineage: W09 trajectories come from real W08 evidence records; revoking the grant invalidates the W09 experience", async (t) => {
  const rig = reflectionRig(t);
  const { store, controls, book, reflection } = rig;
  addGrant(controls, rig.now, "Q");
  addWatch(controls, rig.now, "Q");
  registerQuestion(rig);
  const firstCycle = await book.cycle();
  assert.equal(firstCycle.steps[0]!.outcome, "found");
  const round = book.rounds("Q")[0]!;
  const links = book.evidence("Q", { currentOnly: true }).filter((link) => link.evidenceId);
  assert.equal(links.length, 1);
  const evidenceId = links[0]!.evidenceId!;
  // W09 attribution is built from the actual W08 round/evidence records.
  const attribution = reflection.attribution("Q:" + round.roundId);
  assert.equal(attribution.attribution.length, 1);
  assert.equal(attribution.attribution[0]!.gapId, "claim:c1");
  assert.equal(attribution.attribution[0]!.progress, true);
  assert.deepEqual(attribution.attribution[0]!.evidenceRoots!.map((root) => root.evidenceId), [evidenceId]);
  assert.equal(attribution.attribution[0]!.evidenceRoots![0]!.evidenceRevision, links[0]!.evidenceRevision);
  assert.equal(attribution.tools[0]!.tool, "research_source");
  assert.equal(attribution.tools[0]!.credit, "shared");
  // A real W08 evidence root can support a W09 experience.
  const declared = reflection.declareExperience({
    experienceId: "exp-w08", goal: "verify Titan updates", conditions: { domain: "science" },
    baselineAction: "read_once", chosenAction: "read_primary", actualAction: "read_primary",
    result: { outcome: "improved", verified: true }, influence: ["tool_preference"],
    toolVersion: "parser-v1", stage: "trial", supportGroups: [[evidenceId]],
  });
  assert.equal(declared.outcome, "applied", JSON.stringify(declared));
  assert.equal(declared.experience!.stage, "trial");
  assert.ok(reflection.experience("exp-w08"));
  // Withdrawing research permission: W08 invalidates the W01 evidence on the
  // next cycle, so W09 support is no longer current before any reconcile.
  const searchBefore = rig.adapter.searchLog.length;
  const readBefore = rig.adapter.readLog.length;
  stopResearch(controls, rig.now, "Q");
  rig.clock.at += 2 * hour;
  await book.cycle();
  assert.equal(rig.adapter.searchLog.length, searchBefore);
  assert.equal(rig.adapter.readLog.length, readBefore);
  assert.equal(reflection.experience("exp-w08", { now: rig.now() }), undefined);
  assert.equal(reflection.applyExperience({ experienceId: "exp-w08", now: rig.now() }).applied, false);
  const reconciled = reflection.reconcile(rig.now());
  assert.equal(reconciled.retired, 1);
  assert.equal(reflection.experience("exp-w08", { now: rig.now() }), undefined);
  assert.equal(JSON.parse(JSON.stringify(reflection.trials("exp-w08"))).length, 0);
  // No authority side effects are created by lineage or withdrawal.
  assert.equal(usage(store.transaction((tx) => tx)).byMeter.opening_attempt.used, 0);
  assert.equal(store.attempts().length, 0);
  assert.equal(store.drafts().length, 0);
});

test("E3/lineage: real refuting W08 evidence is recorded as counter-evidence and can suspend an experience", async (t) => {
  const rig = reflectionRig(t, { sourceClaimText: "refutes: Beta published an independent Titan update." });
  const { store, controls, book, reflection } = rig;
  addGrant(controls, rig.now, "Q");
  addWatch(controls, rig.now, "Q");
  registerQuestion(rig);
  await book.cycle();
  const claim = book.claims("Q")[0]!;
  assert.equal(claim.status, "refute");
  const link = book.evidence("Q").find((entry) => entry.state === "current" && entry.evidenceId);
  assert.ok(link, "W08 recorded the refuting evidence root");
  assert.equal(link!.verdict, "refutes");
  const round = book.rounds("Q")[0]!;
  const attribution = reflection.attribution("Q:" + round.roundId);
  assert.equal(attribution.attribution[0]!.status, "counter_evidence");
  assert.equal(attribution.attribution[0]!.progress, true);
  assert.equal(attribution.tools[0]!.role, "refutes");
  assert.deepEqual(attribution.attribution[0]!.evidenceRoots!.map((root) => root.evidenceId), [link!.evidenceId]);
  // A verified worse trial with the real counter-evidence trajectory suspends
  // the experience and keeps a negative audit row.
  reflection.declareExperience({
    experienceId: "exp-counter", goal: "verify Titan updates", conditions: { domain: "science" },
    baselineAction: "read_once", chosenAction: "read_primary", actualAction: "read_primary",
    result: { outcome: "improved", verified: true }, influence: ["tool_preference"],
  });
  const trial = reflection.recordTrial({
    experienceId: "exp-counter", taskId: "task-counter", goal: "verify Titan updates",
    conditions: { domain: "science" }, baselineAction: "read_once", chosenAction: "read_primary",
    actualAction: "read_primary", result: { outcome: "worse", verified: true }, strongCounterEvidence: true,
    trajectory: [{ actionId: "counter", tool: "research_source", gapId: "claim:c1", status: "counter_evidence", changed: true, evidenceRoot: link!.evidenceId! }],
  });
  assert.equal(trial.trial!.qualifies, false);
  assert.equal(trial.trial!.reason, "result_worse");
  assert.equal(trial.experience!.stage, "suspended");
  assert.equal(reflection.negativeResults("exp-counter").length, 1);
  assert.equal(reflection.negativeResults("exp-counter")[0]!.strong, true);
  assert.equal(reflection.currentExperiences().length, 0);
  assert.equal(store.attempts().length, 0);
});

test("E3/lineage: late valid trial revision replaces an incomplete state once; logical sample and trajectory keys never double count", (t) => {
  const rig = reflectionRig(t);
  const { store, reflection } = rig;
  reflection.declareExperience({
    experienceId: "exp-late", goal: "read the table", conditions: { domain: "science" },
    baselineAction: "summary_first", chosenAction: "primary_table_first", actualAction: "primary_table_first",
    result: { outcome: "improved", verified: true }, influence: ["order"],
  });
  const first = reflection.recordTrial({
    experienceId: "exp-late", taskId: "task-late", goal: "read the table", conditions: { domain: "science" },
    baselineAction: "summary_first", chosenAction: "primary_table_first", actualAction: "primary_table_first",
    result: { outcome: "unknown", verified: false },
    trajectory: [{ actionId: "a-late", tool: "source_order", gapId: "g-late", status: "failed", changed: false }],
  });
  assert.equal(first.trial!.qualifies, false);
  const revised = reflection.recordTrial({
    experienceId: "exp-late", taskId: "task-late", goal: "read the table", conditions: { domain: "science" },
    baselineAction: "summary_first", chosenAction: "primary_table_first", actualAction: "primary_table_first",
    result: { outcome: "improved", verified: true }, sampleKey: "logical-late",
    trajectory: [{ actionId: "a-late", tool: "source_order", gapId: "g-late", status: "complete", changed: true }],
  });
  assert.equal(revised.trial!.qualifies, true, JSON.stringify(revised.trial));
  assert.equal(revised.experience!.stage, "trial");
  assert.equal(reflection.trials("exp-late").filter((row) => row.qualifies).length, 1);
  const revisedAttribution = reflection.attribution("task-late");
  assert.equal(revisedAttribution.attribution[0]!.status, "complete");
  assert.equal(revisedAttribution.attribution[0]!.progress, true);
  assert.equal(revisedAttribution.tools[0]!.status, "complete");
  const history = store.transaction((tx) => tx.db.prepare(
    "SELECT count(*) AS n FROM reflection_trial_history WHERE experience_id = ? AND task_id = ?",
  ).get("exp-late", "task-late") as Row);
  assert.equal(Number(history.n), 1);
  // A retry/rename under the same logical sample key cannot add a second sample.
  const retry = reflection.recordTrial({
    experienceId: "exp-late", taskId: "task-renamed", goal: "read the table", conditions: { domain: "science" },
    baselineAction: "summary_first", chosenAction: "primary_table_first", actualAction: "primary_table_first",
    result: { outcome: "improved", verified: true }, sampleKey: "logical-late",
    trajectory: [{ actionId: "a-renamed", tool: "source_order", gapId: "g-renamed", status: "complete", changed: true }],
  });
  assert.equal(retry.trial!.qualifies, false);
  assert.equal(retry.trial!.reason, "duplicate_sample");
  assert.equal(reflection.trials("exp-late").filter((row) => row.qualifies).length, 1);
  // The same logical trajectory key adds attribution but no new sample.
  const t1 = reflection.recordTrajectory({
    taskId: "traj-1", gapId: "g-traj", sampleKey: "logical-traj",
    steps: [{ actionId: "t1", tool: "reader", gapId: "g-traj", status: "complete", changed: true }],
  });
  assert.equal(t1.samplesAdded, 1);
  const t2 = reflection.recordTrajectory({
    taskId: "traj-2", gapId: "g-traj", sampleKey: "logical-traj",
    steps: [{ actionId: "t2", tool: "reader", gapId: "g-traj", status: "complete", changed: true }],
  });
  assert.equal(t2.samplesAdded, 0);
  assert.equal(t2.progress, true);
  assert.equal(reflection.attribution("traj-2").attribution[0]!.independentSample, false);
});

test("E3/lineage: W08 can read a verified source-order experience as advice, but disabled or rolled-back experience gives nothing", (t) => {
  const rig = reflectionRig(t);
  const { store, reflection, reflectionPort } = rig;
  const root = store.transaction((tx) => tx.recordContribution({
    rootType: "research_source", rootId: "source-order-root", rootVersion: "v1", purpose: "research",
    subjectId: "Q", factId: "c1", signal: "supports", occurredAt: FI, expiresAt: FI + 10 * DAY,
  }).evidence!);
  const declared = reflection.declareExperience({
    experienceId: "exp-order", goal: SOURCE_ORDERING_GOAL, origin: SOURCE_ORDERING_ORIGIN,
    conditions: { domain: "science" }, baselineAction: "wait", chosenAction: "change_source",
    actualAction: "change_source", result: { outcome: "improved", verified: true },
    influence: ["order"], applicability: { goal: SOURCE_ORDERING_GOAL, domain: "science" },
    stage: "trial", supportGroups: [[root.id]],
  });
  assert.equal(declared.outcome, "applied", JSON.stringify(declared));
  // The W08 question exists in the shared store with domain science.
  rig.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Titan claim",
    claims: [{ claimRef: "c1", text: rig.claimText }],
    sourcePlan: { terms: ["Titan"], origins: [BETA], sourceIds: ["source-beta"], domain: "science" },
  });
  const suggestion = reflectionPort.suggestion("Q");
  assert.ok(suggestion);
  assert.equal(suggestion!.decision, "change_source");
  assert.equal(suggestion!.reason, `experience:exp-order@${declared.revision}`);
  // Rollback removes the advice immediately and permanently.
  assert.equal(reflection.rollbackExperience("exp-order", "owner_rollback").outcome, "applied");
  assert.equal(reflectionPort.suggestion("Q"), null);
  // A disabled reflection book exposes nothing either.
  const disabledRig = reflectionRig(t, { reflectionMode: "disabled" });
  const disabledRoot = disabledRig.store.transaction((tx) => tx.recordContribution({
    rootType: "research_source", rootId: "source-order-root-2", rootVersion: "v1", purpose: "research",
    subjectId: "Q", factId: "c1", signal: "supports", occurredAt: FI, expiresAt: FI + 10 * DAY,
  }).evidence!);
  disabledRig.reflection.declareExperience({
    experienceId: "exp-order", goal: SOURCE_ORDERING_GOAL, origin: SOURCE_ORDERING_ORIGIN,
    conditions: { domain: "science" }, baselineAction: "wait", chosenAction: "change_source",
    actualAction: "change_source", result: { outcome: "improved", verified: true },
    influence: ["order"], applicability: { goal: SOURCE_ORDERING_GOAL, domain: "science" },
    stage: "trial", supportGroups: [[disabledRoot.id]],
  });
  disabledRig.book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "Titan claim",
    claims: [{ claimRef: "c1", text: disabledRig.claimText }],
    sourcePlan: { terms: ["Titan"], origins: [BETA], sourceIds: ["source-beta"], domain: "science" },
  });
  assert.equal(disabledRig.reflectionPort.suggestion("Q"), null);
  assert.equal(disabledRig.reflection.currentExperiences().length, 0);
});
