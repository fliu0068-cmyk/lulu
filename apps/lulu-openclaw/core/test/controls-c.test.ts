import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import {
  ControlBook, LayerStore, resolveDelegationTime,
  type ControlCatalog, type ControlProposalInput, type DelegationInput,
  type GrantRecord, type QuestionAnswerInput, type QuestionContext, type UnresolvedInput,
} from "../index.ts";
import { newStore } from "./store-support.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const catalog: ControlCatalog = {
  targets: [{ id: "project-a" }, { id: "project-b" }, { id: "project-c" }, { id: "project-d" }],
  globalTargets: ["global_all"],
  newSlots: ["slot:1", "slot:2"],
};

const TEXT_2W = "未来两周帮我查公开项目甲的官方更新，有影响升级的变化就在这里告诉我";
const RES_2W = "未来两周帮我查公开项目甲的官方更新";
const OPEN_Q = "有影响升级的变化就在这里告诉我";

function setup(t: TestContext) {
  const env = newStore(t);
  const book = new ControlBook(env.store, { now: env.now });
  const observe = (
    id: string, text: string,
    extra: {
      controls?: ControlProposalInput[]; delegations?: DelegationInput[]; answers?: QuestionAnswerInput[];
      unresolved?: UnresolvedInput[];
      catalog?: ControlCatalog; receivedAt?: number; question?: QuestionContext;
      closing?: boolean; materialImpact?: boolean; naturalReminder?: boolean; contentKey?: string;
    } = {},
  ) => book.observe({
    sourceNamespace: "pet", sourceMessageId: id, contentFingerprint: sha(text),
    receivedAt: extra.receivedAt ?? env.clock.at, text, incidentId: "incident." + id,
    catalog: extra.catalog ?? catalog, controls: extra.controls, delegations: extra.delegations,
    answers: extra.answers, unresolved: extra.unresolved, question: extra.question,
    closing: extra.closing, materialImpact: extra.materialImpact, naturalReminder: extra.naturalReminder,
    contentKey: extra.contentKey,
  });
  return { ...env, book, observe };
}

function seed(book: ControlBook, now: () => number, target: string, purpose: "opening" | "research"): GrantRecord {
  const result = book.grant({
    target, purpose, evidence: { eventId: "seed:" + target + ":" + purpose, quote: "授权 " + target },
    expiresAt: now() + 45 * DAY,
  });
  assert.equal(result.result, "applied", JSON.stringify(result));
  return book.grants().find((row) => row.targetId === target && row.purpose === purpose)!;
}

test("X01 core: one explicit delegation yields per-purpose grants, one research todo, traceability and a stop that preserves research", (t) => {
  const env = setup(t);
  const t0 = env.clock.at;
  assert.equal(env.book.grants().length, 0, "new profile has no per-topic grant");
  assert.equal(env.book.registrations().length, 0);
  const reminders = [{ id: "R", dueAt: t0 + 5 * MINUTE, delivered: 0 }];
  const reminderSnapshot = JSON.stringify(reminders);

  const researched = env.observe("m1", TEXT_2W, {
    delegations: [{
      target: "project-a", purpose: "research", quote: RES_2W, term: "fixed",
      time_quote: "未来两周", planRevision: "p0",
    }],
  });
  assert.equal(researched.outcome, "applied");
  assert.equal(researched.results.length, 1);
  assert.equal(researched.results[0]!.result, "applied", JSON.stringify(researched.results[0]));
  assert.equal(env.book.delegationDecisions().length, 1);
  let grants = env.book.grants().filter((row) => row.targetId === "project-a");
  assert.equal(grants.length, 1, "one per-purpose grant, no implicit opening right");
  assert.equal(grants[0]!.purpose, "research");
  assert.equal(grants[0]!.termKind, "fixed");
  assert.equal(grants[0]!.termSource, "explicit");
  assert.equal(grants[0]!.expiresAt, t0 + 14 * DAY);
  assert.equal(env.book.registrations().length, 1, "only research creates a registration todo");
  let registration = env.book.registrations()[0]!;
  assert.equal(registration.targetId, "project-a");
  assert.equal(registration.state, "pending");
  assert.equal(registration.questionId, null);
  assert.equal(registration.grantRevision, 1);
  assert.equal(registration.planRevision, "p0");
  assert.equal(registration.decisionId, env.book.delegationDecisions()[0]!.decisionId);
  assert.equal(env.book.evaluate({ target: "project-a", purpose: "research", now: t0 }).allowed, true);
  assert.equal(env.book.evaluate({ target: "project-a", purpose: "opening", now: t0 }).reason, "grant_missing");

  const openedEvent = env.observe("m2", OPEN_Q, {
    delegations: [{
      target: "project-a", purpose: "opening", quote: OPEN_Q, term: "short",
    }],
  });
  assert.equal(openedEvent.results[0]!.result, "applied", JSON.stringify(openedEvent.results[0]));
  grants = env.book.grants().filter((row) => row.targetId === "project-a");
  assert.equal(grants.length, 2);
  const openingGrant = grants.find((row) => row.purpose === "opening")!;
  assert.equal(openingGrant.termSource, "default_short");
  assert.equal(openingGrant.expiresAt, t0 + 7 * DAY);
  assert.equal(env.book.registrations().length, 1, "opening never creates a research todo");
  assert.equal(env.book.delegationDecisions({ purpose: "opening" }).length, 1);

  // Read-only traceability query: it must show object/scope/term/progress but never renew.
  const traceBefore = env.book.traceTarget("project-a");
  assert.equal(traceBefore.grants.length, 2);
  assert.equal(traceBefore.decisions.length, 2);
  assert.equal(traceBefore.registrations.length, 1);
  assert.equal(traceBefore.subscriptions.length, 2);
  env.clock.at += DAY;
  const traceAfter = env.book.traceTarget("project-a");
  assert.equal(traceAfter.grants.find((row) => row.purpose === "research")!.expiresAt, t0 + 14 * DAY);
  assert.equal(traceAfter.registrations[0]!.nextDue, registration.nextDue);
  env.clock.at = t0;

  // Stop only opening: research permission and its registration survive.
  const stoppedOpening = env.observe("m3", "先别推，资料继续查", {
    controls: [{ kind: "stop", target: "project-a", purpose: "opening", quote: "先别推" }],
  });
  assert.equal(stoppedOpening.results[0]!.result, "applied");
  assert.equal(env.book.evaluate({ target: "project-a", purpose: "opening", now: t0 }).reason, "restricted:stop");
  assert.equal(env.book.evaluate({ target: "project-a", purpose: "research", now: t0 }).allowed, true);
  assert.equal(env.book.grants().find((row) => row.targetId === "project-a" && row.purpose === "opening")!.state, "revoked");
  assert.equal(env.book.registrations().find((row) => row.targetId === "project-a")!.state, "pending");

  let registerCalls = 0;
  const registered = env.book.processRegistration({
    target: "project-a", holder: "w08", now: t0,
    register: () => {
      registerCalls++;
      return { ok: true, questionId: "q-project-a", planRevision: "p0" };
    },
  });
  assert.equal(registered.outcome, "registered");
  assert.equal(registerCalls, 1);
  registration = env.book.registrations().find((row) => row.targetId === "project-a")!;
  assert.equal(registration.questionId, "q-project-a");
  assert.equal(registration.state, "registered");

  // Independent branch: stopping research too ends the grant and withdraws the todo.
  const stoppedResearch = env.observe("m4", "研究也停掉", {
    controls: [{ kind: "stop", target: "project-a", purpose: "research", quote: "研究也停掉" }],
  });
  assert.equal(stoppedResearch.results[0]!.result, "applied");
  assert.equal(env.book.evaluate({ target: "project-a", purpose: "research", now: t0 }).reason, "restricted:stop");
  assert.equal(env.book.registrations().find((row) => row.targetId === "project-a")!.state, "withdrawn");
  const afterStop = env.book.processRegistration({
    target: "project-a", holder: "w08",
    register: () => {
      registerCalls++;
      return { ok: true, questionId: "q-should-not-register" };
    },
  });
  assert.equal(afterStop.outcome, "denied");
  assert.equal(registerCalls, 1, "withdrawn work is never handed to W08");
  assert.equal(JSON.stringify(reminders), reminderSnapshot, "no reminder/WeChat path is created or changed by W03");
});

