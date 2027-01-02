import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import { ControlBook, type ControlProposalInput, type ControlPurpose } from "../index.ts";
import { newStore } from "./store-support.ts";

const DAY = 86_400_000;

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setup(t: TestContext) {
  const env = newStore(t);
  const book = new ControlBook(env.store, { now: env.now });
  const seed = (target: string, purpose: ControlPurpose) => {
    const result = book.grant({
      target, purpose,
      evidence: { eventId: "seed:" + target + ":" + purpose, quote: "授权 " + target + " " + purpose },
      expiresAt: env.clock.at + 45 * DAY,
    });
    assert.equal(result.result, "applied", JSON.stringify(result));
  };
  const observe = (id: string, text: string, controls: ControlProposalInput[], extra: {
    catalog?: { targets: { id: string }[]; globalTargets: string[]; newSlots: string[] };
    unresolved?: { targets: string[]; purpose: ControlPurpose; quote: string; reason: string }[];
    question?: { action: "close" | "skip" | "clarify"; yesMeaning?: "apply" | "keep" | "clarify";
      noMeaning?: "apply" | "keep" | "clarify"; contentKey?: string; expiresAt?: number };
  }) => book.observe({
    sourceNamespace: "pet", sourceMessageId: id, contentFingerprint: sha(text), receivedAt: env.clock.at,
    text, incidentId: "incident." + id, controls, ...extra,
  });
  return { ...env, book, seed, observe };
}

test("PRB-04 B5: answering an observed skip releases only that question's holds and binds the shown content key", (t) => {
  const env = setup(t);
  env.seed("A", "opening");
  const observed = env.observe("m-skip", "这期不用", [], {
    unresolved: [{ targets: ["A"], purpose: "opening", quote: "这期不用", reason: "direction" }],
    question: { action: "skip", yesMeaning: "keep", noMeaning: "apply", contentKey: "A:issue-1" },
  });
  assert.equal(observed.outcome, "applied");
  const question = env.book.questions()[0]!;
  assert.equal(question.contentKey, "A:issue-1");
  assert.equal(question.state, "pending");
  // W02's protective placeholder shares the incident but not the skip content key.
  env.store.putHold({
    incidentId: question.incidentId, targetId: "A", purpose: "opening", reason: question.reason,
  });
  env.store.putHold({
    incidentId: "other.event", targetId: "A", purpose: "opening", reason: "unresolved:direction",
  });
  env.store.putHold({
    incidentId: "global.event", targetId: "*", purpose: "all", reason: "context_lost",
  });
  assert.equal(env.book.requestClarification({
    incidentId: question.incidentId, targetId: "A", purpose: "opening", materialImpact: true,
  }).result, "applied");

  const answer = env.book.answerQuestion({
    questionId: question.id, choice: "no", ownerEventId: "m-skip-answer",
    quote: "跳过", ownerText: "这期跳过", contentKey: "A:issue-2", now: env.clock.at,
  });
  assert.equal(answer.result, "applied", JSON.stringify(answer));
  assert.deepEqual(env.book.skips().map((row) => [row.targetId, row.purpose, row.contentKey]),
    [["A", "opening", "A:issue-1"]], "the reply cannot substitute a different content key");
  assert.equal(env.book.questions()[0]!.state, "answered");
  const holds = env.book.status().activeHolds;
  assert.equal(holds.some((row) => row.incidentId === question.incidentId), false,
    "the answered observation's placeholder and skip holds are both released");
  assert.equal(holds.some((row) => row.incidentId === "other.event"), true,
    "another event's unresolved hold on the same target/purpose is preserved");
  assert.equal(holds.some((row) => row.incidentId === "global.event"), true,
    "an unrelated global hold is preserved");
});

test("PRB-04 B5: one observation's skip context is not copied to another unresolved target", (t) => {
  const env = setup(t);
  env.seed("A", "opening");
  env.seed("B", "opening");
  const catalog = { targets: [{ id: "A" }, { id: "B" }], globalTargets: [], newSlots: [] };
  const observed = env.observe("m-two", "这两个都别推", [], {
    catalog,
    unresolved: [{ targets: ["A", "B"], purpose: "opening", quote: "这两个都别推", reason: "direction" }],
    question: { action: "skip", yesMeaning: "keep", noMeaning: "apply", contentKey: "A:issue-1" },
  });
  assert.equal(observed.outcome, "applied");
  const questions = env.book.questions();
  const byTarget = new Map(questions.map((row) => [row.targetId, row]));
  assert.equal(byTarget.get("A")?.contentKey, "A:issue-1");
  assert.equal(byTarget.get("B")?.contentKey, null,
    "the second target keeps its own unresolved question without the first target's content context");
  assert.equal(env.book.status().activeHolds.some((row) => row.targetId === "A:issue-1"), true);
  assert.equal(env.book.status().activeHolds.some((row) => row.targetId === "B"), true);

  const a = byTarget.get("A")!;
  assert.equal(env.book.requestClarification({
    incidentId: a.incidentId, targetId: "A", purpose: "opening", materialImpact: true,
  }).result, "applied");
  const skipA = env.book.answerQuestion({
    questionId: a.id, choice: "no", ownerEventId: "m-two-answer",
    quote: "跳过", ownerText: "只跳过第一期", now: env.clock.at,
  });
  assert.equal(skipA.result, "applied", JSON.stringify(skipA));
  assert.equal(env.book.evaluate({
    target: "A", purpose: "opening", contentKey: "A:issue-1", now: env.clock.at,
  }).reason, "skipped_once");
  assert.equal(env.book.evaluate({ target: "A", purpose: "opening", now: env.clock.at }).allowed, true);
  assert.equal(env.book.evaluate({ target: "B", purpose: "opening", now: env.clock.at }).reason,
    "hold:unresolved:direction");

  const b = env.book.questions().find((row) => row.targetId === "B")!;
  assert.equal(b.state, "pending");
  assert.equal(env.book.requestClarification({
    incidentId: b.incidentId, targetId: "B", purpose: "opening", materialImpact: true,
  }).result, "applied");
  assert.equal(env.book.questions().find((row) => row.targetId === "B")!.state, "asked",
    "B's own question can still be claimed without inheriting A's skip context");
  assert.equal(env.book.evaluate({ target: "B", purpose: "opening", now: env.clock.at }).reason,
    "hold:unresolved:direction");
});
