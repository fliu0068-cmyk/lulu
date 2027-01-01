// F step 1 E2 (synthetic only). The real plugin register entry, real Service,
// real W03/W06/W09/W12 books and the real observation.v2 control path run
// in-process over an isolated temporary SQLite store. Only the host model is
// scripted; there is no real model/API/network/WeChat/personal data.
// Opt-in: node --test apps/lulu-openclaw/integration/f-forget.test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import pluginEntry from "../index.ts";
import { Service } from "../src/service.ts";
import { T0, reader, seedControlStore } from "./fixture.mjs";

const OWNER = "fixture";
const DEVICE = "fixture-device";
const SESSION = "agent:main:main";
const LIKE = "我一直喜欢摄影。";
const JIA = "摄影器材周报以后请先说结论。";
const YI = "小说周报的写法我很喜欢。";
const BOTH = JIA + YI;
const FORGET = "忘记关于摄影器材周报的全部记录，包括我给过的表达反馈。";
const STOP = "以后别主动推摄影器材周报了。";

function itemForText(event) {
  const text = String(event.text);
  const base = { event: event.event, controls: [], interests: [], feedback: [], amends: [], unresolved: [], requests: [] };
  if (text === LIKE) return { ...base, interests: [{ label: "摄影", signal: "explicit", quote: LIKE }] };
  if (text === JIA) return { ...base, feedback: [{ target: "watch_7", axis: "style", value: "correction", quote: JIA }] };
  if (text === YI) return { ...base, feedback: [{ target: "watch_8", axis: "style", value: "positive", quote: YI }] };
  if (text === BOTH) return { ...base, feedback: [
    { target: "watch_7", axis: "style", value: "correction", quote: JIA },
    { target: "watch_8", axis: "style", value: "positive", quote: YI },
  ] };
  if (text === FORGET) return { ...base, controls: [{ kind: "forget", target: "watch_7", purpose: "all", quote: FORGET }] };
  if (text === STOP) return { ...base, controls: [{ kind: "stop", target: "watch_7", purpose: "opening", quote: STOP }] };
  return base;
}

async function startHost(dir, { seed = true, stateDirName = "state" } = {}) {
  const layer10Root = join(dir, "layer10");
  if (seed) {
    seedControlStore({ dir, now: T0, grants: [], watches: [
      { target: "watch_7", purpose: "opening", label: "摄影器材周报" },
      { target: "watch_8", purpose: "opening", label: "小说周报" },
    ] });
  }
  const stateDir = join(dir, stateDirName);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const jobs = new Map();
  const logs = [];
  const tools = new Map();
  const hooks = new Map();
  const services = new Map();
  const abort = new AbortController();
  let now = T0;
  let turns = 0;
  const pluginConfig = {
    enabled: true, ownerId: OWNER, deviceId: DEVICE, sessionKey: SESSION, proactive: false,
    layer10: {
      observation: true, learning: true, research: false, reflection: false, opening: false, weixin_delivery: false,
      store: { root: layer10Root, provision: true },
    },
    publicSources: [],
  };
  const logger = { info: (line) => logs.push(String(line)), warn: (line) => logs.push("WARN:" + String(line)) };
  const api = {
    registrationMode: "full", pluginConfig, config: {}, logger,
    runtime: {
      version: "2026.12.23",
      system: {
        captureSessionGeneration: async () => ({ agentId: "main", sessionKey: SESSION, storePath: "fixture", sessionId: "session", lifecycleRevision: null }),
        postSessionNotice: async () => ({ status: "posted", delivered: false }),
      },
      agent: { session: { getSessionEntryAsync: async () => ({ sessionId: "session", updatedAt: now }) } },
      llm: {
        complete: async (request) => {
          const prompt = String(request?.messages?.at(-1)?.content ?? "");
          let text = "{}";
          if (prompt.includes("LULU_JOINT_OBSERVE_V2")) {
            const parsed = JSON.parse(prompt.split("\n").at(-1));
            const events = Array.isArray(parsed.events) ? parsed.events : [];
            text = JSON.stringify({ format: "observation.v2", items: events.map(itemForText) });
          }
          return { agentId: "main", model: "fixture", provider: "fixture", stopReason: "stop", execution: { mode: "direct-provider" }, text };
        },
      },
      modelConfig: { resolveDefaultModelForAgent: () => ({ provider: "fixture", model: "fixture" }) },
      webSearch: { search: async () => { throw Error("synthetic host has no network search"); } },
      nodes: {},
    },
    registerTool(definition, meta) { tools.set(meta.name, definition); },
    on(event, handler) { const list = hooks.get(event) ?? []; list.push(handler); hooks.set(event, list); },
    registerService(definition) { services.set(definition.id, definition); },
  };
  pluginEntry.register(api);
  const service = services.get("lulu");
  assert.ok(service, "real lulu service registered");
  const scheduler = { now: () => now, signal: abort.signal, schedule: (job) => { jobs.set(job.id, { job, dueAt: now + (job.delayMs ?? 0) }); } };
  await service.start({ scheduler, stateDir, logger });
  const fire = (event, payload, context) => { for (const handler of hooks.get(event) ?? []) handler(payload, context); };

  async function dueObservationJobs() {
    for (let guard = 0; guard < 30; guard++) {
      const due = [...jobs].filter(([id, entry]) => (id.startsWith("lulu-observe:") || id === "lulu-layer10-batch") && entry.dueAt <= now);
      if (due.length === 0) return;
      for (const [id] of due) {
        const entry = jobs.get(id);
        jobs.delete(id);
        await entry.job.run();
      }
    }
    throw Error("observation jobs did not settle");
  }
  async function message(text) {
    const runId = "run-" + (++turns);
    const messageId = "msg-" + turns;
    const ctx = { agentId: "main", sessionKey: SESSION, requesterDeviceId: DEVICE, trigger: "user", runId, sessionId: "session-" + turns };
    fire("before_prompt_build", { currentUserMessage: text, currentUserMessageId: messageId }, ctx);
    fire("agent_end", { success: true, messages: [{ role: "user" }, { role: "assistant", stopReason: "stop" }] }, {
      ...ctx, completedTurn: { sessionId: ctx.sessionId, entryId: "entry-" + runId },
    });
    now += 2200;
    await dueObservationJobs();
  }
  const files = async () => {
    const { readdir } = await import("node:fs/promises");
    return (await readdir(layer10Root)).filter((name) => name.endsWith(".db"));
  };
  return {
    dir, layer10Root, stateDir, pluginConfig, logs, service,
    now: () => now,
    advance: (ms) => { now += ms; },
    message,
    async db() { const names = await files(); assert.equal(names.length, 1); return reader(join(layer10Root, names[0])); },
    async close() { try { service.stop(); } catch { /* stopped */ } abort.abort(); },
  };
}

