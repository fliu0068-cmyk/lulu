import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, ReflectionBook, ResearchBook, ResearchReflectionAdapter, LayerStore,
  type ReflectionActionStep, type ReflectionBookOptions, type ReflectionComputePort,
  type ReflectionModelPort, type ReflectionRules, type ResearchSourceContext,
  type ResearchSourceProvider, type StrategyProposal,
} from "../index.ts";
import { ensureBudget, usage } from "../budget/index.ts";
import { fallbackCompute } from "../../src/compute/fallback.ts";
import {
  LocalSourceAdapter, SourcePolicy, SourceRuntime, budgetSourceMeter, controlBookGrant,
  type LocalPageFixture, type SourceCheckPlan,
} from "../../src/sources/index.ts";
import { fixedClock, newStore, startAt, hour } from "./store-support.ts";

// W09 reflection tests (E1). Fixed clock, temporary W01 SQLite, scripted
// actions/tool results and a local synthetic source adapter. No real model,
// network, channel or personal data is touched.

const DAY_MS = 86_400_000;
const FI = startAt; // 2027-01-04 10:00 Asia/Shanghai
const ALPHA = "https://alpha.example.org";
const BETA = "https://beta.example.org";

type Row = Record<string, unknown>;

function reflectionRig(t: TestContext, options: {
  at?: number; compute?: ReflectionComputePort; model?: ReflectionModelPort;
  rules?: Partial<ReflectionRules>; experienceMode?: "enabled" | "disabled";
} = {}) {
  const env = newStore(t, { clock: fixedClock(options.at ?? FI) });
  env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const controls = new ControlBook(env.store, { now: env.now });
  const build = (store: LayerStore) => new ReflectionBook(store, {
    now: env.now, compute: options.compute, model: options.model,
    rules: options.rules, experienceMode: options.experienceMode,
  } satisfies ReflectionBookOptions);
  const book = build(env.store);
  const restart = () => {
    env.store.close();
    const store = env.open();
    t.after(() => { try { store.close(); } catch { /* already closed */ } });
    const nextControls = new ControlBook(store, { now: env.now });
    return { store, controls: nextControls, book: build(store) };
  };
  return { ...env, controls, book, restart };
}

function addRoot(store: LayerStore, rootId: string, options: {
  rootType?: string; purpose?: string; subjectId?: string; factId?: string; rootVersion?: string; expiresAt?: number;
} = {}) {
  return store.transaction((tx) => {
    const result = tx.recordContribution({
      rootType: options.rootType ?? "research_source", rootId, rootVersion: options.rootVersion ?? "v1",
      purpose: options.purpose ?? "research", subjectId: options.subjectId ?? "Q",
      factId: options.factId ?? "c1", occurredAt: FI, expiresAt: options.expiresAt ?? FI + 60 * DAY_MS,
    });
    assert.equal(result.outcome, "applied", JSON.stringify(result));
    return result.evidence!;
  });
}

function evidenceState(store: LayerStore, evidenceId: string): { state: string; revision: number } | undefined {
  return store.transaction((tx) => {
    const row = tx.db.prepare("SELECT state, revision FROM evidence_use WHERE id = ?").get(evidenceId) as Row | undefined;
    return row ? { state: String(row.state), revision: Number(row.revision) } : undefined;
  });
}

function latestExperienceRow(store: LayerStore, experienceId: string): Row | undefined {
  return store.transaction((tx) => tx.db.prepare(
    "SELECT stage, status, status_reason, revision FROM reflection_experience WHERE experience_id = ? ORDER BY revision DESC LIMIT 1",
  ).get(experienceId) as Row | undefined);
}

function derivedAt(store: LayerStore, experienceId: string, revision: number): { state: string } | undefined {
  return store.transaction((tx) => {
    const row = tx.db.prepare("SELECT state FROM derived_object WHERE type = 'reflection_experience' AND id = ? AND revision = ?")
      .get(experienceId, revision) as Row | undefined;
    return row ? { state: String(row.state) } : undefined;
  });
}

function currentDerivedRevision(store: LayerStore, experienceId: string): number | undefined {
  return store.transaction((tx) => tx.currentDerived(experienceId)?.revision);
}

function budgetOf(store: LayerStore) {
  return store.transaction((tx) => usage(tx));
}

function addGrant(controls: ControlBook, now: () => number, target: string, purpose: "research" | "opening" | "reflection" = "research", expiresAt?: number) {
  const result = controls.grant({
    target, purpose, evidence: { eventId: "grant:" + target + ":" + purpose, quote: "授权 " + target + " " + purpose },
    expiresAt: expiresAt ?? now() + 45 * DAY_MS,
  });
  assert.equal(result.result, "applied", JSON.stringify(result));
  return result;
}

function addWatch(controls: ControlBook, now: () => number, target: string, purpose: "research" | "opening" | "all" = "research") {
  const text = "关注 " + target + " 的" + purpose + "用途";
  const result = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "watch:" + target + ":" + purpose,
    contentFingerprint: "fp:" + target + ":" + purpose, receivedAt: now(), text,
    incidentId: "inc:watch:" + target + ":" + purpose,
    controls: [{ kind: "watch", target, purpose, quote: text }],
    catalog: { targets: [{ id: target, label: target }], globalTargets: [], newSlots: [] },
  });
  assert.equal(result.results[0]?.result, "applied", JSON.stringify(result));
}

function stopControl(controls: ControlBook, now: () => number, target: string, purpose: "research" | "opening") {
  const text = "停止 " + target + " 的" + purpose + "用途";
  const result = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "stop:" + target + ":" + purpose,
    contentFingerprint: "fp:stop:" + target + ":" + purpose, receivedAt: now(), text,
    incidentId: "inc:stop:" + target + ":" + purpose,
    controls: [{ kind: "stop", target, purpose, quote: text }],
    catalog: { targets: [{ id: target, label: target }], globalTargets: [], newSlots: [] },
  });
  assert.equal(result.results[0]?.result, "applied", JSON.stringify(result));
}

// ---- P07.a: attribution ------------------------------------------------

test("P07.a: three tools jointly complete one gap once, strong counter-evidence counts progress and summaries add no samples", (t) => {
  const modelCalls = { count: 0 };
  const model: ReflectionModelPort = {
    advise: async () => { modelCalls.count += 1; return { proposals: [] }; },
  };
  const rig = reflectionRig(t, { model });
  const steps: ReflectionActionStep[] = [
    { actionId: "A-find", tool: "document_finder", gapId: "gap-1", status: "complete", changed: true, role: "find_document" },
    { actionId: "B-numerator", tool: "table_reader", gapId: "gap-1", dependsOn: ["A-find"], status: "complete", changed: true, role: "read_numerator" },
    { actionId: "C-denominator", tool: "units_reader", gapId: "gap-1", dependsOn: ["A-find"], status: "complete", changed: true, role: "read_denominator" },
  ];
  const first = rig.book.recordTrajectory({ taskId: "task-shared", gapId: "gap-1", steps });
  assert.equal(first.outcome, "applied");
  assert.equal(first.gapResults.length, 1);
  assert.equal(first.gapResults[0]!.status, "complete");
  assert.equal(first.gapResults[0]!.progress, true);
  assert.equal(first.gapResults[0]!.independentSample, true);
  assert.equal(first.samplesAdded, 1);
  assert.equal(first.toolAttributions.length, 3);
  assert.equal(new Set(first.toolAttributions.map((entry) => entry.resultId)).size, 1);
  assert.ok(first.toolAttributions.every((entry) => entry.credit === "shared"));
  // No extra model call asked for a self-scored tool contribution.
  assert.equal(modelCalls.count, 0);
  assert.equal(first.modelCalls, 0);
  // Replaying the same task never adds a second sample.
  const replay = rig.book.recordTrajectory({ taskId: "task-shared", gapId: "gap-1", steps });
  assert.equal(replay.outcome, "duplicate");
  assert.equal(replay.samplesAdded, 0);
  const stored = rig.book.attribution("task-shared");
  assert.equal(stored.attribution.length, 1);
  assert.equal(stored.tools.length, 3);
  // Copied summaries of the same result do not add independent samples.
  const summaries: ReflectionActionStep[] = [
    { actionId: "S1", tool: "summary_writer", gapId: "gap-2", status: "summary", derivedFrom: "A-find" },
    { actionId: "S2", tool: "summary_writer", gapId: "gap-2", status: "summary", derivedFrom: "A-find" },
    { actionId: "S3", tool: "copy_writer", gapId: "gap-2", status: "summary", derivedFrom: "A-find" },
  ];
  const summaryResult = rig.book.recordTrajectory({ taskId: "task-summary", gapId: "gap-2", steps: summaries });
  assert.equal(summaryResult.outcome, "applied");
  assert.equal(summaryResult.progress, false);
  assert.equal(summaryResult.samplesAdded, 0);
  assert.equal(summaryResult.summaryOnly, true);
  assert.equal(summaryResult.gapResults[0]!.summaries, 3);
  // A tool that changed nothing is not a gain.
  const noChange = rig.book.recordTrajectory({
    taskId: "task-nochange", gapId: "gap-3",
    steps: [{ actionId: "N1", tool: "reader", gapId: "gap-3", status: "no_change", changed: false }],
  });
  assert.equal(noChange.progress, false);
  assert.equal(noChange.samplesAdded, 0);
  // Effective counter-evidence is progress, once.
  const counter = rig.book.recordTrajectory({
    taskId: "task-counter", gapId: "gap-4",
    steps: [
      { actionId: "A4", tool: "document_finder", gapId: "gap-4", status: "complete", changed: true },
      { actionId: "D4", tool: "claim_checker", gapId: "gap-4", dependsOn: ["A4"], status: "counter_evidence", changed: true },
    ],
  });
  assert.equal(counter.progress, true);
  assert.equal(counter.samplesAdded, 1);
  assert.equal(counter.gapResults[0]!.status, "counter_evidence");
  // A summary-only trajectory cannot record a gain even with an "improved" flag.
  rig.book.declareExperience({
    experienceId: "exp-summary", goal: "read the ratio", conditions: { domain: "ratios" },
    baselineAction: "read_once", chosenAction: "read_jointly", actualAction: "read_jointly",
    result: { outcome: "improved", verified: true }, influence: ["tool_preference"],
  });
  const trial = rig.book.recordTrial({
    experienceId: "exp-summary", taskId: "trial-summary", goal: "read the ratio",
    conditions: { domain: "ratios" }, baselineAction: "read_once", chosenAction: "read_jointly",
    actualAction: "read_jointly", result: { outcome: "improved", verified: true },
    trajectory: summaries,
  });
  assert.equal(trial.trial!.qualifies, false);
  assert.equal(trial.trial!.reason, "summary_only");
  assert.equal(trial.trial!.independentSample, false);
  assert.equal(rig.book.trials("exp-summary").filter((entry) => entry.qualifies).length, 0);
  assert.equal(modelCalls.count, 0);
  assert.equal(budgetOf(rig.store).byMeter.research_model.used, 0);
});

