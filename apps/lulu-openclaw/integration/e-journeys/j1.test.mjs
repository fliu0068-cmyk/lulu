// L10-0101-E step 4 / W13 continuous J1 (E2): one isolated profile, one
// LayerStore, one binding/session/clock timeline through all four steps.
// Synthetic fixed OpenClaw 2026.12.23 host + loopback scripted model only.
// No real model/API/network, WeChat, phone or personal data is used.
//
// Steps on the SAME fixture (no reseed, no clear, no renumber):
//   1. 10:00 "别了" -> A local unresolved hold, exactly one question, B/C free.
//   2. SIGKILL after the committed observation, restart -> state survives,
//      ordinary chat does not lift A.
//   3. 10:02 running chat, 10:05 reminder R once, 10:30 candidate compare:
//      A excluded, B/C compete, scripted silence -> no proposal/attempt.
//   4. next day natural re-raise after R fired, then 30 days with no applied
//      clear answer -> A still held, still one question. The locked host omits
//      the completed-turn anchor after the reminder assistant entry; Lulu's
//      narrow anchorless fallback verifies the successful assistant stop,
//      owner provenance, run/session identity and live session generation,
//      then runs the normal layer-10 observation. The natural unclear answer
//      is applied as held (A stays restricted), the inbound is applied, the
//      pending-input block clears, and B/C remain independently usable.
//
// The A/B/C grants, watches and W10 candidates are preset fixture data in the
// exact host store before this single run; no product owner entry exists for
// those (reported as fixture preset, not owner-facing).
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
import { gateway, isPaired, openProfile } from "../../../lulu-pet/profile.mjs";
import { startModel } from "../fixture.mjs";
import { createProfile, launchOptions, servicesReady } from "../../../../scripts/lulu-openclaw/profile.mjs";

const cli = process.env.LULU_OPENCLAW_CLI
  ? resolve(process.env.LULU_OPENCLAW_CLI)
  : resolve(dirname(fileURLToPath(import.meta.resolve("openclaw"))), "../openclaw.mjs");
const runCli = promisify(execFile);
const OWNER = "fixture";
const T0 = Date.parse("2027-01-04T02:00:00Z"); // 10:00 Asia/Shanghai
const DAY = 86_400_000;
const HOLDS = 45 * DAY;
const MINUTE = 60_000;
const sha = (value, n = 32) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, n);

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