test("X02: casual interest, quoted others, missing permission, fake identity and event-local slots never create owner authority", (t) => {
  const env = setup(t);
  const t0 = env.clock.at;

  // 1) casual interest + watch alone: subscription only, never a grant.
  const casualText = "我挺喜欢公开项目甲的";
  const casual = env.observe("m-casual", casualText, {
    controls: [{ kind: "watch", target: "project-a", purpose: "research", quote: casualText }],
    delegations: [{ target: "project-a", purpose: "research", quote: casualText, term: "short" }],
  });
  assert.equal(casual.results[0]!.result, "applied");
  assert.equal(casual.results[1]!.result, "invalid");
  assert.equal(casual.results[1]!.reason, "explicit_owner_delegation_required");
  assert.equal(env.book.subscriptions().some((row) => row.targetId === "project-a"), true);
  assert.equal(env.book.grants().length, 0);
  assert.equal(env.book.delegationDecisions().length, 0);
  assert.equal(env.book.registrations().length, 0);

  // 2) a quoted other person's request is not the owner's instruction.
  const quotedText = "朋友说「未来两周帮我查公开项目甲的官方更新」";
  const quoted = env.observe("m-quoted", quotedText, {
    delegations: [{
      target: "project-a", purpose: "research", quote: "未来两周帮我查公开项目甲的官方更新",
      term: "fixed", time_quote: "未来两周",
    }],
  });
  assert.equal(quoted.results[0]!.result, "invalid");
  assert.equal(quoted.results[0]!.reason, "quote_not_owner_literal");
  const reportedText = "朋友说帮我查公开项目乙的官方更新";
  const reported = env.observe("m-reported", reportedText, {
    delegations: [{ target: "project-b", purpose: "research", quote: reportedText, term: "short" }],
  });
  assert.equal(reported.results[0]!.result, "invalid");
  assert.equal(reported.results[0]!.reason, "reported_speech_not_owner_request");
  assert.equal(env.book.grants().length, 0);

  // 3) no public-research permission (policy flag from W02): denied, no authority.
  const noPermissionText = "帮我查公开项目丙的官方更新";
  const denied = env.observe("m-policy", noPermissionText, {
    delegations: [{
      target: "project-c", purpose: "research", quote: noPermissionText, term: "short", policyAllowed: false,
    }],
  });
  assert.equal(denied.results[0]!.result, "denied");
  assert.equal(denied.results[0]!.reason, "policy_not_allowed");
  assert.equal(env.book.grants().length, 0);

  // 4) a model-supplied identity assertion that does not match the store is refused.
  const fake = env.observe("m-fake", noPermissionText, {
    delegations: [{
      target: "project-c", purpose: "research", quote: noPermissionText, term: "short",
      scopeRef: "scope-intruder", bindingEpoch: "b-intruder",
    }],
  });
  assert.equal(fake.results[0]!.result, "denied");
  assert.equal(fake.results[0]!.reason, "identity_mismatch");
  assert.equal(env.book.grants().length, 0);
  assert.equal(env.book.registrations().length, 0);
  assert.equal(env.book.delegationDecisions().length, 0);

  // 5) two new topics reuse local slot:1/slot:2 in one event; each is isolated and queryable.
  const topicsText = "帮我查项目乙和项目丙的官方更新";
  const topics = env.observe("m-topics", topicsText, {
    delegations: [
      { target: "slot:1", new_label: "项目乙", purpose: "research", quote: topicsText, term: "short" },
      { target: "slot:2", new_label: "项目丙", purpose: "research", quote: topicsText, term: "short" },
    ],
  });
  assert.equal(topics.results.length, 2);
  assert.equal(topics.results[0]!.result, "applied", JSON.stringify(topics.results[0]));
  assert.equal(topics.results[1]!.result, "applied", JSON.stringify(topics.results[1]));
  const targetOne = topics.results[0]!.target!;
  const targetTwo = topics.results[1]!.target!;
  assert.notEqual(targetOne, targetTwo);
  assert.notEqual(targetOne, "slot:1");
  assert.notEqual(targetTwo, "slot:2");
  assert.ok(targetOne.startsWith("evt.") && targetTwo.startsWith("evt."));
  assert.equal(env.book.grants().length, 2, "the four refused proposals added zero grants");
  assert.equal(env.book.registrations().length, 2);
  assert.equal(env.book.evaluate({ target: targetOne, purpose: "research", now: t0 }).allowed, true);
  assert.equal(env.book.evaluate({ target: targetTwo, purpose: "research", now: t0 }).allowed, true);
  const traceOne = env.book.traceTarget(targetOne);
  const traceTwo = env.book.traceTarget(targetTwo);
  assert.equal(traceOne.grants.length, 1);
  assert.equal(traceTwo.grants.length, 1);
  assert.equal(traceOne.decisions.length, 1);
  assert.equal(traceTwo.decisions.length, 1);
  const expiresOne = traceOne.grants[0]!.expiresAt;
  const expiresTwo = traceTwo.grants[0]!.expiresAt;

  // Replay at a later time: event duplicate, no new grant, term unchanged.
  env.clock.at = t0 + 2 * DAY;
  const replay = env.observe("m-topics", topicsText, {
    delegations: [
      { target: "slot:1", new_label: "项目乙", purpose: "research", quote: topicsText, term: "short" },
      { target: "slot:2", new_label: "项目丙", purpose: "research", quote: topicsText, term: "short" },
    ],
  });
  assert.equal(replay.outcome, "duplicate");
  assert.equal(env.book.grants().length, 2);
  assert.equal(env.book.registrations().length, 2);
  assert.equal(env.book.grants().find((row) => row.targetId === targetOne)!.version, 1);
  assert.equal(env.book.grants().find((row) => row.targetId === targetOne)!.expiresAt, expiresOne);
  assert.equal(env.book.grants().find((row) => row.targetId === targetTwo)!.expiresAt, expiresTwo);
  assert.ok(topics.eventId);
  const sameEventReplay = env.book.delegate({
    eventId: topics.eventId, target: "slot:1", new_label: "项目乙", purpose: "research",
    quote: topicsText, term: "short", text: topicsText, catalog,
  });
  assert.equal(sameEventReplay.result, "duplicate");
  assert.equal(sameEventReplay.reason, "same_decision");

  // Same event+slot with another label is a local conflict, never a new target or global stop.
  const conflictingSlot = env.book.delegate({
    eventId: topics.eventId, target: "slot:1", new_label: "项目丁", purpose: "research",
    quote: topicsText, term: "short", text: topicsText, catalog,
  });
  assert.equal(conflictingSlot.result, "denied");
  assert.equal(conflictingSlot.reason, "slot_already_used");
  assert.equal(env.book.grants().length, 2);

  // A later event reusing slot:1 gets a different, isolated target.
  const nextText = "帮我查项目丁的官方更新";
  const next = env.observe("m-next", nextText, {
    delegations: [{ target: "slot:1", new_label: "项目丁", purpose: "research", quote: nextText, term: "short" }],
  });
  assert.equal(next.results[0]!.result, "applied", JSON.stringify(next.results[0]));
  const targetThree = next.results[0]!.target!;
  assert.notEqual(targetThree, targetOne);
  assert.notEqual(targetThree, targetTwo);
  assert.equal(env.book.grants().length, 3);

  // Stopping one topic does not stop the others (local scope, no cross-talk).
  const stopText = "停止项目丙";
  const stopped = env.observe("m-stop-topic", stopText, {
    catalog: { targets: [{ id: targetTwo }], globalTargets: [], newSlots: [] },
    controls: [{ kind: "stop", target: targetTwo, purpose: "research", quote: stopText }],
  });
  assert.equal(stopped.results[0]!.result, "applied");
  assert.equal(env.book.evaluate({ target: targetOne, purpose: "research", now: env.clock.at }).reason,
    "hold:delegation_target:slot_already_used",
    "the same-event slot-label conflict protects only that local target, not the whole store");
  assert.equal(env.book.evaluate({ target: targetTwo, purpose: "research", now: env.clock.at }).reason, "restricted:stop");
  assert.equal(env.book.evaluate({ target: targetThree, purpose: "research", now: env.clock.at }).allowed, true);
  assert.equal(env.book.registrations().find((row) => row.targetId === targetTwo)!.state, "withdrawn");
  assert.equal(env.book.registrations().find((row) => row.targetId === targetOne)!.state, "pending");
});

