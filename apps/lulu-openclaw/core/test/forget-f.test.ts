import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  ControlBook, InterestBook, ReflectionBook, applyObservationControls,
  type FeedbackProposalInput, type InterestProposalInput, type ObservationInterestResult,
} from "../index.ts";
import { newStore } from "./store-support.ts";

// F step 1 focused E1: W03 target/purpose-scoped forget refuses W06 feedback
// and W09 derived experiences immediately, while an independent target,
// shared message root, independent interest and stop-only path survive.
// Synthetic only: temporary SQLite, fixed clock, no model/network/channel.

const CATALOG = {
  targets: [{ id: "watch_7", label: "摄影器材周报" }, { id: "watch_8", label: "小说周报" }],
  globalTargets: [], newSlots: [],
};
const NEVER = 30 * 86_400_000;

function sha(text: string): string { return createHash("sha256").update(text).digest("hex"); }
type Env = ReturnType<typeof newStore>;

function observe(env: Env, book: InterestBook, input: {
  id: string; text: string; interests?: readonly InterestProposalInput[]; feedback?: readonly FeedbackProposalInput[];
}): { eventId: string; result: ObservationInterestResult } {
  const registered = env.store.registerInbound({
    sourceNamespace: "pet", sourceMessageId: input.id, contentFingerprint: sha(input.text), receivedAt: env.clock.at,
  });
  assert.ok(registered.event);
  let event = registered.event;
  if (event.status === "registered") {
    const ready = env.store.setInboundStatus(event.id, event.revision, "ready");
    assert.ok(ready.event);
    event = ready.event;
  }
  let result: ObservationInterestResult | undefined;
  const committed = env.store.commitObservation({
    incidentId: "incident." + input.id, inboundIds: [event.id],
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

function forget(env: Env, controls: ControlBook, target: string, purpose = "all"): void {
  const text = "忘记关于" + target + "的记录";
  const observed = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "forget-" + target + "-" + purpose,
    contentFingerprint: sha(text), receivedAt: env.clock.at, text, incidentId: "forget-" + target + "-" + purpose,
    controls: [{ kind: "forget", target, purpose: purpose as "all", quote: text }], catalog: CATALOG,
  });
  assert.equal(observed.results?.[0]?.result, "applied");
}

test("F/W03+W06: shared-root forget removes甲 feedback only; independent interest and乙 stay readable immediately", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now, timeZone: "Asia/Shanghai" });
  const controls = new ControlBook(env.store, { now: env.now });
  const like = observe(env, book, {
    id: "m-like", text: "我一直喜欢摄影。",
    interests: [{ label: "摄影", signal: "explicit", quote: "我一直喜欢摄影。" }],
  });
  assert.equal(like.result.interests[0]!.outcome, "applied");
  const bothText = "摄影器材周报以后请先说结论。小说周报的写法我很喜欢。";
  const both = observe(env, book, {
    id: "m-both", text: bothText,
    feedback: [
      { target: "watch_7", axis: "style", value: "correction", quote: "摄影器材周报以后请先说结论。" },
      { target: "watch_8", axis: "style", value: "positive", quote: "小说周报的写法我很喜欢。" },
    ],
  });
  assert.equal(both.result.feedback[0]!.outcome, "applied");
  assert.equal(both.result.feedback[1]!.outcome, "applied");
  const roots = env.store.transaction((tx) => (tx.db.prepare(
    "SELECT DISTINCT root_id FROM interest_feedback ORDER BY root_id").all() as { root_id: string }[]).map((row) => row.root_id));
  assert.equal(roots.length, 1, "both feedbacks share one inbound message root");
  assert.equal(book.feedbackSummary().length, 2);
  const photoEvidence = env.store.transaction((tx) => String((tx.db.prepare(
    "SELECT evidence_id FROM interest_contribution WHERE topic_id IN (SELECT topic_id FROM interest_topic WHERE label='摄影') LIMIT 1").get() as { evidence_id: string }).evidence_id));

  forget(env, controls, "watch_7");

  const summary = book.feedbackSummary();
  assert.deepEqual(summary.map((row) => row.targetId), ["watch_8"], "甲 is refused,乙 remains");
  const read = book.readPersonalization();
  assert.deepEqual(read.feedback.map((row) => row.targetId), ["watch_8"]);
  assert.ok(read.interests.some((item) => item.label === "摄影"), "independent interest survives");
  assert.equal(book.contributions({ subject: "owner" }).find((row) => row.evidenceId === photoEvidence)?.state, "current");
  const evidence = env.store.evidence();
  assert.ok(evidence.filter((row) => row.rootId === both.eventId && row.purpose === "feedback.style")
    .some((row) => row.state === "invalid"), "甲 feedback evidence is immediately invalid");
  assert.ok(evidence.filter((row) => row.rootId === both.eventId && row.purpose === "feedback.style")
    .some((row) => row.state === "current"), "乙 feedback evidence remains current in the shared root");
});

