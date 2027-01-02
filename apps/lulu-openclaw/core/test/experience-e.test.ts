import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, ReflectionBook, SOURCE_ORDERING_GOAL, SOURCE_ORDERING_ORIGIN, LayerStore,
} from "../index.ts";
import { fixedClock, newStore, startAt } from "./store-support.ts";

// L10-0101-E step 3 (E0/E1 synthetic): first experience is a low-risk order
// among already allowed research sources. Baseline, suggestion version, the
// actual executed action and its verified result are kept separately. No
// model, network, WeChat or personal data is touched.

const DAY = 86_400_000;
const FI = startAt;

type Row = Record<string, unknown>;

function rig(t: TestContext, options: { experienceMode?: "enabled" | "disabled" } = {}) {
  const env = newStore(t, { clock: fixedClock(FI) });
  const book = new ReflectionBook(env.store, { now: env.now, experienceMode: options.experienceMode });
  return { ...env, book };
}

function addRoot(store: LayerStore, rootId: string, at = FI, options: {
  rootType?: string; purpose?: string; subjectId?: string; factId?: string; expiresAt?: number;
} = {}) {
  return store.transaction((tx) => {
    const result = tx.recordContribution({
      rootType: options.rootType ?? "research_source", rootId, rootVersion: "v1",
      purpose: options.purpose ?? "research", subjectId: options.subjectId ?? "Q",
      factId: options.factId ?? "c1", signal: "supports", occurredAt: at,
      expiresAt: options.expiresAt ?? FI + 60 * DAY,
    });
    assert.equal(result.outcome, "applied", JSON.stringify(result));
    return result.evidence!;
  });
}

function declareOrder(book: ReflectionBook, experienceId = "exp-order", result = { outcome: "improved" as const, verified: true }) {
  return book.declareExperience({
    experienceId, goal: SOURCE_ORDERING_GOAL, origin: SOURCE_ORDERING_ORIGIN,
    conditions: { domain: "science", tool: "fixture-v1" },
    baselineAction: "wait", chosenAction: "change_source", actualAction: "change_source",
    result, influence: ["order"], toolVersion: "fixture-v1", requiresControl: true,
    applicability: { goal: SOURCE_ORDERING_GOAL, domain: "science", conditions: { domain: "science", tool: "fixture-v1" } },
  });
}

function recordControl(book: ReflectionBook, store: LayerStore, input: {
  experienceId: string; taskId: string; controlTaskId: string; suggestionRevision: number;
  controlRootId: string; controlOutcome?: "same" | "worse" | "improved" | "unknown";
  verifier?: string; rootType?: string;
}) {
  const root = addRoot(store, input.controlRootId, FI, {
    rootType: input.rootType ?? "control_run", purpose: "reflection.control",
    subjectId: input.experienceId, factId: input.taskId,
  });
  return book.recordControlValidation({
    experienceId: input.experienceId, taskId: input.taskId, controlTaskId: input.controlTaskId,
    suggestionRevision: input.suggestionRevision,
    baselineAction: "wait", suggestionAction: "change_source",
    actualAction: "change_source", controlAction: "wait",
    treatmentResult: { outcome: "improved", verified: true },
    controlResult: { outcome: input.controlOutcome ?? "same", verified: true },
    evidenceRoot: root.id, verifier: input.verifier ?? "host-control",
    independence: "separate_task",
  });
}

