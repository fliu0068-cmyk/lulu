import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  ControlBook, InterestBook, resetInterestSession,
  type ControlProposalInput, type FeedbackProposalInput, type InterestProposalInput,
} from "../index.ts";
import { newStore } from "./store-support.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const CATALOG = {
  targets: [{ id: "watch_7", label: "摄影器材周报" }, { id: "watch_8", label: "小说周报" }],
  globalTargets: [], newSlots: [],
};

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

type Store = ReturnType<typeof newStore>["store"];

function ingest(store: Store, book: InterestBook, controls: ControlBook | undefined, input: {
  id: string; text: string; receivedAt: number; interests?: readonly InterestProposalInput[];
  feedback?: readonly FeedbackProposalInput[]; controls?: readonly ControlProposalInput[];
}) {
  const registered = store.registerInbound({
    sourceNamespace: "pet", sourceMessageId: input.id, contentFingerprint: sha(input.text),
    receivedAt: input.receivedAt,
  });
  assert.ok(registered.event, JSON.stringify(registered));
  let event = registered.event;
  if (event.status === "registered") {
    const ready = store.setInboundStatus(event.id, event.revision, "ready");
    assert.ok(ready.event);
    event = ready.event;
  }
  let interest: ReturnType<InterestBook["ingest"]> | undefined;
  let controlResults: ReturnType<ControlBook["applyInTransaction"]> | undefined;
  const committed = store.commitObservation({
    incidentId: "incident." + input.id, inboundIds: [event.id],
    apply: (tx) => {
      if (input.controls?.length) {
        assert.ok(controls);
        controlResults = controls.applyInTransaction(tx, {
          incidentId: "incident." + input.id, eventId: event.id, inputSeq: event.inputSeq,
          receivedAt: event.receivedAt, text: input.text, catalog: CATALOG, controls: input.controls,
        });
      }
      interest = book.ingest(tx, {
        incidentId: "incident." + input.id, eventId: event.id, text: input.text,
        interests: input.interests ?? [], feedback: input.feedback ?? [],
      });
    },
  });
  assert.equal(committed.outcome, "applied", JSON.stringify(committed));
  return { eventId: event.id, interest: interest!, controls: controlResults ?? [] };
}

function forget(env: ReturnType<typeof newStore>, controls: ControlBook, target: string,
  purpose: "all" | "opening" | "learning" | "research" = "all"): void {
  const text = "忘记关于" + target + "的记录";
  const observed = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "forget-" + target + "-" + purpose,
    contentFingerprint: sha(text), receivedAt: env.clock.at, text, incidentId: "forget-" + target + "-" + purpose,
    controls: [{ kind: "forget", target, purpose, quote: text }], catalog: CATALOG,
  });
  assert.equal(observed.results?.[0]?.result, "applied", JSON.stringify(observed));
}

function ownerTopic(book: InterestBook, label: string): string {
  const topic = book.topics({ subject: "owner" }).find((item) => item.label === label);
  assert.ok(topic, "expected owner topic " + label);
  return topic.topicId;
}