test("F/W03 purpose: forgetting opening for a target preserves that target's learning feedback", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now, timeZone: "Asia/Shanghai" });
  const controls = new ControlBook(env.store, { now: env.now });
  observe(env, book, {
    id: "m-style", text: "摄影器材周报以后请先说结论。",
    feedback: [{ target: "watch_7", axis: "style", value: "correction", quote: "摄影器材周报以后请先说结论。" }],
  });
  assert.equal(book.feedbackSummary().length, 1);
  forget(env, controls, "watch_7", "opening");
  assert.equal(book.feedbackSummary().length, 1, "opening-only forget does not erase W06 learning");
  forget(env, controls, "watch_7", "learning");
  assert.equal(book.feedbackSummary().length, 0, "learning forget removes the expression feedback immediately");
});

test("F/W09: experiences and attribution from forgotten feedback refuse immediately; only independent support rebuilds", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now, timeZone: "Asia/Shanghai" });
  const reflection = new ReflectionBook(env.store, { now: env.now });
  const controls = new ControlBook(env.store, { now: env.now });
  const observed = observe(env, book, {
    id: "m-style", text: "摄影器材周报以后请先说结论。",
    feedback: [{ target: "watch_7", axis: "style", value: "correction", quote: "摄影器材周报以后请先说结论。" }],
  });
  assert.equal(observed.result.feedback[0]!.outcome, "applied");
  const feedbackEvidence = observed.result.feedback[0]!.evidenceId!;
  const independent = env.store.transaction((tx) => {
    const result = tx.recordContribution({
      rootType: "research_source", rootId: "root-independent", rootVersion: "v1", purpose: "research",
      subjectId: "Q", factId: "fact-independent", occurredAt: env.clock.at, expiresAt: env.clock.at + NEVER,
    });
    assert.equal(result.outcome, "applied");
    return result.evidence!;
  });
  const base = {
    goal: "verify the total", baselineAction: "read_once", chosenAction: "read_three",
    actualAction: "read_three", result: { outcome: "improved", verified: true } as const,
    influence: ["tool_preference"] as const,
  };
  const joint = reflection.declareExperience({
    ...base, experienceId: "exp-joint", conditions: { domain: "f" },
    supportGroups: [[feedbackEvidence], [independent.id]], stage: "trial",
  });
  const dependent = reflection.declareExperience({
    ...base, experienceId: "exp-dependent", conditions: { domain: "f" },
    supportGroups: [[feedbackEvidence]], stage: "trial",
  });
  const unrelated = reflection.declareExperience({
    ...base, experienceId: "exp-independent", conditions: { domain: "f" },
    supportGroups: [[independent.id]], stage: "trial",
  });
  assert.equal(joint.outcome, "applied");
  assert.equal(dependent.outcome, "applied");
  assert.equal(unrelated.outcome, "applied");
  const trajectory = reflection.recordTrajectory({
    taskId: "task-f", experienceId: "exp-joint", gapId: "g1",
    steps: [{ actionId: "a1", tool: "source_order", gapId: "g1", status: "complete", changed: true, evidenceRoot: feedbackEvidence }],
  });
  assert.equal(trajectory.outcome, "applied");
  assert.equal(reflection.attribution("task-f").attribution.length, 1);
  assert.ok(reflection.experience("exp-joint"));
  assert.ok(reflection.experience("exp-dependent"));
  assert.ok(reflection.experience("exp-independent"));

  forget(env, controls, "watch_7", "learning");

  assert.equal(reflection.experience("exp-joint"), undefined, "joint experience is refused before W09 reconcile");
  assert.equal(reflection.experience("exp-dependent"), undefined, "dependent experience is refused immediately");
  assert.ok(reflection.experience("exp-independent"), "independent experience is usable");
  assert.equal(reflection.attribution("task-f").attribution.length, 0, "attribution rooted in forgotten evidence is not readable");
  const reconciled = reflection.reconcile();
  assert.equal(reconciled.rebuilt, 1, "the independent group rebuilds the joint experience");
  assert.equal(reconciled.retired, 1, "the dependent experience is retired");
  assert.equal(reconciled.unchanged, 1, "the independent experience is untouched");
  const rebuilt = reflection.experience("exp-joint")!;
  assert.deepEqual(rebuilt.supportGroups, [[{ id: independent.id, revision: independent.revision }]]);
  assert.equal(reflection.experience("exp-dependent"), undefined);
  assert.equal(reflection.attribution("task-f").attribution.length, 0, "the forgotten evidence root never becomes readable again");
});

