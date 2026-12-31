// W13 E owner-turn completion (E1, synthetic only): the narrow anchorless
// fallback is accepted only for a successful, untainted owner turn with a
// matching W02 layer run and a still-current session generation. A valid
// natural answer then runs through the normal observation path. Invalid,
// partial, tainted, stale or forged turns/anchors remain blocked.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import { ControlBook, LayerStore } from "../core/index.ts";
import { main, sessionKey, type Config, type TurnContext } from "../src/config.ts";
import type { Model } from "../src/model.ts";
import { Service, type Port } from "../src/service.ts";

const FI = 1_700_000_000_000;
const OWNER = "owner-owner-turn";
const DEVICE = "device-owner-turn";

interface AnswerRef {
  questionId?: string;
  version?: number;
}

function rig(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "lulu-w13-e-turn-"));
  const root = join(directory, "layer10");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const nowRef = { now: FI };
  const sessionRef = { id: "session-answer", life: "rev-1" };
  const jobs = new Map<string, Parameters<PluginServiceSchedulerV1["schedule"]>[0]>();
  const logs: string[] = [];
  const modelCalls: string[] = [];
  const answer: AnswerRef = {};
  const model: Model = async (prompt) => {
    modelCalls.push(prompt.split("\n")[0]!);
    if (!prompt.startsWith("LULU_JOINT_OBSERVE_V2")) throw Error("unexpected model prompt");
    const request = JSON.parse(prompt.split("\n").at(-1)!) as { events: { event: string; text: string }[] };
    return {
      format: "observation.v2",
      items: request.events.map((event) => ({
        event: event.event, controls: [], interests: [], feedback: [], amends: [], unresolved: [],
        requests: answer.questionId && event.text.includes("好的") && answer.version !== undefined
          ? [{
            kind: "answer", question_ref: answer.questionId, expected_version: answer.version,
            quote: "好的", direction: "yes",
          }] : [],
      })),
    };
  };
  const port: Port = {
    directory, signal: new AbortController().signal, now: () => nowRef.now,
    log: (event) => { logs.push(event); },
    schedule: (job) => { jobs.set(job.id, job); },
    capture: async () => ({
      ...main, storePath: "fixture", sessionId: sessionRef.id, lifecycleRevision: sessionRef.life,
    }),
    session: async () => ({
      agentId: "main", sessionKey, storePath: "fixture", sessionId: sessionRef.id,
      lifecycleRevision: sessionRef.life, updatedAt: nowRef.now,
    }),
    post: async () => ({ status: "posted", delivered: false }),
    model,
  };
  const base: Config = {
    enabled: true, ownerId: OWNER, deviceId: DEVICE, sessionKey,
    policy: { timeZone: "Asia/Shanghai" },
    layer10: {
      observation: true, research: false, reflection: false,
      store: { root, provision: true },
      query: { publicScope: ["alpha"], timeWindows: [{ startHour: 0, endHour: 0 }] },
    },
  };
  const service = new Service(base, port, {
    layer10: { root, create: true, observationFormat: "v2" },
  });
  t.after(() => { service.close(); rmSync(directory, { recursive: true, force: true }); });
  let turns = 0;
  function ctx(runId = "run-" + (++turns), session = "session-answer") {
    return {
      ...main, requesterDeviceId: DEVICE, trigger: "user", runId, sessionId: session,
    } as TurnContext & { runId: string; turnTainted?: boolean };
  }
  function admit(runId: string, text = "好的", session = "session-answer") {
    const turn = ctx(runId, session);
    service.prepare({ currentUserMessage: text, currentUserMessageId: "msg-" + runId }, turn);
    assert.equal(service.allowed(runId, turn.sessionId!), true, "the owner turn is admitted");
    return turn;
  }
  const complete = { success: true, messages: [{ role: "assistant", stopReason: "stop" }] };
  async function runJob(id: string) {
    const job = jobs.get(id);
    assert.ok(job, "scheduled job " + id + " exists");
    await job.run();
  }
  async function runFallbackAndBatch(runId: string) {
    await runJob("lulu-complete-owner:" + runId);
    nowRef.now += 2_000;
    await runJob("lulu-layer10-batch");
  }
  return {
    directory, root, service, jobs, logs, modelCalls, nowRef, sessionRef, answer, ctx, admit, complete,
    runJob, runFallbackAndBatch,
  };
}

