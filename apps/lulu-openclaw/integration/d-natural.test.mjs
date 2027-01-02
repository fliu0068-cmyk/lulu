// W13 D natural delegation / clarification E2 on the locked OpenClaw host.
// Synthetic only: isolated temporary profile, scripted loopback model, local
// SQLite and local synthetic full-text fixture. No real model/API/network,
// WeChat, phone, personal profile or data.
//
// Opt-in: node --test apps/lulu-openclaw/integration/d-natural.test.mjs
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gateway, isPaired, openProfile } from "../../lulu-pet/profile.mjs";
import { startModel } from "./fixture.mjs";
import { createProfile, launchOptions, servicesReady } from "../../../scripts/lulu-openclaw/profile.mjs";

const cli = process.env.LULU_OPENCLAW_CLI
  ? resolve(process.env.LULU_OPENCLAW_CLI)
  : resolve(dirname(fileURLToPath(import.meta.resolve("openclaw"))), "../openclaw.mjs");
const SEARCH_PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), "../node_modules/@openclaw/duckduckgo-plugin");

const runCli = promisify(execFile);
const OWNER = "fixture";
const T0 = Date.parse("2027-02-01T02:00:00Z"); // 10:00 Asia/Shanghai
const HOLDS = 60 * 86_400_000;
const DAY = 86_400_000;

async function freePort() {
  const socket = createServer();
  const port = await new Promise((done) => {
    socket.listen(0, "127.0.0.1");
    socket.once("listening", () => done(socket.address().port));
  });
  socket.close();
  await once(socket, "close");
  return port;
}

async function until(condition, description, timeout = 25_000) {
  const end = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() >= end) throw Error("Timed out waiting for " + description);
    await delay(100);
  }
}

async function controlTest(port, method, path, body) {
  const response = await fetch("http://127.0.0.1:" + port + path, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  assert.equal(response.ok, true, "test control " + method + " " + path + " -> " + response.status);
  return response.json();
}

const sha = (value, n = 32) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, n);

function spawnHost(root, cmd, profile, extraEnv = {}) {
  const token = cmd.env.OPENCLAW_GATEWAY_TOKEN;
  const child = spawn(process.execPath, [cmd.cli, ...cmd.args], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"],
    env: { ...cmd.env, CI: "1", OPENCLAW_OFFLINE: "1", OPENCLAW_NO_RESPAWN: "1", ...extraEnv },
  });
  let log = "";
  for (const output of [child.stdout, child.stderr]) {
    output.setEncoding("utf8").on("data", (part) => { log = (log + part).slice(-300_000); });
  }
  const stopped = once(child, "exit");
  const closed = () => child.exitCode !== null || child.signalCode !== null;
  return {
    profile, token, root,
    getLog: () => log,
    async waitFor(line, timeout = 50_000) {
      await until(() => {
        if (closed()) throw Error("Isolated Gateway exited before " + line + " | " + log.slice(-3000));
        return log.includes(line) && (!line.startsWith("lulu:ready:") ||
          servicesReady(cmd.env.LULU_SERVICE_READY, child.pid, cmd.binding));
      }, line, timeout);
    },
    async close() {
      if (closed()) return;
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 12_000);
      try { await stopped; } finally { clearTimeout(timer); }
    },
    async crash() {
      if (closed()) return;
      child.kill("SIGKILL");
      await stopped;
    },
    spawnAgain: () => spawnHost(root, launchOptions(root, cli), profile, extraEnv),
  };
}

async function boot(dir, model, options = {}) {
  const socket = createServer();
  const port = await new Promise((done) => {
    socket.listen(0, "127.0.0.1");
    socket.once("listening", () => done(socket.address().port));
  });
  socket.close();
  await once(socket, "close");
  const root = join(dir, "private");
  const petProfile = openProfile({
    LULU_PET_HOME: join(dir, "pet"), LULU_GATEWAY_URL: "ws://127.0.0.1:" + port,
  }, true);
  createProfile(root, {
    model: { id: "fixture", baseUrl: model.url }, port,
    proactive: options.proactive ?? true, intervalMinutes: 1, ownerId: OWNER,
    deviceId: petProfile.operator.deviceId,
    policy: { social: true, idleMs: 0, cooldownMs: 0, quietStart: 0, quietEnd: 0 },
    ...(options.searchPlugin ? { searchPlugin: options.searchPlugin } : {}),
    ...(options.publicSources ? { publicSources: options.publicSources } : {}),
    ...(options.layer10 ? { layer10: options.layer10 } : {}),
  });
  const cmd = launchOptions(root, cli);
  return spawnHost(root, cmd, petProfile, options.extraEnv ?? {});
}