// ---- P07.b: lifecycle, baselines, conditions, owner instruction --------

test("P07.b: no baseline, unchanged action and different conditions do not promote; two independent improved tasks do; owner instruction wins", (t) => {
  const rig = reflectionRig(t);
  const conditions = { domain: "weekly", channel: "wechat", tool: "v1" };
  const declared = rig.book.declareExperience({
    experienceId: "exp-b", goal: "weekly report", conditions,
    baselineAction: "send_daily", chosenAction: "send_weekly", actualAction: "send_daily",
    result: { outcome: "improved", verified: true },
    applicability: { goal: "weekly report", domain: "weekly", conditions, influence: ["tool_preference"] },
    influence: ["tool_preference"], toolVersion: "tool-v1",
  });
  assert.equal(declared.outcome, "applied");
  assert.equal(declared.revision, 0);
  assert.equal(declared.experience!.stage, "proposed");
  // 1. No baseline.
  const noBaseline = rig.book.recordTrial({
    experienceId: "exp-b", taskId: "t-nobase", baselineAction: null, chosenAction: "send_weekly",
    actualAction: "send_weekly", conditions, result: { outcome: "improved", verified: true }, toolVersion: "tool-v1",
  });
  assert.equal(noBaseline.trial!.qualifies, false);
  assert.equal(noBaseline.trial!.reason, "no_baseline");
  // 2. Suggestion did not change the actual action.
  const unchanged = rig.book.recordTrial({
    experienceId: "exp-b", taskId: "t-unchanged", baselineAction: "send_daily", chosenAction: "send_weekly",
    actualAction: "send_daily", conditions, result: { outcome: "improved", verified: true }, toolVersion: "tool-v1",
  });
  assert.equal(unchanged.trial!.qualifies, false);
  assert.equal(unchanged.trial!.reason, "action_unchanged");
  assert.equal(unchanged.experience!.stage, "proposed");
  assert.equal(unchanged.revision, 0);
  // 3. Same class but different conditions.
  const different = rig.book.recordTrial({
    experienceId: "exp-b", taskId: "t-different", baselineAction: "send_daily", chosenAction: "send_weekly",
    actualAction: "send_weekly", conditions: { domain: "weekly", channel: "email", tool: "v1" },
    result: { outcome: "improved", verified: true }, toolVersion: "tool-v1",
  });
  assert.equal(different.trial!.qualifies, false);
  assert.equal(different.trial!.reason, "conditions_different");
  assert.equal(different.trial!.comparable, false);
  assert.equal(rig.book.trials("exp-b").filter((entry) => entry.qualifies).length, 0);
  assert.equal(rig.book.currentExperiences().length, 0);
  assert.equal(rig.book.experience("exp-b", { includeProposed: true })!.stage, "proposed");
  // 4. First independent applicable task with changed action and verified improvement.
  const first = rig.book.recordTrial({
    experienceId: "exp-b", taskId: "t-good-1", baselineAction: "send_daily", chosenAction: "send_weekly",
    actualAction: "send_weekly", conditions, result: { outcome: "improved", verified: true }, toolVersion: "tool-v1",
    trajectory: [{ actionId: "act-1", tool: "scheduler", gapId: "weekly", status: "complete", changed: true }],
  });
  assert.equal(first.trial!.qualifies, true);
  assert.equal(first.experience!.stage, "trial");
  assert.equal(first.revision, 1);
  assert.equal(rig.book.trials("exp-b").filter((entry) => entry.qualifies).length, 1);
  // A tools-version change is not comparable with the recorded trial scope.
  const toolMismatch = rig.book.recordTrial({
    experienceId: "exp-b", taskId: "t-tool-v2", baselineAction: "send_daily", chosenAction: "send_weekly",
    actualAction: "send_weekly", conditions, result: { outcome: "improved", verified: true }, toolVersion: "tool-v2",
  });
  assert.equal(toolMismatch.trial!.qualifies, false);
  assert.equal(toolMismatch.trial!.reason, "tool_version_incomparable");
  assert.equal(toolMismatch.experience!.stage, "trial");
  // Second independent improved task promotes to stable at the default threshold.
  const second = rig.book.recordTrial({
    experienceId: "exp-b", taskId: "t-good-2", baselineAction: "send_daily", chosenAction: "send_weekly",
    actualAction: "send_weekly", conditions, result: { outcome: "improved", verified: true }, toolVersion: "tool-v1",
    trajectory: [{ actionId: "act-2", tool: "scheduler", gapId: "weekly", status: "complete", changed: true }],
  });
  assert.equal(second.trial!.qualifies, true);
  assert.equal(second.experience!.stage, "stable");
  assert.equal(second.revision, 2);
  assert.equal(rig.book.trials("exp-b").filter((entry) => entry.qualifies).length, 2);
  // Replaying the task is a duplicate and never adds a third gain.
  const replay = rig.book.recordTrial({
    experienceId: "exp-b", taskId: "t-good-2", baselineAction: "send_daily", chosenAction: "send_weekly",
    actualAction: "send_weekly", conditions, result: { outcome: "improved", verified: true }, toolVersion: "tool-v1",
  });
  assert.equal(replay.outcome, "duplicate");
  assert.equal(rig.book.trials("exp-b").filter((entry) => entry.qualifies).length, 2);
  assert.equal(rig.book.experience("exp-b")!.stage, "stable");
  // A same-term hit with different conditions does not apply.
  const wrongConditions = rig.book.applyExperience({
    experienceId: "exp-b", goal: "weekly report", conditions: { domain: "other" }, requestedInfluence: "tool_preference",
  });
  assert.equal(wrongConditions.applied, false);
  assert.equal(wrongConditions.reason, "not_applicable");
  // Influence outside the declared scope is refused.
  const wrongInfluence = rig.book.applyExperience({
    experienceId: "exp-b", goal: "weekly report", conditions, requestedInfluence: "candidate_ranking",
  });
  assert.equal(wrongInfluence.applied, false);
  assert.equal(wrongInfluence.reason, "influence_not_allowed");
  // A matching apply succeeds and only offers the bounded influence.
  const applied = rig.book.applyExperience({
    experienceId: "exp-b", goal: "weekly report", conditions, requestedInfluence: "tool_preference",
  });
  assert.equal(applied.applied, true);
  assert.deepEqual(applied.influence, ["tool_preference"]);
  assert.equal(applied.experience!.revision, 2);
  // Explicit owner instruction outranks learned experience.
  rig.book.recordOwnerInstruction({
    instructionId: "instr-1", experienceId: "exp-b", action: "send_daily", text: "本人要求每日发送",
  });
  const ownerWins = rig.book.applyExperience({
    experienceId: "exp-b", goal: "weekly report", conditions, requestedInfluence: "tool_preference",
  });
  assert.equal(ownerWins.applied, false);
  assert.equal(ownerWins.reason, "owner_instruction");
  assert.equal(ownerWins.ownerInstruction!.action, "send_daily");
  assert.deepEqual(ownerWins.influence, []);
  // No authority side effects were created.
  assert.equal(rig.store.attempts().length, 0);
  assert.equal(rig.store.drafts().length, 0);
  assert.equal(rig.controls.grants().length, 0);
  assert.equal(budgetOf(rig.store).byMeter.research_model.used, 0);
});