function seedQuestion(r: ReturnType<typeof rig>): { id: string; version: number } {
  const state = r.service.layer10State();
  assert.ok(state?.file && state.scopeRef && state.bindingEpoch, "layer-10 store is open");
  const store = LayerStore.open({
    file: state.file, scopeRef: state.scopeRef, bindingEpoch: state.bindingEpoch,
    create: false, now: () => r.nowRef.now, busyTimeoutMs: 100, timeZone: "Asia/Shanghai",
  });
  try {
    const controls = new ControlBook(store, { now: () => r.nowRef.now });
    const opened = controls.openQuestion({
      incidentId: "inc-owner-turn", eventId: "evt-owner-turn", targetId: "A", purpose: "opening",
      action: "clarify", yesMeaning: "keep", noMeaning: "keep", questionVersion: 1,
      expiresAt: r.nowRef.now + 3_600_000,
    });
    assert.equal(opened.result, "applied", JSON.stringify(opened));
    const question = controls.questions().find((entry) =>
      entry.incidentId === "inc-owner-turn" && entry.targetId === "A" && entry.purpose === "opening");
    assert.ok(question, "the control question exists");
    assert.equal(question.state, "asked");
    return { id: question.id, version: question.questionVersion };
  } finally {
    store.close();
  }
}

test("W13 E owner-turn: reminder anchor omission → narrow verified fallback → valid natural answer applied", async (t) => {
  const r = rig(t);
  const question = seedQuestion(r);
  r.answer.questionId = question.id;
  r.answer.version = question.version;
  const turn = r.admit("run-answer", "好的");
  // The host omits completedTurn after its reminder assistant entry; event,
  // run, owner provenance and session all still match this admitted turn.
  r.service.finish(r.complete, turn);
  assert.equal(r.jobs.has("lulu-complete-owner:run-answer"), true, "the fallback completion job is scheduled");
  await r.runFallbackAndBatch("run-answer");
  assert.ok(r.logs.includes("owner-turn-anchor-fallback"), "the fallback is recorded");
  assert.equal(r.logs.includes("owner-turn-incomplete"), false, "the valid turn is not reported incomplete");
  assert.equal(r.logs.includes("owner-turn-anchor-rejected"), false);
  assert.ok(r.modelCalls.some((call) => call.startsWith("LULU_JOINT_OBSERVE_V2")), "the normal layer-10 observation ran");
  const state = r.service.layer10State();
  const store = LayerStore.open({
    file: state!.file, scopeRef: state!.scopeRef, bindingEpoch: state!.bindingEpoch,
    create: false, now: () => r.nowRef.now, busyTimeoutMs: 100, timeZone: "Asia/Shanghai",
  });
  try {
    assert.equal(store.inboundEvents().every((event) => event.status === "applied"), true,
      "the follow-up inbound is applied");
    const controls = new ControlBook(store, { now: () => r.nowRef.now });
    const answered = controls.questions().find((entry) => entry.id === question.id);
    assert.equal(answered?.state, "answered", "the valid natural answer is applied as keep");
    assert.equal(answered?.choice, "yes");
    const log = controls.log().find((entry) =>
      entry.action === "answer" && entry.targetId === "A" && entry.purpose === "opening");
    assert.equal(log?.result, "applied");
    assert.equal(log?.reason, "keep");
  } finally {
    store.close();
  }
});

test("W13 E owner-turn: the normal anchored completion path is unchanged (no fallback needed)", async (t) => {
  const r = rig(t);
  const question = seedQuestion(r);
  r.answer.questionId = question.id;
  r.answer.version = question.version;
  const turn = r.admit("run-anchored", "好的");
  r.service.finish(r.complete, { ...turn, completedTurn: { sessionId: "session-answer", entryId: "entry-answer" } });
  assert.equal(r.jobs.has("lulu-complete-owner:run-anchored"), false, "no fallback job for an anchored turn");
  r.nowRef.now += 2_000;
  await r.runJob("lulu-layer10-batch");
  assert.equal(r.logs.includes("owner-turn-anchor-fallback"), false);
  assert.equal(r.logs.includes("owner-turn-incomplete"), false);
  assert.ok(r.modelCalls.some((call) => call.startsWith("LULU_JOINT_OBSERVE_V2")));
});