function trial(book: ReflectionBook, input: {
  experienceId?: string; taskId: string; suggestionRevision: number; controlId?: string;
  supportRoot: string; sampleKey?: string; actualAction?: string; baselineAction?: string | null;
  result?: { outcome: "improved" | "same" | "worse" | "unknown"; verified: boolean };
}) {
  return book.recordTrial({
    experienceId: input.experienceId ?? "exp-order", taskId: input.taskId, goal: SOURCE_ORDERING_GOAL,
    conditions: { domain: "science", tool: "fixture-v1" },
    baselineAction: input.baselineAction === undefined ? "wait" : input.baselineAction,
    chosenAction: "change_source", actualAction: input.actualAction ?? "change_source",
    result: input.result ?? { outcome: "improved", verified: true }, toolVersion: "fixture-v1",
    suggestionRevision: input.suggestionRevision,
    ...(input.controlId ? { controlId: input.controlId } : {}),
    supportRoots: [input.supportRoot],
    ...(input.sampleKey ? { sampleKey: input.sampleKey } : {}),
    trajectory: [{
      actionId: "act-" + input.taskId, tool: "source_order", gapId: "gap-" + input.taskId,
      status: "complete", changed: true, evidenceRoot: input.supportRoot,
    }],
  });
}

test("E4/experience: low-risk source ordering starts from a proposed verified clue, needs an independent control and the existing two-sample threshold", (t) => {
  const { store, book } = rig(t);
  const declared = declareOrder(book);
  assert.equal(declared.outcome, "applied");
  assert.equal(declared.experience!.stage, "proposed");
  assert.equal(declared.revision, 0);
  assert.equal(declared.experience!.requiresControl, true);
  assert.equal(declared.experience!.origin, SOURCE_ORDERING_ORIGIN);
  // Normal reads still hide the proposed experience.
  assert.equal(book.currentExperiences().length, 0);
  assert.equal(book.applyExperience({ experienceId: "exp-order", goal: SOURCE_ORDERING_GOAL }).applied, false);
  // The constrained trial entry point exposes it with its suggestion version.
  const candidates = book.trialCandidates({
    goal: SOURCE_ORDERING_GOAL, domain: "science", conditions: { domain: "science", tool: "fixture-v1" },
  });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]!.experienceId, "exp-order");
  assert.equal(candidates[0]!.suggestionVersion, 0);
  assert.equal(candidates[0]!.baselineAction, "wait");
  assert.equal(candidates[0]!.chosenAction, "change_source");
  assert.deepEqual(candidates[0]!.influence, ["order"]);
  const trialApply = book.applyTrialCandidate({
    experienceId: "exp-order", goal: SOURCE_ORDERING_GOAL, domain: "science",
    conditions: { domain: "science", tool: "fixture-v1" }, requestedInfluence: "order",
  });
  assert.equal(trialApply.applied, true);
  assert.deepEqual(trialApply.influence, ["order"]);
  assert.equal(trialApply.experience!.revision, 0);

  // Baseline and suggestion are stored separately before any credit.
  const control1 = recordControl(book, store, {
    experienceId: "exp-order", taskId: "task-1", controlTaskId: "control-arm-1",
    suggestionRevision: 0, controlRootId: "ctrl-1",
  });
  assert.equal(control1.outcome, "applied", JSON.stringify(control1));
  assert.equal(control1.control!.baselineAction, "wait");
  assert.equal(control1.control!.suggestionAction, "change_source");
  assert.equal(control1.control!.actualAction, "change_source");
  assert.equal(control1.control!.controlAction, "wait");
  assert.equal(control1.control!.controlResult.outcome, "same");
  const obs1 = addRoot(store, "obs-1", FI, { purpose: "research", subjectId: "exp-order", factId: "task-1" });
  const first = trial(book, {
    taskId: "task-1", suggestionRevision: 0, controlId: control1.control!.controlId,
    supportRoot: obs1.id, sampleKey: "logical-1",
  });
  assert.equal(first.outcome, "applied", JSON.stringify(first));
  assert.equal(first.trial!.qualifies, true, JSON.stringify(first.trial));
  assert.equal(first.trial!.executedSuggestion, true);
  assert.equal(first.trial!.controlValidated, true);
  assert.equal(first.trial!.suggestionRevision, 0);
  assert.equal(first.trial!.baselinePresent, true);
  assert.equal(first.experience!.stage, "trial");
  assert.equal(first.revision, 1);
  // Attribution is scoped to the actual executed action and its evidence root.
  const attribution = book.attribution("task-1");
  assert.equal(attribution.attribution.length, 1);
  assert.equal(attribution.attribution[0]!.progress, true);
  assert.equal(attribution.attribution[0]!.experienceId, "exp-order");
  assert.deepEqual(attribution.tools.map((tool) => tool.actionId), ["act-task-1"]);
  assert.equal(attribution.tools[0]!.credit, "shared");
  assert.deepEqual(attribution.attribution[0]!.evidenceRoots!.map((root) => root.evidenceId), [obs1.id]);
  // Both the observation and the independent control belong to the support
  // group, so revoking either one invalidates the joint support.
  assert.deepEqual(first.experience!.supportGroups[0]!.map((member) => member.id).sort(), [obs1.id, control1.control!.evidenceId].sort());
  assert.equal(book.currentExperiences({ goal: SOURCE_ORDERING_GOAL }).length, 1);
  assert.equal(book.currentExperiences({ goal: SOURCE_ORDERING_GOAL })[0]!.stage, "trial");

  // Second independent comparable task with its own control promotes at the
  // existing threshold (two independent samples).
  const control2 = recordControl(book, store, {
    experienceId: "exp-order", taskId: "task-2", controlTaskId: "control-arm-2",
    suggestionRevision: 1, controlRootId: "ctrl-2",
  });
  assert.equal(control2.outcome, "applied", JSON.stringify(control2));
  const obs2 = addRoot(store, "obs-2", FI, { purpose: "research", subjectId: "exp-order", factId: "task-2" });
  const second = trial(book, {
    taskId: "task-2", suggestionRevision: 1, controlId: control2.control!.controlId,
    supportRoot: obs2.id, sampleKey: "logical-2",
  });
  assert.equal(second.trial!.qualifies, true, JSON.stringify(second.trial));
  assert.equal(second.trial!.suggestionRevision, 1);
  assert.equal(second.experience!.stage, "stable");
  assert.equal(second.revision, 2);
  // Only two independent samples count, and both control records are kept.
  assert.equal(book.trials("exp-order").filter((entry) => entry.qualifies).length, 2);
  assert.equal(book.controlValidations("exp-order").length, 2);
  // Owner instruction still outranks a stable experience.
  book.recordOwnerInstruction({ instructionId: "owner-say", experienceId: "exp-order", action: "wait", text: "先等一等" });
  const ownerWins = book.applyExperience({
    experienceId: "exp-order", goal: SOURCE_ORDERING_GOAL, conditions: { domain: "science", tool: "fixture-v1" },
    requestedInfluence: "order",
  });
  assert.equal(ownerWins.applied, false);
  assert.equal(ownerWins.reason, "owner_instruction");
});