test("W06 #186 reset revokes feedback/interest evidence through W01, invalidates dependents and preserves other uses", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });
  const observed = ingest(env.store, book, undefined, {
    id: "m-reset-feedback", text: "摄影器材周报以后请先说结论。", receivedAt: env.clock.at,
    feedback: [{ target: "watch_7", axis: "style", value: "correction", quote: "摄影器材周报以后请先说结论。" }],
  });
  const feedback = observed.interest.feedback[0]!;
  assert.equal(feedback.outcome, "applied");
  const feedbackEvidence = env.store.evidence().find((row) => row.id === feedback.evidenceId)!;
  const independent = env.store.recordContribution({
    rootType: "inbound", rootId: observed.eventId, rootVersion: "1", purpose: "learning",
    subjectId: "other", factId: "independent-reset", signal: "practice",
    quoteSpan: "摄影器材周报以后请先说结论。", occurredAt: env.clock.at, expiresAt: env.clock.at + 30 * DAY,
  });
  assert.equal(independent.outcome, "applied");
  const independentEvidence = independent.evidence!;
  const dependent = env.store.addDerived({
    type: "test.derived", id: "dep-reset-feedback",
    groups: [[{ kind: "evidence", id: feedbackEvidence.id, revision: feedbackEvidence.revision }]],
  });
  const independentDependent = env.store.addDerived({
    type: "test.derived", id: "dep-reset-independent",
    groups: [[{ kind: "evidence", id: independentEvidence.id, revision: independentEvidence.revision }]],
  });
  assert.equal(dependent.outcome, "applied");
  assert.equal(independentDependent.outcome, "applied");

  const reset = resetInterestSession(env.store, "s2");
  assert.equal(reset.outcome, "applied");
  assert.equal(env.store.evidence().find((row) => row.id === feedback.evidenceId)?.state, "invalid");
  assert.equal(env.store.currentDerived("dep-reset-feedback"), undefined,
    "a dependent derived object is immediately unusable after W01 evidence revocation");
  assert.equal(env.store.evidence().find((row) => row.id === independentEvidence.id)?.state, "current",
    "an independent evidence use on the same root survives reset");
  assert.equal(env.store.currentDerived("dep-reset-independent")?.state, "current");
  assert.ok(env.store.tasks().some((task) =>
    task.kind === "cleanup" && task.targetType === "evidence" && task.targetId === feedback.evidenceId),
  "W01 records target-evidence cleanup work");
  assert.equal(book.feedbackSummary().length, 0);
});

test("W06 #186 revokeDelegation uses W01 and invalidates dependents without revoking the shared root's inferred use", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });
  const observed = ingest(env.store, book, undefined, {
    id: "m-shared-delegation", text: "我最近在了解摄影，也想认真研究这个话题", receivedAt: env.clock.at,
    interests: [{ label: "摄影", signal: "mention", quote: "我最近在了解摄影" }],
  });
  const topicId = ownerTopic(book, "摄影");
  const endAt = env.clock.at + 10 * DAY;
  assert.equal(book.registerDelegation({ delegationId: "del-w06", endAt }).outcome, "applied");
  const delegated = book.recordDelegatedInterest({
    delegationId: "del-w06", eventId: observed.eventId, text: "我最近在了解摄影，也想认真研究这个话题",
    label: "摄影", signal: "mention", quote: "我最近在了解摄影",
  });
  assert.equal(delegated.outcome, "applied");
  const rows = book.contributions({ subject: "owner", topicId });
  const inferred = rows.find((row) => row.purpose === "interest.observed")!;
  const delegatedRow = rows.find((row) => row.purpose === "interest.delegated")!;
  const delegatedEvidence = env.store.evidence().find((row) => row.id === delegatedRow.evidenceId)!;
  const inferredEvidence = env.store.evidence().find((row) => row.id === inferred.evidenceId)!;
  const dependent = env.store.addDerived({
    type: "test.derived", id: "dep-delegated",
    groups: [[{ kind: "evidence", id: delegatedEvidence.id, revision: delegatedEvidence.revision }]],
  });
  const independentDependent = env.store.addDerived({
    type: "test.derived", id: "dep-inferred",
    groups: [[{ kind: "evidence", id: inferredEvidence.id, revision: inferredEvidence.revision }]],
  });
  assert.equal(dependent.outcome, "applied");
  assert.equal(independentDependent.outcome, "applied");
  const revoked = book.revokeDelegation("del-w06", env.clock.at + HOUR);
  assert.equal(revoked.outcome, "applied");
  assert.equal(revoked.revokedEvidence, 1);
  assert.equal(env.store.evidence().find((row) => row.id === delegatedEvidence.id)?.state, "invalid");
  assert.equal(env.store.currentDerived("dep-delegated"), undefined);
  assert.equal(env.store.evidence().find((row) => row.id === inferredEvidence.id)?.state, "current",
    "revoking the delegated use leaves the independent inferred use of the shared root current");
  assert.equal(env.store.currentDerived("dep-inferred")?.state, "current");
  assert.ok(env.store.tasks().some((task) =>
    task.kind === "cleanup" && task.targetType === "evidence" && task.targetId === delegatedEvidence.id));
});

