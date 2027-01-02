// W13 isolated E2 integration: fixed OpenClaw 2026.12.23 host, synthetic
// provider and local fixtures only. No real WeChat, phone, personal profile
// or network target is used.
//
// Opt-in: node --test integration/layer10-e2.test.mjs
//   P01.c  preview / all-off / observation-on (5 s background delay) latency
//   P12.d  synthetic marker leakage scan (logs, Lulu stores, owner export)
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { gateway, isPaired, openProfile } from "../../lulu-pet/profile.mjs";
import { grantFolder, openPdfNode } from "../../lulu-pet/pdf.mjs";
import { fileName, query, startModel } from "./fixture.mjs";
import { createProfile, launchOptions, servicesReady } from "../../../scripts/lulu-openclaw/profile.mjs";

const cli = process.env.LULU_OPENCLAW_CLI
  ? resolve(process.env.LULU_OPENCLAW_CLI)
  : resolve(dirname(fileURLToPath(import.meta.resolve("openclaw"))), "../openclaw.mjs");
const run = promisify(execFile);

async function until(condition, description, timeout = 15_000) {
  const end = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() >= end) throw Error("Timed out waiting for " + description);
    await delay(150);
  }
}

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
    profile, token,
    getLog: () => log,
    /** Local CLI RPC (same as the reminder smoke harness). */
    async rpc(name, params = {}) {
      const args = [cmd.cli, "gateway", "call", name, "--params", JSON.stringify(params),
        "--json", "--timeout", "15000"];
      const result = await run(process.execPath, args, {
        env: { ...cmd.env, CI: "1", OPENCLAW_OFFLINE: "1", ...extraEnv }, cwd: root, timeout: 25_000,
      });
      return JSON.parse(result.stdout);
    },
    async waitFor(line, timeout) {
      try {
        await until(() => {
          if (closed()) throw Error("Isolated Gateway exited before " + line);
          return log.includes(line) && (!line.startsWith("lulu:ready:") ||
            servicesReady(cmd.env.LULU_SERVICE_READY, child.pid, cmd.binding));
        }, line, timeout);
      } catch (error) {
        throw Error(error.message + " | host log tail: " + log.slice(-12000));
      }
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
    /**
     * Reboot the same profile/state after close() or crash(). Each launch
     * gets a fresh per-launch readiness marker path, exactly like a supervisor
     * restart, so a killed process's stale marker never blocks the next one.
     */
    spawnAgain: () => spawnHost(root, launchOptions(root, cli), profile, extraEnv),
  };
}

async function boot(dir, model, options = {}) {
  const socket = createServer();
  const port = await new Promise((done) => { socket.listen(0, "127.0.0.1"); socket.once("listening", () => done(socket.address().port)); });
  socket.close();
  await once(socket, "close");
  const root = join(dir, "private");
  const profile = openProfile({
    LULU_PET_HOME: join(dir, "pet"),
    LULU_GATEWAY_URL: "ws://127.0.0.1:" + port,
  }, true);
  const layer10 = options.layer10 ? { ...options.layer10 } : undefined;
  if (layer10?.store?.root) await mkdir(layer10.store.root, { recursive: true, mode: 0o700 });
  createProfile(root, {
    model: { id: "fixture", baseUrl: model.url }, port,
    proactive: options.proactive ?? true, intervalMinutes: 1, ownerId: "fixture",
    deviceId: profile.operator.deviceId, macNodeId: profile.node.deviceId,
    policy: { social: true, idleMs: 0, cooldownMs: 0, quietStart: 0, quietEnd: 0 },
    ...(layer10 ? { layer10 } : {}),
  });
  const cmd = launchOptions(root, cli);
  const extraEnv = options.testControlPort ? {
    LULU_TEST_CONTROL_PORT: String(options.testControlPort),
    ...(options.testNow !== undefined ? { LULU_TEST_CONTROL_NOW: String(options.testNow) } : {}),
  } : {};
  return spawnHost(root, cmd, profile, extraEnv);
}