test("X03 core: one decision/one registration, plan conflict, claim epoch, restart takeover and atomic rollback", (t) => {
  // A) same decision + overlapping quote + one registration effect + duplicate plan conflict.
  const env = setup(t);
  const t0 = env.clock.at;
  const first = env.observe("m1", TEXT_2W, {
    delegations: [{
      target: "project-a", purpose: "research", quote: RES_2W, term: "fixed",
      time_quote: "未来两周", planRevision: "p1",
    }],
  });
  assert.equal(first.results[0]!.result, "applied");
  assert.ok(first.eventId);
  const overlapQuote = "帮我查公开项目甲的官方更新";
  const overlap = env.book.delegate({
    eventId: first.eventId, target: "project-a", purpose: "research", quote: overlapQuote,
    term: "fixed", time_quote: "未来两周", planRevision: "p1", text: TEXT_2W, catalog,
  });
  assert.equal(overlap.result, "duplicate");
  assert.equal(overlap.reason, "same_decision");
  assert.equal(env.book.delegationDecisions().length, 1);
  assert.equal(env.book.grants().length, 1);
  assert.equal(env.book.grants()[0]!.version, 1);
  assert.equal(env.book.grants()[0]!.expiresAt, t0 + 14 * DAY);
  assert.equal(env.book.registrations().length, 1);

  let calls = 0;
  const registered = env.book.processRegistration({
    target: "project-a", holder: "w08", now: t0,
    register: (tx, registration) => {
      calls++;
      assert.equal(registration.state, "claimed");
      assert.equal(registration.questionId, null);
      assert.equal(registration.claimEpoch, 1);
      assert.ok(tx);
      return { ok: true, questionId: "q-1", planRevision: "p1" };
    },
  });
  assert.equal(registered.outcome, "registered");
  assert.equal(calls, 1);
  const regA = env.book.registrations()[0]!;
  assert.equal(regA.state, "registered");
  assert.equal(regA.questionId, "q-1");
  assert.equal(regA.attempts, 1);
  const second = env.book.processRegistration({
    target: "project-a", holder: "w08", now: t0 + MINUTE,
    register: () => {
      calls++;
      return { ok: true, questionId: "q-2" };
    },
  });
  assert.equal(second.outcome, "denied");
  assert.equal(second.reason, "already_registered");
  assert.equal(calls, 1, "the same decision/question is handed off once");
  const conflictPlan = env.book.settleRegistration({
    registrationId: regA.registrationId, claimEpoch: regA.claimEpoch, state: "registered",
    questionId: "q-1", planRevision: "p2", now: t0 + MINUTE,
  });
  assert.equal(conflictPlan.outcome, "denied");
  assert.equal(conflictPlan.reason, "plan_conflict");
  const conflictQuestion = env.book.settleRegistration({
    registrationId: regA.registrationId, claimEpoch: regA.claimEpoch, state: "registered",
    questionId: "q-other", planRevision: "p1", now: t0 + MINUTE,
  });
  assert.equal(conflictQuestion.outcome, "denied");
  assert.equal(conflictQuestion.reason, "question_conflict");
  const sameAgain = env.book.settleRegistration({
    registrationId: regA.registrationId, claimEpoch: regA.claimEpoch, state: "registered",
    questionId: "q-1", planRevision: "p1", now: t0 + MINUTE,
  });
  assert.equal(sameAgain.outcome, "duplicate");
  assert.equal(env.book.registrations()[0]!.questionId, "q-1");

  // B) claim lease/epoch, old holder cannot settle, restart takeover, requeue.
  const env2 = setup(t);
  const base = env2.clock.at;
  const bothText = "帮我查公开项目甲和公开项目乙的官方更新";
  const both = env2.observe("m-both", bothText, {
    delegations: [
      { target: "project-a", purpose: "research", quote: bothText, term: "short" },
      { target: "project-b", purpose: "research", quote: bothText, term: "short" },
    ],
  });
  assert.equal(both.results[0]!.result, "applied");
  assert.equal(both.results[1]!.result, "applied");
  const regB = env2.book.registrationForTarget("project-b")!;
  const oldClaim = env2.book.claimRegistration({
    registrationId: regB.registrationId, holder: "w08-old", claimTtlMs: 1_000, now: base,
  });
  assert.equal(oldClaim.outcome, "claimed");
  assert.equal(oldClaim.registration!.claimEpoch, 1);
  assert.equal(oldClaim.registration!.attempts, 1);
  assert.equal(oldClaim.registration!.claimExpiresAt, base + 1_000);
  // Before expiry the holder can settle normally.
  const settledB = env2.book.settleRegistration({
    registrationId: regB.registrationId, claimEpoch: 1, state: "registered",
    questionId: "q-b", planRevision: "p1", now: base + 500,
  });
  assert.equal(settledB.outcome, "settled");
  assert.equal(settledB.registration!.state, "registered");
  // Old epoch/claim cannot overwrite after registration.
  const lateOld = env2.book.settleRegistration({
    registrationId: regB.registrationId, claimEpoch: 1, state: "registered",
    questionId: "q-old", now: base + 600,
  });
  assert.equal(lateOld.outcome, "denied");
  assert.equal(env2.book.registration(regB.registrationId)!.questionId, "q-b");

  // project-a: expiry of the claim lease blocks the old holder; takeover increments epoch.
  const regA2 = env2.book.registrationForTarget("project-a")!;
  const claimedA = env2.book.claimRegistration({
    registrationId: regA2.registrationId, holder: "w08-old", claimTtlMs: 1_000, now: base,
  });
  assert.equal(claimedA.outcome, "claimed");
  const expiredSettle = env2.book.settleRegistration({
    registrationId: regA2.registrationId, claimEpoch: 1, state: "registered",
    questionId: "q-a", now: base + 2_000,
  });
  assert.equal(expiredSettle.outcome, "denied");
  assert.equal(expiredSettle.reason, "claim_expired");
  const takeover = env2.book.claimRegistration({
    registrationId: regA2.registrationId, holder: "w08-new", claimTtlMs: 5_000, now: base + 3_000,
  });
  assert.equal(takeover.outcome, "claimed");
  assert.equal(takeover.registration!.claimEpoch, 2);
  assert.equal(takeover.registration!.attempts, 2);
  const oldSettle = env2.book.settleRegistration({
    registrationId: regA2.registrationId, claimEpoch: 1, state: "registered",
    questionId: "q-a-old", now: base + 3_100,
  });
  assert.equal(oldSettle.outcome, "denied");
  assert.equal(oldSettle.reason, "stale_claim_epoch");
  const requeued = env2.book.requeueRegistration({
    registrationId: regA2.registrationId, claimEpoch: 2, nextDue: base + 10_000, reason: "retry", now: base + 3_200,
  });
  assert.equal(requeued.outcome, "settled");
  assert.equal(requeued.registration!.state, "pending");
  assert.equal(requeued.registration!.nextDue, base + 10_000);
  const afterRequeue = env2.book.settleRegistration({
    registrationId: regA2.registrationId, claimEpoch: 2, state: "registered", questionId: "q-a", now: base + 3_300,
  });
  assert.equal(afterRequeue.outcome, "denied");
  assert.equal(afterRequeue.reason, "not_claimed");
  const reclaim = env2.book.claimRegistration({
    registrationId: regA2.registrationId, holder: "w08-new", claimTtlMs: 5_000, now: base + 3_400,
  });
  assert.equal(reclaim.outcome, "claimed");
  assert.equal(reclaim.registration!.claimEpoch, 3);

  // Restart: the lease/epoch persists; a restarted consumer takes over with a new epoch.
  env2.clock.at = base + 3_600_000;
  env2.store.close();
  const reopened = LayerStore.open({
    file: env2.file, scopeRef: env2.store.scopeRef, bindingEpoch: env2.store.bindingEpoch, now: env2.now,
  });
  t.after(() => { try { reopened.close(); } catch { /* already closed */ } });
  const restarted = new ControlBook(reopened, { now: env2.now });
  assert.equal(restarted.registrationForTarget("project-b")!.state, "registered");
  assert.equal(restarted.registrationForTarget("project-b")!.questionId, "q-b");
  const restartClaim = restarted.claimRegistration({
    registrationId: regA2.registrationId, holder: "w08-restart", claimTtlMs: 5_000, now: base + 3_600_000,
  });
  assert.equal(restartClaim.outcome, "claimed");
  assert.equal(restartClaim.registration!.claimEpoch, 4);
  const staleAcrossRestart = restarted.settleRegistration({
    registrationId: regA2.registrationId, claimEpoch: 3, state: "registered",
    questionId: "q-a", now: base + 3_600_100,
  });
  assert.equal(staleAcrossRestart.outcome, "denied");
  assert.equal(staleAcrossRestart.reason, "stale_claim_epoch");
  const freshSettle = restarted.settleRegistration({
    registrationId: regA2.registrationId, claimEpoch: 4, state: "registered",
    questionId: "q-a", now: base + 3_600_200,
  });
  assert.equal(freshSettle.outcome, "settled");
  assert.equal(freshSettle.registration!.questionId, "q-a");

  // C) Atomic rollback: a failure after grant/subscription/decision writes rolls everything back.
  const env3 = setup(t);
  env3.observe("m-init", "初始化", {});
  env3.store.db.exec(
    "CREATE TRIGGER fail_registration BEFORE INSERT ON control_registration BEGIN SELECT RAISE(ABORT, 'forced_failure'); END;",
  );
  assert.throws(() => env3.observe("m-atomic", RES_2W, {
    delegations: [{
      target: "project-a", purpose: "research", quote: RES_2W, term: "fixed", time_quote: "未来两周",
    }],
  }));
  assert.equal(env3.book.grants().length, 0);
  assert.equal(env3.book.subscriptions().length, 0);
  assert.equal(env3.book.delegationDecisions().length, 0);
  assert.equal(env3.book.registrations().length, 0);
  assert.equal(env3.store.inboundEvents().some((event) => event.sourceMessageId === "m-atomic"), false,
    "the observation event itself rolled back");
  assert.equal(env3.store.inboundEvents().length, 1, "only the earlier initialized event remains");
  env3.store.db.exec("DROP TRIGGER fail_registration");
  const retried = env3.observe("m-atomic", RES_2W, {
    delegations: [{
      target: "project-a", purpose: "research", quote: RES_2W, term: "fixed", time_quote: "未来两周",
    }],
  });
  assert.equal(retried.outcome, "applied");
  assert.equal(retried.results[0]!.result, "applied");
  assert.equal(env3.book.grants().length, 1);
  assert.equal(env3.book.registrations().length, 1);

  // D) Later withdrawal blocks reads/candidates/openings; research stop leaves opening,
  // opening stop does not recreate research; a new global stop cannot be bypassed by a new delegation.
  const env4 = setup(t);
  const t4 = env4.clock.at;
  env4.observe("m-res", "帮我查公开项目甲的官方更新", {
    delegations: [{ target: "project-a", purpose: "research", quote: "帮我查公开项目甲的官方更新", term: "short" }],
  });
  env4.observe("m-open", "有影响升级的变化就告诉我", {
    delegations: [{ target: "project-a", purpose: "opening", quote: "有影响升级的变化就告诉我", term: "short" }],
  });
  assert.equal(env4.book.registrations().length, 1);
  env4.observe("m-stop-res", "停止研究公开项目甲", {
    controls: [{ kind: "stop", target: "project-a", purpose: "research", quote: "停止研究公开项目甲" }],
  });
  assert.equal(env4.book.evaluate({ target: "project-a", purpose: "research", now: t4 }).allowed, false);
  assert.equal(env4.book.evaluate({ target: "project-a", purpose: "opening", now: t4 }).allowed, true);
  assert.equal(env4.book.registrations()[0]!.state, "withdrawn");
  const blockedClaim = env4.book.processRegistration({
    target: "project-a",
    register: () => ({ ok: true, questionId: "q-never" }),
  });
  assert.equal(blockedClaim.outcome, "denied");
  env4.observe("m-stop-open", "别再给我推公开项目甲", {
    controls: [{ kind: "stop", target: "project-a", purpose: "opening", quote: "别再给我推公开项目甲" }],
  });
  assert.equal(env4.book.evaluate({ target: "project-a", purpose: "opening", now: t4 }).allowed, false);
  assert.equal(env4.book.registrations().length, 1, "opening stop never creates another research todo");

  const env5 = setup(t);
  const t5 = env5.clock.at;
  const globalText = "所有主动推荐都停";
  env5.observe("m-global", globalText, {
    controls: [{ kind: "stop", target: "global_all", purpose: "all", quote: globalText }],
  });
  const afterGlobal = env5.observe("m-after-global", "帮我查公开项目甲的官方更新", {
    delegations: [{ target: "project-a", purpose: "research", quote: "帮我查公开项目甲的官方更新", term: "short" }],
  });
  assert.equal(afterGlobal.results[0]!.result, "held");
  assert.equal(afterGlobal.results[0]!.reason, "restricted:stop");
  assert.equal(env5.book.evaluate({ target: "project-a", purpose: "research", now: t5 }).reason, "restricted:stop");
  const globalClaim = env5.book.processRegistration({
    target: "project-a",
    register: () => ({ ok: true, questionId: "q-global" }),
  });
  assert.equal(globalClaim.outcome, "blocked");
  assert.equal(globalClaim.reason, "restricted:stop");
  assert.equal(env5.book.registrations()[0]!.state, "pending");
  assert.equal(env5.book.registrations()[0]!.questionId, null);

  // An older event's late delegation cannot override a newer applied stop.
  const env6 = setup(t);
  const oldText = "帮我查公开项目甲的官方更新";
  const oldEvent = env6.observe("m-old", oldText, {});
  env6.clock.at += MINUTE;
  env6.observe("m-stop-newer", "以后别再查公开项目甲", {
    controls: [{ kind: "stop", target: "project-a", purpose: "research", quote: "以后别再查公开项目甲" }],
  });
  env6.clock.at += MINUTE;
  const lateDelegation = env6.book.delegate({
    eventId: oldEvent.eventId!, target: "project-a", purpose: "research", quote: oldText,
    term: "short", text: oldText, catalog,
  });
  assert.equal(lateDelegation.result, "stale");
  assert.equal(lateDelegation.reason, "older_than_applied");
  assert.equal(env6.book.grants().length, 0);
  assert.equal(env6.book.registrations().length, 0);
  assert.equal(env6.book.evaluate({ target: "project-a", purpose: "research", now: env6.clock.at }).reason, "restricted:stop");

  // Same business key with a conflicting meaning protects the original decision and waits for a new verified event.
  const env7 = setup(t);
  const t7 = env7.clock.at;
  const original = env7.observe("m-conflict", TEXT_2W, {
    delegations: [{
      target: "project-a", purpose: "research", quote: RES_2W, term: "fixed", time_quote: "未来两周",
    }],
  });
  assert.equal(original.results[0]!.result, "applied");
  assert.ok(original.eventId);
  const conflict = env7.book.delegate({
    eventId: original.eventId, target: "project-a", purpose: "research", quote: RES_2W,
    term: "short", text: TEXT_2W, catalog,
  });
  assert.equal(conflict.result, "held");
  assert.equal(conflict.reason, "delegation_conflict");
  assert.equal(env7.book.grants()[0]!.expiresAt, t7 + 14 * DAY, "conflict never rewrites the original term");
  assert.equal(env7.book.grants()[0]!.version, 1);
  assert.equal(env7.book.delegationDecisions().length, 1);
  assert.equal(env7.book.evaluate({ target: "project-a", purpose: "research", now: t7 }).reason,
    "hold:delegation_conflict");
  const resolved = env7.observe("m-conflict-resolved", "帮我查公开项目甲的官方更新", {
    delegations: [{
      target: "project-a", purpose: "research", quote: "帮我查公开项目甲的官方更新", term: "short",
    }],
  });
  assert.equal(resolved.results[0]!.result, "applied");
  assert.equal(env7.book.grants()[0]!.version, 2);
  assert.equal(env7.book.grants()[0]!.expiresAt, t7 + 7 * DAY);
  assert.equal(env7.book.evaluate({ target: "project-a", purpose: "research", now: t7 }).allowed, true);
  assert.equal(env7.book.registrations().length, 1, "a resolved conflict still has one stable registration todo");
  assert.equal(env7.book.registrations()[0]!.grantRevision, 2);
});