test("W13 E owner-turn: invalid/partial/tainted turns and mismatched anchors stay blocked with no observation", async (t) => {
  const r = rig(t);
  const cases: { name: string; event?: Record<string, unknown>; patch?: (turn: ReturnType<typeof r.ctx>) => void }[] = [
    { name: "success false", event: { success: false } },
    { name: "assistant length stop", event: { messages: [{ role: "assistant", stopReason: "length" }] } },
    { name: "last message is user", event: { messages: [{ role: "user" }] } },
    { name: "assistant errorMessage", event: { messages: [{ role: "assistant", stopReason: "stop", errorMessage: "provider" }] } },
    { name: "event runId mismatch", event: { runId: "other-run" } },
    { name: "owner provenance mismatch", patch: (turn) => { (turn as unknown as { requesterDeviceId: string }).requesterDeviceId = "other"; } },
    { name: "tainted turn", patch: (turn) => { turn.turnTainted = true; } },
    { name: "session id mismatch at finish", patch: (turn) => { (turn as unknown as { sessionId: string }).sessionId = "other-session"; } },
    { name: "forged anchor session", patch: (turn) => { (turn as unknown as { completedTurn: unknown }).completedTurn = { sessionId: "other-session", entryId: "forged" }; } },
    { name: "anchor without entry id", patch: (turn) => { (turn as unknown as { completedTurn: unknown }).completedTurn = { sessionId: "session-answer", entryId: "" }; } },
  ];
  let index = 0;
  for (const item of cases) {
    index += 1;
    const runId = "run-reject-" + index;
    const turn = r.admit(runId, "好的");
    if (item.patch) item.patch(turn);
    const event = {
      success: true,
      messages: [{ role: "assistant", stopReason: "stop" }],
      ...(item.event ?? {}),
    } as { success: boolean; messages: unknown[]; runId?: string };
    const beforeLogs = r.logs.length;
    const beforeCalls = r.modelCalls.length;
    r.service.finish(event, turn);
    assert.equal(r.jobs.has("lulu-complete-owner:" + runId), false, item.name + ": no fallback completion job");
    assert.equal(r.jobs.has("lulu-observe:" + runId), false, item.name + ": no preview observation job");
    assert.ok(r.logs.slice(beforeLogs).includes("owner-turn-incomplete"),
      item.name + ": reported incomplete; logs=" + JSON.stringify(r.logs.slice(beforeLogs)));
    assert.equal(r.logs.includes("owner-turn-anchor-fallback"), false, item.name + ": no fallback accepted");
    assert.equal(r.modelCalls.length, beforeCalls, item.name + ": no observation model call");
  }
});

test("W13 E owner-turn: a session generation change after finish rejects the pending fallback anchor", async (t) => {
  const r = rig(t);
  const turn = r.admit("run-session-change", "好的");
  r.service.finish(r.complete, turn);
  assert.equal(r.jobs.has("lulu-complete-owner:run-session-change"), true);
  // The host/session moved before the due fallback completion job ran.
  r.sessionRef.id = "session-other";
  r.sessionRef.life = "rev-2";
  await r.runJob("lulu-complete-owner:run-session-change");
  assert.equal(r.logs.includes("owner-turn-anchor-rejected"), true, "the stale generation is rejected");
  assert.equal(r.logs.includes("owner-turn-anchor-fallback"), false);
  assert.equal(r.logs.includes("layer10-owner-turn-incomplete"), true);
  assert.equal(r.jobs.has("lulu-layer10-batch"), false, "no observation batch is scheduled");
  assert.equal(r.modelCalls.length, 0, "no observation model call for the rejected turn");
  const state = r.service.layer10State();
  const store = LayerStore.open({
    file: state!.file, scopeRef: state!.scopeRef, bindingEpoch: state!.bindingEpoch,
    create: false, now: () => r.nowRef.now, busyTimeoutMs: 100, timeZone: "Asia/Shanghai",
  });
  try {
    assert.equal(store.inboundEvents().some((event) => event.status === "applied"), false,
      "the rejected turn is not applied");
  } finally {
    store.close();
  }
});