/** Start the real Service directly on an existing isolated plugin-host
 *  store (after the plugin service has been stopped). This is the direct
 *  programmatic Service.forget path, not a second server or production seam. */
async function directService(host) {
  let now = host.now();
  const abort = new AbortController();
  const jobs = new Map();
  const logs = [];
  const port = {
    directory: host.stateDir, signal: abort.signal, now: () => now,
    log: (line) => { logs.push(String(line)); },
    schedule: (job) => { jobs.set(job.id, { job, dueAt: now + (job.delayMs ?? 0) }); },
    capture: async () => ({ agentId: "main", sessionKey: SESSION, storePath: "fixture", sessionId: "session", lifecycleRevision: null }),
    session: async () => ({ sessionId: "session", updatedAt: now }),
    post: async () => ({ status: "posted", delivered: false }),
    model: async () => ({ format: "observation.v2", items: [] }),
  };
  const service = new Service(host.pluginConfig, port, {
    layer10: { root: host.layer10Root, create: true, observationFormat: "v2" },
  });
  return { service, close: () => { service.close(); abort.abort(); }, logs };
}

async function withHost(body) {
  const dir = await mkdtemp(join(tmpdir(), "lulu-f-forget-e2-"));
  let host;
  try {
    host = await startHost(dir);
    return await body(host, dir);
  } finally {
    try { await host?.close(); } catch { /* closed */ }
    await rm(dir, { recursive: true, force: true });
  }
}

function feedbackTargets(db) {
  return db.all("SELECT target_id, state FROM interest_feedback ORDER BY target_id, id");
}
function controlLog(db) {
  return db.all("SELECT action, result, forgotten FROM control_log ORDER BY id");
}
function forgetRuns(db) {
  return db.all("SELECT kind, state FROM w12_cleanup_run WHERE kind = 'forget' ORDER BY requested_at");
}
function interests(db) {
  return db.all("SELECT label FROM interest_topic WHERE subject = 'owner' ORDER BY label");
}