test("E4/experience: B suggested but C executed gets no credit; missing baseline or missing/invalid control never promotes", (t) => {
  const { store, book } = rig(t);
  declareOrder(book);
  // Baseline present, suggestion B, actual C, verified "improved": no credit.
  const wrong = book.recordTrial({
    experienceId: "exp-order", taskId: "task-c", goal: SOURCE_ORDERING_GOAL,
    conditions: { domain: "science", tool: "fixture-v1" }, baselineAction: "wait",
    chosenAction: "change_source", actualAction: "change_tool",
    result: { outcome: "improved", verified: true }, toolVersion: "fixture-v1",
    suggestionRevision: 0,
  });
  assert.equal(wrong.trial!.qualifies, false);
  assert.equal(wrong.trial!.reason, "suggestion_not_executed");
  assert.equal(wrong.trial!.executedSuggestion, false);
  assert.equal(wrong.experience!.stage, "proposed");
  assert.equal(wrong.revision, 0);
  // Missing baseline does not promote.
  const noBaseline = trial(book, {
    taskId: "task-nobase", suggestionRevision: 0, supportRoot: addRoot(store, "obs-nb").id,
    baselineAction: null,
  });
  assert.equal(noBaseline.trial!.qualifies, false);
  assert.equal(noBaseline.trial!.reason, "no_baseline");
  assert.equal(noBaseline.experience!.stage, "proposed");
  // Missing control does not promote even with a verified observation.
  const noControl = trial(book, {
    taskId: "task-nocontrol", suggestionRevision: 0, supportRoot: addRoot(store, "obs-nc").id,
  });
  assert.equal(noControl.trial!.qualifies, false);
  assert.equal(noControl.trial!.reason, "control_missing");
  // Invalid control records are rejected before they can be used.
  const selfVerified = recordControl(book, store, {
    experienceId: "exp-order", taskId: "task-self", controlTaskId: "arm-self",
    suggestionRevision: 0, controlRootId: "ctrl-self", verifier: "model",
  });
  assert.equal(selfVerified.outcome, "invalid");
  assert.equal(selfVerified.reason, "control_verifier_invalid");
  const controlImproved = recordControl(book, store, {
    experienceId: "exp-order", taskId: "task-ci", controlTaskId: "arm-ci",
    suggestionRevision: 0, controlRootId: "ctrl-ci", controlOutcome: "improved",
  });
  assert.equal(controlImproved.outcome, "invalid");
  assert.equal(controlImproved.reason, "control_improved_no_gain");
  const reflectionRoot = recordControl(book, store, {
    experienceId: "exp-order", taskId: "task-rr", controlTaskId: "arm-rr",
    suggestionRevision: 0, controlRootId: "ctrl-rr", rootType: "reflection_trial",
  });
  assert.equal(reflectionRoot.outcome, "invalid");
  assert.equal(reflectionRoot.reason, "control_root_not_independent");
  const sameTask = recordControl(book, store, {
    experienceId: "exp-order", taskId: "task-same", controlTaskId: "task-same",
    suggestionRevision: 0, controlRootId: "ctrl-same",
  });
  assert.equal(sameTask.outcome, "invalid");
  assert.equal(sameTask.reason, "control_not_independent");
  const staleVersion = recordControl(book, store, {
    experienceId: "exp-order", taskId: "task-stale", controlTaskId: "arm-stale",
    suggestionRevision: 4, controlRootId: "ctrl-stale",
  });
  assert.equal(staleVersion.outcome, "invalid");
  assert.equal(staleVersion.reason, "suggestion_version_mismatch");
  // A valid control whose independent evidence root is revoked cannot be used.
  const revokedControl = recordControl(book, store, {
    experienceId: "exp-order", taskId: "task-rc", controlTaskId: "arm-rc",
    suggestionRevision: 0, controlRootId: "ctrl-rc",
  });
  assert.equal(revokedControl.outcome, "applied");
  const revoked = store.transaction((tx) => tx.revoke({
    targetType: "evidence", targetId: revokedControl.control!.evidenceId, reason: "control_source_revoked",
  }));
  assert.equal(revoked.outcome, "applied");
  const rejected = trial(book, {
    taskId: "task-rc", suggestionRevision: 0, controlId: revokedControl.control!.controlId,
    supportRoot: addRoot(store, "obs-rc").id,
  });
  assert.equal(rejected.trial!.qualifies, false);
  assert.equal(rejected.trial!.reason, "control_root_invalid");
  assert.equal(rejected.experience!.stage, "proposed");
  assert.equal(book.currentExperiences({ goal: SOURCE_ORDERING_GOAL }).length, 0);
  // A logical sample key already counted cannot add a second sample.
  const controlA = recordControl(book, store, {
    experienceId: "exp-order", taskId: "task-s1", controlTaskId: "arm-s1",
    suggestionRevision: 0, controlRootId: "ctrl-s1",
  });
  const first = trial(book, {
    taskId: "task-s1", suggestionRevision: 0, controlId: controlA.control!.controlId,
    supportRoot: addRoot(store, "obs-s1").id, sampleKey: "same-logical-task",
  });
  assert.equal(first.trial!.qualifies, true, JSON.stringify(first.trial));
  const controlB = recordControl(book, store, {
    experienceId: "exp-order", taskId: "task-s2", controlTaskId: "arm-s2",
    suggestionRevision: 1, controlRootId: "ctrl-s2",
  });
  const dup = trial(book, {
    taskId: "task-s2", suggestionRevision: 1, controlId: controlB.control!.controlId,
    supportRoot: addRoot(store, "obs-s2").id, sampleKey: "same-logical-task",
  });
  assert.equal(dup.trial!.qualifies, false);
  assert.equal(dup.trial!.reason, "duplicate_sample");
  assert.equal(dup.experience!.stage, "trial");
});