test("W06 F/W03+W06: forgetting one target removes only its feedback; independent interest and other target stay readable", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });
  const controls = new ControlBook(env.store, { now: env.now });
  const like = ingest(env.store, book, undefined, {
    id: "m-like", text: "我一直喜欢摄影。", receivedAt: env.clock.at,
    interests: [{ label: "摄影", signal: "explicit", quote: "我一直喜欢摄影。" }],
  });
  assert.equal(like.interest.interests[0]!.outcome, "applied");
  const bothText = "摄影器材周报以后请先说结论。小说周报的写法我很喜欢。";
  const both = ingest(env.store, book, undefined, {
    id: "m-both", text: bothText, receivedAt: env.clock.at,
    feedback: [
      { target: "watch_7", axis: "style", value: "correction", quote: "摄影器材周报以后请先说结论。" },
      { target: "watch_8", axis: "style", value: "positive", quote: "小说周报的写法我很喜欢。" },
    ],
  });
  assert.equal(both.interest.feedback[0]!.outcome, "applied");
  assert.equal(both.interest.feedback[1]!.outcome, "applied");
  const photoEvidence = env.store.transaction((tx) => String((tx.db.prepare(
    "SELECT evidence_id FROM interest_contribution WHERE topic_id IN (SELECT topic_id FROM interest_topic WHERE label='摄影') LIMIT 1",
  ).get() as { evidence_id: string }).evidence_id));
  forget(env, controls, "watch_7");
  assert.deepEqual(book.feedbackSummary().map((row) => row.targetId), ["watch_8"]);
  assert.deepEqual(book.readPersonalization().feedback.map((row) => row.targetId), ["watch_8"]);
  assert.ok(book.readPersonalization().interests.some((item) => item.label === "摄影"));
  assert.equal(book.contributions({ subject: "owner" }).find((row) => row.evidenceId === photoEvidence)?.state, "current");
  assert.ok(env.store.evidence().filter((row) => row.rootId === both.eventId && row.purpose === "feedback.style")
    .some((row) => row.state === "invalid"));
  assert.ok(env.store.evidence().filter((row) => row.rootId === both.eventId && row.purpose === "feedback.style")
    .some((row) => row.state === "current"));
});

test("W06 F/W03+W06: forget on a shared root with another target's control keeps the other target's feedback/current independent fact", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });
  const controls = new ControlBook(env.store, { now: env.now });
  const text = "我一直喜欢摄影。摄影器材周报以后请先说结论。小说周报的写法我很喜欢。";
  const shared = ingest(env.store, book, controls, {
    id: "m-shared-feedback", text, receivedAt: env.clock.at,
    controls: [{ kind: "watch", target: "watch_7", purpose: "opening", quote: "摄影器材周报以后请先说结论。" }],
    interests: [{ label: "摄影", signal: "explicit", quote: "我一直喜欢摄影" }],
    feedback: [
      { target: "watch_7", axis: "style", value: "correction", quote: "摄影器材周报以后请先说结论。" },
      { target: "watch_8", axis: "style", value: "positive", quote: "小说周报的写法我很喜欢。" },
    ],
  });
  assert.equal(shared.interest.feedback.length, 2);
  assert.equal(shared.interest.feedback[0]!.outcome, "applied");
  assert.equal(shared.interest.feedback[1]!.outcome, "applied");
  forget(env, controls, "watch_7");
  assert.deepEqual(book.feedbackSummary().map((row) => row.targetId), ["watch_8"]);
  assert.ok(book.readPersonalization().interests.some((item) => item.label === "摄影"),
    "the independent interest contribution in the shared root remains current");
  assert.ok(env.store.evidence().filter((row) => row.rootId === shared.eventId && row.purpose === "feedback.style")
    .some((row) => row.state === "current"), "the other target's feedback evidence survives");
});