test("F/W09 reflection-only: target experiences become unreadable while learning feedback remains", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now, timeZone: "Asia/Shanghai" });
  const reflection = new ReflectionBook(env.store, { now: env.now });
  const controls = new ControlBook(env.store, { now: env.now });
  const observed = observe(env, book, {
    id: "m-reflection-style", text: "摄影器材周报以后请先说结论。",
    feedback: [{ target: "watch_7", axis: "style", value: "correction", quote: "摄影器材周报以后请先说结论。" }],
  });
  assert.equal(observed.result.feedback[0]!.outcome, "applied");
  const feedbackEvidence = observed.result.feedback[0]!.evidenceId!;
  const independent = env.store.transaction((tx) => {
    const result = tx.recordContribution({
      rootType: "research_source", rootId: "root-reflection-independent", rootVersion: "v1", purpose: "research",
      subjectId: "Q", factId: "fact-reflection-independent", occurredAt: env.clock.at, expiresAt: env.clock.at + NEVER,
    });
    assert.equal(result.outcome, "applied");
    return result.evidence!;
  });
  const base = {
    goal: "reflect on scope", baselineAction: "read_once", chosenAction: "read_three",
    actualAction: "read_three", result: { outcome: "improved", verified: true } as const,
    influence: ["tool_preference"] as const,
  };
  const joint = reflection.declareExperience({
    ...base, experienceId: "exp-reflection-joint", conditions: { domain: "f" },
    supportGroups: [[feedbackEvidence], [independent.id]], stage: "trial",
  });
  const dependent = reflection.declareExperience({
    ...base, experienceId: "exp-reflection-dependent", conditions: { domain: "f" },
    supportGroups: [[feedbackEvidence]], stage: "trial",
  });
  const unrelated = reflection.declareExperience({
    ...base, experienceId: "exp-reflection-independent", conditions: { domain: "f" },
    supportGroups: [[independent.id]], stage: "trial",
  });
  assert.equal(joint.outcome, "applied");
  assert.equal(dependent.outcome, "applied");
  assert.equal(unrelated.outcome, "applied");

  forget(env, controls, "watch_7", "reflection");

  assert.equal(book.feedbackSummary({ target: "watch_7" }).length, 1, "reflection-only forget retains W06 learning");
  assert.equal(reflection.experience("exp-reflection-joint"), undefined, "joint experience is retired immediately");
  assert.equal(reflection.experience("exp-reflection-dependent"), undefined, "dependent experience is retired immediately");
  assert.ok(reflection.experience("exp-reflection-independent"), "independent experience survives reflection-only forget");
});

test("F/W03 scoped forgets: out-of-scope control evidence keeps tombstone attribution for a later forget", (t) => {
  const env = newStore(t);
  const store = env.store;
  const observeControl = (
    id: string, text: string, kind: "stop" | "forget",
    purpose: "opening" | "research" | "learning" | "reflection" | "all", quote: string,
  ): string => {
    const registered = store.registerInbound({
      sourceNamespace: "pet", sourceMessageId: id, contentFingerprint: sha(text), receivedAt: env.clock.at,
    });
    assert.ok(registered.event);
    let event = registered.event;
    if (event.status === "registered") {
      const ready = store.setInboundStatus(event.id, event.revision, "ready");
      assert.ok(ready.event);
      event = ready.event;
    }
    let result: string | undefined;
    const committed = store.commitObservation({
      incidentId: "incident." + id, inboundIds: [event.id],
      apply: (tx) => {
        const evidence = tx.recordContribution({
          rootType: "inbound", rootId: event.id, rootVersion: String(event.revision),
          purpose: "observation.control", subjectId: "owner", factId: "w02:" + id,
          signal: kind, quoteSpan: quote, occurredAt: env.clock.at,
        });
        assert.equal(evidence.outcome, "applied");
        assert.ok(evidence.evidence);
        const applied = applyObservationControls(tx, {
          incidentId: "incident." + id, eventId: event.id, inputSeq: event.inputSeq,
          receivedAt: env.clock.at, text, catalog: CATALOG,
          controls: [{ kind, target: "watch_7", purpose, quote }],
        });
        result = applied[0]?.result;
      },
    });
    assert.equal(committed.outcome, "applied");
    assert.equal(result, "applied");
    return event.id;
  };
  const stopText = "先别推 watch_7";
  const stopRoot = observeControl("m-stop-scoped", stopText, "stop", "opening", stopText);
  const stopEvidence = () => store.evidence().find((row) => row.rootId === stopRoot && row.signal === "stop");
  assert.equal(stopEvidence()?.state, "current");

  const forgetResearch = "忘记 watch_7 的研究记录";
  observeControl("m-forget-research-scoped", forgetResearch, "forget", "research", forgetResearch);
  assert.equal(stopEvidence()?.state, "current", "research forget does not revoke opening-control evidence");
  const link = store.db.prepare("SELECT purpose FROM control_evidence_link WHERE target_id = 'watch_7' AND root_id = ?")
    .get(stopRoot) as { purpose: string } | undefined;
  assert.equal(link?.purpose, "control", "the generic control link remains as tombstone attribution");
  const log = store.db.prepare("SELECT target_id, purpose FROM control_log WHERE event_id = ? AND action = 'stop'")
    .get(stopRoot) as { target_id: string | null; purpose: string } | undefined;
  assert.equal(log?.target_id, "watch_7", "out-of-scope control log attribution is retained");
  assert.equal(log?.purpose, "opening");

  const forgetOpening = "忘记 watch_7 的开场记录";
  observeControl("m-forget-opening-scoped", forgetOpening, "forget", "opening", forgetOpening);
  assert.notEqual(stopEvidence()?.state, "current", "the later opening forget rediscovers and revokes opening-control evidence");
});

