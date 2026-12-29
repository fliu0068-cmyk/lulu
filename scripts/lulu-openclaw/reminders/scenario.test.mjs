import assert from "node:assert/strict";
import test from "node:test";
import { cancelledMarker, dueMarker, reminder, reply, verify } from "./scenario.mjs";

function sample() {
  return {
    due: "job1", cancelled: "job2", at: 1000,
    runs: [{ jobId: "job1", action: "finished", status: "ok", completionStatus: "succeeded",
      sessionKey: "agent:main:main", sessionId: "generation", runAtMs: 1001, deliveryStatus: "not-requested" }],
    calls: [],
    history: { sessionKey: "agent:main:main", sessionId: "generation",
      messages: [{ role: "assistant", model: "automation-result", content: [{ type: "text", text: reply }] }] },
  };
}

test("one-shot reminders are local main-session events without a route or recipient", () => {
  for (const marker of [dueMarker, cancelledMarker]) {
    assert.deepEqual(reminder(marker, 1000), {
      name: marker,
      sessionTarget: "main", wakeMode: "now", schedule: { kind: "at", at: "1970-01-01T00:00:01.000Z" },
      payload: { kind: "systemEvent", text: marker },
    });
  }
  assert.throws(() => reminder("custom input", 1000));
});

test("the audit needs a successful run, zero unattended model calls, and a visible reply", () => {
  assert.equal(verify(sample()).delayMs, 1);
  const state = sample();
  state.history.messages[0].content = reply;
  state.history.messages.unshift({ role: "user", content: "取消" + cancelledMarker + "的提醒" });
  assert.equal(verify(state).delivery, "not-requested");
});

for (const [name, mutate] of Object.entries({
  "missing run": s => { s.runs = []; },
  "failed run": s => { s.runs[0].status = "error"; },
  "unknown completion": s => { s.runs[0].completionStatus = "unknown"; },
  "unrelated session": s => { s.runs[0].sessionKey = "agent:main:other"; },
  "old session generation": s => { s.history.sessionId = "previous"; },
  "ordinary chat replay": s => { s.history.messages[0].model = "fixture"; },
  "external delivery": s => { s.runs[0].deliveryStatus = "delivered"; },
  "early run": s => { s.runs[0].runAtMs = 900; },
  "cancelled job triggered": s => { s.runs.push({ ...s.runs[0], jobId: s.cancelled }); },
  "duplicate run": s => { s.runs.push(s.runs[0]); },
  "scheduled inference": s => { s.calls.push(1); },
  "unknown job": s => { s.runs[0].jobId = "unknown"; },
  "wrong literal": s => { s.history.messages[0].content = "other"; },
  "cancelled reminder": s => { s.history.messages.push({ role: "assistant", model: "automation-result",
    content: "提醒：" + cancelledMarker }); },
  "missing reply": s => { s.history.messages = []; },
  "duplicate reply": s => { s.history.messages.push(s.history.messages[0]); },
})) {
  test("reject " + name, () => {
    const state = sample();
    mutate(state);
    assert.throws(() => verify(state), assert.AssertionError);
  });
}
