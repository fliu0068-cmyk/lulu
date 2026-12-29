import assert from "node:assert/strict";
import { mainSession } from "../profile.mjs";

export const dueMarker = "喝水";
export const cancelledMarker = "散步";
export const reply = "提醒：" + dueMarker;

export function reminder(marker, at) {
  assert.ok(marker === dueMarker || marker === cancelledMarker);
  return {
    name: marker, sessionTarget: "main", wakeMode: "now", schedule: { kind: "at", at: new Date(at).toISOString() },
    payload: { kind: "systemEvent", text: marker },
  };
}

function plain(message) {
  if (typeof message.content === "string") return message.content;
  return message.content.filter(part => part.type === "text").map(part => part.text).join("");
}

export function verify({ runs, due, at, cancelled, history, calls }) {
  assert.notEqual(due, cancelled);
  assert.equal(runs.filter(row => row.jobId === cancelled).length, 0, "Cancelled job executed");
  assert.equal(runs.length, 1, "Expected exactly one finished job");
  const [run] = runs;
  assert.equal(run.jobId, due);
  assert.equal(run.sessionKey, mainSession);
  assert.equal(history.sessionKey, mainSession);
  assert.ok(run.sessionId && history.sessionId === run.sessionId, "Mismatched session generation");
  assert.equal(run.action, "finished");
  assert.equal(run.status, "ok");
  assert.equal(run.completionStatus, "succeeded");
  assert.ok(run.runAtMs >= at, "Job ran before its scheduled time");
  assert.equal(run.deliveryStatus, "not-requested");
  assert.equal(calls.length, 0, "An unattended reminder must never enter the model");
  const notices = history.messages.filter(m => m.role === "assistant" && m.model === "automation-result");
  assert.deepEqual(notices.map(plain), [reply], "Expected exactly the authorized literal reminder");
  return {
    session: mainSession, scheduled: 2, restarted: true, completed: 1, cancelledRuns: 0,
    dueModelCalls: calls.length, assistantNotices: notices.length, delivery: run.deliveryStatus,
    delayMs: run.runAtMs - at,
  };
}