test("W06 F/W03 purpose: forgetting opening keeps the target's learning feedback", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });
  const controls = new ControlBook(env.store, { now: env.now });
  const observed = ingest(env.store, book, controls, {
    id: "m-purpose", text: "摄影器材周报以后请先说结论。", receivedAt: env.clock.at,
    controls: [{ kind: "watch", target: "watch_7", purpose: "opening", quote: "摄影器材周报以后请先说结论。" }],
    feedback: [{ target: "watch_7", axis: "style", value: "correction", quote: "摄影器材周报以后请先说结论。" }],
  });
  assert.equal(observed.interest.feedback[0]!.outcome, "applied");
  forget(env, controls, "watch_7", "opening");
  assert.equal(book.feedbackSummary({ target: "watch_7" }).length, 1,
    "opening-only forget does not erase expression feedback");
  assert.ok(env.store.evidence().filter((row) => row.rootId === observed.eventId && row.purpose === "feedback.style")
    .some((row) => row.state === "current"));
});

test("W06 F/W03 stop-only: stopping a push keeps learning feedback", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });
  const controls = new ControlBook(env.store, { now: env.now });
  ingest(env.store, book, undefined, {
    id: "m-style", text: "摄影器材周报以后请先说结论。", receivedAt: env.clock.at,
    feedback: [{ target: "watch_7", axis: "style", value: "correction", quote: "摄影器材周报以后请先说结论。" }],
  });
  const stopText = "以后别主动推摄影器材周报了";
  const stopped = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "m-stop-style", contentFingerprint: sha(stopText),
    receivedAt: env.clock.at, text: stopText, incidentId: "m-stop-style",
    controls: [{ kind: "stop", target: "watch_7", purpose: "opening", quote: stopText }], catalog: CATALOG,
  });
  assert.equal(stopped.results?.[0]?.result, "applied");
  assert.equal(book.feedbackSummary({ target: "watch_7" }).length, 1);
  assert.equal(controls.evaluate({ target: "watch_7", purpose: "opening", now: env.clock.at }).allowed, false);
});

test("W06 F/W03 old queued feedback after forget/restart cannot recreate the evidence; new feedback remains learnable", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });
  const controls = new ControlBook(env.store, { now: env.now });
  const firstText = "摄影器材周报以后请先说结论。";
  const first = ingest(env.store, book, undefined, {
    id: "m-old", text: firstText, receivedAt: env.clock.at,
    feedback: [{ target: "watch_7", axis: "style", value: "correction", quote: firstText }],
  });
  assert.equal(first.interest.feedback[0]!.outcome, "applied");
  const oldReceivedAt = env.clock.at;
  env.clock.at += HOUR;
  forget(env, controls, "watch_7");
  assert.equal(book.feedbackSummary().length, 0);

  const oldAfterForget = ingest(env.store, book, undefined, {
    id: "m-old-replay-1", text: firstText, receivedAt: oldReceivedAt,
    feedback: [{ target: "watch_7", axis: "style", value: "correction", quote: firstText }],
  });
  assert.equal(oldAfterForget.interest.feedback[0]!.outcome, "invalid");
  assert.equal(oldAfterForget.interest.feedback[0]!.reason, "target_forgotten");
  assert.equal(book.feedbackSummary().length, 0);
  assert.equal(book.readPersonalization().feedback.length, 0);

  env.store.close();
  const reopened = env.open({ create: false });
  t.after(() => { try { reopened.close(); } catch { /* closed */ } });
  const restarted = new InterestBook(reopened, { now: env.now });
  const oldAfterRestart = ingest(reopened, restarted, undefined, {
    id: "m-old-replay-2", text: firstText, receivedAt: oldReceivedAt,
    feedback: [{ target: "watch_7", axis: "style", value: "correction", quote: firstText }],
  });
  assert.equal(oldAfterRestart.interest.feedback[0]!.outcome, "invalid");
  assert.equal(oldAfterRestart.interest.feedback[0]!.reason, "target_forgotten");
  assert.equal(restarted.feedbackSummary().length, 0);
  assert.equal(restarted.readPersonalization().feedback.length, 0);

  const newAt = env.clock.at + 1_000;
  env.clock.at = newAt;
  const freshText = "新一次明确反馈：摄影器材周报请先列摘要。";
  const fresh = ingest(reopened, restarted, undefined, {
    id: "m-new-after-forget", text: freshText, receivedAt: newAt,
    feedback: [{ target: "watch_7", axis: "style", value: "correction", quote: freshText }],
  });
  assert.equal(fresh.interest.feedback[0]!.outcome, "applied");
  assert.deepEqual(restarted.feedbackSummary().map((row) => row.targetId), ["watch_7"]);
});