test("E4/experience: revoking a control downgrades then retires, rollback is final, disabled mode gives no influence", (t) => {
  const { store, book } = rig(t);
  declareOrder(book);
  const c1 = recordControl(book, store, {
    experienceId: "exp-order", taskId: "task-1", controlTaskId: "arm-1",
    suggestionRevision: 0, controlRootId: "ctrl-1",
  });
  const obs1 = addRoot(store, "obs-1", FI, { purpose: "research", subjectId: "exp-order", factId: "task-1" });
  assert.equal(trial(book, {
    taskId: "task-1", suggestionRevision: 0, controlId: c1.control!.controlId,
    supportRoot: obs1.id, sampleKey: "logical-1",
  }).experience!.stage, "trial");
  const c2 = recordControl(book, store, {
    experienceId: "exp-order", taskId: "task-2", controlTaskId: "arm-2",
    suggestionRevision: 1, controlRootId: "ctrl-2",
  });
  const obs2 = addRoot(store, "obs-2", FI, { purpose: "research", subjectId: "exp-order", factId: "task-2" });
  assert.equal(trial(book, {
    taskId: "task-2", suggestionRevision: 1, controlId: c2.control!.controlId,
    supportRoot: obs2.id, sampleKey: "logical-2",
  }).experience!.stage, "stable");
  // Revoked control evidence: unavailable immediately, then rebuilt from the
  // remaining independent control-validated group at trial stage.
  store.transaction((tx) => tx.revoke({
    targetType: "evidence", targetId: c1.control!.evidenceId, reason: "control_revoked",
  }));
  assert.equal(book.experience("exp-order"), undefined);
  assert.equal(book.trials("exp-order").filter((row) => row.qualifies).length, 1);
  const reconciled = book.reconcile();
  assert.equal(reconciled.rebuilt, 1);
  assert.equal(book.experience("exp-order")!.stage, "trial");
  assert.equal(book.experience("exp-order")!.revision, 3);
  // Losing the last joint support retires the experience.
  store.transaction((tx) => tx.revoke({
    targetType: "evidence", targetId: c2.control!.evidenceId, reason: "control_revoked",
  }));
  assert.equal(book.experience("exp-order"), undefined);
  const retired = book.reconcile();
  assert.equal(retired.retired, 1);
  assert.equal(book.experience("exp-order", { includeProposed: true }), undefined);
  assert.equal(book.applyExperience({ experienceId: "exp-order", goal: SOURCE_ORDERING_GOAL }).applied, false);
  // A late trial cannot resurrect the retired experience.
  const late = trial(book, {
    taskId: "task-late", suggestionRevision: 2, supportRoot: addRoot(store, "obs-late").id,
  });
  assert.equal(late.outcome, "invalid");
  assert.equal(late.reason, "experience_retired");
  // Rollback on a fresh experience is final for old evidence as well.
  declareOrder(book, "exp-rollback");
  const cr = recordControl(book, store, {
    experienceId: "exp-rollback", taskId: "task-r1", controlTaskId: "arm-r1",
    suggestionRevision: 0, controlRootId: "ctrl-r1",
  });
  const or = addRoot(store, "obs-r1", FI, { purpose: "research", subjectId: "exp-rollback", factId: "task-r1" });
  const rolled = trial(book, {
    experienceId: "exp-rollback", taskId: "task-r1", suggestionRevision: 0,
    controlId: cr.control!.controlId, supportRoot: or.id, sampleKey: "logical-r1",
  });
  assert.equal(rolled.experience!.stage, "trial");
  const rollback = book.rollbackExperience("exp-rollback", "owner_rollback");
  assert.equal(rollback.outcome, "applied");
  assert.equal(book.experience("exp-rollback", { now: FI + 1 }), undefined);
  assert.equal(book.applyTrialCandidate({ experienceId: "exp-rollback", goal: SOURCE_ORDERING_GOAL }).applied, false);
  book.reconcile(FI + 1);
  assert.equal(book.experience("exp-rollback", { now: FI + 1 }), undefined);
  assert.equal(book.rollbackExperience("exp-rollback", "again").outcome, "invalid");
  // Disabled reflection mode removes every read and trial entry.
  const disabled = rig(t, { experienceMode: "disabled" });
  declareOrder(disabled.book);
  assert.equal(disabled.book.trialCandidates({ goal: SOURCE_ORDERING_GOAL }).length, 0);
  const denied = disabled.book.applyTrialCandidate({ experienceId: "exp-order", goal: SOURCE_ORDERING_GOAL });
  assert.equal(denied.applied, false);
  assert.equal(denied.reason, "experience_disabled");
  assert.equal(disabled.book.currentExperiences().length, 0);
  assert.equal(disabled.book.applyExperience({ experienceId: "exp-order", goal: SOURCE_ORDERING_GOAL }).applied, false);
});

