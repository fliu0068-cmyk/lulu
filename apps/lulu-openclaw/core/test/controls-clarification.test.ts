import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { ControlBook, LayerStore } from "../index.ts";
import { newStore } from "./store-support.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

test("P02.e: one clarification per stable ambiguity across closing, re-mention, duplicates, reword, version and restart", (t) => {
  const env = newStore(t);
  const { store, clock, now } = env;
  const book = new ControlBook(store, { now });
  const grant = book.grant({
    target: "A", purpose: "opening",
    evidence: { eventId: "seed:A", quote: "授权 A" }, expiresAt: clock.at + 45 * DAY,
  });
  assert.equal(grant.result, "applied");

  // m11 is verified ("别了") but the direction on A is ambiguous.
  let observed = book.observe({
    sourceNamespace: "pet", sourceMessageId: "m11", contentFingerprint: sha("别了"),
    receivedAt: clock.at, text: "别了", incidentId: "incident.m11",
    unresolved: [{ targets: ["A"], purpose: "opening", quote: "别了", reason: "direction" }],
    question: { action: "clarify", expiresAt: clock.at + HOUR },
  });
  assert.equal(observed.outcome, "applied");
  assert.equal(observed.results[0]!.result, "held");
  assert.equal(book.questions().length, 1);
  assert.equal(book.questions()[0]!.state, "pending");
  assert.equal(book.status().activeHolds[0]!.clarificationClaimed, false);

  // While the owner is closing the conversation, do not ask.
  let asked = book.requestClarification({
    incidentId: "incident.m11", targetId: "A", purpose: "opening", closing: true,
    materialImpact: true, naturalReminder: true,
  });
  assert.equal(asked.result, "denied");
  assert.equal(asked.reason, "owner_closing");
  assert.equal(book.questions()[0]!.state, "pending", "no prompt is claimed when the owner is closing");
  assert.equal(book.status().activeHolds[0]!.clarificationClaimed, false);
  assert.equal(book.log().filter((row) => row.action === "clarify" && row.result === "applied").length, 0);

  // A natural re-mention with material impact allows the single clarification.
  asked = book.requestClarification({
    incidentId: "incident.m11", targetId: "A", purpose: "opening",
    materialImpact: true, naturalReminder: true,
  });
  assert.equal(asked.result, "applied");
  assert.equal(book.questions()[0]!.state, "asked");
  assert.equal(book.status().activeHolds[0]!.clarificationClaimed, true);
  assert.equal(book.evaluate({ target: "A", purpose: "opening", now: clock.at }).reason, "hold:unresolved:direction",
    "asking does not restore any permission");

  // Duplicate request, rewording and a question-version change do not reset it.
  asked = book.requestClarification({
    incidentId: "incident.m11", targetId: "A", purpose: "opening", materialImpact: true,
  });
  assert.equal(asked.result, "denied");
  assert.equal(asked.reason, "clarification_already_claimed");
  const reworded = book.observe({
    sourceNamespace: "pet", sourceMessageId: "m12", contentFingerprint: sha("还是别了"),
    receivedAt: clock.at, text: "还是别了", incidentId: "incident.m12",
    unresolved: [{ targets: ["A"], purpose: "opening", quote: "还是别了", reason: "direction" }],
    question: { action: "clarify", expiresAt: clock.at + HOUR },
  });
  assert.equal(reworded.results[0]!.result, "held");
  assert.equal(book.questions().length, 1, "a reworded ambiguity reuses the open question");
  assert.equal(book.status().activeHolds.filter((hold) => hold.targetId === "A").length, 1,
    "the active scoped hold is reused rather than duplicated");
  asked = book.requestClarification({
    incidentId: "incident.m11", targetId: "A", purpose: "opening",
    questionVersion: 2, materialImpact: true, naturalReminder: true,
  });
  assert.equal(asked.result, "denied");
  assert.equal(asked.reason, "clarification_already_claimed");
  assert.equal(book.questions()[0]!.questionVersion, 1);
  assert.equal(book.log().filter((row) => row.action === "clarify" && row.result === "applied").length, 1);

  // Restart: the claim persists and cannot be re-earned.
  store.close();
  const reopened = LayerStore.open({
    file: env.file, scopeRef: store.scopeRef, bindingEpoch: store.bindingEpoch, now,
  });
  t.after(() => { try { reopened.close(); } catch { /* closed */ } });
  const restarted = new ControlBook(reopened, { now });
  assert.equal(restarted.questions().length, 1);
  assert.equal(restarted.questions()[0]!.state, "asked");
  assert.equal(restarted.status().activeHolds.filter((hold) => hold.clarificationClaimed).length, 1);
  asked = restarted.requestClarification({
    incidentId: "incident.m11", targetId: "A", purpose: "opening", materialImpact: true, naturalReminder: true,
  });
  assert.equal(asked.result, "denied");
  assert.equal(asked.reason, "clarification_already_claimed");

  // Question expiry closes only the reply entry; the hold and grant state stay.
  clock.at += 2 * HOUR;
  const answer = restarted.answerQuestion({
    questionId: restarted.questions()[0]!.id, choice: "yes", ownerEventId: "m-answer",
    quote: "好", ownerText: "好", now: clock.at,
  });
  assert.equal(answer.result, "denied");
  assert.equal(answer.reason, "question_expired");
  assert.equal(restarted.questions()[0]!.state, "expired");
  assert.equal(restarted.evaluate({ target: "A", purpose: "opening", now: clock.at }).reason, "hold:unresolved:direction");
  assert.equal(restarted.grants().some((row) => row.targetId === "A" && row.state === "active"), true);
  asked = restarted.requestClarification({
    incidentId: "incident.m11", targetId: "A", purpose: "opening", materialImpact: true, naturalReminder: true,
  });
  assert.equal(asked.result, "denied");
  assert.equal(asked.reason, "question_closed");
  assert.equal(restarted.questions().length, 1, "expiry never creates a second question");
});

test("a question claimed on one ambiguity does not grant or restore anything by itself", (t) => {
  const env = newStore(t);
  const { store, clock, now } = env;
  const book = new ControlBook(store, { now });
  // No grant at all. Asking a clarification cannot create one.
  const observed = book.observe({
    sourceNamespace: "pet", sourceMessageId: "m1", contentFingerprint: sha("别了"),
    receivedAt: clock.at, text: "别了", incidentId: "incident.m1",
    unresolved: [{ targets: ["B"], purpose: "research", quote: "别了", reason: "object" }],
  });
  assert.equal(observed.results[0]!.result, "held");
  const asked = book.requestClarification({
    incidentId: "incident.m1", targetId: "B", purpose: "research", materialImpact: true,
  });
  assert.equal(asked.result, "applied");
  assert.equal(book.evaluate({ target: "B", purpose: "research", now: clock.at }).reason, "hold:unresolved:object");
  assert.equal(book.grants().length, 0);
});