test("W06 F/W03 interest topic forget blocks old queued interest after restart and keeps a new statement learnable", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });
  const controls = new ControlBook(env.store, { now: env.now });
  const firstText = "我最近在了解摄影";
  ingest(env.store, book, undefined, {
    id: "m-topic-initial", text: firstText, receivedAt: env.clock.at,
    interests: [{ label: "摄影", signal: "mention", quote: firstText }],
  });
  const topicId = ownerTopic(book, "摄影");
  const oldReceivedAt = env.clock.at;
  env.clock.at += HOUR;
  const forgetText = "忘记摄影这个兴趣主题";
  const topicCatalog = {
    targets: [{ id: topicId, label: "摄影" }], globalTargets: [], newSlots: [],
  };
  const forgotten = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "m-forget-topic", contentFingerprint: sha(forgetText),
    receivedAt: env.clock.at, text: forgetText, incidentId: "m-forget-topic",
    controls: [{ kind: "forget", target: topicId, purpose: "learning", quote: forgetText }],
    catalog: topicCatalog,
  });
  assert.equal(forgotten.results?.[0]?.result, "applied");
  assert.ok(book.contributions({ subject: "owner", topicId }).every((row) => row.state === "invalid"));

  const oldReplay = ingest(env.store, book, undefined, {
    id: "m-topic-old-replay-1", text: firstText, receivedAt: oldReceivedAt,
    interests: [{ label: "摄影", signal: "mention", quote: firstText }],
  });
  assert.equal(oldReplay.interest.interests[0]!.outcome, "invalid");
  assert.equal(oldReplay.interest.interests[0]!.reason, "target_forgotten");

  env.store.close();
  const reopened = env.open({ create: false });
  t.after(() => { try { reopened.close(); } catch { /* closed */ } });
  const restarted = new InterestBook(reopened, { now: env.now });
  const oldAfterRestart = ingest(reopened, restarted, undefined, {
    id: "m-topic-old-replay-2", text: firstText, receivedAt: oldReceivedAt,
    interests: [{ label: "摄影", signal: "mention", quote: firstText }],
  });
  assert.equal(oldAfterRestart.interest.interests[0]!.outcome, "invalid");
  assert.equal(oldAfterRestart.interest.interests[0]!.reason, "target_forgotten");

  const newAt = env.clock.at + 1_000;
  env.clock.at = newAt;
  const fresh = ingest(reopened, restarted, undefined, {
    id: "m-topic-new-after-forget", text: firstText, receivedAt: newAt,
    interests: [{ label: "摄影", signal: "mention", quote: firstText }],
  });
  assert.equal(fresh.interest.interests[0]!.outcome, "applied");
});