function spawnHost(root, cmd, profile, extraEnv = {}) {
  const token = cmd.env.OPENCLAW_GATEWAY_TOKEN;
  const child = spawn(process.execPath, [cmd.cli, ...cmd.args], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"],
    env: { ...cmd.env, CI: "1", OPENCLAW_OFFLINE: "1", OPENCLAW_NO_RESPAWN: "1", ...extraEnv },
  });
  let log = "";
  for (const output of [child.stdout, child.stderr]) {
    output.setEncoding("utf8").on("data", (part) => { log = (log + part).slice(-400_000); });
  }
  const stopped = once(child, "exit");
  const closed = () => child.exitCode !== null || child.signalCode !== null;
  return {
    profile, token, root,
    getLog: () => log,
    async rpc(name, params = {}) {
      const result = await runCli(process.execPath, [cmd.cli, "gateway", "call", name,
        "--params", JSON.stringify(params), "--json", "--timeout", "15000"], {
        cwd: root, env: { ...cmd.env, CI: "1", OPENCLAW_OFFLINE: "1", ...extraEnv },
        timeout: 25_000, maxBuffer: 4 * 1024 * 1024,
      });
      return JSON.parse(result.stdout);
    },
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

function reader(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  const exists = (table) => !!db.prepare(
    "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(table);
  return {
    all: (sql, ...params) => { try { return db.prepare(sql).all(...params); } catch { return []; } },
    row: (sql, ...params) => { try { return db.prepare(sql).get(...params); } catch { return undefined; } },
    count: (table, where = "1 = 1", ...params) => exists(table)
      ? Number(db.prepare("SELECT count(*) AS n FROM " + table + " WHERE " + where).get(...params).n) : 0,
    close: () => db.close(),
  };
}

test("E2 J1 continuous: '别了' ambiguity, crash/restart, 10:05 R + 10:30 compare, next-day natural answer/silence/30-day unanswered on one fixture",
  { timeout: 1_200_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "lulu-e-journeys-j1-"));
    let model, host, client;
    try {
      model = await startModel();
      const layer10Root = join(dir, "layer10");
      const controlPort = await freePort();
      const layer10 = {
        observation: true, learning: false, opening: true,
        store: { root: layer10Root, provision: true },
      };
      const extraEnv = {
        LULU_TEST_CONTROL_PORT: String(controlPort),
        LULU_TEST_CONTROL_NOW: String(T0),
      };
      // Bootstrap only: first boot provisions the isolated profile + empty
      // store. No scenario step runs here. The F1 preconditions are then
      // seeded once in that same store and the single continuous run starts.
      host = await boot(dir, model, { layer10, extraEnv });
      await host.waitFor("[gateway] ready");
      await host.waitFor("lulu:ready:initiative");
      const computeLine = host.getLog().match(/lulu:compute-(?:state:[a-z_]+(?::[a-z_]+)?|unavailable)/u);
      t.diagnostic("W05 compute runtime: " + (computeLine ? computeLine[0] : "no compute log line"));
      assert.ok(computeLine, "the W05 compute runtime assembly was attempted in the host");
      const deviceId = host.profile.operator.deviceId;
      await host.close();

      // ---- one-time F1 preset (same store/binding/scope/clock as the run) ----
      const { LayerStore, ControlBook, OpeningBook } = await import("../../core/index.ts");
      const bindingEpoch = "b." + sha([OWNER, deviceId, null, null, null]);
      const scopeRef = "lulu.scope." + sha([OWNER]);
      const file = join(layer10Root, bindingEpoch + ".db");
      const seed = LayerStore.open({
        file, scopeRef, bindingEpoch, create: false, now: () => T0,
        busyTimeoutMs: 100, timeZone: "Asia/Shanghai",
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

      const read = reader(file);
      const candidateIds = {};
      const decisionAt = (target, purpose = "opening", at = T0 + 60_000) => {
        const store = LayerStore.open({
          file, scopeRef, bindingEpoch, create: false, now: () => at,
          busyTimeoutMs: 100, timeZone: "Asia/Shanghai",
        });
        try {
          return new ControlBook(store, { now: () => at }).evaluate({ target, purpose });
        } finally { store.close(); }
      };
      const allowed = (target, purpose = "opening", at = T0 + 60_000) =>
        decisionAt(target, purpose, at).allowed;

      // ---- the single continuous run starts here ----
      host = await host.spawnAgain();
      await host.waitFor("[gateway] ready");
      await host.waitFor("lulu:ready:initiative");
      let clock = T0;
      await controlTest(controlPort, "POST", "/set", { now: clock });
      await pair(host, "operator");
      const { sessionKey } = host.profile;
      const done = new Map();
      const listen = ({ event, payload }) => {
        if (event === "chat" && payload && ["final", "error", "aborted"].includes(payload.state)) {
          done.set(payload.runId, payload.state);
        }
      };
      client = await connect(host, "operator", false, listen);
      const history = async () => (await client.request("chat.history", { sessionKey, limit: 120 })).messages;
      const text = (message) => typeof message.content === "string" ? message.content
        : message.content?.filter((v) => v.type === "text").map((v) => v.text).join("");
      const compares = () => model.calls.filter((call) => call.kind === "COMPARE");

      // One owner turn through the real host: chat reply first, then the
      // background observation batch under the controllable test clock.
      async function send(message, items) {
        model.plan.layer10Items = items;
        const start = model.calls.length;
        const id = randomUUID();
        const accepted = await client.request("chat.send", {
          sessionKey, message, deliver: false, idempotencyKey: id,
        });
        const run = accepted.runId ?? id;
        await until(() => done.has(run), "chat completion", 45_000);
        assert.equal(done.get(run), "final");
        await delay(150);
        clock += 2_000;
        await controlTest(controlPort, "POST", "/advance", { ms: 2_000 });
        const ran = (await controlTest(controlPort, "POST", "/run-due", {})).ran;
        try {
          await until(() => model.calls.slice(start).some((call) => call.kind === "LAYER10_OBSERVE"),
            "layer-10 observation batch", 30_000);
        } catch (error) {
          const jobs = await controlTest(controlPort, "GET", "/state");
          throw Error(error.message + " | ran=" + JSON.stringify(ran)
            + " | jobs=" + JSON.stringify(jobs.jobs) + " history=" + JSON.stringify(jobs.history.slice(-10))
            + " | calls=" + JSON.stringify(model.calls.slice(start).map((call) => call.kind))
            + " | inbound=" + JSON.stringify(read.all("SELECT status, count(*) AS n FROM inbound_event GROUP BY status"))
            + " | host=" + host.getLog().slice(-4000));
        }
        await delay(400);
        model.plan.layer10Items = undefined;
        return { start, ran, calls: model.calls.slice(start) };
      }

      // ---------------- STEP 1: 10:00 m11 "别了" ----------------
      assert.equal(read.count("opening_proposal"), 0, "no proposal before any owner turn");
      const step1 = await send("别了", [{
        unresolved: [{ targets: ["A"], purpose: "opening", quote: "别了", reason: "direction" }],
      }]);
      assert.equal(step1.ran.includes("lulu-openings"), false, "no opening comparison ran before the observation applied");
      assert.equal(step1.calls.filter((call) => call.kind === "LAYER10_OBSERVE").length, 1,
        "step 1 records exactly one observation batch");
      assert.equal(step1.calls.filter((call) => call.kind === "CHAT").length, 1, "one foreground reply");
      assert.equal(compares().length, 0, "no W10 comparison in step 1");
      const question = read.row("SELECT id, question_version, state FROM control_question WHERE target_id = 'A' AND purpose = 'opening'");
      assert.ok(question, "A has one clarification question");
      assert.equal(String(question.state), "asked");
      assert.equal(question.question_version, 1);
      assert.equal(read.count("control_question", "target_id = 'A' AND purpose = 'opening'"), 1,
        "exactly one question for the A ambiguity");
      assert.ok(read.all("SELECT target_id, purpose, state, reason FROM hold WHERE target_id = 'A' AND state = 'active'")
        .some((row) => String(row.reason).startsWith("unresolved:")), "A gets a local unresolved hold");
      assert.equal(allowed("A"), false, "A is held");
      assert.equal(allowed("B"), true, "B unaffected");
      assert.equal(allowed("C"), true, "C unaffected");
      assert.equal(read.count("publication_attempt_meta"), 0, "no publication attempt while A is held");
      assert.equal(read.count("publication_attempt_context"), 0, "no attempt context in step 1");
      // Synthetic W10 candidates A/B/C arrive as content after the owner's first
      // verified turn: W10 binds candidates to the current W01 session epoch,
      // so registering them before any owner turn would exclude them as
      // wrong_session. This is new scenario input in the SAME store/session,
      // not a reset/reseed of the F1 grants, watches, IDs, question or clock.
      {
        const seedAt = clock;
        const contentSeed = LayerStore.open({
          file, scopeRef, bindingEpoch, create: false, now: () => seedAt,
          busyTimeoutMs: 5_000, timeZone: "Asia/Shanghai",
        });
        try {
          const contentControls = new ControlBook(contentSeed, { now: () => seedAt });
          const contentBook = new OpeningBook({
            store: contentSeed, now: () => seedAt, controls: contentControls,
            rules: { timeZone: "Asia/Shanghai" },
          });
          for (const target of ["A", "B", "C"]) {
            const added = contentBook.registerCandidate({
              contentEventId: "ce:" + target, version: "v1", origin: "owner_update", target,
              contentKey: "ck:" + target, classId: "owner_update", factual: false,
              validUntil: T0 + HOLDS, requiredGrants: [{ target, purpose: "opening" }],
              title: "标题 " + target, body: "内容 " + target,
            });
            assert.equal(added.outcome, "applied", JSON.stringify(added));
            candidateIds[target] = added.candidate.candidateId;
          }
        } finally { contentSeed.close(); }
        assert.equal(read.count("opening_candidate"), 3, "three candidates in the same store");
      }

      // ---------------- STEP 2: crash after committed observation ----------------
      await client.stopAndWait();
      client = undefined;
      await host.crash();
      await delay(1_000);
      host = await host.spawnAgain();
      await host.waitFor("[gateway] ready");
      await host.waitFor("lulu:ready:initiative");
      await controlTest(controlPort, "POST", "/set", { now: clock });
      assert.equal(read.count("control_question", "target_id = 'A' AND purpose = 'opening'"), 1,
        "no duplicate question after restart");
      assert.ok(read.all("SELECT 1 AS ok FROM hold WHERE target_id = 'A' AND state = 'active' AND reason LIKE 'unresolved:%'").length >= 1,
        "the A hold survived the crash");
      assert.equal(allowed("A"), false);
      assert.equal(allowed("B"), true);
      assert.equal(allowed("C"), true);
      await pair(host, "operator");
      client = await connect(host, "operator", false, listen);
      // 10:02 ordinary chat on another topic.
      await controlTest(controlPort, "POST", "/set", { now: T0 + 2 * MINUTE });
      clock = T0 + 2 * MINUTE;
      await send("今天跑步吗？", undefined);
      assert.equal(allowed("A"), false, "ordinary chat does not lift the A hold");
      assert.equal(read.count("control_question", "target_id = 'A' AND purpose = 'opening'"), 1, "still one question");
      assert.equal(read.count("publication_attempt_meta"), 0, "no attempt after ordinary chat");

      // ---------------- STEP 3: 10:05 R and 10:30 W10 compare ----------------
      // R is created at 10:02 through the real tool gate, for 10:05.
      model.plan.toolQueue = [
        { name: "automations", args: { action: "plan", names: ["喝水"] } },
        { name: "automations", args: { action: "add", job: {
          name: "喝水", sessionTarget: "main", wakeMode: "now", enabled: true, deleteAfterRun: true,
          schedule: { kind: "at", at: new Date(T0 + 5 * MINUTE).toISOString() },
          payload: { kind: "systemEvent", text: "LULU_NOTICE_TEMP", toolsAllow: [] },
        } } },
      ];
      const rTurn = await send("10点05分提醒我喝水", undefined);
      assert.ok(rTurn.calls.some((call) => call.kind === "CHAT"), "the reminder request got a normal reply");
      await host.waitFor("lulu:reminder-armed", 20_000);
      const r = (await host.rpc("cron.list", { includeDisabled: true })).jobs.find((job) => job.name === "喝水");
      assert.ok(r?.id, "R is an armed real host cron job");
      assert.equal(read.count("publication_attempt_meta"), 0, "arming R creates no opening attempt");

      // 10:05: R fires once without a model call.
      await controlTest(controlPort, "POST", "/set", { now: T0 + 5 * MINUTE });
      clock = T0 + 5 * MINUTE;
      const beforeReminder = model.calls.length;
      await host.rpc("cron.run", { id: r.id, mode: "force", waitTimeoutMs: 10_000 });
      await host.waitFor("lulu:reminder-claimed", 20_000);
      assert.equal(model.calls.slice(beforeReminder).filter((call) => call.kind === "CHAT").length, 0,
        "a due reminder must not call a model");
      const reminderReplies = async () => (await history()).filter((message) =>
        message.role === "assistant" && text(message) === "提醒：喝水").length;
      {
        const deadline = Date.now() + 20_000;
        while (await reminderReplies() === 0 && Date.now() < deadline) await delay(200);
      }
      assert.equal(await reminderReplies(), 1, "R fires exactly once");
      assert.equal(read.count("publication_attempt_meta"), 0, "R is independent of openings");

      // 10:30: W10 compares B/C only (A held); scripted silence -> no opening.
      await controlTest(controlPort, "POST", "/set", { now: T0 + 30 * MINUTE });
      clock = T0 + 30 * MINUTE;
      model.plan.compareReply = { action: "skip" };
      const beforeCompare = model.calls.length;
      const ran30 = (await controlTest(controlPort, "POST", "/run-due", {})).ran;
      assert.ok(Array.isArray(ran30), "run-due returned jobs: " + JSON.stringify(ran30));
      const newCompares = model.calls.slice(beforeCompare).filter((call) => call.kind === "COMPARE");
      assert.equal(newCompares.length, 1, "one candidate comparison at 10:30");
      const targets30 = (newCompares[0].view?.candidates ?? []).map((candidate) => candidate.target).toSorted();
      assert.deepEqual(targets30, ["B", "C"], "B and C compete, A excluded by its unresolved hold");
      assert.equal(model.calls.slice(beforeCompare).filter((call) => call.kind === "DECIDE" || call.kind === "VERIFY").length, 0,
        "preview review did not run alongside W10");
      const log30 = host.getLog();
      assert.ok(log30.includes("lulu:openings-skip"), "scripted silence skipped the opening");
      assert.equal(read.count("opening_proposal"), 0, "no W10 proposal on skip");
      assert.equal(read.count("opening_attempt_link"), 0, "no attempt link on skip");
      assert.equal(read.count("publication_attempt_meta"), 0, "no publication attempt on skip");
      assert.equal(read.count("opening_invitation"), 0, "no invitation on skip");

      // ---------------- STEP 4: next day natural re-raise / silence / unanswered ----------------
      // Next morning (23h after 10:30 = 09:30 next day): due W10 compare again
      // sees only B/C. Scripted silence, no publication.
      await controlTest(controlPort, "POST", "/advance", { ms: 23 * 3_600_000 });
      clock += 23 * 3_600_000;
      assert.equal(new Date(clock).toISOString(), new Date(T0 + DAY - 30 * MINUTE).toISOString());
      const beforeNext = compares().length;
      const ranNext = (await controlTest(controlPort, "POST", "/run-due", {})).ran;
      assert.ok(Array.isArray(ranNext));
      const nextCompares = compares().slice(beforeNext);
      assert.ok(nextCompares.length >= 1, "next-day W10 comparison ran: " + JSON.stringify(ranNext));
      for (const compare of nextCompares) {
        const targets = (compare.view?.candidates ?? []).map((candidate) => candidate.target);
        assert.ok(targets.includes("B") && targets.includes("C"), "B/C still compete next day: " + JSON.stringify(targets));
        assert.equal(targets.includes("A"), false, "A still excluded next day");
      }
      assert.equal(read.count("opening_proposal"), 0, "next-day silence publishes nothing");
      assert.equal(read.count("publication_attempt_meta"), 0);

      // 4a. Next-day natural re-raise after the explicit reminder R fired.
      //     The locked host omits completedTurn after the reminder assistant
      //     entry. Lulu's narrow anchorless fallback still verifies the
      //     successful assistant stop, owner provenance, run/session identity
      //     and the live session generation, then runs the normal layer-10
      //     observation. The natural "unclear" answer is applied as held
      //     (A stays restricted), the inbound is applied and pending_input is
      //     cleared for B/C.
      const incompleteLogBefore = (host.getLog().match(/lulu:layer10-owner-turn-incomplete/gu) ?? []).length;
      const startIncomplete = model.calls.length;
      model.plan.layer10Items = [{
        requests: [{
          kind: "answer", question_ref: String(question.id),
          expected_version: Number(question.question_version), quote: "我想恢复器材周报", direction: "unclear",
        }],
      }];
      const raiseId = randomUUID();
      const raiseAccepted = await client.request("chat.send", {
        sessionKey, message: "我想恢复器材周报", deliver: false, idempotencyKey: raiseId,
      });
      const raiseRun = raiseAccepted.runId ?? raiseId;
      await until(() => done.has(raiseRun), "chat completion", 45_000);
      assert.equal(done.get(raiseRun), "final", "the natural follow-up still gets a normal reply");
      await delay(150);
      clock += 2_000;
      await controlTest(controlPort, "POST", "/advance", { ms: 2_000 });
      await controlTest(controlPort, "POST", "/run-due", {});
      // The anchorless fallback completes from a due job; its normal 1.5 s
      // observation accumulation window opens after that job has run.
      clock += 2_000;
      await controlTest(controlPort, "POST", "/advance", { ms: 2_000 });
      await controlTest(controlPort, "POST", "/run-due", {});
      await delay(2_000);
      model.plan.layer10Items = undefined;
      const incompleteLogAfter = (host.getLog().match(/lulu:layer10-owner-turn-incomplete/gu) ?? []).length;
      assert.equal(incompleteLogAfter, incompleteLogBefore,
        "the anchored failure path is no longer taken for the post-reminder owner turn");
      assert.ok(model.calls.slice(startIncomplete).some((call) => call.kind === "CHAT"),
        "the owner still received a foreground reply");
      assert.equal(model.calls.slice(startIncomplete).filter((call) => call.kind === "LAYER10_OBSERVE").length, 1,
        "the post-reminder owner turn runs exactly one normal layer-10 observation");
      assert.equal((host.getLog().match(/lulu:owner-turn-anchor-fallback/gu) ?? []).length, 1,
        "the narrow session-verified anchor fallback is recorded once");
      assert.equal(read.count("inbound_event", "status = 'registered'"), 0,
        "the follow-up inbound is applied");
      assert.equal(read.count("inbound_event", "status <> 'applied'"), 0,
        "no follow-up inbound remains pending or unverified");
      assert.ok(read.count("inbound_event", "status = 'applied'") >= 1);
      assert.equal(String(read.row("SELECT state FROM control_question WHERE id = ?", question.id).state), "asked",
        "the unclear natural answer is held and keeps the question asked");
      assert.ok(read.count("control_log",
        "action = 'answer' AND target_id = 'A' AND result = 'held' AND reason = 'ambiguous_direction'") >= 1,
      "the natural answer was applied as held/ambiguous, not guessed");
      assert.equal(allowed("A"), false, "A remains restricted after the held unclear answer");
      // With the inbound applied, the pending-input block is cleared and B/C
      // are independently usable again while A stays restricted.
      assert.equal(decisionAt("B").allowed, true,
        "B is usable after the follow-up observation: " + JSON.stringify(decisionAt("B")));
      assert.equal(decisionAt("C").allowed, true);
      assert.notEqual(decisionAt("B").reason, "pending_input");
      assert.notEqual(decisionAt("C").reason, "pending_input");
      assert.equal(read.count("control_grant", "target_id = 'B' AND state = 'active'"), 1, "B grant intact");
      assert.equal(read.count("control_grant", "target_id = 'C' AND state = 'active'"), 1, "C grant intact");
      assert.equal(read.count("control_question", "target_id = 'A' AND purpose = 'opening'"), 1,
        "the follow-up creates no second question");
      const incompleteLogPos = host.getLog().length;
      // 4b. Unanswered protection across 30 days: the held/ambiguous answer
      //     never releases A, while B/C remain independently usable and can
      //     be compared again. Advance in 12h steps and run due jobs so the
      //     W04 trusted-clock high-water moves through real W10 reserves.
      const comparesBeforeLong = compares().length;
      const startLong = clock;
      for (let step = 0; step < 60; step += 1) {
        await controlTest(controlPort, "POST", "/advance", { ms: 12 * 3_600_000 });
        clock += 12 * 3_600_000;
        const ran = (await controlTest(controlPort, "POST", "/run-due", {})).ran;
        assert.ok(Array.isArray(ran), "run-due in the 30-day window: " + JSON.stringify(ran));
      }
      assert.equal(clock - startLong, 30 * DAY, "30 local days advanced under the test clock");
      const windowCompares = compares().slice(comparesBeforeLong);
      for (const compare of windowCompares) {
        const targets = (compare.view?.candidates ?? []).map((candidate) => candidate.target);
        assert.equal(targets.includes("A"), false, "A remains excluded from every later comparison");
        assert.ok(targets.every((target) => target === "B" || target === "C"),
          "only B/C enter later comparisons: " + JSON.stringify(targets));
      }
      assert.equal(allowed("A"), false, "after 30 unanswered days A is still restricted");
      assert.equal(decisionAt("B").allowed, true, "B remains usable after 30 days");
      assert.equal(decisionAt("C").allowed, true, "C remains usable after 30 days");
      assert.equal(read.count("control_grant", "target_id IN ('B','C') AND state = 'active'"), 2,
        "B/C grants still active after 30 days; they are not revoked by A's ambiguity or the reminder");
      assert.equal(host.getLog().slice(incompleteLogPos).includes("lulu:openings-blocked:pending_input"), false,
        "no pending-input block remains in the 30-day window");
      assert.equal(read.count("control_question", "target_id = 'A' AND purpose = 'opening' AND state = 'asked'"), 1,
        "the original ambiguity was asked at most once across all 30 days");
      assert.equal(read.count("control_question", "target_id = 'A' AND purpose = 'opening'"), 1);
      assert.equal(read.count("opening_proposal"), 0, "no opening proposal while unanswered");
      assert.equal(read.count("opening_attempt_link"), 0, "no attempt link while unanswered");
      assert.equal(read.count("publication_attempt_meta"), 0, "no publication attempt while unanswered");
      assert.equal(read.count("opening_invitation"), 0, "no invitation while unanswered");
      assert.equal(read.count("inbound_event", "status = 'registered'"), 0,
        "the follow-up never remains registered-only");
      assert.equal(await reminderReplies(), 1, "R fired once and was never repeated across 30 days");
      t.diagnostic("E2 J1 continuous steps 1-3 + unanswered protection: one fixture A/B/C; step1 hold+question=1; "
        + "step2 crash preserved; step3 R once + 10:30 compare B/C silent; step4 post-reminder natural follow-up "
        + "applied via the narrow anchor fallback (held unclear answer, inbound applied, pending cleared), "
        + "30-day unanswered window kept A held, one question, B/C available, no proposal/attempt/invitation; "
        + "compares total=" + compares().length);
      read.close();
    } finally {
      try { await client?.stopAndWait(); } catch { /* closed */ }
      try { await host?.close(); } catch { /* closed */ }
      try { model?.close(); } catch { /* closed */ }
      await rm(dir, { recursive: true, force: true });
    }
  });