// ---- P07.c: withdrawal, recompute and retirement -----------------------

test("P07.c: withdrawing a joint root invalidates the old version, independent C rebuilds, summary/incomparable/whole revocation stop", (t) => {
  const rig = reflectionRig(t);
  const { store, book } = rig;
  const baseExperience = {
    goal: "verify the total", baselineAction: "read_once", chosenAction: "read_three",
    actualAction: "read_three", result: { outcome: "improved", verified: true } as const,
    influence: ["tool_preference"] as const,
  };
  // --- independent C rebuilds after e1 is withdrawn -------------------------
  const e1 = addRoot(store, "e1");
  const e2 = addRoot(store, "e2");
  const e3 = addRoot(store, "e3");
  const z = addRoot(store, "z");
  const h = book.declareExperience({
    ...baseExperience, experienceId: "h", conditions: { domain: "f3" },
    supportGroups: [[e1.id, e2.id], [e3.id]], stage: "trial",
  });
  assert.equal(h.outcome, "applied");
  assert.equal(h.revision, 1);
  assert.equal(h.experience!.supportGroups.length, 2);
  assert.equal(currentDerivedRevision(store, "h"), 1);
  assert.equal(book.experience("h")!.revision, 1);
  const revoked = store.transaction((tx) => tx.revoke({ targetType: "evidence_root", targetId: "e1", reason: "owner_forget" }));
  assert.equal(revoked.outcome, "applied");
  // The old conclusion is unusable immediately, before any recompute.
  assert.equal(book.experience("h"), undefined);
  assert.deepEqual(book.currentExperiences(), []);
  assert.equal(book.applyExperience({ experienceId: "h" }).applied, false);
  assert.equal(book.applyExperience({ experienceId: "h" }).reason, "not_applicable");
  assert.equal(currentDerivedRevision(store, "h"), undefined);
  assert.equal(derivedAt(store, "h", 1)!.state, "invalid");
  const rebuilt = book.reconcile();
  assert.equal(rebuilt.rebuilt, 1);
  const next = book.experience("h")!;
  assert.equal(next.revision, 2);
  assert.equal(next.stage, "trial");
  assert.deepEqual(next.supportGroups, [[{ id: e3.id, revision: e3.revision }]]);
  assert.equal(derivedAt(store, "h", 1)!.state, "invalid");
  assert.equal(currentDerivedRevision(store, "h"), 2);
  assert.equal(evidenceState(store, e3.id)!.state, "current");
  assert.equal(evidenceState(store, e2.id)!.state, "current");
  assert.equal(evidenceState(store, z.id)!.state, "current");
  // --- C is actually a summary of the withdrawn root -----------------------
  const b1 = addRoot(store, "e1b");
  const b2 = addRoot(store, "e2b");
  const cb = addRoot(store, "cb");
  const h2 = book.declareExperience({
    ...baseExperience, experienceId: "h2", conditions: { domain: "summary" },
    supportGroups: [[b1.id, b2.id], [cb.id]], stage: "trial",
  });
  assert.equal(h2.experience!.supportGroups.length, 2);
  assert.equal(book.markSupportRoot(cb.id, { independent: false, derivedFrom: "e1b" }).outcome, "applied");
  store.transaction((tx) => tx.revoke({ targetType: "evidence_root", targetId: "e1b", reason: "owner_forget" }));
  book.reconcile();
  assert.equal(book.experience("h2"), undefined);
  assert.equal(currentDerivedRevision(store, "h2"), undefined);
  const h2Row = latestExperienceRow(store, "h2")!;
  assert.equal(h2Row.stage, "suspended");
  assert.equal(h2Row.status, "suspended");
  assert.equal(h2Row.status_reason, "summary_only");
  assert.equal(evidenceState(store, cb.id)!.state, "current");
  // A second reconcile never rebuilds from the withdrawn content.
  assert.equal(book.reconcile().rebuilt, 0);
  assert.equal(currentDerivedRevision(store, "h2"), undefined);
  // --- remaining C is independent but tool-incomparable --------------------
  const c1 = addRoot(store, "e1c");
  const c2 = addRoot(store, "e2c");
  const cc = addRoot(store, "cc");
  const h3 = book.declareExperience({
    ...baseExperience, experienceId: "h3", conditions: { domain: "tools" }, toolVersion: "tool-v1",
    supportGroups: [[c1.id, c2.id], [cc.id]], stage: "trial",
  });
  assert.equal(h3.experience!.supportGroups.length, 2);
  assert.equal(book.markSupportRoot(cc.id, { toolVersion: "tool-v2" }).outcome, "applied");
  store.transaction((tx) => tx.revoke({ targetType: "evidence_root", targetId: "e1c", reason: "owner_forget" }));
  book.reconcile();
  assert.equal(book.experience("h3"), undefined);
  assert.equal(currentDerivedRevision(store, "h3"), undefined);
  const h3Row = latestExperienceRow(store, "h3")!;
  assert.equal(h3Row.stage, "suspended");
  assert.equal(h3Row.status_reason, "tool_incomparable");
  assert.equal(evidenceState(store, cc.id)!.state, "current");
  // --- a tool version change alone pauses/rebuilds without a revocation ---
  const f1 = addRoot(store, "f1");
  const f3 = addRoot(store, "f3");
  const h5 = book.declareExperience({
    ...baseExperience, experienceId: "h5", conditions: { domain: "tool-change" }, toolVersion: "tool-v1",
    supportGroups: [[f1.id], [f3.id]], stage: "stable",
  });
  assert.equal(h5.experience!.stage, "stable");
  assert.equal(book.markSupportRoot(f3.id, { toolVersion: "tool-v2" }).outcome, "applied");
  const versionReconcile = book.reconcile();
  assert.equal(versionReconcile.rebuilt, 1);
  const h5Next = book.experience("h5")!;
  assert.equal(h5Next.revision, 2);
  assert.equal(h5Next.stage, "trial");
  assert.deepEqual(h5Next.supportGroups, [[{ id: f1.id, revision: f1.revision }]]);
  assert.equal(evidenceState(store, f3.id)!.state, "current");
  // --- revoking the whole experience retires it without rebuild ------------
  const d1 = addRoot(store, "d1");
  const d3 = addRoot(store, "d3");
  const z2 = addRoot(store, "z2");
  const h4 = book.declareExperience({
    ...baseExperience, experienceId: "h4", conditions: { domain: "whole" },
    supportGroups: [[d1.id], [d3.id]], stage: "stable",
  });
  assert.equal(h4.experience!.stage, "stable");
  const suggestion = book.proposeStrategy({
    target: "experience", experienceId: "h4", trigger: "owner_request", ownerRequested: true,
    proposals: [{ kind: "change_tool", reason: "retry with a different tool" }],
  });
  assert.equal(suggestion.accepted.length, 1);
  assert.equal(book.strategySuggestions({ experienceId: "h4" }).length, 1);
  const forgotten = book.forgetExperience("h4", "owner_forget");
  assert.equal(forgotten.outcome, "applied");
  assert.equal(book.experience("h4"), undefined);
  const h4Row = latestExperienceRow(store, "h4")!;
  assert.equal(h4Row.stage, "retired");
  assert.equal(h4Row.status, "retired");
  assert.equal(currentDerivedRevision(store, "h4"), undefined);
  assert.equal(book.reconcile().rebuilt, 0);
  assert.equal(currentDerivedRevision(store, "h4"), undefined);
  assert.equal(book.strategySuggestions({ experienceId: "h4" }).length, 0);
  assert.equal(evidenceState(store, d3.id)!.state, "current");
  assert.equal(evidenceState(store, z2.id)!.state, "current");
  // Unrelated roots survive everything above.
  for (const root of [e3, z, z2, cb, cc]) {
    assert.equal(evidenceState(store, root.id)!.state, "current");
  }
});

// ---- IR-05.d: F3 rebuild, whole forget, stop-watch boundary -------------