test("E2 inbound observation.v2 forget on a shared message: immediate refusal, only甲 removed, W12 run created,乙/interest/notes survive", async () => {
  await withHost(async (host, dir) => {
    const note = join(dir, "host-notes.txt");
    await writeFile(note, "HOST-NOTE-SURVIVES\n", { mode: 0o600 });
    await host.message(LIKE);
    await host.message(BOTH);
    let db = await host.db();
    assert.deepEqual(feedbackTargets(db).map((row) => row.target_id), ["watch_7", "watch_8"]);
    assert.equal(db.all("SELECT count(DISTINCT root_id) AS n FROM interest_feedback")[0].n, 1, "both feedbacks share one message root");
    const distinct = db.row("SELECT count(DISTINCT target_id) AS n FROM interest_feedback WHERE state = 'current'").n;
    assert.equal(distinct, 2);
    db.close();

    await host.message(FORGET);
    db = await host.db();
    assert.deepEqual(controlLog(db).at(-1).action, "forget");
    assert.equal(controlLog(db).at(-1).result, "applied");
    const rows = feedbackTargets(db);
    assert.deepEqual(rows.map((row) => row.target_id), ["watch_8"], "甲 is refused immediately, only乙 remains");
    assert.equal(rows[0].state, "current");
    assert.ok(forgetRuns(db).length >= 1, "the applied forget creates a W12 forget run");
    assert.ok(forgetRuns(db).every((run) => run.state === "partial" || run.state === "clearing"), "unverified external copies keep the run partial/clearing");
    assert.deepEqual(interests(db).map((row) => row.label), ["摄影"], "independent interest survives");
    assert.equal(db.all("SELECT count(*) AS n FROM interest_feedback WHERE target_id = 'watch_7'")[0].n, 0, "甲's W06 row is physically cleaned");
    assert.equal(db.row("SELECT count(*) AS n FROM evidence_use WHERE state = 'current' AND root_id IN (SELECT root_id FROM interest_feedback WHERE target_id = 'watch_8')").n >= 1, true, "乙's evidence stays current");
    const copies = db.all("SELECT category, state FROM w12_cleanup_copy ORDER BY category");
    assert.ok(copies.some((row) => row.category === "host_notes" && row.state === "not_managed"), "host notes stay host-controlled");
    db.close();
    assert.equal(await readFile(note, "utf8"), "HOST-NOTE-SURVIVES\n");

    // Restart the real Service on the same store: the forgotten target does
    // not come back and the independent target/interest are still readable.
    await host.close();
    const restarted = await startHost(dir, { seed: false, stateDirName: "state-restart" });
    try {
      const fresh = await restarted.db();
      assert.deepEqual(feedbackTargets(fresh).map((row) => row.target_id), ["watch_8"]);
      assert.deepEqual(interests(fresh).map((row) => row.label), ["摄影"]);
      fresh.close();
    } finally { await restarted.close(); }
  });
});

test("E2 direct Service.forget targetId-only and shared evidenceRoot: only甲 is removed; stop-only keeps both feedbacks", async () => {
  await withHost(async (host) => {
    await host.message(LIKE);
    await host.message(BOTH);
    let db = await host.db();
    assert.equal(db.all("SELECT count(DISTINCT root_id) AS n FROM interest_feedback")[0].n, 1);
    db.close();
    await host.close();
    const direct = await directService(host);
    try {
      // Direct Service call with only the target must resolve W06/W01 by scope.
      const result = direct.service.forget({ targetId: "watch_7" });
      assert.ok(result, "formal Service.forget returned a result");
      assert.ok(result.invalidatedEvidence >= 1, "target-only Service.forget resolves the shared root by scope");
      db = await host.db();
      assert.deepEqual(feedbackTargets(db).map((row) => row.target_id), ["watch_8"], "target-only Service.forget removes only甲");
      assert.ok(forgetRuns(db).length >= 1);
      assert.deepEqual(interests(db).map((row) => row.label), ["摄影"]);
      db.close();
    } finally { direct.close(); }
  });

  await withHost(async (host) => {
    await host.message(LIKE);
    await host.message(BOTH);
    let db = await host.db();
    const root = db.row("SELECT root_id FROM interest_feedback WHERE target_id = 'watch_7' LIMIT 1").root_id;
    db.close();
    await host.close();
    const direct = await directService(host);
    try {
      const result = direct.service.forget({ targetId: "watch_7", evidenceRoots: [root] });
      assert.ok(result);
      db = await host.db();
      assert.deepEqual(feedbackTargets(db).map((row) => row.target_id), ["watch_8"], "a shared explicit evidenceRoot never deletes乙");
      db.close();
    } finally { direct.close(); }
  });

  await withHost(async (host) => {
    await host.message(LIKE);
    await host.message(BOTH);
    await host.message(STOP);
    const db = await host.db();
    assert.deepEqual(feedbackTargets(db).map((row) => row.target_id), ["watch_7", "watch_8"], "normal stop preserves both feedbacks");
    assert.equal(forgetRuns(db).length, 0, "stop-only creates no forget run");
    assert.deepEqual(interests(db).map((row) => row.label), ["摄影"]);
    db.close();
  });
});