test("X05: explicit 2 weeks, 7-day short default, ongoing review/downgrade/cancel and separation from inferred retention", (t) => {
  // explicit two weeks + boundary + replay + no renewal
  const env = setup(t);
  const t0 = env.clock.at;
  const explicit = env.observe("m-explicit", TEXT_2W, {
    delegations: [{
      target: "project-a", purpose: "research", quote: RES_2W, term: "fixed", time_quote: "未来两周",
    }],
  });
  assert.equal(explicit.results[0]!.result, "applied");
  assert.ok(explicit.eventId);
  assert.equal(env.book.grants()[0]!.expiresAt, t0 + 14 * DAY);
  assert.equal(env.book.grants()[0]!.expiresAt, resolveDelegationTime("未来两周", t0, "Asia/Shanghai").ok
    ? t0 + 14 * DAY : -1);
  env.clock.at = t0 + 3 * DAY;
  const snapshot = {
    expiresAt: env.book.grants()[0]!.expiresAt,
    version: env.book.grants()[0]!.version,
    nextDue: env.book.registrations()[0]!.nextDue,
  };
  const replay = env.book.delegate({
    eventId: explicit.eventId, target: "project-a", purpose: "research", quote: RES_2W,
    term: "fixed", time_quote: "未来两周", text: TEXT_2W, catalog,
  });
  assert.equal(replay.result, "duplicate");
  assert.equal(env.book.grants()[0]!.expiresAt, snapshot.expiresAt, "replay never extends the term");
  assert.equal(env.book.grants()[0]!.version, snapshot.version);
  assert.equal(env.book.registrations()[0]!.nextDue, snapshot.nextDue);
  assert.equal(env.book.delegationDecisions().length, 1);
  env.clock.at = t0 + 14 * DAY - 1;
  assert.equal(env.book.evaluate({ target: "project-a", purpose: "research", now: env.clock.at }).allowed, true);
  env.clock.at = t0 + 14 * DAY;
  assert.equal(env.book.evaluate({ target: "project-a", purpose: "research", now: env.clock.at }).reason, "grant_expired");
  const atExpiry = env.book.processRegistration({
    target: "project-a",
    register: () => ({ ok: true, questionId: "q-expired" }),
  });
  assert.equal(atExpiry.outcome, "denied");
  assert.equal(atExpiry.reason, "grant_expired");
  assert.equal(env.book.registrations()[0]!.state, "expired");
  env.clock.at = t0 + 44 * DAY;
  assert.equal(env.book.evaluate({ target: "project-a", purpose: "research", now: env.clock.at }).reason, "grant_expired");
  assert.equal(env.book.grants()[0]!.expiresAt, t0 + 14 * DAY, "no background renewal");
  assert.equal(env.book.registrations()[0]!.state, "expired");
  // A finite delegation is never reviewed into an ongoing one.
  const reviewFixed = env.book.reviewDelegation({ target: "project-a", purpose: "research", action: "continue" });
  assert.equal(reviewFixed.result, "denied");
  assert.equal(reviewFixed.reason, "not_ongoing");

  // short default from the first trusted receipt; late processing does not extend it
  const env2 = setup(t);
  const base = env2.clock.at;
  env2.observe("m-short", "帮我查公开项目乙的官方更新", {
    delegations: [{ target: "project-b", purpose: "research", quote: "帮我查公开项目乙的官方更新", term: "short" }],
  });
  const short = env2.book.grants().find((row) => row.targetId === "project-b")!;
  assert.equal(short.expiresAt, base + 7 * DAY);
  assert.equal(short.termSource, "default_short");
  env2.clock.at = base + 3 * DAY;
  const lateText = "帮我查公开项目丙的官方更新";
  const late = env2.observe("m-late", lateText, {
    receivedAt: base,
    delegations: [{ target: "project-c", purpose: "research", quote: lateText, term: "short" }],
  });
  assert.equal(late.results[0]!.result, "applied");
  const lateGrant = env2.book.grants().find((row) => row.targetId === "project-c")!;
  assert.equal(lateGrant.expiresAt, base + 7 * DAY, "expiry starts at the first trusted receipt, not at processing");
  env2.clock.at = base + 7 * DAY - 1;
  assert.equal(env2.book.evaluate({ target: "project-c", purpose: "research", now: env2.clock.at }).allowed, true);
  env2.clock.at = base + 7 * DAY;
  assert.equal(env2.book.evaluate({ target: "project-c", purpose: "research", now: env2.clock.at }).reason, "grant_expired");
  // A very late registration past the default window creates no executable authority.
  env2.clock.at = base + 8 * DAY;
  const veryLateText = "帮我查公开项目丁的官方更新";
  const veryLate = env2.observe("m-very-late", veryLateText, {
    receivedAt: base,
    delegations: [{ target: "project-d", purpose: "research", quote: veryLateText, term: "short" }],
  });
  assert.equal(veryLate.results[0]!.result, "invalid");
  assert.equal(veryLate.results[0]!.reason, "already_expired");
  assert.equal(env2.book.grants().some((row) => row.targetId === "project-d"), false);
  assert.equal(env2.book.registrations().some((row) => row.targetId === "project-d"), false);

  // restart does not extend the short term
  env2.clock.at = base + 7 * DAY - 100;
  env2.store.close();
  const reopened = LayerStore.open({
    file: env2.file, scopeRef: env2.store.scopeRef, bindingEpoch: env2.store.bindingEpoch, now: env2.now,
  });
  t.after(() => { try { reopened.close(); } catch { /* closed */ } });
  const restarted = new ControlBook(reopened, { now: env2.now });
  assert.equal(restarted.grants().find((row) => row.targetId === "project-b")!.expiresAt, base + 7 * DAY);
  env2.clock.at = base + 7 * DAY;
  assert.equal(restarted.evaluate({ target: "project-b", purpose: "research", now: env2.clock.at }).reason, "grant_expired");

  // ongoing: null expiry, independent review date, review/downgrade, cancel, retention separation
  const env3 = setup(t);
  const t3 = env3.clock.at;
  const ongoingText = "帮我一直查公开项目丙的更新，直到我说停";
  const ongoing = env3.observe("m-ongoing", ongoingText, {
    delegations: [{ target: "project-c", purpose: "research", quote: ongoingText, term: "until_cancelled" }],
  });
  assert.equal(ongoing.results[0]!.result, "applied", JSON.stringify(ongoing.results[0]));
  assert.ok(ongoing.eventId);
  let grant = env3.book.grants().find((row) => row.targetId === "project-c")!;
  assert.equal(grant.expiresAt, null);
  assert.equal(grant.termKind, "until_cancelled");
  assert.equal(grant.termSource, "until_cancelled");
  assert.equal(grant.nextReviewAt, t3 + 30 * DAY);
  assert.equal(grant.basis, "一直");
  assert.equal(env3.book.registrations()[0]!.state, "pending");
  const ongoingEvidence = env3.store.recordContribution({
    rootType: "inbound", rootId: ongoing.eventId!, rootVersion: "1", purpose: "research",
    subjectId: "project-c", factId: "excerpt-1", signal: "excerpt", excerpt: "合成摘录", occurredAt: t3,
    expiresAt: t3 + 7 * DAY,
  });
  assert.equal(ongoingEvidence.outcome, "applied");
  assert.ok(ongoingEvidence.evidence);

  env3.clock.at = t3 + 2 * DAY;
  const replayOngoing = env3.book.delegate({
    eventId: ongoing.eventId, target: "project-c", purpose: "research", quote: ongoingText,
    term: "until_cancelled", text: ongoingText, catalog,
  });
  assert.equal(replayOngoing.result, "duplicate");
  grant = env3.book.grants().find((row) => row.targetId === "project-c")!;
  assert.equal(grant.nextReviewAt, t3 + 30 * DAY, "replay never moves the review date");
  assert.equal(grant.version, 1);
  assert.equal(env3.store.evidence().find((row) => row.id === ongoingEvidence.evidence!.id)!.expiresAt, t3 + 7 * DAY,
    "an ongoing delegation never extends inferred excerpt retention");
  env3.clock.at = t3 + 30 * DAY - 1;
  assert.equal(env3.book.evaluate({ target: "project-c", purpose: "research", now: env3.clock.at }).allowed, true);
  assert.equal(env3.book.reviewDelegation({ target: "project-c", purpose: "research", action: "continue" }).reason, "review_not_due");
  env3.clock.at = t3 + 30 * DAY;
  assert.equal(env3.book.evaluate({ target: "project-c", purpose: "research", now: env3.clock.at }).allowed, true,
    "the review date is not an expiry");
  const reviewed = env3.book.reviewDelegation({ target: "project-c", purpose: "research", action: "continue" });
  assert.equal(reviewed.result, "applied");
  grant = env3.book.grants().find((row) => row.targetId === "project-c")!;
  assert.equal(grant.nextReviewAt, t3 + 60 * DAY);
  assert.equal(grant.expiresAt, null);
  assert.equal(grant.version, 1, "review never creates a new permission version");
  env3.clock.at = t3 + 60 * DAY;
  const downgraded = env3.book.reviewDelegation({
    target: "project-c", purpose: "research", action: "downgrade", review_interval_ms: 60 * DAY,
  });
  assert.equal(downgraded.result, "applied");
  grant = env3.book.grants().find((row) => row.targetId === "project-c")!;
  assert.equal(grant.nextReviewAt, t3 + 120 * DAY);
  assert.equal(grant.reviewIntervalMs, 60 * DAY);
  assert.equal(env3.book.evaluate({ target: "project-c", purpose: "research", now: env3.clock.at }).allowed, true);
  const notADowngrade = env3.book.reviewDelegation({
    target: "project-c", purpose: "research", action: "downgrade", review_interval_ms: 30 * DAY, now: t3 + 120 * DAY,
  });
  assert.equal(notADowngrade.result, "denied");
  assert.equal(notADowngrade.reason, "not_a_downgrade");
  // Far beyond every review/retention horizon the ongoing grant has no pseudo-expiry and no auto-renewal.
  env3.clock.at = t3 + 500 * DAY;
  grant = env3.book.grants().find((row) => row.targetId === "project-c")!;
  assert.equal(grant.expiresAt, null);
  assert.equal(grant.nextReviewAt, t3 + 120 * DAY);
  assert.equal(grant.version, 1);
  assert.equal(env3.book.evaluate({ target: "project-c", purpose: "research", now: env3.clock.at }).allowed, true);
  assert.equal(env3.store.evidence().find((row) => row.id === ongoingEvidence.evidence!.id)!.expiresAt, t3 + 7 * DAY);

  // Cancel: stop research revokes, blocks registrations, and a later forget revokes the evidence root first.
  env3.observe("m-cancel", "停止研究公开项目丙", {
    controls: [{ kind: "stop", target: "project-c", purpose: "research", quote: "停止研究公开项目丙" }],
  });
  assert.equal(env3.book.evaluate({ target: "project-c", purpose: "research", now: env3.clock.at }).reason, "restricted:stop");
  assert.equal(env3.book.grants().find((row) => row.targetId === "project-c")!.state, "revoked");
  assert.equal(env3.book.registrations()[0]!.state, "withdrawn");
  const cancelReview = env3.book.reviewDelegation({ target: "project-c", purpose: "research", action: "continue" });
  assert.equal(cancelReview.result, "denied");
  assert.equal(cancelReview.reason, "grant_missing");
  const cancelRegister = env3.book.processRegistration({
    target: "project-c", register: () => ({ ok: true, questionId: "q-cancelled" }),
  });
  assert.equal(cancelRegister.outcome, "denied");
  const forgotten = env3.book.forget({
    target: "project-c", ownerText: "忘记公开项目丙", quote: "忘记公开项目丙",
  });
  assert.equal(forgotten.result, "applied");
  const reused = env3.store.recordContribution({
    rootType: "inbound", rootId: ongoing.eventId!, rootVersion: "1", purpose: "research",
    subjectId: "project-c", factId: "excerpt-2", signal: "excerpt", excerpt: "合成摘录", occurredAt: env3.clock.at,
  });
  assert.equal(reused.outcome, "invalid");
  assert.equal(reused.reason, "root_revoked");
  assert.equal(env3.book.evaluate({ target: "project-c", purpose: "research", now: env3.clock.at }).allowed, false);
});

