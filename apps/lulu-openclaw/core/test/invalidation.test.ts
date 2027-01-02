import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  ControlBook, InterestBook, ReflectionBook, resetInterestSession,
  type FeedbackProposalInput, type InterestProposalInput, type ObservationInterestResult,
} from "../index.ts";
import { ensureBudget, reserve, settle, start, usage } from "../budget/index.ts";
import { newStore } from "./store-support.ts";

// Cross-module regression for S7 finding F2/F3 (W06 reset/revocation -> W09
// support invalidation -> W12 work items). Fixed clock, temporary SQLite, no
// real model, network, channel or personal data.

const DAY = 86_400_000;
const HOUR = 3_600_000;

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

type Env = ReturnType<typeof newStore>;

interface ObserveInput {
  id: string;
  text: string;
  at?: number;
  interests?: readonly InterestProposalInput[];
  feedback?: readonly FeedbackProposalInput[];
}

function observe(env: Env, book: InterestBook, input: ObserveInput): {
  eventId: string; result: ObservationInterestResult;
} {
  const at = input.at ?? env.clock.at;
  const registered = env.store.registerInbound({
    sourceNamespace: "pet", sourceMessageId: input.id, contentFingerprint: sha(input.text), receivedAt: at,
  });
  assert.ok(registered.event, "test inbound registration failed");
  assert.notEqual(registered.outcome, "invalid", "test inbound registration failed");
  assert.notEqual(registered.outcome, "duplicate", "test inbound unexpectedly duplicated");
  let event = registered.event;
  if (event.status === "registered") {
    const ready = env.store.setInboundStatus(event.id, event.revision, "ready");
    assert.ok(ready.event, "test inbound ready failed");
    event = ready.event;
  }
  let result: ObservationInterestResult | undefined;
  const committed = env.store.commitObservation({
    incidentId: "incident." + input.id,
    inboundIds: [event.id],
    apply: (tx) => {
      result = book.ingest(tx, {
        incidentId: "incident." + input.id, eventId: event.id, text: input.text,
        interests: input.interests ?? [], feedback: input.feedback ?? [],
      });
    },
  });
  assert.equal(committed.outcome, "applied");
  return { eventId: event.id, result: result! };
}

function ownerTopic(book: InterestBook, label: string): string {
  const topic = book.topics({ subject: "owner" }).find((item) => item.label === label);
  assert.ok(topic, "expected owner topic " + label);
  return topic.topicId;
}

function independentRoot(env: Env, rootId: string, expiresAt: number) {
  return env.store.transaction((tx) => {
    const result = tx.recordContribution({
      rootType: "research_source", rootId, rootVersion: "v1", purpose: "research",
      subjectId: "Q", factId: "fact-" + rootId, occurredAt: env.clock.at, expiresAt,
    });
    assert.equal(result.outcome, "applied", JSON.stringify(result));
    return result.evidence!;
  });
}

const BASE_EXPERIENCE = {
  goal: "verify the total", baselineAction: "read_once", chosenAction: "read_three",
  actualAction: "read_three", result: { outcome: "improved", verified: true } as const,
  influence: ["tool_preference"] as const,
};