async function connect(host, role, bootstrap, onEvent) {
  const hello = Promise.withResolvers();
  const client = gateway(host.profile, role, {
    onHelloOk: hello.resolve, onConnectError: hello.reject, onEvent,
    onClose: () => hello.reject(Error("Fixture client closed before hello")),
  }, bootstrap ? host.token : undefined);
  const timeout = setTimeout(() => hello.reject(Error("Gateway hello timeout")), 15_000);
  try {
    client.start();
    assert.equal((await hello.promise).auth?.role, role);
    assert.ok(isPaired(host.profile, role));
    return client;
  } catch (error) {
    await client.stopAndWait();
    throw error;
  } finally { clearTimeout(timeout); }
}

async function pair(host, role) {
  const client = await connect(host, role, true);
  await client.stopAndWait();
}

async function gatewayCall(host, name, params = {}) {
  const cmd = launchOptions(host.root, cli);
  const result = await runCli(process.execPath, [cmd.cli, "gateway", "call", name,
    "--params", JSON.stringify(params), "--json", "--timeout", "15000"], {
    cwd: host.root, env: { ...cmd.env, CI: "1", OPENCLAW_OFFLINE: "1" },
    timeout: 25_000, maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(result.stdout);
}

function reader(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  const exists = (table) => !!db.prepare(
    "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(table);
  return {
    all: (sql, ...params) => { try { return db.prepare(sql).all(...params); } catch { return []; } },
    row: (sql, ...params) => { try { return db.prepare(sql).get(...params); } catch { return undefined; } },
    count: (table, where = "") => exists(table) ? Number(db.prepare("SELECT count(*) AS n FROM " + table + " " + where).get().n) : 0,
    close: () => db.close(),
  };
}

test("E2 D-natural J1 step 4: natural clarification answer, silence/unclear protection, scoped change and old replay",
  { timeout: 300_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "lulu-d-natural-j1-"));
    let model, host, client;
    try {
      model = await startModel();
      const layer10Root = join(dir, "layer10");
      const layer10 = { observation: true, learning: false, opening: true, store: { root: layer10Root, provision: true } };
      const controlPort = await freePort();
      const env = { LULU_TEST_CONTROL_PORT: String(controlPort), LULU_TEST_CONTROL_NOW: String(T0) };
      host = await boot(dir, model, { layer10, extraEnv: env });
      await host.waitFor("[gateway] ready");
      await host.waitFor("lulu:ready:initiative");
      const deviceId = host.profile.operator.deviceId;
      await host.close();

      // Preset F1/A-B-C opening authority and watches in the same store (same
      // style as the existing J1 steps 1-2 scenario). No question is preset.
      const { LayerStore, ControlBook } = await import("../core/index.ts");
      const bindingEpoch = "b." + sha([OWNER, deviceId, null, null, null]);
      const scopeRef = "lulu.scope." + sha([OWNER]);
      const file = join(layer10Root, bindingEpoch + ".db");
      const seed = LayerStore.open({
        file, scopeRef, bindingEpoch, create: false, now: () => T0,
        busyTimeoutMs: 50, timeZone: "Asia/Shanghai",
      });
      const catalog = {
        targets: [{ id: "A", label: "摄影器材周报" }, { id: "B", label: "摄影展讯" }, { id: "C", label: "跑步报名" }],
        globalTargets: ["*"], newSlots: [],
      };
      const controls = new ControlBook(seed, { now: () => T0 });
      for (const target of ["A", "B", "C"]) {
        assert.equal(controls.grant({
          target, purpose: "opening", evidence: { eventId: "seed-grant:" + target, quote: "授权 " + target },
          expiresAt: T0 + HOLDS,
        }).result, "applied");
        assert.equal(controls.observe({
          sourceNamespace: "pet", sourceMessageId: "seed-watch:" + target,
          contentFingerprint: createHash("sha256").update("seed-watch:" + target).digest("hex"),
          receivedAt: T0, text: "关注" + target, incidentId: "seed-watch:" + target,
          controls: [{ kind: "watch", target, purpose: "opening", quote: "关注" + target }], catalog,
        }).outcome, "applied");
      }
      seed.close();

      host = host.spawnAgain();
      await host.waitFor("[gateway] ready");
      await host.waitFor("lulu:ready:initiative");
      await controlTest(controlPort, "POST", "/set", { now: T0 });
      await pair(host, "operator");
      const { sessionKey } = host.profile;
      const done = new Map();
      client = await connect(host, "operator", false, ({ event, payload }) => {
        if (event === "chat" && payload && ["final", "error", "aborted"].includes(payload.state)) {
          done.set(payload.runId, payload.state);
        }
      });
      const db = reader(file);
      let observations = 0;
      async function send(message, items) {
        model.plan.layer10Items = items;
        const before = model.calls.length;
        const id = randomUUID();
        const accepted = await client.request("chat.send", {
          sessionKey, message, deliver: false, idempotencyKey: id,
        });
        const run = accepted.runId ?? id;
        await until(() => done.has(run), "chat completion", 45_000);
        assert.equal(done.get(run), "final");
        await delay(150);
        await controlTest(controlPort, "POST", "/advance", { ms: 2_000 });
        await controlTest(controlPort, "POST", "/run-due", {});
        await until(() => model.calls.slice(before).some((call) => call.kind === "LAYER10_OBSERVE"),
          "layer10 observation", 30_000);
        await delay(400);
        observations += 1;
        model.plan.layer10Items = undefined;
      }
      const allowed = (target, purpose = "opening") => {
        const store = LayerStore.open({
          file, scopeRef, bindingEpoch, create: false, now: () => T0 + 100_000,
          busyTimeoutMs: 50, timeZone: "Asia/Shanghai",
        });
        try {
          return new ControlBook(store, { now: () => T0 + 100_000 }).evaluate({ target, purpose }).allowed;
        } finally { store.close(); }
      };

      // 1) Ambiguity on A creates exactly one asked question and an A-only hold.
      await send("别了", [{
        unresolved: [{ targets: ["A"], purpose: "opening", quote: "别了", reason: "direction" }],
      }]);
      const questionA = db.row("SELECT id, question_version, state FROM control_question WHERE target_id = 'A' AND purpose = 'opening'");
      assert.ok(questionA, "A has one clarification question");
      assert.equal(questionA.state, "asked");
      assert.equal(db.count("control_question", "WHERE target_id = 'A' AND purpose = 'opening'"), 1);
      assert.equal(allowed("A"), false, "A is held");
      assert.equal(allowed("B"), true);
      assert.equal(allowed("C"), true);

      // 2) Silence/ordinary chat does not lift the A restriction.
      await send("今天跑步吗？", undefined);
      assert.equal(allowed("A"), false, "silence does not lift the hold");
      assert.equal(db.count("control_question", "WHERE target_id = 'A'"), 1, "no second question");

      // 3) Unclear natural answer keeps the hold and the same asked question.
      await send("这个嘛", [{
        requests: [{ kind: "answer", question_ref: String(questionA.id), expected_version: Number(questionA.question_version), quote: "这个嘛", direction: "unclear" }],
      }]);
      assert.equal(String(db.row("SELECT state FROM control_question WHERE id = ?", questionA.id).state), "asked");
      assert.equal(allowed("A"), false, "unclear answer keeps the scoped restriction");
      assert.equal(allowed("B"), true);
      assert.equal(allowed("C"), true);

      // 4) A different/old version cannot change the question.
      await send("还是不要了", [{
        requests: [{ kind: "answer", question_ref: String(questionA.id), expected_version: Number(questionA.question_version) + 5, quote: "还是不要了", direction: "yes" }],
      }]);
      assert.equal(String(db.row("SELECT state FROM control_question WHERE id = ?", questionA.id).state), "asked",
        "wrong version is rejected and the question stays asked");

      // 5) A valid natural answer (no keep) is applied through the observation
      //    path and changes only A's designated scope; B/C are untouched.
      await send("不要了", [{
        requests: [{ kind: "answer", question_ref: String(questionA.id), expected_version: Number(questionA.question_version), quote: "不要了", direction: "no" }],
      }]);
      const answered = db.row("SELECT state FROM control_question WHERE id = ?", questionA.id);
      assert.equal(String(answered.state), "answered", "natural answer applied");
      assert.equal(allowed("A"), true, "keep answer released the A ambiguity hold");
      assert.equal(allowed("B"), true, "other scope B unaffected");
      assert.equal(allowed("C"), true, "other scope C unaffected");
      // The research purpose was never granted and gains nothing from the answer.
      assert.equal(allowed("A", "research"), false, "no permission gain for another purpose");

      // 6) Old-button/old-version replay from a later turn cannot rewrite the
      //    answered question (rejected, state unchanged).
      await send("还是不要了", [{
        requests: [{ kind: "answer", question_ref: String(questionA.id), expected_version: Number(questionA.question_version), quote: "还是不要了", direction: "yes" }],
      }]);
      assert.equal(String(db.row("SELECT state FROM control_question WHERE id = ?", questionA.id).state), "answered",
        "old replay cannot rewrite an answered question");
      assert.equal(db.count("control_question", "WHERE target_id = 'A' AND purpose = 'opening'"), 1,
        "still exactly one question for the ambiguity");
      assert.ok(observations >= 6);
      t.diagnostic("D-natural J1 step4: natural answer applied via observation, silence/unclear/old-version protected, B/C untouched");
      db.close();
    } finally {
      try { await client?.stopAndWait(); } catch { /* closed */ }
      try { await host?.close(); } catch { /* closed */ }
      try { model?.close(); } catch { /* closed */ }
      await rm(dir, { recursive: true, force: true });
    }
  });

test("E2 D-natural X01 tool-only: one explicit delegation registers research, creates one question and leaves research after opening stops",
  { timeout: 300_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "lulu-d-natural-x01-"));
    let model, host, operator;
    try {
      model = await startModel();
      const layer10Root = join(dir, "layer10");
      const layer10 = {
        observation: true, learning: false, research: true, opening: true,
        query: { publicScope: ["acoustics"], timeWindows: [{ startHour: 0, endHour: 0 }] },
        budget: { openingAttempt: 10, openingModel: 40, plannedModelTotal: 100, researchModel: 60 },
        store: { root: layer10Root, provision: true },
      };
      const controlPort = await freePort();
      const env = {
        LULU_TEST_CONTROL_PORT: String(controlPort),
        LULU_TEST_CONTROL_NOW: String(T0),
        LULU_TEST_SOURCE_FIXTURE: "1",
      };
      host = await boot(dir, model, {
        layer10,
        searchPlugin: SEARCH_PLUGIN,
        publicSources: [{ topic: "acoustics", query: "acoustics", origin: "https://alpha.example" }],
        extraEnv: env,
      });
      await host.waitFor("[gateway] ready");
      await host.waitFor("lulu:ready:initiative");
      await controlTest(controlPort, "POST", "/set", { now: T0 });
      await pair(host, "operator");
      const { sessionKey } = host.profile;
      const completed = new Map();
      operator = await connect(host, "operator", false, ({ event, payload }) => {
        if (event === "chat" && payload && ["final", "error", "aborted"].includes(payload.state)) {
          completed.set(payload.runId, payload.state);
        }
      });
      const deviceId = host.profile.operator.deviceId;
      const bindingEpoch = "b." + sha([OWNER, deviceId, null, null, null]);
      const file = join(layer10Root, bindingEpoch + ".db");
      const db = reader(file);
      async function send(message, toolQueue, layer10Items) {
        const start = model.calls.length;
        model.plan.toolQueue = toolQueue;
        model.plan.layer10Items = layer10Items;
        const id = randomUUID();
        const accepted = await operator.request("chat.send", {
          sessionKey, message, deliver: false, idempotencyKey: id,
        });
        const run = accepted.runId ?? id;
        await until(() => completed.has(run), "chat completion", 45_000);
        assert.equal(completed.get(run), "final");
        await delay(150);
        await controlTest(controlPort, "POST", "/advance", { ms: 2_000 });
        await controlTest(controlPort, "POST", "/run-due", {});
        await until(() => model.calls.slice(start).some((call) => call.kind === "LAYER10_OBSERVE"),
          "layer-10 observation", 30_000);
        await delay(400);
        return model.calls.slice(start);
      }

      // Tool-only path: the main tool proposes the research delegation, the
      // observation has no requests. Exactly one grant/registration/decision.
      const text = "未来两周帮我查公开项目甲的官方更新，有影响升级的变化就告诉我";
      const quote = "未来两周帮我查公开项目甲的官方更新";
      const calls = await send(text, [{
        name: "lulu_request_delegation",
        args: { target: "slot:1", purpose: "research", quote, term: "explicit", new_label: "公开项目甲", time_quote: "未来两周" },
      }], undefined);
      const chats = calls.filter((call) => call.kind === "CHAT");
      assert.equal(chats.length, 2, "one tool round trip");
      assert.equal(chats[1].toolResult.outcome, "applied", JSON.stringify(chats[1].toolResult));
      assert.equal(chats[1].toolResult.registration_state, "pending_verification");
      assert.equal(db.count("control_grant"), 1, "one research grant only");
      assert.equal(db.count("control_grant", "WHERE purpose = 'opening'"), 0);
      assert.equal(db.count("control_decision"), 1);
      assert.equal(db.count("control_registration"), 1);
      const target = String(db.row("SELECT target_id FROM control_grant WHERE purpose = 'research'").target_id);

      // Real host W08 consumes the registration todo during the research job.
      await controlTest(controlPort, "POST", "/run", { id: "lulu-research" });
      await until(() => db.count("control_registration", "WHERE state = 'registered'") === 1,
        "W08 registration consumed", 15_000);
      const registration = db.row("SELECT question_id FROM control_registration WHERE target_id = ?", target);
      assert.ok(registration?.question_id, "stable W08 question exists");
      assert.equal(db.count("research_question"), 1, "one core question");
      assert.equal(db.count("control_decision"), 1, "the research cycle did not create another decision");
      await until(() => db.count("research_document", "WHERE state = 'current'") >= 1,
        "complete synthetic research record", 15_000);
      const document = db.row("SELECT record_json FROM research_document WHERE state = 'current' LIMIT 1");
      const record = JSON.parse(document.record_json);
      assert.equal(record.completeness, "complete");
      assert.equal(record.integrity, "verified");

      // Owner status tool path is read-only and traceable to the same question.
      const revisionBefore = Number(db.row("SELECT control_revision AS n FROM scope_state WHERE id = 1").n);
      const statusCalls = await send("你在跟进什么", [{ name: "lulu_owner_status", args: { target } }], undefined);
      const statusChats = statusCalls.filter((call) => call.kind === "CHAT");
      assert.equal(statusChats.length, 2);
      const status = statusChats[1].toolResult;
      assert.equal(status.outcome, "applied");
      assert.equal(status.known, true);
      assert.equal(status.trace.registrations[0].questionId, registration.question_id);
      assert.ok(status.channel && status.channel.readOnly === true, "owner status includes read-only channel state");
      assert.ok(status.trace.grants.some((grant) => grant.purpose === "research"));
      assert.ok(status.states.some((item) => item.purpose === "research"
        && item.grant.some((grant) => grant.state === "active")), JSON.stringify(status.states));
      assert.equal(Number(db.row("SELECT control_revision AS n FROM scope_state WHERE id = 1").n), revisionBefore,
        "status query is read-only");

      // Stop only the opening purpose (it was never granted): research stays.
      await send("先别推，资料继续查", undefined, [{
        controls: [{ kind: "stop", target, purpose: "opening", quote: "先别推" }],
        requests: [],
      }]);
      assert.equal(String(db.row("SELECT state FROM control_grant WHERE target_id = ? AND purpose = 'research'", target).state), "active");
      assert.equal(String(db.row("SELECT state FROM control_registration WHERE target_id = ?", target).state), "registered");
      assert.equal(String(db.row("SELECT status FROM research_question WHERE question_id = ?", registration.question_id).status) !== "closed", true);
      assert.equal(db.count("opening_attempt_link"), 0, "no opening attempt");
      assert.equal(db.count("publication_attempt_meta"), 0, "no external publication attempt");
      t.diagnostic("D-natural X01 tool-only: one grant/decision/registration/question; research survives stop-opening; status read-only");
      db.close();
    } finally {
      try { await operator?.stopAndWait(); } catch { /* closed */ }
      try { await host?.close(); } catch { /* closed */ }
      try { model?.close(); } catch { /* closed */ }
      await rm(dir, { recursive: true, force: true });
    }
  });