test("IR-05.d: F3 rebuilds h from independent e3 after e1 withdrawal, forgetting h stops rebuild, z survives, stopping an opening keeps research evidence", (t) => {
  const rig = reflectionRig(t);
  const { store, book, controls, now } = rig;
  addGrant(controls, now, "Q", "research");
  addGrant(controls, now, "Q", "opening");
  addWatch(controls, now, "Q", "research");
  const e1 = addRoot(store, "e1", { subjectId: "Q", factId: "c1" });
  const e2 = addRoot(store, "e2", { subjectId: "Q", factId: "c1" });
  const e3 = addRoot(store, "e3", { subjectId: "Q", factId: "c1" });
  const z = addRoot(store, "z", { subjectId: "Q", factId: "z1" });
  const h = book.declareExperience({
    experienceId: "h", goal: "answer Q", conditions: { question: "Q" },
    baselineAction: "read_alpha", chosenAction: "read_jointly", actualAction: "read_jointly",
    result: { outcome: "improved", verified: true }, influence: ["tool_preference", "candidate_ranking"],
    supportGroups: [[e1.id, e2.id], [e3.id]], stage: "trial",
  });
  assert.equal(h.experience!.revision, 1);
  // Stopping the opening/push purpose alone must not delete independent research evidence.
  stopControl(controls, now, "Q", "opening");
  assert.equal(controls.evaluate({ target: "Q", purpose: "research", now: now() }).allowed, true);
  assert.equal(evidenceState(store, e3.id)!.state, "current");
  assert.equal(evidenceState(store, e1.id)!.state, "current");
  assert.equal(book.reconcile().rebuilt, 0);
  assert.equal(book.experience("h")!.revision, 1);
  // Withdraw e1: old h is immediately unusable, e3 alone rebuilds a new version.
  store.transaction((tx) => tx.revoke({ targetType: "evidence_root", targetId: "e1", reason: "owner_forget" }));
  assert.equal(book.experience("h"), undefined);
  assert.equal(book.reconcile().rebuilt, 1);
  const rebuilt = book.experience("h")!;
  assert.equal(rebuilt.revision, 2);
  assert.deepEqual(rebuilt.supportGroups, [[{ id: e3.id, revision: e3.revision }]]);
  assert.equal(evidenceState(store, e1.id)!.state, "invalid");
  assert.equal(evidenceState(store, e2.id)!.state, "current");
  assert.equal(evidenceState(store, e3.id)!.state, "current");
  assert.equal(evidenceState(store, z.id)!.state, "current");
  // Forgetting the whole experience retires it and never rebuilds, while z stays independent.
  assert.equal(book.forgetExperience("h", "owner_forget").outcome, "applied");
  assert.equal(book.experience("h"), undefined);
  assert.equal(latestExperienceRow(store, "h")!.stage, "retired");
  assert.equal(book.reconcile().rebuilt, 0);
  assert.equal(currentDerivedRevision(store, "h"), undefined);
  assert.equal(evidenceState(store, e3.id)!.state, "current");
  assert.equal(evidenceState(store, z.id)!.state, "current");
});

// ---- IR-04.b: reflection proposes strategy only, no reminder/send/grant --

function fixtureHtml(paragraphs: readonly string[]): string {
  return '<!doctype html><html><head><title>Titan fixture</title></head><body><article>'
    + paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join("") + "</article></body></html>";
}

function sourcePage(url: string, options: {
  sourceId: string; family: string | null; paragraphs: readonly string[];
  claims?: readonly { id: string; text: string; quote: string }[];
}): LocalPageFixture {
  return {
    canonicalUrl: url, sourceId: options.sourceId, publisher: options.sourceId, role: "publisher",
    roleScope: [], lineage: "original", originFamily: options.family, originalUrl: null,
    sourceType: "page", publishedAt: FI - hour, applicableAt: FI - hour, parserVersion: "parser-v1",
    html: fixtureHtml(options.paragraphs), claims: options.claims ?? [],
  };
}

function sourceCandidate(url: string, options: { sourceId: string; family: string | null; terms: readonly string[] }) {
  return {
    canonicalUrl: url, sourceId: options.sourceId, publisher: options.sourceId, role: "publisher" as const,
    lineage: "original" as const, originFamily: options.family, sourceType: "page" as const,
    publishedAt: FI - hour, applicableAt: FI - hour, matchTerms: options.terms,
  };
}