test("F3 reset invalidation: W06 reset revokes interest evidence through W01, invalidates dependent experiences and enqueues W12 work while preserving D01 whitelist and controls", (t) => {
  const env = newStore(t);
  const interest = new InterestBook(env.store, { now: env.now });
  const reflection = new ReflectionBook(env.store, { now: env.now });
  const controls = new ControlBook(env.store, { now: env.now });

  // Confirmed learning that D01 keeps readable across reset.
  const confirmed = observe(env, interest, {
    id: "m-confirmed-f3", text: "我一直对摄影很感兴趣",
    interests: [{ label: "摄影", signal: "explicit", quote: "我一直对摄影很感兴趣" }],
  });
  assert.equal(confirmed.result.interests[0]!.outcome, "applied");
  const photoTopic = ownerTopic(interest, "摄影");
  assert.equal(interest.interestDetail({ topicId: photoTopic })!.confirmed, true);
  const photoEvidenceId = interest.contributions({ subject: "owner", topicId: photoTopic })
    .find((row) => row.rootId === confirmed.eventId && row.purpose === "interest.observed")!.evidenceId!;

  // Unconfirmed inferred interest plus raw feedback: both must leave the new session.
  const inferred = observe(env, interest, {
    id: "m-inferred-f3", text: "我最近在了解跑步，内容不错",
    interests: [{ label: "跑步", signal: "mention", quote: "我最近在了解跑步" }],
    feedback: [{ target: "photo", axis: "content", value: "positive", quote: "内容不错" }],
  });
  assert.equal(inferred.result.interests[0]!.outcome, "applied");
  assert.equal(inferred.result.feedback[0]!.outcome, "applied");
  const inferredEvidenceId = inferred.result.interests[0]!.evidenceId!;
  const feedbackEvidenceId = inferred.result.feedback[0]!.evidenceId!;
  const runTopic = ownerTopic(interest, "跑步");
  assert.equal(interest.interestDetail({ topicId: runTopic })!.state, "tentative");
  assert.equal(interest.feedbackSummary().length, 1);

  // Independent root that must survive, and three experiences proving
  // dependent / rebuildable / unrelated behavior.
  const independent = independentRoot(env, "f3-independent", env.clock.at + 60 * DAY);
  const old = reflection.declareExperience({
    ...BASE_EXPERIENCE, experienceId: "exp-old", conditions: { domain: "f3" },
    supportGroups: [[inferredEvidenceId], [independent.id]], stage: "trial",
  });
  assert.equal(old.outcome, "applied");
  assert.equal(old.experience!.revision, 1);
  assert.equal(old.experience!.supportGroups.length, 2);
  const dependent = reflection.declareExperience({
    ...BASE_EXPERIENCE, experienceId: "exp-dependent", conditions: { domain: "f3" },
    supportGroups: [[inferredEvidenceId]], stage: "trial",
  });
  assert.equal(dependent.outcome, "applied");
  assert.equal(dependent.experience!.revision, 1);
  const unrelated = reflection.declareExperience({
    ...BASE_EXPERIENCE, experienceId: "exp-independent", conditions: { domain: "f3" },
    supportGroups: [[independent.id]], stage: "trial",
  });
  assert.equal(unrelated.outcome, "applied");
  assert.equal(unrelated.experience!.revision, 1);
  assert.equal(reflection.currentExperiences().length, 3);
  assert.equal(reflection.applyExperience({ experienceId: "exp-dependent" }).applied, true);
  assert.equal(reflection.applyExperience({ experienceId: "exp-old" }).applied, true);
  assert.equal(reflection.experience("exp-dependent")!.revision, 1);

  // Non-personal state D01 must preserve.
  const growth = interest.recordOwnIdea({
    label: "天文", origin: "lulu.curiosity", novelty: 0.9, support: ["growth-root"],
    expiresAt: env.clock.at + 20 * DAY,
  });
  assert.equal(growth.outcome, "applied");
  assert.equal(controls.grant({
    target: "天文", purpose: "opening", evidence: { eventId: "seed:f3", quote: "授权 天文 开口" },
    expiresAt: env.clock.at + 45 * DAY,
  }).result, "applied");
  const stop = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "m-stop-f3", contentFingerprint: sha("以后别推摄影"),
    receivedAt: env.clock.at, text: "以后别推摄影", incidentId: "incident.stop-f3",
    controls: [{ kind: "stop", target: "摄影", purpose: "opening", quote: "以后别推摄影" }],
  });
  assert.equal(stop.results[0]!.result, "applied");
  assert.equal(env.store.putHold({
    incidentId: "hold-run-f3", targetId: "跑步", purpose: "opening", reason: "unresolved:direction",
  }).outcome, "applied");
  assert.equal(env.store.createDraft({ contentEventId: "photo-issue-f3", effectiveVersion: "v1" }).outcome, "applied");
  const budgetBefore = env.store.transaction((tx) => {
    ensureBudget(tx, { timeZone: "Asia/Shanghai" });
    const reserved = reserve(tx, { jobId: "job-reset-f3", stepId: "brain", meter: "research_model" });
    assert.equal(reserved.outcome, "applied");
    assert.ok(reserved.entry);
    assert.equal(start(tx, {
      jobId: "job-reset-f3", stepId: "brain", meter: "research_model", claimEpoch: reserved.entry.claimEpoch,
    }).outcome, "applied");
    assert.equal(settle(tx, {
      jobId: "job-reset-f3", stepId: "brain", meter: "research_model", claimEpoch: reserved.entry.claimEpoch,
      outcome: "accepted", provider: "synthetic", model: "synthetic",
      inputTokens: 1, outputTokens: 1, costUsd: "0",
    }).outcome, "applied");
    const measured = usage(tx);
    return { used: measured.byMeter.research_model.used, remaining: measured.byMeter.research_model.remaining };
  });

  // --- reset in one W01 transaction -----------------------------------------
  const reset = resetInterestSession(env.store, "s2");
  assert.equal(reset.outcome, "applied");
  assert.equal(env.store.state().sessionEpoch, "s2");

  // Evidence that W06 invalidated went through W01 revoke: state, sequence,
  // replay mark and cleanup task. W02/other purposes of a shared root are not
  // touched because only the exact interest evidence row is targeted.
  const evidenceAfter = new Map(env.store.evidence().map((row) => [row.id, row]));
  for (const id of [inferredEvidenceId, feedbackEvidenceId]) {
    const row = evidenceAfter.get(id)!;
    assert.equal(row.state, "invalid", id);
    assert.ok((row.invalidatedBySeq ?? 0) > 0, "revocation sequence recorded for " + id);
    assert.equal(
      env.store.transaction((tx) => tx.db.prepare("SELECT 1 AS ok FROM replay_mark WHERE key = ?").get("evidence:" + id)) !== undefined,
      true, "replay mark recorded for " + id,
    );
  }
  assert.equal(evidenceAfter.get(photoEvidenceId)!.state, "current", "confirmed learning evidence stays current");
  assert.equal(
    interest.contributions({ subject: "owner", topicId: photoTopic }).find((row) => row.evidenceId === photoEvidenceId)?.state,
    "current",
  );

  // W09 reads/apply reject the dependent experience immediately, before any
  // reconcile, and it is no longer current/applicable.
  assert.equal(reflection.experience("exp-dependent"), undefined);
  assert.equal(reflection.applyExperience({ experienceId: "exp-dependent" }).applied, false);
  assert.equal(reflection.applyExperience({ experienceId: "exp-dependent" }).reason, "not_applicable");
  assert.equal(reflection.currentExperiences().some((item) => item.experienceId === "exp-dependent"), false);
  assert.equal(env.store.transaction((tx) => tx.currentDerived("exp-dependent")), undefined);
  assert.equal(env.store.transaction((tx) => tx.derivedRevision("exp-dependent", 1)?.state), "invalid");

  // The two-group experience is also unavailable immediately (its derived
  // object is invalid), but its independent group is still complete so W01
  // enqueues deterministic recompute work for it.
  assert.equal(reflection.experience("exp-old"), undefined);
  assert.equal(reflection.applyExperience({ experienceId: "exp-old" }).applied, false);
  assert.equal(reflection.currentExperiences().some((item) => item.experienceId === "exp-old"), false);

  // Unrelated experiences keep working on the surviving independent root.
  assert.equal(reflection.experience("exp-independent")!.revision, 1);
  assert.equal(reflection.applyExperience({ experienceId: "exp-independent" }).applied, true);
  assert.deepEqual(reflection.experience("exp-independent")!.supportGroups, [[{ id: independent.id, revision: independent.revision }]]);

  // Pending W01 tasks: cleanup for each invalidated evidence row, recompute
  // only for the experience with a complete surviving independent group.
  const tasks = env.store.tasks();
  for (const id of [inferredEvidenceId, feedbackEvidenceId]) {
    assert.ok(tasks.some((task) => task.kind === "cleanup" && task.targetType === "evidence"
      && task.targetId === id && task.state === "pending"), "cleanup task for " + id);
  }
  const recompute = tasks.filter((task) => task.kind === "recompute" && task.targetType === "derived");
  assert.equal(recompute.length, 1);
  assert.equal(recompute[0]!.targetType, "derived");
  assert.equal(recompute[0]!.targetId, "exp-old");
  assert.equal(recompute[0]!.targetRevision, 1);
  assert.equal(recompute[0]!.state, "pending");
  assert.ok(recompute[0]!.reason.startsWith("revocation:"));
  assert.equal(tasks.some((task) => task.kind === "recompute" && task.targetId === "exp-dependent"), false);
  assert.equal(tasks.some((task) => task.kind === "recompute" && task.targetId === "exp-independent"), false);

  // W12 is the consumer of the tasks: driving W09 reconcile deterministically
  // rebuilds the independently supported experience and retires the dependent one.
  const reconciled = reflection.reconcile();
  assert.equal(reconciled.rebuilt, 1);
  assert.equal(reconciled.retired, 1);
  assert.equal(reconciled.unchanged, 1);
  assert.equal(tasks.some((task) => task.kind === "recompute" && task.targetId === "exp-dependent"), false);
  const rebuilt = reflection.experience("exp-old")!;
  assert.equal(rebuilt.revision, 2);
  assert.equal(rebuilt.stage, "trial");
  assert.deepEqual(rebuilt.supportGroups, [[{ id: independent.id, revision: independent.revision }]]);
  assert.equal(reflection.applyExperience({ experienceId: "exp-old" }).applied, true);
  assert.equal(reflection.experience("exp-dependent"), undefined);
  const dependentRow = env.store.transaction((tx) => tx.db.prepare(
    "SELECT stage, status, status_reason FROM reflection_experience WHERE experience_id = ? ORDER BY revision DESC LIMIT 1",
  ).get("exp-dependent")) as Record<string, unknown> | undefined;
  assert.equal(dependentRow?.stage, "retired");
  assert.equal(dependentRow?.status, "retired");
  assert.equal(dependentRow?.status_reason, "basis_revoked");
  // Pending tasks are durable work for W12 until it claims/completes them.
  assert.equal(env.store.tasks().filter((task) => task.kind === "recompute" && task.targetId === "exp-old").length, 1);

  // D01 whitelist still reads only confirmed owner interest + Lulu growth.
  const interestAfter = new InterestBook(env.store, { now: env.now });
  const resetRead = interestAfter.readPersonalization({ mode: "reset" });
  assert.deepEqual(resetRead.interests.map((item) => item.label), ["摄影"]);
  assert.deepEqual(resetRead.luluGrowth.map((item) => item.label), ["天文"]);
  assert.deepEqual(resetRead.feedback, []);
  assert.equal(resetRead.authority, null);
  assert.deepEqual(resetRead.categories, ["confirmed_interests", "lulu_growth"]);
  assert.equal(interestAfter.interestDetail({ topicId: runTopic })!.state, "archived");
  assert.equal(interestAfter.feedbackSummary().length, 0);
  assert.equal(interestAfter.currentOwnIdeas().length, 1);

  // Prohibitions/holds/anti-repeat/budget survive; old positive grant does not.
  const controlsAfter = new ControlBook(env.store, { now: env.now });
  assert.equal(controlsAfter.grants().find((row) => row.targetId === "天文")?.state, "revoked");
  assert.equal(controlsAfter.evaluate({ target: "天文", purpose: "opening", now: env.clock.at }).allowed, false);
  assert.ok(controlsAfter.restrictions().some((row) => row.targetId === "摄影" && row.kind === "stop" && row.state === "active"));
  assert.ok(env.store.holds().some((hold) => hold.targetId === "跑步" && hold.state === "active"));
  assert.ok(env.store.drafts().every((draft) => draft.state === "invalidated"));
  const budgetAfter = env.store.transaction((tx) => {
    const measured = usage(tx);
    return { used: measured.byMeter.research_model.used, remaining: measured.byMeter.research_model.remaining };
  });
  assert.deepEqual(budgetAfter, budgetBefore);
});