test("E2 D-natural X08: full-text re-read publishes an unchanged source once and blocks a changed tail before handoff",
  { timeout: 420_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "lulu-d-natural-x08-"));
    let model, host, operator;
    try {
      model = await startModel();
      const layer10Root = join(dir, "layer10");
      const layer10 = {
        observation: true, learning: false, research: true, opening: true,
        query: { publicScope: ["acoustics"], timeWindows: [{ startHour: 0, endHour: 0 }] },
        budget: { openingAttempt: 10, openingModel: 40, plannedModelTotal: 100, researchModel: 60 },
        store: { root: layer10Root, provision: true },
      };
      const controlPort = await freePort();
      const env = {
        LULU_TEST_CONTROL_PORT: String(controlPort),
        LULU_TEST_CONTROL_NOW: String(T0),
        LULU_TEST_SOURCE_FIXTURE: "1",
      };
      host = await boot(dir, model, {
        layer10,
        searchPlugin: SEARCH_PLUGIN,
        publicSources: [{ topic: "acoustics", query: "acoustics", origin: "https://alpha.example" }],
        extraEnv: env,
      });
      await host.waitFor("[gateway] ready");
      await host.waitFor("lulu:ready:initiative");
      await controlTest(controlPort, "POST", "/set", { now: T0 });
      await pair(host, "operator");
      const { sessionKey } = host.profile;
      const completed = new Map();
      operator = await connect(host, "operator", false, ({ event, payload }) => {
        if (event === "chat" && payload && ["final", "error", "aborted"].includes(payload.state)) {
          completed.set(payload.runId, payload.state);
        }
      });
      const deviceId = host.profile.operator.deviceId;
      const bindingEpoch = "b." + sha([OWNER, deviceId, null, null, null]);
      const file = join(layer10Root, bindingEpoch + ".db");
      const db = reader(file);
      async function send(message, toolQueue, layer10Items) {
        const start = model.calls.length;
        model.plan.toolQueue = toolQueue;
        model.plan.layer10Items = layer10Items;
        const id = randomUUID();
        const accepted = await operator.request("chat.send", {
          sessionKey, message, deliver: false, idempotencyKey: id,
        });
        const run = accepted.runId ?? id;
        await until(() => completed.has(run), "chat completion", 45_000);
        assert.equal(completed.get(run), "final");
        await delay(150);
        await controlTest(controlPort, "POST", "/advance", { ms: 2_000 });
        await controlTest(controlPort, "POST", "/run-due", {});
        await until(() => model.calls.slice(start).some((call) => call.kind === "LAYER10_OBSERVE"),
          "layer-10 observation", 30_000);
        await delay(400);
        return model.calls.slice(start);
      }
      // Real host research flow with the local synthetic full-text fixture
      // creates one complete, verified W07 source record.
      const text = "未来两周帮我查公开项目甲的官方更新，有影响升级的变化就告诉我";
      const quote = "未来两周帮我查公开项目甲的官方更新";
      await send(text, [{
        name: "lulu_request_delegation",
        args: { target: "slot:1", purpose: "research", quote, term: "explicit", new_label: "公开项目甲", time_quote: "未来两周" },
      }], undefined);
      await controlTest(controlPort, "POST", "/run", { id: "lulu-research" });
      await until(() => db.count("control_registration", "WHERE state = 'registered'") === 1, "research registered", 15_000);
      await until(() => db.count("research_document", "WHERE state = 'current'") >= 1, "current source record", 15_000);
      const document = db.row("SELECT record_json FROM research_document WHERE state = 'current' LIMIT 1");
      const record = JSON.parse(document.record_json);
      assert.equal(record.completeness, "complete");
      assert.equal(record.integrity, "verified");
      assert.ok(record.sourceId && record.version, "the record has source id and version");
      const target = String(db.row("SELECT target_id FROM control_grant WHERE purpose = 'research'").target_id);
      const evidenceId = db.row("SELECT id FROM evidence_use WHERE state = 'current' ORDER BY created_at DESC LIMIT 1")?.id;
      assert.ok(evidenceId, "a current W01 evidence record exists for the factual candidate support");

      // Stop the host and seed two factual opening candidates that both depend
      // on this exact verified source version. Preset data only.
      await operator.stopAndWait();
      operator = undefined;
      await host.close();
      const { LayerStore, ControlBook, OpeningBook } = await import("../core/index.ts");
      const seed = LayerStore.open({
        file, scopeRef: "lulu.scope." + sha([OWNER]), bindingEpoch, create: false, now: () => T0,
        busyTimeoutMs: 100, timeZone: "Asia/Shanghai",
      });
      const controls = new ControlBook(seed, { now: () => T0 });
      assert.equal(controls.grant({
        target, purpose: "opening", evidence: { eventId: "seed-opening:" + target, quote: "授权 " + target },
        expiresAt: T0 + HOLDS,
      }).result, "applied");
      const book = new OpeningBook({ store: seed, now: () => T0, controls, rules: { timeZone: "Asia/Shanghai" } });
      const ids = [];
      for (const n of [1, 2]) {
        const added = book.registerCandidate({
          contentEventId: "ce:x08-" + n, version: "v1", origin: "owner_update", target,
          contentKey: "ck:x08-" + n, classId: "owner_update", factual: true,
          validUntil: T0 + 10 * DAY, requiredGrants: [{ target, purpose: "opening" }],
          sourceVersions: { [record.sourceId]: record.version },
          supportGroups: [[{ kind: "evidence", id: evidenceId }]],
          requiredReads: [{ sourceId: record.sourceId, version: record.version }],
          title: "公开更新", body: "公开项目甲有新的公开更新。",
        });
        assert.equal(added.outcome, "applied", JSON.stringify(added));
        ids.push(added.candidate.candidateId);
      }
      seed.close();

      // Restart: unchanged full text (variant 0) re-reads to the same version
      // and the first factual candidate is published exactly once.
      host = host.spawnAgain();
      await host.waitFor("[gateway] ready");
      await host.waitFor("lulu:ready:initiative");
      // Move to the next local day so the W04 opening model/attempt daily
      // budget is fresh (the research flow already used the previous day).
      await controlTest(controlPort, "POST", "/set", { now: T0 + DAY });
      await gatewayCall(host, "sessions.create", { key: host.profile.sessionKey });
      const read = reader(file);
      await controlTest(controlPort, "POST", "/source-variant", { variant: 0 });
      model.plan.compareReply = { action: "say", candidateId: ids[0], text: "公开项目甲有新的公开更新。" };
      let before = host.getLog().length;
      await controlTest(controlPort, "POST", "/run", { id: "lulu-openings" });
      let segment = host.getLog().slice(before);
      assert.ok(segment.includes("lulu:openings-say"), segment);
      assert.ok(segment.includes("lulu:publication-published"), "unchanged full text is publishable: " + segment);
      assert.equal(read.count("publication_attempt_meta"), 1, "one publication attempt for the unchanged source");

      // A later candidate points at the same source version; the pre-send
      // re-read now sees a changed tail (same first paragraph) and the old
      // draft is discarded before any host handoff.
      await controlTest(controlPort, "POST", "/advance", { ms: DAY });
      await controlTest(controlPort, "POST", "/source-variant", { variant: 1 });
      model.plan.compareReply = { action: "say", candidateId: ids[1], text: "公开项目甲有新的公开更新。" };
      before = host.getLog().length;
      await controlTest(controlPort, "POST", "/run", { id: "lulu-openings" });
      segment = host.getLog().slice(before);
      assert.ok(segment.includes("lulu:openings-say"), "W10 selected the second candidate: " + segment);
      assert.equal(segment.includes("lulu:publication-published"), false, "a changed original never publishes: " + segment);
      assert.ok(segment.includes("lulu:publication-discarded") || segment.includes("lulu:publication-blocked"),
        "W11 discarded/blocked the stale draft: " + segment);
      assert.equal(read.count("publication_attempt_meta"), 1,
        "no second attempt/handoff was created for the changed source");
      read.close();
      db.close();
      t.diagnostic("D-natural X08: complete verified synthetic source published once when unchanged; changed tail discarded the stale draft with no new attempt/handoff");
    } finally {
      try { await operator?.stopAndWait(); } catch { /* closed */ }
      try { await host?.close(); } catch { /* closed */ }
      try { model?.close(); } catch { /* closed */ }
      await rm(dir, { recursive: true, force: true });
    }
  });