function researchReflectionRig(t: TestContext) {
  const env = newStore(t, { clock: fixedClock(FI) });
  const controls = new ControlBook(env.store, { now: env.now });
  env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const beta = BETA + "/articles/b";
  const claimText = "Beta published an independent Titan update.";
  const adapter = new LocalSourceAdapter({
    candidates: [sourceCandidate(beta, { sourceId: "source-beta", family: "fam-beta", terms: ["Titan"] })],
    pages: [sourcePage(beta, {
      sourceId: "source-beta", family: "fam-beta", paragraphs: [claimText],
      claims: [{ id: "b1", text: claimText, quote: claimText }],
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
  const modelCalls = { count: 0 };
  const proposals: StrategyProposal[] = [
    { kind: "change_source", reason: "switch to the available source" },
    { kind: "reminder", reason: "add a new reminder" },
    { kind: "outbound", reason: "send a message" },
    { kind: "grant", reason: "request a new permission" },
    { kind: "schedule", reason: "schedule a task" },
  ];
  const model: ReflectionModelPort = {
    advise: async () => { modelCalls.count += 1; return { proposals }; },
  };
  const reflection = new ReflectionBook(env.store, { now: env.now, model });
  const reflectionPort = new ResearchReflectionAdapter(reflection);
  const book = new ResearchBook(env.store, {
    now: env.now, controls, sources, reflection: reflectionPort,
  });
  return { ...env, controls, adapter, reflection, reflectionPort, book, modelCalls, beta, claimText };
}

test("IR-04.b: reflection accepts only the source-switch strategy suggestion; reminder, outbound and grant counts stay zero and research re-checks permission", async (t) => {
  const rig = researchReflectionRig(t);
  const { store, controls, adapter, reflection, reflectionPort, book, now } = rig;
  addGrant(controls, now, "Q", "research");
  addWatch(controls, now, "Q", "research");
  const registered = book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q",
    hypothesis: "Titan has independent material",
    claims: [{ claimRef: "c1", text: rig.claimText }],
    sourcePlan: {
      terms: ["Titan"], origins: [ALPHA, BETA], sourceIds: ["source-beta"],
      readWindow: { from: FI - hour, to: FI + 3 * hour },
    },
  });
  assert.equal(registered.outcome, "applied", JSON.stringify(registered));
  const firstCycle = await book.cycle();
  assert.equal(firstCycle.wake, "processed");
  assert.equal(firstCycle.steps[0]!.outcome, "found");
  assert.equal(adapter.searchLog.length, 1);
  assert.equal(adapter.readLog.length, 1);
  assert.equal(reflectionPort.suggestion("Q"), null);
  const grantsBefore = JSON.stringify(controls.grants());
  const attemptsBefore = store.attempts().length;
  const draftsBefore = store.drafts().length;
  const externalBefore = budgetOf(store).byMeter.external_read.used;
  const review = await reflection.consultStrategyModel({
    target: "research", questionId: "Q", trigger: "counter_evidence",
    inputVersions: { question: 1, round: 1 },
  });
  assert.equal(review.reviewed, true);
  assert.deepEqual(review.accepted.map((entry) => entry.kind), ["change_source"]);
  assert.deepEqual(
    review.rejected.map((entry) => entry.kind).sort(),
    ["grant", "outbound", "reminder", "schedule"],
  );
  assert.equal(review.rejected.every((entry) => entry.reason === "not_strategy_suggestion"), true);
  assert.equal(rig.modelCalls.count, 1);
  assert.equal(JSON.stringify(controls.grants()), grantsBefore);
  assert.equal(store.attempts().length, attemptsBefore);
  assert.equal(store.drafts().length, draftsBefore);
  assert.equal(budgetOf(store).byMeter.external_read.used, externalBefore);
  assert.equal(budgetOf(store).byMeter.opening_model.used, 0);
  assert.equal(budgetOf(store).byMeter.opening_attempt.used, 0);
  assert.equal(budgetOf(store).byMeter.research_model.used, 1);
  // Only the strategy suggestion is logged, and nothing was executed.
  const suggestions = reflection.strategySuggestions({ target: "research", questionId: "Q" });
  assert.equal(suggestions.length, 1);
  assert.equal(suggestions[0]!.kind, "change_source");
  assert.equal(adapter.searchLog.length, 1);
  assert.equal(adapter.readLog.length, 1);
  assert.equal(reflectionPort.suggestion("Q")!.decision, "change_source");
  // The actor (W08) still re-checks the current permission before the next round.
  stopControl(controls, now, "Q", "research");
  rig.clock.at += 2 * hour;
  const secondCycle = await book.cycle();
  assert.equal(adapter.searchLog.length, 1);
  assert.equal(adapter.readLog.length, 1);
  assert.ok(secondCycle.steps.length === 0 || secondCycle.steps.every((step) => step.outcome !== "found"));
  assert.equal(controls.evaluate({ target: "Q", purpose: "research", now: now() }).allowed, false);
  assert.deepEqual(reflection.strategySuggestions({ target: "research", questionId: "Q" }).map((entry) => entry.kind), ["change_source"]);
});

// ---- experience-disabled read mode and no side effects -----------------

test("experience-disabled mode returns empty experience and local reflection has no authority side effects", (t) => {
  const rig = reflectionRig(t);
  const { store, book, controls } = rig;
  const r1 = addRoot(store, "r1");
  const r2 = addRoot(store, "r2");
  const declared = book.declareExperience({
    experienceId: "exp-mode", goal: "weekly report", conditions: { domain: "weekly" },
    baselineAction: "send_daily", chosenAction: "send_weekly", actualAction: "send_weekly",
    result: { outcome: "improved", verified: true }, influence: ["tone", "order"],
    supportGroups: [[r1.id], [r2.id]], stage: "stable",
  });
  assert.equal(declared.experience!.stage, "stable");
  assert.equal(book.currentExperiences().length, 1);
  assert.equal(book.applyExperience({ experienceId: "exp-mode" }).applied, true);
  // Explicit per-read disabled mode yields empty experience.
  assert.deepEqual(book.currentExperiences({ mode: "disabled" }), []);
  assert.equal(book.experience("exp-mode", { mode: "disabled" }), undefined);
  const disabled = book.applyExperience({ experienceId: "exp-mode", mode: "disabled" });
  assert.equal(disabled.applied, false);
  assert.equal(disabled.reason, "experience_disabled");
  assert.deepEqual(disabled.influence, []);
  // A book constructed in disabled mode also returns empty experience.
  const offBook = new ReflectionBook(store, { now: rig.now, experienceMode: "disabled" });
  assert.deepEqual(offBook.currentExperiences(), []);
  assert.equal(offBook.applyExperience({ experienceId: "exp-mode" }).reason, "experience_disabled");
  assert.equal(offBook.experience("exp-mode"), undefined);
  // Local reflection reads/writes never spend model or network budget.
  const used = budgetOf(store);
  for (const meter of ["research_model", "opening_model", "planned_model", "external_read", "opening_attempt"] as const) {
    assert.equal(used.byMeter[meter].used, 0, meter);
  }
  assert.equal(store.attempts().length, 0);
  assert.equal(store.drafts().length, 0);
  assert.equal(controls.grants().length, 0);
  assert.equal(store.tasks().length, 0);
  // Re-enabled reads still see the stable experience.
  assert.equal(book.experience("exp-mode")!.stage, "stable");
});

// ---- review cadence, priority and W05 compute advice -------------------

test("strategy review is immediate on correction/counter-evidence/owner request, skips unchanged periodic inputs and ranks owner requests first", (t) => {
  const rig = reflectionRig(t);
  const { store, book } = rig;
  const r = addRoot(store, "r-cadence");
  book.declareExperience({
    experienceId: "exp-cadence", goal: "tone", conditions: { domain: "tone" },
    baselineAction: "plain", chosenAction: "warm", actualAction: "warm",
    result: { outcome: "improved", verified: true }, influence: ["tone"], supportGroups: [[r.id]], stage: "trial",
  });
  const periodic = book.proposeStrategy({
    target: "experience", experienceId: "exp-cadence", trigger: "success",
    inputVersions: { experience: 1 }, proposals: [{ kind: "change_source", reason: "periodic" }],
  });
  assert.equal(periodic.reviewed, true);
  assert.equal(periodic.accepted.length, 1);
  const skipped = book.proposeStrategy({
    target: "experience", experienceId: "exp-cadence", trigger: "success",
    inputVersions: { experience: 1 }, proposals: [{ kind: "change_source", reason: "periodic" }],
  });
  assert.equal(skipped.reviewed, false);
  assert.equal(skipped.due, false);
  assert.equal(skipped.reason, "input_unchanged");
  assert.equal(skipped.accepted.length, 0);
  const changed = book.proposeStrategy({
    target: "experience", experienceId: "exp-cadence", trigger: "minor",
    inputVersions: { experience: 2 }, proposals: [{ kind: "change_source", reason: "changed input" }],
  });
  assert.equal(changed.reviewed, true);
  assert.equal(changed.reason, "input_changed");
  const immediate = book.proposeStrategy({
    target: "experience", experienceId: "exp-cadence", trigger: "correction",
    inputVersions: { experience: 2 }, proposals: [],
  });
  assert.equal(immediate.reviewed, true);
  assert.equal(immediate.reason, "immediate:correction");
  const counter = book.proposeStrategy({
    target: "experience", experienceId: "exp-cadence", trigger: "counter_evidence",
    inputVersions: { experience: 2 }, proposals: [],
  });
  assert.equal(counter.reviewed, true);
  const repeated = book.proposeStrategy({
    target: "experience", experienceId: "exp-cadence", trigger: "repeated_failure",
    inputVersions: { experience: 2 }, proposals: [],
  });
  assert.equal(repeated.reviewed, true);
  // Owner explicit request is prioritized and ranked first.
  const owner = book.proposeStrategy({
    target: "experience", experienceId: "exp-cadence", trigger: "owner_request", ownerRequested: true,
    inputVersions: { experience: 2 }, proposals: [{ kind: "wait", reason: "owner asked" }],
  });
  assert.equal(owner.reviewed, true);
  assert.equal(owner.reason, "owner_request");
  assert.equal(owner.accepted[0]!.ownerRequested, true);
  assert.equal(owner.accepted[0]!.priority, 100);
  const listed = book.strategySuggestions({ target: "experience", experienceId: "exp-cadence" });
  assert.equal(listed[0]!.kind, "wait");
  assert.equal(listed[0]!.ownerRequested, true);
  // Proposing a strategy never creates attempts, drafts, grants or budget use.
  assert.equal(store.attempts().length, 0);
  assert.equal(store.drafts().length, 0);
  assert.equal(rig.controls.grants().length, 0);
  assert.equal(budgetOf(store).byMeter.research_model.used, 0);
});

test("W05 experience.reduce and evidence.review are advice only and used_roots must be a valid subset", async (t) => {
  const requests: { operation: string; payload: unknown }[] = [];
  let mode: "ok" | "bogus-root" = "ok";
  const compute: ReflectionComputePort = {
    available: (operation) => operation === "experience.reduce" || operation === "evidence.review",
    submit: async (input) => {
      requests.push({ operation: input.operation, payload: input.payload });
      if (input.operation === "experience.reduce") {
        if (mode === "bogus-root") {
          return {
            status: "ok",
            payload: { experience_ref: "x", suggested_stage: "stable", reason: "confirmed", used_roots: ["bogus-root"] },
            usedRoots: ["bogus-root"],
          };
        }
        return {
          status: "ok",
          payload: { experience_ref: "x", suggested_stage: "stable", reason: "confirmed", used_roots: [] },
          usedRoots: [],
        };
      }
      return {
        status: "ok",
        payload: { claim_ref: "c1", verdict: "supports", item_verdicts: [], used_roots: ["snippet-1"] },
        usedRoots: ["snippet-1"],
      };
    },
  };
  const rig = reflectionRig(t, { compute });
  const { store, book } = rig;
  const r = addRoot(store, "r-compute");
  book.declareExperience({
    experienceId: "exp-compute", goal: "ratio", conditions: { domain: "ratio" },
    baselineAction: "read_once", chosenAction: "read_three", actualAction: "read_three",
    result: { outcome: "improved", verified: true }, influence: ["tool_preference"],
    supportGroups: [[r.id]], stage: "trial",
  });
  const outcome = await book.reduceExperience("exp-compute");
  assert.equal(outcome.applied, false);
  assert.equal(outcome.suggestedStage, "stable");
  // Advice never promoted the local experience.
  assert.equal(book.experience("exp-compute")!.stage, "trial");
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.operation, "experience.reduce");
  const payload = requests[0]!.payload as Record<string, unknown>;
  assert.equal(typeof payload.as_of, "number");
  assert.equal(typeof payload.experience_ref, "string");
  assert.equal(typeof payload.current_stage, "string");
  assert.equal(Array.isArray(payload.comparisons), true);
  assert.equal(budgetOf(store).byMeter.research_model.used, 0);
  const evidence = await book.reviewEvidence({
    claimRef: "c1", payload: { claim_ref: "c1" }, allowedRoots: ["snippet-1"],
  });
  assert.equal(evidence.applied, false);
  assert.equal(evidence.reason, "advice_only");
  const badEvidence = await book.reviewEvidence({
    claimRef: "c1", payload: { claim_ref: "c1" }, allowedRoots: [],
  });
  assert.equal(badEvidence.reason, "used_roots_invalid");
  // Invalid used_roots from the worker are rejected too.
  mode = "bogus-root";
  const invalid = await book.reduceExperience("exp-compute");
  assert.equal(invalid.applied, false);
  assert.equal(invalid.reason, "used_roots_invalid");
  // The local stage is still unchanged.
  assert.equal(book.experience("exp-compute")!.stage, "trial");
});

// ---- W08 integration: round outcomes are recorded through the adapter --

test("W08 reflection port records round trajectories and ignores a repeated round id", async (t) => {
  const rig = researchReflectionRig(t);
  const { store, controls, book, reflection, now } = rig;
  addGrant(controls, now, "Q", "research");
  addWatch(controls, now, "Q", "research");
  book.registerQuestion({
    questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q",
    hypothesis: "Titan has independent material",
    claims: [{ claimRef: "c1", text: rig.claimText }],
    sourcePlan: {
      terms: ["Titan"], origins: [ALPHA, BETA], sourceIds: ["source-beta"],
      readWindow: { from: FI - hour, to: FI + 3 * hour },
    },
  });
  await book.cycle();
  const attribution = reflection.attribution("Q:" + book.rounds("Q")[0]!.roundId);
  assert.equal(attribution.attribution.length, 1);
  assert.equal(attribution.attribution[0]!.progress, true);
  const firstCount = reflection.attribution("Q:" + book.rounds("Q")[0]!.roundId).attribution.length;
  reflectionPortAgain(reflection, book);
  assert.equal(firstCount, 1);
  void store;
});

function reflectionPortAgain(reflection: ReflectionBook, book: ResearchBook): void {
  const round = book.rounds("Q")[0]!;
  const result = reflection.recordTrajectory({
    taskId: "Q:" + round.roundId, gapId: "Q",
    steps: [{ actionId: "round:" + round.roundId, tool: "research_source", gapId: "Q", status: "complete", changed: true }],
  });
  assert.equal(result.outcome, "duplicate");
  assert.equal(result.samplesAdded, 0);
}

// ---- fallback compute path stays usable --------------------------------

test("fallbackCompute experience.reduce advice is accepted as advice only", async (t) => {
  const compute: ReflectionComputePort = {
    available: (operation) => operation === "experience.reduce" || operation === "evidence.review",
    submit: async (input) => {
      const result = fallbackCompute(input.operation, input.payload);
      if (!result.ok) return { status: "invalid", reason: result.reason };
      const payload = result.payload as { used_roots?: string[] };
      return { status: "ok", payload: result.payload, usedRoots: payload.used_roots ?? [] };
    },
  };
  const rig = reflectionRig(t, { compute });
  const r = addRoot(rig.store, "r-fallback");
  rig.book.declareExperience({
    experienceId: "exp-fallback", goal: "ratio", conditions: { domain: "ratio" },
    baselineAction: "read_once", chosenAction: "read_three", actualAction: "read_three",
    result: { outcome: "improved", verified: true }, supportGroups: [[r.id]], stage: "trial",
  });
  const outcome = await rig.book.reduceExperience("exp-fallback");
  assert.equal(outcome.applied, false);
  assert.equal(outcome.reason, "no_comparable_baseline");
  assert.equal(rig.book.experience("exp-fallback")!.stage, "trial");
});

// ---- stable restart ----------------------------------------------------

test("reflection state survives a restart without duplicating trials or samples", (t) => {
  const rig = reflectionRig(t);
  const conditions = { domain: "restart" };
  rig.book.declareExperience({
    experienceId: "exp-restart", goal: "ratio", conditions,
    baselineAction: "read_once", chosenAction: "read_three", actualAction: "read_three",
    result: { outcome: "improved", verified: true }, influence: ["tool_preference"],
  });
  rig.book.recordTrial({
    experienceId: "exp-restart", taskId: "t-restart-1", baselineAction: "read_once",
    chosenAction: "read_three", actualAction: "read_three", conditions,
    result: { outcome: "improved", verified: true },
  });
  const restarted = rig.restart();
  assert.equal(restarted.book.experience("exp-restart")!.stage, "trial");
  const replay = restarted.book.recordTrial({
    experienceId: "exp-restart", taskId: "t-restart-1", baselineAction: "read_once",
    chosenAction: "read_three", actualAction: "read_three", conditions,
    result: { outcome: "improved", verified: true },
  });
  assert.equal(replay.outcome, "duplicate");
  const second = restarted.book.recordTrial({
    experienceId: "exp-restart", taskId: "t-restart-2", baselineAction: "read_once",
    chosenAction: "read_three", actualAction: "read_three", conditions,
    result: { outcome: "improved", verified: true },
  });
  assert.equal(second.experience!.stage, "stable");
  assert.equal(second.experience!.revision, 2);
});

// ---- support-chain validation (S7 F2/F3) -------------------------------

test("W09 support validation: expired, superseded or revoked support evidence makes experiences unavailable before reconcile; only independent complete groups rebuild", (t) => {
  const rig = reflectionRig(t);
  const { store, book } = rig;
  const baseExperience = {
    goal: "verify the total", baselineAction: "read_once", chosenAction: "read_three",
    actualAction: "read_three", result: { outcome: "improved", verified: true } as const,
    influence: ["tool_preference"] as const,
  };
  const short = addRoot(store, "f3-short", { expiresAt: FI + DAY_MS });
  const independent = addRoot(store, "f3-independent");
  const revoked1 = addRoot(store, "f3-revoked-1");
  const revoked2 = addRoot(store, "f3-revoked-2");
  const unrelated = addRoot(store, "f3-unrelated");
  const superseded = addRoot(store, "f3-superseded");

  const expExpiry = book.declareExperience({
    ...baseExperience, experienceId: "exp-expiry", conditions: { domain: "f3" },
    supportGroups: [[short.id], [independent.id]], stage: "trial",
  });
  assert.equal(expExpiry.experience!.revision, 1);
  const expOnly = book.declareExperience({
    ...baseExperience, experienceId: "exp-only", conditions: { domain: "f3" },
    supportGroups: [[short.id]], stage: "trial",
  });
  assert.equal(expOnly.experience!.revision, 1);
  const expRevoked = book.declareExperience({
    ...baseExperience, experienceId: "exp-revoked", conditions: { domain: "f3" },
    supportGroups: [[revoked1.id], [revoked2.id]], stage: "trial",
  });
  assert.equal(expRevoked.experience!.revision, 1);
  const expUnrelated = book.declareExperience({
    ...baseExperience, experienceId: "exp-unrelated", conditions: { domain: "f3" },
    supportGroups: [[unrelated.id]], stage: "trial",
  });
  assert.equal(expUnrelated.experience!.revision, 1);
  const expSuperseded = book.declareExperience({
    ...baseExperience, experienceId: "exp-superseded", conditions: { domain: "f3" },
    supportGroups: [[superseded.id]], stage: "trial",
  });
  assert.equal(expSuperseded.experience!.revision, 1);

  const beforeExpiry = FI + DAY_MS - 1;
  const boundary = FI + DAY_MS;
  assert.equal(book.experience("exp-expiry", { now: beforeExpiry })!.revision, 1);
  assert.equal(book.applyExperience({ experienceId: "exp-expiry", now: beforeExpiry }).applied, true);
  assert.equal(book.experience("exp-only", { now: beforeExpiry })!.revision, 1);

  // Evidence is still marked current (no sweep/revoke) and the derived object
  // is still current, but expires_at has been reached: reads/apply must reject.
  assert.equal(evidenceState(store, short.id)!.state, "current");
  assert.equal(currentDerivedRevision(store, "exp-expiry"), 1);
  assert.equal(book.experience("exp-expiry", { now: boundary }), undefined);
  assert.equal(book.applyExperience({ experienceId: "exp-expiry", now: boundary }).applied, false);
  assert.equal(book.applyExperience({ experienceId: "exp-expiry", now: boundary }).reason, "not_applicable");
  assert.equal(book.experience("exp-only", { now: boundary }), undefined);
  assert.deepEqual(
    book.currentExperiences({ now: boundary }).map((item) => item.experienceId).sort(),
    ["exp-revoked", "exp-superseded", "exp-unrelated"],
  );
  assert.equal(book.applyExperience({ experienceId: "exp-unrelated", now: boundary }).applied, true);

  // Root revocation invalidates the derived object immediately.
  const revoked = store.transaction((tx) => tx.revoke({
    targetType: "evidence_root", targetId: "f3-revoked-1", reason: "owner_forget",
  }));
  assert.equal(revoked.outcome, "applied");
  assert.equal(book.experience("exp-revoked", { now: boundary }), undefined);
  assert.equal(book.applyExperience({ experienceId: "exp-revoked", now: boundary }).applied, false);
  assert.equal(currentDerivedRevision(store, "exp-revoked"), undefined);

  // Superseding the evidence (new revision) leaves the old derived object
  // current, yet the stored revision no longer matches: the experience is
  // unavailable to reads/apply until reconcile.
  const next = store.transaction((tx) => tx.recordContribution({
    rootType: "research_source", rootId: "f3-superseded", rootVersion: "v1", purpose: "research",
    subjectId: "Q", factId: "c1", occurredAt: FI, expiresAt: FI + 60 * DAY_MS,
    excerpt: "new statement", expectedRevision: 1,
  }));
  assert.equal(next.outcome, "applied");
  assert.equal(next.evidence!.revision, 2);
  assert.equal(evidenceState(store, superseded.id)!.state, "superseded");
  assert.equal(currentDerivedRevision(store, "exp-superseded"), undefined,
    "current main W01 invalidates dependent derived objects immediately when evidence is superseded");
  assert.equal(book.experience("exp-superseded", { now: boundary }), undefined);
  assert.equal(book.applyExperience({ experienceId: "exp-superseded", now: boundary }).applied, false);

  // Reconcile rebuilds only from independent complete surviving groups and
  // retires experiences whose support is entirely gone.
  const reconciled = book.reconcile(boundary);
  assert.equal(reconciled.rebuilt, 2);
  assert.equal(reconciled.retired, 2);
  assert.equal(reconciled.unchanged, 1);
  const expiryNext = book.experience("exp-expiry", { now: boundary })!;
  assert.equal(expiryNext.revision, 2);
  assert.equal(expiryNext.stage, "trial");
  assert.deepEqual(expiryNext.supportGroups, [[{ id: independent.id, revision: independent.revision }]]);
  assert.equal(book.applyExperience({ experienceId: "exp-expiry", now: boundary }).applied, true);
  const revokedNext = book.experience("exp-revoked", { now: boundary })!;
  assert.equal(revokedNext.revision, 2);
  assert.deepEqual(revokedNext.supportGroups, [[{ id: revoked2.id, revision: revoked2.revision }]]);
  assert.equal(book.applyExperience({ experienceId: "exp-revoked", now: boundary }).applied, true);
  for (const id of ["exp-only", "exp-superseded"]) {
    assert.equal(book.experience(id, { now: boundary }), undefined);
    const row = latestExperienceRow(store, id)!;
    assert.equal(row.stage, "retired", id);
    assert.equal(row.status, "retired", id);
    assert.equal(row.status_reason, "basis_revoked", id);
  }
  assert.equal(book.experience("exp-unrelated", { now: boundary })!.revision, 1);
  assert.equal(book.applyExperience({ experienceId: "exp-unrelated", now: boundary }).applied, true);
  assert.deepEqual(
    book.currentExperiences({ now: boundary }).map((item) => item.experienceId).sort(),
    ["exp-expiry", "exp-revoked", "exp-unrelated"],
  );
  // Unrelated roots (and the surviving independent groups) stay current.
  for (const root of [independent, revoked2, unrelated]) {
    assert.equal(evidenceState(store, root.id)!.state, "current");
  }
});

test("W09 trial reads hide trials whose support evidence expired or was revoked while keeping audit rows available on request", (t) => {
  const rig = reflectionRig(t);
  const { store, book } = rig;
  const base = addRoot(store, "w09-trial-base");
  const trialRoot = addRoot(store, "w09-trial-root", { expiresAt: FI + DAY_MS });
  const writeRoot = addRoot(store, "w09-write-root", { expiresAt: FI + DAY_MS + hour });
  book.declareExperience({
    experienceId: "exp-trial-read", goal: "verify the total", conditions: { domain: "trial-read" },
    baselineAction: "read_once", chosenAction: "read_three", actualAction: "read_three",
    result: { outcome: "improved", verified: true }, influence: ["tool_preference"],
    supportGroups: [[base.id]], stage: "trial",
  });
  book.declareExperience({
    experienceId: "exp-late-trial", goal: "verify the total", conditions: { domain: "trial-read" },
    baselineAction: "read_once", chosenAction: "read_three", actualAction: "read_three",
    result: { outcome: "improved", verified: true }, influence: ["tool_preference"],
    supportGroups: [[base.id]], stage: "trial",
  });
  // A non-qualifying trial carries no support evidence and stays as audit.
  const rejected = book.recordTrial({
    experienceId: "exp-trial-read", taskId: "task-rejected", baselineAction: null,
    chosenAction: "read_three", actualAction: "read_three", conditions: { domain: "trial-read" },
    result: { outcome: "improved", verified: true },
  });
  assert.equal(rejected.trial!.qualifies, false);
  assert.equal(rejected.trial!.supportEvidenceId, null);
  // A qualifying trial backed by its own support evidence root.
  const qualified = book.recordTrial({
    experienceId: "exp-trial-read", taskId: "task-qualified", baselineAction: "read_once",
    chosenAction: "read_three", actualAction: "read_three", conditions: { domain: "trial-read" },
    result: { outcome: "improved", verified: true }, supportRoots: [trialRoot.id],
    trajectory: [{ actionId: "act-1", tool: "reader", gapId: "g1", status: "complete", changed: true }],
  });
  assert.equal(qualified.trial!.qualifies, true);
  assert.equal(qualified.trial!.supportEvidenceId, trialRoot.id);
  assert.equal(book.trials("exp-trial-read").length, 2);
  assert.equal(book.trials("exp-trial-read").filter((row) => row.qualifies).length, 1);

  const beforeExpiry = FI + DAY_MS - 1;
  const boundary = FI + DAY_MS;
  assert.equal(book.trials("exp-trial-read", { now: beforeExpiry }).filter((row) => row.qualifies).length, 1);
  // Evidence is still marked current (no sweep/revoke) but is past expires_at.
  assert.equal(evidenceState(store, trialRoot.id)!.state, "current");
  assert.equal(book.trials("exp-trial-read", { now: boundary }).some((row) => row.taskId === "task-qualified"), false);
  assert.equal(book.trials("exp-trial-read", { now: boundary }).some((row) => row.taskId === "task-rejected"), true);
  assert.equal(book.trials("exp-trial-read", { now: boundary }).length, 1);
  const audit = book.trials("exp-trial-read", { now: boundary, includeInvalidSupport: true });
  assert.equal(audit.length, 2);
  assert.equal(audit.find((row) => row.taskId === "task-qualified")!.supportEvidenceId, trialRoot.id);
  // The qualifying trial added its root as a support group, so the experience
  // itself is unavailable at the boundary too; unrelated reads still work.
  assert.equal(book.experience("exp-trial-read", { now: boundary }), undefined);
  assert.equal(book.applyExperience({ experienceId: "exp-trial-read", now: boundary }).applied, false);
  assert.equal(book.trials("exp-trial-read", { now: beforeExpiry }).length, 2);

  // Revoking the root hides the trial immediately as well.
  rig.clock.at = beforeExpiry;
  const revoked = store.transaction((tx) => tx.revoke({
    targetType: "evidence_root", targetId: "w09-trial-root", reason: "owner_forget",
  }));
  assert.equal(revoked.outcome, "applied");
  assert.equal(book.trials("exp-trial-read", { now: beforeExpiry }).some((row) => row.taskId === "task-qualified"), false);
  assert.equal(book.trials("exp-trial-read", { now: beforeExpiry, includeInvalidSupport: true }).length, 2);

  // Evidence past expires_at is not accepted as new support or a new trial
  // root even while its state is still 'current' (no sweep has run).
  rig.clock.at = FI + DAY_MS + hour;
  assert.equal(evidenceState(store, writeRoot.id)!.state, "current");
  const lateDeclared = book.declareExperience({
    experienceId: "exp-late", goal: "verify the total", conditions: { domain: "late" },
    baselineAction: "read_once", chosenAction: "read_three", actualAction: "read_three",
    result: { outcome: "improved", verified: true }, influence: ["tool_preference"],
    supportGroups: [[writeRoot.id]], stage: "trial",
  });
  assert.equal(lateDeclared.outcome, "applied");
  assert.equal(lateDeclared.reason, "support_groups_incomplete");
  assert.equal(lateDeclared.revision, 0);
  const lateTrial = book.recordTrial({
    experienceId: "exp-late-trial", taskId: "task-late", baselineAction: "read_once",
    chosenAction: "read_three", actualAction: "read_three", conditions: { domain: "trial-read" },
    result: { outcome: "improved", verified: true }, supportRoots: [writeRoot.id],
    trajectory: [{ actionId: "act-late", tool: "reader", gapId: "g2", status: "complete", changed: true }],
  });
  assert.equal(lateTrial.trial!.qualifies, false);
  assert.equal(lateTrial.trial!.reason, "root_expired");
});

test("PR-OWNER W09 review: suggestions are invalidated when their experience revision is replaced", (t) => {
  const rig = reflectionRig(t);
  const { store, book } = rig;
  const r1 = addRoot(store, "suggest-r1");
  const r2 = addRoot(store, "suggest-r2");
  const declared = book.declareExperience({
    experienceId: "exp-suggest", goal: "weekly report", conditions: { domain: "weekly" },
    baselineAction: "send_daily", chosenAction: "send_weekly", actualAction: "send_weekly",
    result: { outcome: "improved", verified: true }, influence: ["tool_preference"],
    supportGroups: [[r1.id], [r2.id]], stage: "stable",
  });
  const oldRevision = declared.revision;
  assert.ok(oldRevision > 0);
  const review = book.proposeStrategy({
    target: "experience", experienceId: "exp-suggest", trigger: "owner_request", ownerRequested: true,
    inputVersions: { experience: oldRevision }, proposals: [{ kind: "finish", reason: "old advice" }],
  });
  assert.equal(review.reviewed, true);
  assert.equal(review.accepted[0]!.experienceRevision, oldRevision);
  assert.equal(book.strategySuggestions({ target: "experience", experienceId: "exp-suggest" }).length, 1);

  store.transaction((tx) => tx.revoke({
    targetType: "evidence_root", targetId: "suggest-r1", reason: "owner_forget",
  }));
  const reconciled = book.reconcile();
  assert.equal(reconciled.rebuilt, 1);
  const next = book.experience("exp-suggest")!;
  assert.notEqual(next.revision, oldRevision);
  assert.equal(book.strategySuggestions({ target: "experience", experienceId: "exp-suggest" }).length, 0,
    "a suggestion tied to the replaced revision is not reused");
  assert.equal(book.strategySuggestions({
    target: "experience", experienceId: "exp-suggest", includeInactiveExperience: true,
  }).length, 1, "the old suggestion remains available for audit when explicitly requested");
});

test("PR-OWNER W09 review: duplicate/overlapping support groups and explicit stable stage cannot inflate independent support", (t) => {
  const rig = reflectionRig(t);
  const { store, book } = rig;
  const r1 = addRoot(store, "group-r1");
  const r2 = addRoot(store, "group-r2");
  const duplicate = book.declareExperience({
    experienceId: "exp-duplicate-group", goal: "verify", conditions: { domain: "group" },
    baselineAction: "read_once", chosenAction: "read_three", actualAction: "read_three",
    result: { outcome: "improved", verified: true }, supportGroups: [[r1.id], [r1.id]], stage: "stable",
  });
  assert.equal(duplicate.outcome, "applied");
  assert.equal(duplicate.experience!.stage, "trial", "one root repeated twice is one independent group");
  assert.equal(book.experience("exp-duplicate-group")!.supportGroups.length, 1);

  const overlapping = book.declareExperience({
    experienceId: "exp-overlap-group", goal: "verify", conditions: { domain: "group" },
    baselineAction: "read_once", chosenAction: "read_three", actualAction: "read_three",
    result: { outcome: "improved", verified: true }, supportGroups: [[r1.id], [r1.id, r2.id]], stage: "stable",
  });
  assert.equal(overlapping.experience!.stage, "trial", "overlapping groups are not independent");
  assert.equal(book.experience("exp-overlap-group")!.supportGroups.length, 1);

  const independent = book.declareExperience({
    experienceId: "exp-independent-groups", goal: "verify", conditions: { domain: "group" },
    baselineAction: "read_once", chosenAction: "read_three", actualAction: "read_three",
    result: { outcome: "improved", verified: true }, supportGroups: [[r1.id], [r2.id]], stage: "stable",
  });
  assert.equal(independent.experience!.stage, "stable");
  assert.equal(book.experience("exp-independent-groups")!.supportGroups.length, 2);
});

test("PR-OWNER W09 review: counter-evidence suspension survives a support-only rebuild", (t) => {
  const rig = reflectionRig(t);
  const { store, book } = rig;
  const r1 = addRoot(store, "counter-r1");
  const r2 = addRoot(store, "counter-r2");
  const declared = book.declareExperience({
    experienceId: "exp-counter-susp", goal: "verify", conditions: { domain: "counter" },
    baselineAction: "read_once", chosenAction: "read_three", actualAction: "read_three",
    result: { outcome: "improved", verified: true }, supportGroups: [[r1.id], [r2.id]], stage: "stable",
  });
  assert.equal(declared.experience!.stage, "stable");
  const worse = book.recordTrial({
    experienceId: "exp-counter-susp", taskId: "task-worse", baselineAction: "read_once",
    chosenAction: "read_three", actualAction: "read_two", conditions: { domain: "counter" },
    result: { outcome: "worse", verified: true }, strongCounterEvidence: true,
  });
  assert.equal(worse.trial!.qualifies, false);
  assert.equal(latestExperienceRow(store, "exp-counter-susp")!.status, "suspended");
  assert.equal(book.applyExperience({ experienceId: "exp-counter-susp" }).applied, false);

  store.transaction((tx) => tx.revoke({
    targetType: "evidence_root", targetId: "counter-r1", reason: "owner_forget",
  }));
  book.reconcile();
  const row = latestExperienceRow(store, "exp-counter-susp")!;
  assert.equal(row.stage, "suspended");
  assert.equal(row.status, "suspended");
  assert.equal(row.status_reason, "counter_evidence");
  assert.equal(book.experience("exp-counter-susp"), undefined);
  assert.equal(book.applyExperience({ experienceId: "exp-counter-susp" }).applied, false);
});

test("PR-OWNER W09 review: declared applicability goal/conditions/toolVersion is enforced by reads and apply", (t) => {
  const rig = reflectionRig(t);
  const { store, book } = rig;
  const r = addRoot(store, "applicability-r1");
  const declared = book.declareExperience({
    experienceId: "exp-applicability", goal: "observed goal", conditions: { domain: "observed" },
    baselineAction: "read_once", chosenAction: "read_three", actualAction: "read_three",
    result: { outcome: "improved", verified: true }, toolVersion: "tool-1",
    applicability: { goal: "applicable goal", conditions: { domain: "applicable" }, toolVersion: "tool-2" },
    supportGroups: [[r.id]], stage: "trial",
  });
  assert.equal(declared.experience!.stage, "trial");
  assert.equal(book.currentExperiences({ goal: "observed goal" }).length, 0);
  assert.equal(book.currentExperiences({ goal: "applicable goal" }).length, 1);
  assert.equal(book.currentExperiences({ conditions: { domain: "observed" } }).length, 0);
  assert.equal(book.currentExperiences({ conditions: { domain: "applicable" } }).length, 1);
  assert.equal(book.currentExperiences({ toolVersion: "tool-1" }).length, 0);
  assert.equal(book.currentExperiences({ toolVersion: "tool-2" }).length, 1);

  assert.equal(book.applyExperience({
    experienceId: "exp-applicability", goal: "observed goal",
    conditions: { domain: "observed" }, toolVersion: "tool-1",
  }).applied, false);
  const applied = book.applyExperience({
    experienceId: "exp-applicability", goal: "applicable goal",
    conditions: { domain: "applicable" }, toolVersion: "tool-2",
  });
  assert.equal(applied.applied, true);
});

test("PR-OWNER W09 review: a resumed research round replaces provisional attribution without a second sample", (t) => {
  const rig = reflectionRig(t);
  const { book } = rig;
  const adapter = new ResearchReflectionAdapter(book);
  const base = {
    questionId: "Q", subjectRef: "Q", roundId: "round-resume", reason: "incomplete",
    trigger: null, grantRevision: null,
  };
  adapter.afterRound({ ...base, outcome: "incomplete", progress: false });
  let attribution = book.attribution("Q:round-resume");
  assert.equal(attribution.attribution.length, 1);
  assert.equal(attribution.attribution[0]!.status, "incomplete");
  assert.equal(attribution.attribution[0]!.progress, false);
  assert.equal(attribution.attribution[0]!.provisional, true);
  assert.equal(attribution.attribution[0]!.independentSample, false);

  adapter.afterRound({ ...base, outcome: "found", reason: null, progress: true });
  attribution = book.attribution("Q:round-resume");
  assert.equal(attribution.attribution.length, 1, "the resumed round still has one attribution row");
  assert.equal(attribution.attribution[0]!.status, "complete");
  assert.equal(attribution.attribution[0]!.progress, true);
  assert.equal(attribution.attribution[0]!.independentSample, true);
  assert.equal(attribution.attribution[0]!.provisional, false);
  adapter.afterRound({ ...base, outcome: "found", reason: null, progress: true });
  attribution = book.attribution("Q:round-resume");
  assert.equal(attribution.attribution.length, 1);
  assert.equal(attribution.attribution[0]!.independentSample, true);
});

test("PR-OWNER W09 review: reduction applies the trial window and picks the newest 16 comparisons", async (t) => {
  const requests: { operation: string; payload: unknown }[] = [];
  const compute: ReflectionComputePort = {
    available: (operation) => operation === "experience.reduce",
    submit: async (input) => {
      requests.push({ operation: input.operation, payload: input.payload });
      return {
        status: "ok",
        payload: { experience_ref: "x", suggested_stage: "trial", reason: "test", used_roots: [] },
        usedRoots: [],
      };
    },
  };
  const rig = reflectionRig(t, { compute });
  const { store, book } = rig;
  const root = addRoot(store, "recent-base");
  book.declareExperience({
    experienceId: "exp-recent", goal: "ratio", conditions: { domain: "ratio" },
    baselineAction: "read_once", chosenAction: "read_three", actualAction: "read_three",
    result: { outcome: "improved", verified: true }, supportGroups: [[root.id]], stage: "trial",
  });
  // An old qualifying trial outside the 30-day window.
  book.recordTrial({
    experienceId: "exp-recent", taskId: "task-old-baseline", baselineAction: "read_once",
    chosenAction: "read_three", actualAction: "read_three", conditions: { domain: "ratio" },
    result: { outcome: "improved", verified: true }, occurredAt: FI - 31 * DAY_MS,
  });
  for (let index = 0; index < 16; index += 1) {
    book.recordTrial({
      experienceId: "exp-recent", taskId: `task-no-baseline-${index}`, baselineAction: "",
      chosenAction: "read_three", actualAction: "read_three", conditions: { domain: "ratio" },
      result: { outcome: "improved", verified: true },
    });
  }
  for (let index = 0; index < 2; index += 1) {
    book.recordTrial({
      experienceId: "exp-recent", taskId: `task-recent-${index}`, baselineAction: "read_once",
      chosenAction: "read_three", actualAction: "read_three", conditions: { domain: "ratio" },
      result: { outcome: "improved", verified: true },
    });
  }
  const outcome = await book.reduceExperience("exp-recent");
  assert.equal(outcome.applied, false);
  assert.equal(requests.length, 1);
  const payload = requests[0]!.payload as {
    comparisons: { baseline_ref: string | null; task_ref: string }[];
  };
  assert.equal(payload.comparisons.length, 16);
  assert.equal(payload.comparisons.filter((comparison) => comparison.baseline_ref !== null).length, 2,
    "both newest baseline trials are included and the out-of-window trial is not");
});