test("F/W03 scoped delegation: opening forget retains research request attribution until a later all forget", (t) => {
  const env = newStore(t);
  const store = env.store;
  const controls = new ControlBook(store, { now: env.now });
  const delegateText = "帮我查摄影器材周报的公开更新";
  const delegated = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "m-delegate-scoped",
    contentFingerprint: sha(delegateText), receivedAt: env.clock.at, text: delegateText,
    incidentId: "incident.delegate-scoped", catalog: CATALOG,
    delegations: [{ target: "watch_7", purpose: "research", quote: delegateText, term: "short" }],
  });
  assert.equal(delegated.outcome, "applied");
  const log = store.db.prepare("SELECT event_id FROM control_log WHERE action = 'delegate' ORDER BY id DESC LIMIT 1")
    .get() as { event_id: string | null } | undefined;
  assert.ok(log?.event_id);
  const requestRoot = log.event_id;
  const recorded = store.transaction((tx) => tx.recordContribution({
    rootType: "inbound", rootId: requestRoot, rootVersion: "1", purpose: "observation.request",
    subjectId: "owner", factId: "w02:scoped-delegate", signal: "delegate", quoteSpan: delegateText,
    occurredAt: env.clock.at,
  }));
  assert.equal(recorded.outcome, "applied");
  assert.ok(recorded.evidence);
  const requestEvidence = () => store.evidence().find((row) => row.id === recorded.evidence!.id);
  assert.equal(requestEvidence()?.state, "current");

  const forgetOpening = "忘记 watch_7 的开场资料";
  const opening = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "m-forget-opening-scoped",
    contentFingerprint: sha(forgetOpening), receivedAt: env.clock.at, text: forgetOpening,
    incidentId: "incident.forget-opening-scoped", catalog: CATALOG,
    controls: [{ kind: "forget", target: "watch_7", purpose: "opening", quote: forgetOpening }],
  });
  assert.equal(opening.results?.[0]?.result, "applied");
  assert.equal(requestEvidence()?.state, "current", "opening-only forget preserves research request evidence");
  assert.equal(Number((store.db.prepare(
    "SELECT count(*) AS n FROM control_decision WHERE target_id = 'watch_7' AND purpose = 'research'"
  ).get() as { n: number }).n), 1, "out-of-scope delegation decision remains as attribution tombstone");

  const forgetAll = "忘记 watch_7 的全部资料";
  const all = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "m-forget-all-scoped",
    contentFingerprint: sha(forgetAll), receivedAt: env.clock.at, text: forgetAll,
    incidentId: "incident.forget-all-scoped", catalog: CATALOG,
    controls: [{ kind: "forget", target: "watch_7", purpose: "all", quote: forgetAll }],
  });
  assert.equal(all.results?.[0]?.result, "applied");
  assert.notEqual(requestEvidence()?.state, "current",
    "a later all-purpose forget rediscovers and revokes the retained delegation request quote");
});

test("F/W03 stop-only: stopping opening keeps the target's W06 learning (contrast with forget)", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now, timeZone: "Asia/Shanghai" });
  const controls = new ControlBook(env.store, { now: env.now });
  observe(env, book, {
    id: "m-style", text: "摄影器材周报以后请先说结论。",
    feedback: [{ target: "watch_7", axis: "style", value: "correction", quote: "摄影器材周报以后请先说结论。" }],
  });
  const text = "以后别主动推摄影器材周报了";
  const observed = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "m-stop", contentFingerprint: sha(text), receivedAt: env.clock.at,
    text, incidentId: "m-stop",
    controls: [{ kind: "stop", target: "watch_7", purpose: "opening", quote: text }], catalog: CATALOG,
  });
  assert.equal(observed.results?.[0]?.result, "applied");
  assert.equal(book.feedbackSummary({ target: "watch_7" }).length, 1);
  assert.equal(controls.evaluate({ target: "watch_7", purpose: "opening", now: env.clock.at }).allowed, false);
});