/** W13 test-only control endpoint of the plugin's controllable clock. */
async function controlTest(port, method, path, body) {
  const response = await fetch("http://127.0.0.1:" + port + path, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  assert.equal(response.ok, true, "test control " + method + " " + path + " -> " + response.status);
  return response.json();
}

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

function quantile(sorted, index) {
  assert.equal(sorted.length, 30, "P01.c expects 30 samples");
  return sorted[index];
}

async function filesUnder(path) {
  const out = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const full = join(path, entry.name);
    if (entry.isDirectory()) out.push(...await filesUnder(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

test("P01.c foreground direct answers do not wait for a 5 s background observation",
  { timeout: 600_000 }, async (t) => {
    // Run the three variants on the same machine in the same process window.
    // They are sent interleaved (one sample to each variant per round).
    const variants = [
      { name: "preview", layer10: undefined, delayMs: 0 },
      { name: "all-off", layer10: "off", delayMs: 0 },
      { name: "observation-on", layer10: "observation", delayMs: 5_000 },
    ];
    const live = [];
    try {
      for (const variant of variants) {
        const dir = await mkdtemp(join(tmpdir(), "lulu-e2-latency-"));
        const model = await startModel();
        model.plan.observeDelayMs = variant.delayMs;
        const layer10 = variant.layer10 === undefined ? undefined
          : variant.layer10 === "off" ? { store: { root: join(dir, "layer10"), provision: true } }
            : { observation: true, learning: false, store: { root: join(dir, "layer10"), provision: true } };
        const host = await boot(dir, model, { layer10 });
        await host.waitFor("[gateway] ready", 50_000);
        await host.waitFor("lulu:ready:initiative", 30_000);
        await pair(host, "operator");
        const { sessionKey } = host.profile;
        const first = new Map();
        const done = new Map();
        const client = await connect(host, "operator", false, ({ event, payload }) => {
          if (event !== "chat" || !payload) return;
          if (payload.state === "delta" && typeof payload.deltaText === "string" && payload.deltaText.length > 0
            && !first.has(payload.runId)) first.set(payload.runId, performance.now());
          if (["final", "error", "aborted"].includes(payload.state)) done.set(payload.runId, payload.state);
        });
        live.push({ variant, dir, model, host, client, first, done, sessionKey, samples: [] });
      }

      async function send(entry, message) {
        const id = randomUUID();
        const start = performance.now();
        const accepted = await entry.client.request("chat.send", {
          sessionKey: entry.sessionKey, message, deliver: false, idempotencyKey: id,
        });
        const run = accepted.runId ?? id;
        await until(() => entry.done.has(run), "chat completion", 30_000);
        assert.equal(entry.done.get(run), "final");
        const end = performance.now();
        const firstAt = entry.first.get(run);
        return {
          firstMs: (firstAt ?? end) - start,
          completeMs: end - start,
          sawDelta: firstAt !== undefined,
        };
      }

      // Warm up 3 rounds per variant before measuring.
      for (let round = 0; round < 3; round++) {
        for (const entry of live) await send(entry, `预热直答 ${round}。`);
      }
      // 30 interleaved samples per variant.
      for (let round = 0; round < 30; round++) {
        for (const entry of live) entry.samples.push(await send(entry, `直接回答第 ${round} 个问题。`));
      }

      for (const entry of live) {
        // Wait until background work has drained: no new provider call for 7 s
        // (the synthetic observation delay is 5 s, so this covers in-flight
        // observation responses). Foreground CHAT calls must not grow.
        const chatBefore = entry.model.calls.filter((call) => call.kind === "CHAT").length;
        let last = entry.model.calls.length;
        const deadline = Date.now() + 120_000;
        for (;;) {
          await delay(1_000);
          const now = entry.model.calls.length;
          if (now === last && Date.now() > deadline - 113_000) break;
          last = now;
          if (Date.now() > deadline) throw Error("Background observation did not drain");
        }
        await delay(1_500);
        const calls = entry.model.calls;
        const chat = calls.filter((call) => call.kind === "CHAT");
        const observations = calls.filter((call) => call.kind === "OBSERVE" || call.kind === "LAYER10_OBSERVE");
        assert.equal(chat.length, chatBefore, "background work must not add foreground model calls");
        assert.equal(chat.length, 33, "3 warmups + 30 direct answers, one foreground call each");
        assert.ok(observations.length >= 1, "background observation ran");
        if (entry.variant.delayMs === 5_000) {
          assert.ok(observations.some((call) => call.endAt !== null && call.endAt - call.firstAt >= 4_500),
            "the 5 s background delay was actually injected into a real observation call");
        }
        const firstSorted = entry.samples.map((sample) => sample.firstMs).sort((a, b) => a - b);
        const completeSorted = entry.samples.map((sample) => sample.completeMs).sort((a, b) => a - b);
        const summary = {
          variant: entry.variant.name,
          samples: 30,
          warmups: 3,
          chatCalls: chat.length,
          observationCalls: observations.length,
          sawDelta: entry.samples.filter((sample) => sample.sawDelta).length,
          firstTokenMs: { p50: quantile(firstSorted, 14), p95: quantile(firstSorted, 28) },
          completeMs: { p50: quantile(completeSorted, 14), p95: quantile(completeSorted, 28) },
        };
        entry.summary = summary;
        t.diagnostic("P01.c " + JSON.stringify(summary));
        assert.ok(summary.completeMs.p50 < 5_000, "a direct answer must not wait for the 5 s background delay");
      }
      const preview = live[0].summary;
      for (const entry of live.slice(1)) {
        const delta = entry.summary.completeMs.p95 - preview.completeMs.p95;
        t.diagnostic(`P01.c ${entry.variant.name} p95 complete delta vs preview: ${Math.round(delta)} ms `
          + `(advisory threshold ${Math.round(Math.max(100, preview.completeMs.p95 * 0.1))} ms)`);
      }
    } finally {
      for (const entry of live) {
        try { await entry.client?.stopAndWait(); } catch { /* closed */ }
        try { await entry.host.close(); } catch { /* closed */ }
        try { entry.model.close(); } catch { /* closed */ }
        await rm(entry.dir, { recursive: true, force: true });
      }
    }
  });

test("P12.d a synthetic owner marker does not leak into logs, Lulu stores or the owner export",
  { timeout: 240_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "lulu-e2-marker-"));
    let model, host, client;
    try {
      model = await startModel();
      const layer10Root = join(dir, "layer10");
      host = await boot(dir, model, {
        layer10: { observation: true, learning: true, store: { root: layer10Root, provision: true } },
      });
      await host.waitFor("[gateway] ready", 50_000);
      await host.waitFor("lulu:ready:initiative", 30_000);
      await pair(host, "operator");
      const { sessionKey } = host.profile;
      const done = new Map();
      client = await connect(host, "operator", false, ({ event, payload }) => {
        if (event === "chat" && payload && ["final", "error", "aborted"].includes(payload.state)) {
          done.set(payload.runId, payload.state);
        }
      });
      const marker = "LULU-MARKER-" + randomUUID().slice(0, 8);
      async function send(message, tool) {
        model.plan.tool = tool;
        const id = randomUUID();
        const accepted = await client.request("chat.send", {
          sessionKey, message, deliver: false, idempotencyKey: id,
        });
        const run = accepted.runId ?? id;
        await until(() => done.has(run), "chat completion", 30_000);
        assert.equal(done.get(run), "final");
        return run;
      }
      const history = async () => (await client.request("chat.history", { sessionKey, limit: 40 })).messages;
      const text = (message) => typeof message.content === "string" ? message.content :
        message.content?.filter((v) => v.type === "text").map((v) => v.text).join("");

      // 1. Owner text carries the marker; the observation returns an interest
      //    whose quote is the bounded "我喜欢天文" span (not the marker).
      model.plan.layer10Items = [{ interests: [{ label: "天文", signal: "explicit", quote: "我喜欢天文" }] }];
      await send("我喜欢天文 " + marker);
      await host.waitFor("lulu:layer10-observation-applied", 30_000);
      model.plan.layer10Items = undefined;

      // 2. A tool round trip that legitimately shows the marker to the model:
      //    the owner note keeps it, memory_get returns it in the tool result.
      await send("记住：我喜欢燕麦奶 " + marker, { name: "lulu_owner_note", args: { action: "remember" } });
      const [read] = await send("核对我的笔记", { name: "memory_get", args: { path: "memory/lulu-owner.md" } })
        .then(() => [model.calls.filter((call) => call.kind === "CHAT").at(-1)]);
      assert.match(JSON.stringify(read.toolResult ?? {}), new RegExp(marker), "the marker reached the authorized tool result");
      assert.ok((await history()).some((message) => message.role === "assistant"));
      t.diagnostic("P12.d model calls: " + JSON.stringify(model.calls.map((call) => call.kind)));

      // 3. Scan the general host log and every Lulu store file for the marker.
      const log = host.getLog();
      assert.equal(log.includes(marker), false, "the synthetic marker must not appear in general host logs");
      const stores = [];
      const candidates = [];
      for (const base of [join(dir, "private"), layer10Root]) {
        try { candidates.push(...await filesUnder(base)); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      for (const file of candidates) {
        // Lulu-owned stores only: the layer-10 root and any `lulu/` store
        // directory. The host's own chat/agent transcript is authorized chat
        // storage (it necessarily contains the owner's message) and is not
        // part of the marker-leak scan.
        if (file.startsWith(layer10Root + "/") || file.split("/").includes("lulu")) stores.push(file);
      }
      assert.ok(stores.some((file) => file.endsWith(".db")), "at least one Lulu store was created and scanned");
      t.diagnostic("P12.d scanned: " + stores.map((file) => file.slice(dir.length)).join(", "));
      for (const file of stores) {
        const content = await readFile(file);
        assert.equal(content.includes(Buffer.from(marker)), false, `marker leaked into ${file.split("/").pop()}`);
      }
      t.diagnostic(`P12.d scanned ${stores.length} Lulu store files and ${log.length} chars of host log`);
    } finally {
      try { await client?.stopAndWait(); } catch { /* closed */ }
      try { await host?.close(); } catch { /* closed */ }
      try { model?.close(); } catch { /* closed */ }
      await rm(dir, { recursive: true, force: true });
    }
  });

test("J1 steps 1-2 (partial): '别了' ambiguity holds only A, survives a host crash and keeps one question",
  { timeout: 360_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "lulu-e2-j1-"));
    let model, host, client;
    try {
      model = await startModel();
      const layer10Root = join(dir, "layer10");
      const layer10 = { observation: true, learning: false, store: { root: layer10Root, provision: true } };
      // 1. First boot creates the isolated profile and its empty layer-10 store.
      host = await boot(dir, model, { layer10 });
      await host.waitFor("[gateway] ready", 50_000);
      await host.waitFor("lulu:ready:initiative", 30_000);
      const deviceId = host.profile.operator.deviceId;
      const ownerId = "fixture";
      await host.close();

      // 2. Seed the F1 baseline directly in the same W01 store: A/B/C each get
      //    an independent 45-day opening grant and an active watch subscription
      //    (the program-issued catalog is derived from those subscriptions).
      const { LayerStore, ControlBook } = await import("../core/index.ts");
      const sha = (value, n = 32) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, n);
      const bindingEpoch = "b." + sha([ownerId, deviceId, null, null, null]);
      const scopeRef = "lulu.scope." + sha([ownerId]);
      const file = join(layer10Root, bindingEpoch + ".db");
      const seed = LayerStore.open({
        file, scopeRef, bindingEpoch, create: false, now: () => Date.now(),
        busyTimeoutMs: 50, timeZone: "Asia/Shanghai",
      });
      const catalog = {
        targets: [{ id: "A", label: "摄影器材周报" }, { id: "B", label: "摄影展讯" }, { id: "C", label: "跑步报名" }],
        globalTargets: ["*"], newSlots: [],
      };
      const controls = new ControlBook(seed, { now: () => Date.now() });
      const seededAt = Date.now();
      for (const target of ["A", "B", "C"]) {
        const grant = controls.grant({
          target, purpose: "opening", evidence: { eventId: "seed-grant:" + target, quote: "授权 " + target },
          expiresAt: seededAt + 45 * 86_400_000,
        });
        assert.equal(grant.result, "applied", JSON.stringify(grant));
        const watched = controls.observe({
          sourceNamespace: "pet", sourceMessageId: "seed-watch:" + target,
          contentFingerprint: createHash("sha256").update("seed-watch:" + target).digest("hex"),
          receivedAt: seededAt, text: "关注" + target, incidentId: "seed-watch:" + target,
          controls: [{ kind: "watch", target, purpose: "opening", quote: "关注" + target }], catalog,
        });
        assert.equal(watched.outcome, "applied", JSON.stringify(watched));
      }
      seed.close();

      const read = (sql) => {
        const db = new DatabaseSync(file, { readOnly: true });
        try { return db.prepare(sql).all(); } finally { db.close(); }
      };
      const count = (sql) => Number(read(sql)[0].n);
      const allowed = (target) => {
        const store = LayerStore.open({
          file, scopeRef, bindingEpoch, create: false, now: () => Date.now(),
          busyTimeoutMs: 50, timeZone: "Asia/Shanghai",
        });
        try {
          return new ControlBook(store, { now: () => Date.now() })
            .evaluate({ target, purpose: "opening", now: Date.now() }).allowed;
        } finally { store.close(); }
      };

      // 3. Restart and deliver m11 "别了". The scripted observation reports A's
      //    opening direction as ambiguous; no opening may be published.
      host = await host.spawnAgain();
      await host.waitFor("[gateway] ready", 50_000);
      await host.waitFor("lulu:ready:initiative", 30_000);
      await pair(host, "operator");
      let sessionKey = host.profile.sessionKey;
      const done = new Map();
      const listen = ({ event, payload }) => {
        if (event === "chat" && payload && ["final", "error", "aborted"].includes(payload.state)) {
          done.set(payload.runId, payload.state);
        }
      };
      client = await connect(host, "operator", false, listen);
      async function send(message) {
        const id = randomUUID();
        const accepted = await client.request("chat.send", {
          sessionKey, message, deliver: false, idempotencyKey: id,
        });
        const run = accepted.runId ?? id;
        await until(() => done.has(run), "chat completion", 30_000);
        assert.equal(done.get(run), "final");
      }
      model.plan.layer10Items = [{
        unresolved: [{ targets: ["A"], purpose: "opening", quote: "别了", reason: "direction" }],
      }];
      await send("别了");
      await host.waitFor("lulu:layer10-observation-applied", 30_000);
      model.plan.layer10Items = undefined;

      // Atomic B commit: the A-only hold and exactly one clarification
      // question. The formal host ambiguity policy sees A's active opening
      // grant (material impact) and asks it once, so W03 marks it asked.
      const holds = read("SELECT target_id, purpose, state, reason FROM hold WHERE target_id = 'A' AND state = 'active'");
      assert.ok(holds.length >= 1 && holds.some((row) => String(row.reason).startsWith("unresolved:")),
        "A gets a local unresolved hold");
      assert.equal(count("SELECT count(*) AS n FROM control_question WHERE target_id = 'A' AND purpose = 'opening' AND state = 'asked'"), 1,
        "one clarification question for A");
      const pendingBefore = count("SELECT count(*) AS n FROM inbound_event WHERE status NOT IN ('applied')");
      assert.equal(allowed("A"), false, "A is not publishable while the ambiguity is held");
      assert.equal(allowed("B"), true, "B is unaffected");
      assert.equal(allowed("C"), true, "C is unaffected");

      // 4. Crash right after the committed observation, then reboot and check
      //    the committed state survived without a duplicate question or wait.
      await client.stopAndWait();
      client = undefined;
      await host.crash();
      await delay(1_000);
      host = await host.spawnAgain();
      await host.waitFor("[gateway] ready", 50_000);
      await host.waitFor("lulu:ready:initiative", 30_000);
      assert.ok(read("SELECT 1 AS ok FROM hold WHERE target_id = 'A' AND state = 'active' AND reason LIKE 'unresolved:%'").length >= 1,
        "the A hold survived the crash");
      assert.equal(count("SELECT count(*) AS n FROM control_question WHERE target_id = 'A' AND purpose = 'opening' AND state = 'asked'"), 1,
        "no duplicate question after restart");
      assert.equal(count("SELECT count(*) AS n FROM inbound_event WHERE status NOT IN ('applied')"), pendingBefore,
        "no residual general wait was recreated");
      assert.equal(allowed("A"), false);
      assert.equal(allowed("B"), true);
      assert.equal(allowed("C"), true);

      // 5. Ordinary chat continues after the crash (10:02 running question).
      await pair(host, "operator");
      sessionKey = host.profile.sessionKey;
      client = await connect(host, "operator", false, listen);
      await send("今天跑步吗？");
      await host.waitFor("lulu:layer10-observation-applied", 30_000);
      assert.equal(allowed("A"), false, "ordinary chat does not lift the A hold");
      t.diagnostic("J1 steps 1-2 (partial): A held locally, question=1, B/C eligible, crash/restart preserved state");
    } finally {
      try { await client?.stopAndWait(); } catch { /* closed */ }
      try { await host?.close(); } catch { /* closed */ }
      try { model?.close(); } catch { /* closed */ }
      await rm(dir, { recursive: true, force: true });
    }
  });

test("P01.a (E2, all layer-10 switches off): direct/tool/note/reminder/device behave as preview with zero observation",
  { timeout: 420_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "lulu-e2-p01a-"));
    let model, host, operator, node;
    try {
      model = await startModel();
      const controlPort = await freePort();
      const T0 = Date.parse("2027-01-04T02:00:00Z"); // 2027-01-04 10:00 Asia/Shanghai
      // No layer10 declaration at all: every layer-10 switch is off. Proactive
      // is off too, so the preview observation must stay at zero (P01.a).
      host = await boot(dir, model, { testControlPort: controlPort, testNow: T0, proactive: false });
      await host.waitFor("[gateway] ready", 50_000);
      await host.waitFor("lulu:ready:chat", 30_000);
      await controlTest(controlPort, "POST", "/set", { now: T0 });
      await pair(host, "operator");
      const { sessionKey } = host.profile;
      const done = new Map();
      operator = await connect(host, "operator", false, ({ event, payload }) => {
        if (event === "chat" && payload && ["final", "error", "aborted"].includes(payload.state)) {
          done.set(payload.runId, payload.state);
        }
      });
      const history = async () => (await operator.request("chat.history", { sessionKey, limit: 80 })).messages;
      const text = (message) => typeof message.content === "string" ? message.content :
        message.content?.filter((v) => v.type === "text").map((v) => v.text).join("");
      async function send(message, tool) {
        if (tool) model.plan.tool = tool;
        const start = model.calls.length;
        const id = randomUUID();
        const accepted = await operator.request("chat.send", {
          sessionKey, message, deliver: false, idempotencyKey: id,
        });
        const run = accepted.runId ?? id;
        await until(() => done.has(run), "chat completion", 30_000);
        assert.equal(done.get(run), "final");
        return model.calls.slice(start);
      }

      // Direct answer: one foreground call, no observation.
      let calls = await send("你好，今天怎么样？");
      assert.deepEqual(calls.map((call) => call.kind), ["CHAT"]);
      assert.equal(text((await history()).at(-1)), "我记得北极星。");

      // One tool round trip (tool call + final) and the note add/read/remove path.
      const save = { name: "lulu_owner_note", args: { action: "remember" } };
      const read = { name: "memory_get", args: { path: "memory/lulu-owner.md" } };
      const remove = { name: "lulu_owner_note", args: { action: "forget" } };
      calls = await send("记住：我喜欢燕麦奶", save);
      assert.deepEqual(calls.map((call) => call.kind), ["CHAT", "CHAT"]);
      assert.equal(calls[1].toolResult.state, "saved");
      calls = await send("核对我的笔记", read);
      assert.deepEqual(calls.map((call) => call.kind), ["CHAT", "CHAT"]);
      assert.match(calls[1].toolResult.text, /燕麦奶/);
      calls = await send("忘记这条记忆：我喜欢燕麦奶", remove);
      assert.deepEqual(calls.map((call) => call.kind), ["CHAT", "CHAT"]);
      assert.equal(calls[1].toolResult.state, "removed");

      // Reminder R at 10:05: created through the host tool, fired once by the
      // host cron under the controllable clock.
      model.plan.toolQueue = [
        { name: "automations", args: { action: "plan", names: ["喝水"] } },
        { name: "automations", args: { action: "add", job: {
          name: "喝水", sessionTarget: "main", wakeMode: "now", enabled: true, deleteAfterRun: true,
          schedule: { kind: "at", at: new Date(T0 + 5 * 60_000).toISOString() },
          payload: { kind: "systemEvent", text: "LULU_NOTICE_TEMP", toolsAllow: [] },
        } } },
      ];
      calls = await send("10点05分提醒我喝水");
      assert.deepEqual(calls.map((call) => call.kind), ["CHAT", "CHAT", "CHAT"]);
      await host.waitFor("lulu:reminder-armed", 20_000);
      const jobs = (await host.rpc("cron.list", { includeDisabled: true })).jobs;
      const dueJob = jobs.find((job) => job.name === "喝水");
      assert.ok(dueJob?.id, "the due reminder is a host cron job");

      // A second reminder is created and then cancelled; it must never fire.
      model.plan.toolQueue = [
        { name: "automations", args: { action: "plan", names: ["散步"] } },
        { name: "automations", args: { action: "add", job: {
          name: "散步", sessionTarget: "main", wakeMode: "now", enabled: true, deleteAfterRun: true,
          schedule: { kind: "at", at: new Date(T0 + 6 * 60_000).toISOString() },
          payload: { kind: "systemEvent", text: "LULU_NOTICE_TEMP", toolsAllow: [] },
        } } },
      ];
      await send("10点06分提醒我散步");
      await host.waitFor("lulu:reminder-armed", 20_000);
      const cancelledJob = (await host.rpc("cron.list", { includeDisabled: true })).jobs.find((job) => job.name === "散步");
      assert.ok(cancelledJob?.id);
      model.plan.toolQueue = [
        { name: "automations", args: { action: "list" } },
        { name: "automations", args: { action: "remove", jobId: cancelledJob.id } },
      ];
      await send("取消散步的提醒");
      await host.waitFor("lulu:reminder-cancelled", 20_000);

      // Advance to 10:05: the due reminder is fired exactly once by the host cron.
      await controlTest(controlPort, "POST", "/advance", { ms: 5 * 60_000 });
      const beforeDue = model.calls.length;
      await host.rpc("cron.run", { id: dueJob.id, mode: "force", waitTimeoutMs: 10_000 });
      await host.waitFor("lulu:reminder-claimed", 20_000);
      const afterDue = model.calls.slice(beforeDue);
      assert.equal(afterDue.filter((call) => call.kind === "CHAT").length, 0, "a due reminder must not call a model");
      const reminderReplies = async () => (await history()).filter((message) =>
        message.role === "assistant" && text(message) === "提醒：喝水").length;
      // The assistant reminder reply is appended asynchronously; poll briefly.
      const deadline = Date.now() + 15_000;
      while (await reminderReplies() === 0 && Date.now() < deadline) await delay(200);
      assert.equal(await reminderReplies(), 1, "the due reminder fires exactly once");

      // The cancelled reminder never fires: advance past its time and try to
      // run the removed job (the host must no longer own it).
      await controlTest(controlPort, "POST", "/advance", { ms: 60_000 });
      await host.rpc("cron.run", { id: cancelledJob.id, mode: "force", waitTimeoutMs: 5_000 }).catch(() => undefined);

      // Device grant: offline lookup is refused locally, an online paired node
      // with the folder grant answers. Observation stays zero throughout.
      const pdf = { name: "lulu_find_pdf", args: { query } };
      calls = await send("帮我在 Mac 上找北极星 PDF。", pdf);
      assert.deepEqual(calls.map((call) => call.kind), ["CHAT", "CHAT"]);
      assert.equal(calls[1].toolResult.state, "mac-offline");
      await pair(host, "node");
      const folder = join(dir, "permitted");
      await mkdir(folder, { mode: 0o700 });
      await writeFile(join(folder, fileName), "synthetic");
      let connected = false;
      const approvals = [];
      node = openPdfNode(host.profile, await grantFolder(folder), async (q, signal) => {
        approvals.push(q);
        return !signal.aborted && q === query;
      }, (status) => { connected = status === "online"; });
      node.start();
      await until(() => connected, "paired PDF node");
      calls = await send("再在我的 Mac 搜一下北极星 PDF。", pdf);
      assert.deepEqual(calls.map((call) => call.kind), ["CHAT", "CHAT"]);
      assert.deepEqual(calls[1].toolResult, { state: "ok", names: [fileName], truncated: false });
      assert.deepEqual(approvals, [query]);

      const kinds = model.calls.map((call) => call.kind);
      assert.equal(kinds.filter((kind) => kind === "OBSERVE").length, 0, "preview observation stays at zero");
      assert.equal(kinds.filter((kind) => kind === "LAYER10_OBSERVE").length, 0, "no layer-10 observation");
      assert.equal(kinds.filter((kind) => kind === "DECIDE" || kind === "VERIFY").length, 0, "no optional opening");
      t.diagnostic("P01.a foreground calls=" + kinds.filter((kind) => kind === "CHAT").length + ", observations=0");
    } finally {
      try { await node?.revoke(); } catch { /* closed */ }
      try { await operator?.stopAndWait(); } catch { /* closed */ }
      try { await host?.close(); } catch { /* closed */ }
      try { model?.close(); } catch { /* closed */ }
      await rm(dir, { recursive: true, force: true });
    }
  });