test("E4/experience: a non-qualifying state is replaced by a later valid revision without double counting", (t) => {
  const { store, book } = rig(t);
  const declared = book.declareExperience({
    experienceId: "exp-late", goal: "read allowed sources", conditions: { domain: "science" },
    baselineAction: "summary_first", chosenAction: "primary_table_first", actualAction: "primary_table_first",
    result: { outcome: "improved", verified: true }, influence: ["order"],
  });
  assert.equal(declared.outcome, "applied");
  const first = book.recordTrial({
    experienceId: "exp-late", taskId: "task-late", goal: "read allowed sources",
    conditions: { domain: "science" }, baselineAction: "summary_first",
    chosenAction: "primary_table_first", actualAction: "primary_table_first",
    result: { outcome: "unknown", verified: false },
    trajectory: [{ actionId: "a-late", tool: "source_order", gapId: "g-late", status: "complete", changed: true }],
  });
  assert.equal(first.trial!.qualifies, false);
  assert.equal(first.trial!.reason, "result_not_verified");
  assert.equal(first.experience!.stage, "proposed");
  const revision = book.recordTrial({
    experienceId: "exp-late", taskId: "task-late", goal: "read allowed sources",
    conditions: { domain: "science" }, baselineAction: "summary_first",
    chosenAction: "primary_table_first", actualAction: "primary_table_first",
    result: { outcome: "improved", verified: true },
    trajectory: [{ actionId: "a-late", tool: "source_order", gapId: "g-late", status: "complete", changed: true }],
  });
  assert.equal(revision.trial!.qualifies, true, JSON.stringify(revision.trial));
  assert.equal(revision.experience!.stage, "trial");
  assert.equal(revision.revision, 1);
  assert.equal(book.trials("exp-late").filter((row) => row.qualifies).length, 1);
  // Replaying the same valid version is a duplicate and adds no sample.
  const replay = book.recordTrial({
    experienceId: "exp-late", taskId: "task-late", goal: "read allowed sources",
    conditions: { domain: "science" }, baselineAction: "summary_first",
    chosenAction: "primary_table_first", actualAction: "primary_table_first",
    result: { outcome: "improved", verified: true },
    trajectory: [{ actionId: "a-late", tool: "source_order", gapId: "g-late", status: "complete", changed: true }],
  });
  assert.equal(replay.outcome, "duplicate");
  assert.equal(book.trials("exp-late").filter((row) => row.qualifies).length, 1);
  void store;
});