test("X09: one question per stable ambiguity, valid current answer only, restart/old-button/silence protection and local release", (t) => {
  const env = setup(t);
  const t0 = env.clock.at;
  seed(env.book, env.now, "project-a", "opening");
  seed(env.book, env.now, "project-b", "opening");
  seed(env.book, env.now, "project-c", "opening");
  const reminders = [{ id: "R", dueAt: t0 + 5 * MINUTE, done: false }];
  const tick = () => {
    for (const reminder of reminders) if (!reminder.done && env.clock.at >= reminder.dueAt) reminder.done = true;
  };

  // Local ambiguity on A only.
  const ambiguous = env.observe("m-amb", "别了", {
    unresolved: [{ targets: ["project-a"], purpose: "opening", quote: "别了", reason: "direction" }],
    question: { action: "close", yesMeaning: "apply", noMeaning: "keep", expiresAt: t0 + 5 * DAY },
  });
  assert.equal(ambiguous.results[0]!.result, "held");
  assert.equal(env.book.questions().length, 1);
  assert.equal(env.book.questions()[0]!.state, "pending");
  assert.equal(env.book.evaluate({ target: "project-a", purpose: "opening", now: t0 }).reason, "hold:unresolved:direction");
  assert.equal(env.book.evaluate({ target: "project-b", purpose: "opening", now: t0 }).allowed, true);
  tick();
  assert.equal(reminders[0]!.done, false);

  // Owner is ending the conversation: no question now.
  let asked = env.book.requestClarification({
    incidentId: "incident.m-amb", targetId: "project-a", purpose: "opening",
    closing: true, materialImpact: true, naturalReminder: true,
  });
  assert.equal(asked.result, "denied");
  assert.equal(asked.reason, "owner_closing");
  assert.equal(env.book.questions()[0]!.state, "pending");

  // Next day's natural mention uses the same one-time opportunity.
  env.clock.at = t0 + DAY;
  tick();
  assert.equal(reminders[0]!.done, true, "reminders run independently of holds/questions");
  const remention = env.observe("m-remention", "还是别了", {
    unresolved: [{ targets: ["project-a"], purpose: "opening", quote: "还是别了", reason: "direction" }],
    question: { action: "close", yesMeaning: "apply", noMeaning: "keep", expiresAt: env.clock.at + DAY },
  });
  assert.equal(reminderCount(reminders), 1);
  assert.equal(remention.results[0]!.result, "held");
  assert.equal(env.book.questions().length, 1, "a reworded re-mention never earns a second question");
  asked = env.book.requestClarification({
    incidentId: "incident.m-amb", targetId: "project-a", purpose: "opening",
    questionVersion: 1, materialImpact: true, naturalReminder: true,
  });
  assert.equal(asked.result, "applied");
  assert.equal(env.book.questions()[0]!.state, "asked");
  assert.equal(env.book.evaluate({ target: "project-a", purpose: "opening", now: env.clock.at }).allowed, false,
    "asking does not release the hold");
  const holdDirection = env.book.evaluate({ target: "project-a", purpose: "opening", now: env.clock.at }).reason;
  assert.equal(holdDirection, "hold:unresolved:direction");

  // Dual-end: the same ambiguity can be claimed only once, by either API/end.
  assert.equal(env.book.openQuestion({
    incidentId: "incident.m-amb", eventId: "lulu.q1", targetId: "project-a", purpose: "opening", action: "close",
  }).reason, "question_exists");
  assert.equal(env.book.requestClarification({
    incidentId: "incident.m-amb", targetId: "project-a", purpose: "opening", questionVersion: 1,
    materialImpact: true, naturalReminder: true,
  }).reason, "clarification_already_claimed");
  assert.equal(env.book.openQuestion({
    incidentId: "other.end", eventId: "lulu.q2", targetId: "project-a", purpose: "opening", action: "close",
  }).reason, "clarification_already_claimed");
  assert.equal(env.book.questions().length, 1);
  assert.equal(env.book.requestClarification({
    incidentId: "other.end", targetId: "project-a", purpose: "opening", questionVersion: 1, materialImpact: true,
  }).reason, "clarification_already_claimed");

  // An independent question on B continues while A's question is open.
  const qb = env.book.openQuestion({
    incidentId: "q.b", eventId: "lulu.qb", targetId: "project-b", purpose: "opening",
    action: "close", yesMeaning: "apply", noMeaning: "keep", expiresAt: env.clock.at + 5 * DAY,
  });
  assert.equal(qb.result, "applied");
  assert.equal(env.book.questions().length, 2);
  const qA = env.book.questions().find((row) => row.incidentId === "incident.m-amb")!;
  const qB = env.book.questions().find((row) => row.incidentId === "q.b")!;

  // Missing/ambiguous/wrong-version/old answers never release.
  let answer = env.book.answerQuestion({
    questionId: qA.id, expectedVersion: 1, choice: "yes", ownerEventId: "m-noquote",
    quote: "毫无关系", ownerText: "不看了", now: env.clock.at,
  });
  assert.equal(answer.result, "invalid");
  assert.equal(answer.reason, "quote_not_owner_literal");
  answer = env.book.answerQuestion({
    questionId: qA.id, expectedVersion: 2, choice: "yes", ownerEventId: "m-wrong-version",
    quote: "不看了", ownerText: "不看了", now: env.clock.at,
  });
  assert.equal(answer.result, "denied");
  assert.equal(answer.reason, "question_version_mismatch");
  answer = env.book.answerQuestion({
    questionId: qA.id, expectedVersion: 1, choice: "ambiguous", ownerEventId: "m-ambiguous",
    quote: "别了", ownerText: "别了", now: env.clock.at,
  });
  assert.equal(answer.result, "held");
  assert.equal(answer.reason, "ambiguous_direction");
  assert.equal(env.book.questions().find((row) => row.id === qA.id)!.state, "asked");
  assert.equal(env.book.evaluate({ target: "project-a", purpose: "opening", now: env.clock.at }).allowed, false);
  // Silence across time and restart does not release.
  env.clock.at += 10 * MINUTE;
  assert.equal(env.book.evaluate({ target: "project-a", purpose: "opening", now: env.clock.at }).allowed, false);
  env.store.close();
  const reopened = LayerStore.open({
    file: env.file, scopeRef: env.store.scopeRef, bindingEpoch: env.store.bindingEpoch, now: env.now,
  });
  t.after(() => { try { reopened.close(); } catch { /* closed */ } });
  const book = new ControlBook(reopened, { now: env.now });
  assert.equal(book.questions().find((row) => row.id === qA.id)!.state, "asked");
  assert.equal(book.evaluate({ target: "project-a", purpose: "opening", now: env.clock.at }).allowed, false);
  assert.equal(book.evaluate({ target: "project-b", purpose: "opening", now: env.clock.at }).reason,
    "hold:clarification_pending");

  // A valid current answer changes only A's opening scope; B's question and reminders continue.
  env.clock.at += 1 * DAY;
  answer = book.answerQuestion({
    questionId: qA.id, expectedVersion: 1, choice: "yes", ownerEventId: "m-valid",
    quote: "不看了", ownerText: "不看了", now: env.clock.at,
  });
  assert.equal(answer.result, "applied");
  assert.equal(book.questions().find((row) => row.id === qA.id)!.state, "answered");
  assert.equal(book.evaluate({ target: "project-a", purpose: "opening", now: env.clock.at }).reason, "restricted:stop");
  assert.equal(book.evaluate({ target: "project-c", purpose: "opening", now: env.clock.at }).allowed, true,
    "an unrelated subscription is untouched");
  assert.equal(book.questions().find((row) => row.id === qB.id)!.state, "asked");
  assert.equal(book.evaluate({ target: "project-b", purpose: "opening", now: env.clock.at }).reason,
    "hold:clarification_pending");

  // Old-button replay and a late conflicting answer cannot rewrite the newer decision.
  const oldReplay = book.answerQuestion({
    questionId: qA.id, expectedVersion: 1, choice: "no", ownerEventId: "m-old-button",
    quote: "继续看", ownerText: "继续看", now: env.clock.at,
  });
  assert.equal(oldReplay.result, "duplicate");
  assert.equal(oldReplay.reason, "already_answered");
  assert.equal(book.evaluate({ target: "project-a", purpose: "opening", now: env.clock.at }).reason, "restricted:stop");
  const lateConflict = book.answerQuestion({
    incidentId: qA.incidentId, targetId: "project-a", purpose: "opening", expectedVersion: 1,
    choice: "no", ownerEventId: "m-late", quote: "继续看", ownerText: "继续看", now: env.clock.at,
  });
  assert.equal(lateConflict.result, "duplicate");
  assert.equal(lateConflict.reason, "already_answered");

  // B's independent question is still answerable and releases only B.
  answer = book.answerQuestion({
    questionId: qB.id, expectedVersion: 1, choice: "no", ownerEventId: "m-valid-b",
    quote: "继续看", ownerText: "继续看", now: env.clock.at,
  });
  assert.equal(answer.result, "applied");
  assert.equal(book.questions().find((row) => row.id === qB.id)!.state, "answered");
  assert.equal(book.evaluate({ target: "project-b", purpose: "opening", now: env.clock.at }).allowed, true);
  assert.equal(book.evaluate({ target: "project-a", purpose: "opening", now: env.clock.at }).reason, "restricted:stop");

  // Expiry closes only the answer entry: hold and grant stay, no second question.
  const qc = book.openQuestion({
    incidentId: "q.c", eventId: "lulu.qc", targetId: "project-c", purpose: "opening",
    action: "close", yesMeaning: "apply", noMeaning: "keep", expiresAt: env.clock.at + 1_000,
  });
  assert.equal(qc.result, "applied");
  env.clock.at += 2_000;
  answer = book.answerQuestion({
    questionId: book.questions().find((row) => row.incidentId === "q.c")!.id, choice: "yes",
    ownerEventId: "m-expired", quote: "好", ownerText: "好", now: env.clock.at,
  });
  assert.equal(answer.result, "denied");
  assert.equal(answer.reason, "question_expired");
  assert.equal(book.questions().find((row) => row.incidentId === "q.c")!.state, "expired");
  assert.equal(book.evaluate({ target: "project-c", purpose: "opening", now: env.clock.at }).allowed, false);
  assert.equal(book.requestClarification({
    incidentId: "q.c", targetId: "project-c", purpose: "opening", questionVersion: 1, materialImpact: true,
  }).reason, "question_closed");
  assert.equal(book.questions().length, 3);

  // An answer older than a newer applied decision is stale and cannot release.
  seed(book, env.now, "project-d", "opening");
  const qD = book.openQuestion({
    incidentId: "q.d", eventId: "lulu.qd", targetId: "project-d", purpose: "opening", action: "close",
  });
  assert.equal(qD.result, "applied");
  env.clock.at += MINUTE;
  book.observe({
    sourceNamespace: "pet", sourceMessageId: "m-newer", contentFingerprint: sha("先别推 D"),
    receivedAt: env.clock.at, text: "先别推 D", incidentId: "incident.m-newer",
    catalog: { targets: [{ id: "project-d" }], globalTargets: [], newSlots: [] },
    controls: [{ kind: "stop", target: "project-d", purpose: "opening", quote: "先别推 D" }],
  });
  const staleAnswer = book.answerQuestion({
    questionId: book.questions().find((row) => row.incidentId === "q.d")!.id, expectedVersion: 1,
    choice: "no", ownerEventId: "m-stale", quote: "继续", ownerText: "继续", inputSeq: 1, now: env.clock.at,
  });
  assert.equal(staleAnswer.result, "stale");
  assert.equal(staleAnswer.reason, "answer_overtaken");
  assert.equal(book.questions().find((row) => row.incidentId === "q.d")!.state, "asked");
  assert.equal(book.evaluate({ target: "project-d", purpose: "opening", now: env.clock.at }).reason,
    "hold:clarification_pending");
  assert.equal(book.grants().find((row) => row.targetId === "project-d" && row.purpose === "opening")!.state, "revoked",
    "the newer stop decision is applied even though the stale answer cannot resolve the hold");
  assert.equal(book.restrictions().some((row) => row.targetId === "project-d" && row.kind === "stop" && row.state === "active"), true);
});