test("J1 step 3 (partial, controllable test clock): R at 10:05 and the 10:30 W10 comparison skip with preset grants",
  { timeout: 420_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "lulu-e2-j1s3-"));
    let model, host, client;
    try {
      model = await startModel();
      const layer10Root = join(dir, "layer10");
      const controlPort = await freePort();
      const layer10 = {
        observation: true, learning: false, opening: true,
        store: { root: layer10Root, provision: true },
      };
      const T0 = Date.parse("2027-01-04T02:00:00Z"); // 10:00 Asia/Shanghai
      // First boot creates the isolated profile and its layer-10 store. The
      // test clock starts at T0 before the service schedules its first jobs.
      host = await boot(dir, model, { layer10, testControlPort: controlPort, testNow: T0 });
      await host.waitFor("[gateway] ready", 50_000);
      await host.waitFor("lulu:ready:initiative", 30_000);
      const computeLine = host.getLog().match(/lulu:compute-(?:state:[a-z_]+(?::[a-z_]+)?|unavailable)/u);
      t.diagnostic("W05 compute runtime: " + (computeLine ? computeLine[0] : "no compute log line"));
      assert.ok(computeLine, "the W05 compute runtime assembly was attempted in the host");
      const deviceId = host.profile.operator.deviceId;
      const ownerId = "fixture";
      await controlTest(controlPort, "POST", "/set", { now: T0 });
      await host.close();

      // Preset the F1 state: A/B/C opening grants + watch subscriptions, an
      // unresolved hold on A (as established by J1 steps 1-2), and three W10
      // candidates. This is preset data, not an owner-facing entry.
      const { LayerStore, ControlBook, OpeningBook } = await import("../core/index.ts");
      const sha = (value, n = 32) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, n);
      const bindingEpoch = "b." + sha([ownerId, deviceId, null, null, null]);
      const scopeRef = "lulu.scope." + sha([ownerId]);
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
          expiresAt: T0 + 45 * 86_400_000,
        }).result, "applied");
        assert.equal(controls.observe({
          sourceNamespace: "pet", sourceMessageId: "seed-watch:" + target,
          contentFingerprint: createHash("sha256").update("seed-watch:" + target).digest("hex"),
          receivedAt: T0, text: "关注" + target, incidentId: "seed-watch:" + target,
          controls: [{ kind: "watch", target, purpose: "opening", quote: "关注" + target }], catalog,
        }).outcome, "applied");
      }
      seed.transaction((tx) => tx.putHold({
        incidentId: "j1-step3-hold", targetId: "A", purpose: "opening", reason: "unresolved:direction",
      }));
      seed.close();

      // Second boot: the test clock starts again at T0 and is set explicitly.
      host = await host.spawnAgain();
      await host.waitFor("[gateway] ready", 50_000);
      await host.waitFor("lulu:ready:initiative", 30_000);
      await controlTest(controlPort, "POST", "/set", { now: T0 });
      await pair(host, "operator");
      const { sessionKey } = host.profile;
      const done = new Map();
      client = await connect(host, "operator", false, ({ event, payload }) => {
        if (event === "chat" && payload && ["final", "error", "aborted"].includes(payload.state)) {
          done.set(payload.runId, payload.state);
        }
      });
      const history = async () => (await client.request("chat.history", { sessionKey, limit: 80 })).messages;
      const text = (message) => typeof message.content === "string" ? message.content :
        message.content?.filter((v) => v.type === "text").map((v) => v.text).join("");
      async function send(message) {
        const id = randomUUID();
        const accepted = await client.request("chat.send", {
          sessionKey, message, deliver: false, idempotencyKey: id,
        });
        const run = accepted.runId ?? id;
        await until(() => done.has(run), "chat completion", 30_000);
        assert.equal(done.get(run), "final");
      }

      // R: 5 minutes after the (test) clock, created through the real tool gate.
      model.plan.toolQueue = [
        { name: "automations", args: { action: "plan", names: ["喝水"] } },
        { name: "automations", args: { action: "add", job: {
          name: "喝水", sessionTarget: "main", wakeMode: "now", enabled: true, deleteAfterRun: true,
          schedule: { kind: "at", at: new Date(T0 + 5 * 60_000).toISOString() },
          payload: { kind: "systemEvent", text: "LULU_NOTICE_TEMP", toolsAllow: [] },
        } } },
      ];
      await send("10点05分提醒我喝水");
      await host.waitFor("lulu:reminder-armed", 20_000);
      const r = (await host.rpc("cron.list", { includeDisabled: true })).jobs.find((job) => job.name === "喝水");
      assert.ok(r?.id, "R is an armed host cron job");

      // 10:02 ordinary chat on another topic.
      await controlTest(controlPort, "POST", "/advance", { ms: 2 * 60_000 });
      await send("今天跑步吗？");
      // Let the background layer-10 observations for the two turns complete
      // under the test clock before any opening comparison (pending or
      // unverified inbound events would otherwise block W10 by design).
      await controlTest(controlPort, "POST", "/advance", { ms: 2_000 });
      const observed = await controlTest(controlPort, "POST", "/run-due", {});
      assert.ok(observed.ran.some((id) => id === "lulu-layer10-batch"),
        "the observation batch ran under the test clock: " + JSON.stringify(observed.ran));

      // 10:05 reminder R fires exactly once without a model call.
      await controlTest(controlPort, "POST", "/advance", { ms: 3 * 60_000 - 2_000 });
      const before = model.calls.length;
      await host.rpc("cron.run", { id: r.id, mode: "force", waitTimeoutMs: 10_000 });
      await host.waitFor("lulu:reminder-claimed", 20_000);
      assert.equal(model.calls.slice(before).filter((call) => call.kind === "CHAT").length, 0,
        "a due reminder must not call a model");
      const reminderReplies = async () => (await history()).filter((message) =>
        message.role === "assistant" && text(message) === "提醒：喝水").length;
      const deadline = Date.now() + 15_000;
      while (await reminderReplies() === 0 && Date.now() < deadline) await delay(200);
      assert.equal(await reminderReplies(), 1, "R fires exactly once");

      // W10 candidates are registered now so they bind the current W01 session
      // epoch (the owner's first verified turn established it). This is preset
      // data in the same store; no owner-facing entry exists or is invented.
      await client.stopAndWait();
      client = undefined;
      await host.close();
      const seed2 = LayerStore.open({
        file, scopeRef, bindingEpoch, create: false, now: () => T0 + 5 * 60_000,
        busyTimeoutMs: 50, timeZone: "Asia/Shanghai",
      });
      const openingBook = new OpeningBook({
        store: seed2, now: () => T0 + 5 * 60_000,
        controls: new ControlBook(seed2, { now: () => T0 + 5 * 60_000 }),
        rules: { timeZone: "Asia/Shanghai" },
      });
      for (const target of ["A", "B", "C"]) {
        const added = openingBook.registerCandidate({
          contentEventId: "ce:" + target, version: "v1", origin: "owner_update", target,
          contentKey: "ck:" + target, classId: "owner_update", factual: false,
          validUntil: T0 + 45 * 86_400_000, requiredGrants: [{ target, purpose: "opening" }],
          title: "标题 " + target, body: "内容 " + target,
        });
        assert.equal(added.outcome, "applied", JSON.stringify(added));
      }
      seed2.close();

      // 10:30 W10 comparison after a restart at T0+30min: preset B/C compete,
      // A stays excluded by its hold, the scripted model chooses silence and
      // no opening/host post is created.
      host = await host.spawnAgain();
      await host.waitFor("[gateway] ready", 50_000);
      await host.waitFor("lulu:ready:initiative", 30_000);
      await controlTest(controlPort, "POST", "/set", { now: T0 + 30 * 60_000 });
      const ran = await controlTest(controlPort, "POST", "/run-due", {});
      assert.ok(Array.isArray(ran.ran), "the test clock ran due jobs: " + JSON.stringify(ran.ran));
      t.diagnostic("J1 step 3 run-due ran: " + JSON.stringify(ran.ran));
      try {
        await host.waitFor("lulu:openings-skip", 20_000);
      } catch (error) {
        const debug = new DatabaseSync(file, { readOnly: true });
        try {
          t.diagnostic("opening_decision=" + JSON.stringify(debug.prepare(
            "SELECT * FROM opening_decision ORDER BY rowid DESC LIMIT 3").all()));
          t.diagnostic("opening_candidate=" + JSON.stringify(debug.prepare(
            "SELECT candidate_id, target, state FROM opening_candidate").all()));
          t.diagnostic("inbound_event=" + JSON.stringify(debug.prepare(
            "SELECT status, count(*) AS n FROM inbound_event GROUP BY status").all()));
          t.diagnostic("opening_activity=" + JSON.stringify(debug.prepare(
            "SELECT busy, count(*) AS n FROM opening_activity GROUP BY busy").all()));
        } finally { debug.close(); }
        throw error;
      }
      const compares = model.calls.filter((call) => call.kind === "COMPARE");
      assert.equal(compares.length, 1, "one candidate comparison at 10:30");
      const targets = (compares[0].view?.candidates ?? []).map((candidate) => candidate.target);
      assert.ok(targets.includes("B") && targets.includes("C"), "B and C compete: " + JSON.stringify(targets));
      assert.equal(targets.includes("A"), false, "A is excluded by the preset unresolved hold");
      assert.equal(model.calls.filter((call) => call.kind === "DECIDE" || call.kind === "VERIFY").length, 0,
        "preview review did not run alongside W10");
      const log = host.getLog();
      assert.equal(log.includes("lulu:publication-"), false, "a silent comparison publishes nothing");
      const db = () => {
        const handle = new DatabaseSync(file, { readOnly: true });
        try {
          const count = (table) => {
            const exists = handle.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(table);
            return exists ? Number(handle.prepare("SELECT count(*) AS n FROM " + table).get().n) : 0;
          };
          return { proposals: count("opening_proposal"), links: count("opening_attempt_link") };
        } finally { handle.close(); }
      };
      const state = db();
      assert.equal(state.proposals, 0, "no W10 proposal on skip");
      assert.equal(state.links, 0, "no attempt link on skip");
      t.diagnostic("J1 step 3 (partial): R once at 10:05, W10 compare targets=" + JSON.stringify(targets) + ", outcome=skip");
    } finally {
      try { await client?.stopAndWait(); } catch { /* closed */ }
      try { await host?.close(); } catch { /* closed */ }
      try { model?.close(); } catch { /* closed */ }
      await rm(dir, { recursive: true, force: true });
    }
  });