test("F3 same-class fix: revoking a W06 delegation routes through W01 and invalidates dependent experiences without touching the shared root's inferred use", (t) => {
  const env = newStore(t);
  const interest = new InterestBook(env.store, { now: env.now });
  const reflection = new ReflectionBook(env.store, { now: env.now });

  const shared = observe(env, interest, {
    id: "m-delegated-f3", text: "我最近在了解摄影，也想认真研究这个话题",
    interests: [{ label: "摄影", signal: "mention", quote: "我最近在了解摄影" }],
  });
  assert.equal(shared.result.interests[0]!.outcome, "applied");
  const topicId = ownerTopic(interest, "摄影");
  const inferredEvidenceId = interest.contributions({ subject: "owner", topicId })
    .find((row) => row.rootId === shared.eventId && row.purpose === "interest.observed")!.evidenceId!;
  const endAt = env.clock.at + 10 * DAY;
  assert.equal(interest.registerDelegation({ delegationId: "del-f3", endAt }).outcome, "applied");
  const delegated = interest.recordDelegatedInterest({
    delegationId: "del-f3", eventId: shared.eventId, text: "我最近在了解摄影，也想认真研究这个话题",
    label: "摄影", signal: "mention", quote: "我最近在了解摄影",
  });
  assert.equal(delegated.outcome, "applied");
  const delegatedEvidenceId = delegated.evidenceId!;
  assert.notEqual(delegatedEvidenceId, inferredEvidenceId);

  const independent = independentRoot(env, "f3-delegation-independent", env.clock.at + 60 * DAY);
  const withIndependent = reflection.declareExperience({
    ...BASE_EXPERIENCE, experienceId: "exp-delegation", conditions: { domain: "f3" },
    supportGroups: [[delegatedEvidenceId], [independent.id]], stage: "trial",
  });
  assert.equal(withIndependent.outcome, "applied");
  const delegatedOnly = reflection.declareExperience({
    ...BASE_EXPERIENCE, experienceId: "exp-delegation-only", conditions: { domain: "f3" },
    supportGroups: [[delegatedEvidenceId]], stage: "trial",
  });
  assert.equal(delegatedOnly.outcome, "applied");
  assert.equal(reflection.applyExperience({ experienceId: "exp-delegation" }).applied, true);

  const revoked = interest.revokeDelegation("del-f3", env.clock.at + HOUR);
  assert.equal(revoked.outcome, "applied");
  assert.equal(revoked.revokedEvidence, 1);

  const evidence = new Map(env.store.evidence().map((row) => [row.id, row]));
  assert.equal(evidence.get(delegatedEvidenceId)!.state, "invalid");
  assert.ok((evidence.get(delegatedEvidenceId)!.invalidatedBySeq ?? 0) > 0);
  assert.equal(evidence.get(inferredEvidenceId)!.state, "current", "same root keeps its independent inferred use");
  assert.equal(interest.contributions({ subject: "owner", topicId })
    .find((row) => row.evidenceId === inferredEvidenceId)?.state, "current");
  assert.equal(interest.contributions({ subject: "owner", topicId })
    .find((row) => row.evidenceId === delegatedEvidenceId)?.state, "invalid");

  assert.equal(reflection.experience("exp-delegation"), undefined);
  assert.equal(reflection.experience("exp-delegation-only"), undefined);
  assert.equal(reflection.applyExperience({ experienceId: "exp-delegation" }).applied, false);
  assert.equal(reflection.applyExperience({ experienceId: "exp-delegation-only" }).applied, false);

  const tasks = env.store.tasks();
  assert.ok(tasks.some((task) => task.kind === "cleanup" && task.targetType === "evidence" && task.targetId === delegatedEvidenceId));
  const recompute = tasks.filter((task) => task.kind === "recompute" && task.targetType === "derived");
  assert.equal(recompute.length, 1);
  assert.equal(recompute[0]!.targetId, "exp-delegation");
  assert.equal(recompute[0]!.state, "pending");

  const reconciled = reflection.reconcile();
  assert.equal(reconciled.rebuilt, 1);
  assert.equal(reconciled.retired, 1);
  const rebuilt = reflection.experience("exp-delegation")!;
  assert.equal(rebuilt.revision, 2);
  assert.deepEqual(rebuilt.supportGroups, [[{ id: independent.id, revision: independent.revision }]]);
  assert.equal(reflection.experience("exp-delegation-only"), undefined);
  assert.equal(reflection.applyExperience({ experienceId: "exp-delegation" }).applied, true);
});