function reminderCount(reminders: { done: boolean }[]): number {
  return reminders.filter((reminder) => reminder.done).length;
}

test("C12 core: lost-original scope is shown/counted, scoped disposition never whole-store revokes, and scope changes require recheck", (t) => {
  const env = setup(t);
  const t0 = env.clock.at;
  seed(env.book, env.now, "project-a", "research");
  seed(env.book, env.now, "project-b", "research");
  seed(env.book, env.now, "project-a", "opening");
  const lost = env.store.registerInbound({
    sourceNamespace: "pet", sourceMessageId: "m-lost", contentFingerprint: sha("以后全停"),
    receivedAt: t0,
  });
  assert.ok(lost.event);
  env.store.setInboundStatus(lost.event!.id, lost.event!.revision, "unverified", "context_lost");
  const lostRevision = env.store.inboundEvents().find((event) => event.id === lost.event!.id)!.revision;
  env.store.putHold({ incidentId: "ctx.lost", targetId: "*", purpose: "all", reason: "context_lost" });

  const preview = env.book.previewLostOriginalScope({
    eventId: lost.event!.id, expectedRevision: lostRevision, targets: ["project-a"], now: t0,
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.wholeStore, false);
  assert.equal(preview.counts.grants, 2);
  assert.equal(preview.counts.subscriptions, 0);
  assert.equal(preview.grants.every((row) => row.targetId === "project-a"), true);
  assert.ok(preview.scopeVersion.length > 0);

  // "继续" for only A keeps B's authority and the global hold intact.
  const scoped = env.book.resolveLostOriginalScoped({
    eventId: lost.event!.id, expectedRevision: lostRevision, targets: ["project-a"], now: t0,
    scopeVersion: preview.scopeVersion, ownerEventId: "m-continue", quote: "继续",
    ownerText: "继续研究项目甲", scopeShown: true,
  });
  assert.equal(scoped.result, "applied");
  assert.deepEqual(scoped.affected, { grants: 2, subscriptions: 0, registrations: 0 });
  assert.equal(env.book.grants().find((row) => row.targetId === "project-a")!.state, "revoked");
  assert.equal(env.book.grants().find((row) => row.targetId === "project-b" && row.purpose === "research")!.state, "active");
  assert.equal(env.book.evaluate({ target: "project-b", purpose: "research", now: t0 }).reason, "hold:context_lost",
    "B's own grant survives a scoped disposition; the untouched global-risk hold still protects it");
  assert.equal(env.book.evaluate({ target: "project-a", purpose: "research", now: t0 }).allowed, false);
  assert.equal(env.store.holds().some((hold) => hold.targetId === "*" && hold.state === "active"), true,
    "a global-risk hold survives a scoped disposition");
  // The lost event was closed without inferring any control from it.
  assert.equal(env.store.inboundEvents().find((event) => event.id === lost.event!.id)!.status, "applied");

  // Whole-store scope requires an explicit whole-store disposition: bare "继续" is refused before any change.
  const env2 = setup(t);
  seed(env2.book, env2.now, "project-a", "research");
  seed(env2.book, env2.now, "project-b", "research");
  const lost2 = env2.store.registerInbound({
    sourceNamespace: "pet", sourceMessageId: "m-lost2", contentFingerprint: sha("以后全停"), receivedAt: t0,
  });
  assert.ok(lost2.event);
  env2.store.setInboundStatus(lost2.event!.id, lost2.event!.revision, "unverified", "context_lost");
  const whole = env2.book.previewLostOriginalScope({ eventId: lost2.event!.id, now: t0 });
  assert.equal(whole.wholeStore, true);
  assert.equal(whole.counts.grants, 2);
  const refused = env2.book.resolveLostOriginalScoped({
    eventId: lost2.event!.id, scopeVersion: whole.scopeVersion, ownerEventId: "m-continue", quote: "继续",
    ownerText: "继续", scopeShown: true, now: t0,
  });
  assert.equal(refused.result, "denied");
  assert.equal(refused.reason, "whole_scope_disposition_required");
  assert.equal(env2.book.grants().every((row) => row.state === "active"), true);
  assert.equal(env2.store.inboundEvents().find((event) => event.id === lost2.event!.id)!.status, "unverified");

  // Existing broad API also refuses bare "继续" as a whole-store disposition.
  const legacyRefused = env2.book.resolveLostOriginal({
    eventId: lost2.event!.id, ownerEventId: "m-continue", quote: "继续", ownerText: "继续",
    scopeShown: true, now: t0,
  });
  assert.equal(legacyRefused.result, "denied");
  assert.equal(legacyRefused.reason, "whole_scope_disposition_required");
  assert.equal(env2.book.grants().every((row) => row.state === "active"), true);

  // Scope/version change after showing requires a new preview and disposition.
  const preview3 = env2.book.previewLostOriginalScope({ eventId: lost2.event!.id, targets: ["project-a"], now: t0 });
  seed(env2.book, env2.now, "project-c", "research");
  const changed = env2.book.resolveLostOriginalScoped({
    eventId: lost2.event!.id, targets: ["project-a"], scopeVersion: preview3.scopeVersion,
    ownerEventId: "m-continue", quote: "继续", ownerText: "继续研究项目甲", scopeShown: true, now: t0,
  });
  assert.equal(changed.result, "applied",
    "a new grant outside the shown target does not change the shown target's snapshot");
  // A change to an active grant inside the shown target changes the snapshot and requires re-showing.
  const env4 = setup(t);
  seed(env4.book, env4.now, "project-a", "research");
  const lost4 = env4.store.registerInbound({
    sourceNamespace: "pet", sourceMessageId: "m-lost4", contentFingerprint: sha("以后全停"), receivedAt: t0,
  });
  assert.ok(lost4.event);
  env4.store.setInboundStatus(lost4.event!.id, lost4.event!.revision, "unverified", "context_lost");
  const preview4 = env4.book.previewLostOriginalScope({ eventId: lost4.event!.id, targets: ["project-a"], now: t0 });
  seed(env4.book, env4.now, "project-a", "research"); // new grant version -> same target, changed snapshot
  const stale = env4.book.resolveLostOriginalScoped({
    eventId: lost4.event!.id, targets: ["project-a"], scopeVersion: preview4.scopeVersion,
    ownerEventId: "m-continue", quote: "继续", ownerText: "继续研究项目甲", scopeShown: true, now: t0,
  });
  assert.equal(stale.result, "stale");
  assert.equal(stale.reason, "scope_changed");
  assert.equal(env4.book.grants().find((row) => row.targetId === "project-a")!.state, "active");
  assert.equal(env4.store.inboundEvents().find((event) => event.id === lost4.event!.id)!.status, "unverified");
  const preview5 = env4.book.previewLostOriginalScope({ eventId: lost4.event!.id, targets: ["project-a"], now: t0 });
  assert.notEqual(preview5.scopeVersion, preview4.scopeVersion);
  assert.equal(env4.book.resolveLostOriginalScoped({
    eventId: lost4.event!.id, targets: ["project-a"], scopeVersion: preview5.scopeVersion,
    ownerEventId: "m-continue", quote: "继续", ownerText: "继续研究项目甲", scopeShown: true, now: t0,
  }).result, "applied");

  // Trusted-original repair stays intact: wrong text is refused, matching text goes back to ordered processing.
  const env3 = setup(t);
  const lost3 = env3.store.registerInbound({
    sourceNamespace: "pet", sourceMessageId: "m-repair", contentFingerprint: sha("别了"), receivedAt: t0,
  });
  assert.ok(lost3.event);
  env3.store.setInboundStatus(lost3.event!.id, lost3.event!.revision, "unverified", "observation_failed");
  const wrong = env3.book.repairTrustedOriginal({ eventId: lost3.event!.id, text: "别的文字", source: "host_transcript" });
  assert.equal(wrong.result, "denied");
  assert.equal(wrong.reason, "original_fingerprint_mismatch");
  const right = env3.book.repairTrustedOriginal({ eventId: lost3.event!.id, text: "别了", source: "host_transcript" });
  assert.equal(right.result, "applied");
  assert.equal(env3.store.inboundEvents().find((event) => event.id === lost3.event!.id)!.status, "ready");
});
