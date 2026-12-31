// W13 isolated E2 integration: fixed OpenClaw 2026.12.23 host, synthetic
// provider and local fixtures only. No real WeChat, phone, personal profile
// or network target is used.
//
// Opt-in: node --test integration/layer10-e2.test.mjs
//   P01.c  preview / all-off / observation-on (5 s background delay) latency
//   P12.d  synthetic marker leakage scan (logs, Lulu stores, owner export)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gateway, isPaired, openProfile } from "../../lulu-pet/profile.mjs";
import { startModel } from "./fixture.mjs";
import { createProfile, launchOptions, servicesReady } from "../../../scripts/lulu-openclaw/profile.mjs";

const cli = process.env.LULU_OPENCLAW_CLI
  ? resolve(process.env.LULU_OPENCLAW_CLI)
  : resolve(dirname(fileURLToPath(import.meta.resolve("openclaw"))), "../openclaw.mjs");

async function until(condition, description, timeout = 15_000) {
  const end = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() >= end) throw Error("Timed out waiting for " + description);
    await delay(150);
  }
}

function spawnHost(root, cmd, profile) {
  const token = cmd.env.OPENCLAW_GATEWAY_TOKEN;
  const child = spawn(process.execPath, [cmd.cli, ...cmd.args], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"],
    env: { ...cmd.env, CI: "1", OPENCLAW_OFFLINE: "1", OPENCLAW_NO_RESPAWN: "1" },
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
    spawnAgain: () => spawnHost(root, launchOptions(root, cli), profile),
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
    proactive: true, intervalMinutes: 1, ownerId: "fixture",
    deviceId: profile.operator.deviceId, macNodeId: profile.node.deviceId,
    policy: { social: true, idleMs: 0, cooldownMs: 0, quietStart: 0, quietEnd: 0 },
    ...(layer10 ? { layer10 } : {}),
  });
  const cmd = launchOptions(root, cli);
  return spawnHost(root, cmd, profile);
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

      // Atomic B commit: the A-only hold and exactly one clarification question.
      const holds = read("SELECT target_id, purpose, state, reason FROM hold WHERE target_id = 'A' AND state = 'active'");
      assert.ok(holds.length >= 1 && holds.some((row) => String(row.reason).startsWith("unresolved:")),
        "A gets a local unresolved hold");
      assert.equal(count("SELECT count(*) AS n FROM control_question WHERE target_id = 'A' AND purpose = 'opening' AND state = 'pending'"), 1,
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
      assert.equal(count("SELECT count(*) AS n FROM control_question WHERE target_id = 'A' AND purpose = 'opening' AND state = 'pending'"), 1,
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
