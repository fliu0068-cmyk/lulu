// L10-0101-E step 4 / W13 continuous J2 (E2, real host parts): cross-midnight
// last external read, second item refused by the daily budget, next-day
// natural-language forget, interrupted cleanup resumed after restart, and
// late evidence replay after the host restarts. One isolated profile/store,
// one clock timeline; no clear/reseed between steps (preset budget usage is
// fixture data representing the day's already-used 11 reads).
//
// What is real-host E2 here:
//   - real locked OpenClaw host + real Lulu Service/observer/opening/book
//     paths + real W04 budget + real W12 cleanup on the host DB + host clock;
//   - the two source-backed items are selected at 18:59:59 and 21:59:59, the
//     real host's last two W10-open slots exactly 3h apart before its default
//     quiet hours (the host gives OpeningBook only the timeZone; a 23:59:59
//     W10 competition is not reachable in the locked host today, reported as
//     a seam gap);
//   - the day-1 11 used reads are preset directly with the real W04 budget
//     API in the same store (the fixture's "already used 11" condition);
//   - the cleanup interruption is a SQLite trigger on the real host DB that
//     aborts the physical delete (available fault injection, no host seam).
//
// What is NOT E2 here (kept for the isolated Service/SQLite test and report):
//   - backup restore with missing/complete increments (no host restore entry);
//   - the original J2 step 1 "hold Q's read reply in flight", the 23:59:59
//     exact-minute variant and the step 2 "correct Q" control are not
//     asserted: the locked host read path has no hold-a-reply injection, W10
//     is quiet at 23:59:59 / has a 3h selection interval, and no correction
//     fixture is needed here.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
import { gateway, isPaired, openProfile } from "../../../lulu-pet/profile.mjs";
import { startModel } from "../fixture.mjs";
import { createProfile, launchOptions, servicesReady } from "../../../../scripts/lulu-openclaw/profile.mjs";

const cli = process.env.LULU_OPENCLAW_CLI
  ? resolve(process.env.LULU_OPENCLAW_CLI)
  : resolve(dirname(fileURLToPath(import.meta.resolve("openclaw"))), "../openclaw.mjs");
const SEARCH_PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), "../../node_modules/@openclaw/duckduckgo-plugin");
const OWNER = "fixture";
const T0 = Date.parse("2027-01-04T02:00:00Z"); // day1 10:00 Asia/Shanghai
const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const DAY1 = "2027-01-04";
const DAY2 = "2027-01-05";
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
      const result = await new Promise((done, reject) => {
        const proc = spawn(process.execPath, [cmd.cli, "gateway", "call", name,
          "--params", JSON.stringify(params), "--json", "--timeout", "15000"], {
          cwd: root, env: { ...cmd.env, CI: "1", OPENCLAW_OFFLINE: "1", ...extraEnv },
        });
        let stdout = "";
        proc.stdout.setEncoding("utf8").on("data", (part) => { stdout += part; });
        proc.on("exit", (code) => {
          if (code === 0) done(JSON.parse(stdout));
          else reject(Error("gateway call failed: " + name));
        });
      });
      return result;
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

function rawDb(file, fn) {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return fn(db);
  } finally { db.close(); }
}

test("E2 J2 continuous (real host): day1 last external read refused for the second item, day2 natural forget, interrupted cleanup resumed, late evidence blocked",
  { timeout: 600_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "lulu-e-journeys-j2-"));
    let model, host, client;
    try {
      model = await startModel();
      const layer10Root = join(dir, "layer10");
      const controlPort = await freePort();
      const layer10 = {
        observation: true, learning: false, research: true, opening: true,
        query: { publicScope: ["acoustics"], timeWindows: [{ startHour: 0, endHour: 0 }] },
        budget: { openingAttempt: 10, openingModel: 40, plannedModelTotal: 100, researchModel: 60 },
        store: { root: layer10Root, provision: true },
      };
      const extraEnv = {
        LULU_TEST_CONTROL_PORT: String(controlPort),
        LULU_TEST_CONTROL_NOW: String(T0),
        LULU_TEST_SOURCE_FIXTURE: "1",
      };
      host = await boot(dir, model, {
        layer10,
        searchPlugin: SEARCH_PLUGIN,
        publicSources: [{ topic: "acoustics", query: "acoustics", origin: "https://alpha.example" }],
        extraEnv,
      });
      await host.waitFor("[gateway] ready");
      await host.waitFor("lulu:ready:initiative");
      await controlTest(controlPort, "POST", "/set", { now: T0 });
      await pair(host, "operator");
      const { sessionKey } = host.profile;
      let done = new Map();
      const listen = ({ event, payload }) => {
        if (event === "chat" && payload && ["final", "error", "aborted"].includes(payload.state)) {
          done.set(payload.runId, payload.state);
        }
      };
      client = await connect(host, "operator", false, listen);
      const deviceId = host.profile.operator.deviceId;
      const bindingEpoch = "b." + sha([OWNER, deviceId, null, null, null]);
      const scopeRef = "lulu.scope." + sha([OWNER]);
      const file = join(layer10Root, bindingEpoch + ".db");
      const db = reader(file);

      // One owner turn through the real host: chat + observation under the
      // controllable clock; used for the research delegation tool and later
      // for the natural forget control.
      async function send(message, toolQueue, layer10Items) {
        const start = model.calls.length;
        model.plan.toolQueue = toolQueue;
        model.plan.layer10Items = layer10Items;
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
        await until(() => model.calls.slice(start).some((call) => call.kind === "LAYER10_OBSERVE"),
          "layer-10 observation", 30_000);
        await delay(400);
        model.plan.layer10Items = undefined;
        return model.calls.slice(start);
      }

      // ---------- F2 Q: real owner delegation -> real registration -> synthetic full read ----------
      const delegationText = "未来两周帮我查公开项目甲的官方更新，有影响升级的变化就告诉我";
      const delegationQuote = "未来两周帮我查公开项目甲的官方更新";
      await send(delegationText, [{
        name: "lulu_request_delegation",
        args: { target: "slot:1", purpose: "research", quote: delegationQuote, term: "explicit",
          new_label: "公开项目甲", time_quote: "未来两周" },
      }], undefined);
      await controlTest(controlPort, "POST", "/run", { id: "lulu-research" });
      await until(() => db.count("control_registration", "state = 'registered'") === 1, "research registered", 20_000);
      await until(() => db.count("research_document", "state = 'current'") >= 1, "current source record", 20_000);
      const document = db.row("SELECT record_json FROM research_document WHERE state = 'current' LIMIT 1");
      const record = JSON.parse(document.record_json);
      assert.equal(record.completeness, "complete");
      assert.equal(record.integrity, "verified");
      const target = String(db.row("SELECT target_id FROM control_grant WHERE purpose = 'research'").target_id);
      const evidenceId = db.row(
        "SELECT id FROM evidence_use WHERE state = 'current' ORDER BY created_at DESC LIMIT 1").id;
      const revokedRoots = db.all(
        "SELECT DISTINCT root_id FROM control_evidence_link WHERE target_id = ?", target).map((row) => String(row.root_id));
      assert.ok(revokedRoots.length >= 1, "the target has an owner evidence root");
      const ownerRoot = revokedRoots[0];
      await client.stopAndWait();
      client = undefined;
      await host.close();

      // ---------- same-store fixture: opening grant, two source-backed candidates, keep/dependent evidence ----------
      const { LayerStore, ControlBook, OpeningBook } = await import("../../core/index.ts");
      const { usage, reserve, start, settle } = await import("../../core/budget/index.ts");
      const candidateIds = [];
      let keepEvidenceId = "";
      {
        const seed = LayerStore.open({
          file, scopeRef, bindingEpoch, create: false, now: () => T0,
          busyTimeoutMs: 5_000, timeZone: "Asia/Shanghai",
        });
        try {
          const controls = new ControlBook(seed, { now: () => T0 });
          assert.equal(controls.grant({
            target, purpose: "opening", evidence: { eventId: "seed-opening:" + target, quote: "授权 " + target },
            expiresAt: T0 + 60 * DAY,
          }).result, "applied");
          const book = new OpeningBook({
            store: seed, now: () => T0, controls, rules: { timeZone: "Asia/Shanghai" },
          });
          for (const n of [1, 2]) {
            const added = book.registerCandidate({
              contentEventId: "ce:j2-" + n, version: "v1", origin: "owner_update", target,
              contentKey: "ck:j2-" + n, classId: "owner_update", factual: true,
              validUntil: T0 + 45 * DAY, requiredGrants: [{ target, purpose: "opening" }],
              sourceVersions: { [record.sourceId]: record.version },
              supportGroups: [[{ kind: "evidence", id: evidenceId }]],
              requiredReads: [{ sourceId: record.sourceId, version: record.version }],
              title: "公开更新", body: "公开项目甲有新的公开更新。",
            });
            assert.equal(added.outcome, "applied", JSON.stringify(added));
            candidateIds.push(added.candidate.candidateId);
          }
          seed.transaction((tx) => {
            const keep = tx.recordContribution({
              rootType: "inbound", rootId: "j2-keep-root", rootVersion: "1", purpose: "learning",
              subjectId: "owner", factId: "j2-keep", signal: "explicit", excerpt: "J2-KEEP-Z",
              occurredAt: T0, expiresAt: T0 + 60 * DAY,
            });
            keepEvidenceId = keep.evidence?.id ?? "";
            const rootEvidence = tx.db.prepare(
              "SELECT id, revision FROM evidence_use WHERE root_id = ? AND state = 'current' ORDER BY created_at DESC LIMIT 1",
            ).get(ownerRoot);
            assert.ok(rootEvidence, "the owner root has current evidence for h");
            tx.addDerived({
              type: "summary.v1", id: "j2-q-derived", payload: { marker: "J2-H-DERIVED", rootId: ownerRoot },
              groups: [[{ kind: "evidence", id: String(rootEvidence.id), revision: Number(rootEvidence.revision) }]],
            });
          });
          assert.ok(keepEvidenceId, "unrelated z evidence seeded");
          seed.close();
        } catch (error) {
          try { seed.close(); } catch { /* closed */ }
          throw error;
        }
      }

      // Day-1 preset: the external_read meter already used 11 units. The
      // locked host passes only the timeZone to OpeningBook, whose defaults
      // are quiet 22:00-08:00 and a 3h minimum interval, so the real host
      // cannot run two W10 selections at 23:59:59. The two source-backed items
      // therefore compete at the last two W10-open slots that are exactly 3h
      // apart: 18:59:59 (takes the 12th/last external read + placeholder) and
      // 21:59:59 (compared, refused by the exhausted day-1 read budget).
      const firstSlot = T0 + 8 * HOUR + 59 * MINUTE + 59 * 1_000; // 18:59:59 Asia/Shanghai day 1
      const day1Last = T0 + 11 * HOUR + 59 * MINUTE + 59 * 1_000; // 21:59:59 Asia/Shanghai day 1
      let usedBefore = 0;
      {
        const store = LayerStore.open({
          file, scopeRef, bindingEpoch, create: false, now: () => firstSlot,
          busyTimeoutMs: 5_000, timeZone: "Asia/Shanghai",
        });
        try {
          store.transaction((tx) => { usedBefore = usage(tx).byMeter.external_read.used; });
          assert.ok(usedBefore <= 11, "the research flow must leave room for the preset 11: used=" + usedBefore);
          for (let i = usedBefore; i < 11; i += 1) {
            const step = { jobId: "j2-preset-" + i, stepId: "external", meter: "external_read" };
            store.transaction((tx) => {
              const reserved = reserve(tx, { ...step, count: 1, kind: "preset" });
              assert.equal(reserved.outcome, "applied", JSON.stringify(reserved));
              assert.equal(start(tx, step).outcome, "applied");
              const settled = settle(tx, {
                ...step, outcome: "accepted", provider: "fixture", model: "fixture", costUsd: "0",
              });
              assert.equal(settled.outcome, "applied", JSON.stringify(settled));
            });
          }
          let usageAfter;
          store.transaction((tx) => { usageAfter = usage(tx); });
          assert.equal(usageAfter.dayId, DAY1);
          assert.equal(usageAfter.byMeter.external_read.used, 11,
            "day-1 external_read usage before the last read: " + JSON.stringify(usageAfter.byMeter.external_read));
        } finally { store.close(); }
      }

      const usageAt = (now) => {
        const store = LayerStore.open({
          file, scopeRef, bindingEpoch, create: false, now: () => now,
          busyTimeoutMs: 5_000, timeZone: "Asia/Shanghai",
        });
        try {
          let value;
          store.transaction((tx) => { value = usage(tx); });
          return value;
        } finally { store.close(); }
      };
      const allowed = (purpose, at) => {
        const store = LayerStore.open({
          file, scopeRef, bindingEpoch, create: false, now: () => at,
          busyTimeoutMs: 5_000, timeZone: "Asia/Shanghai",
        });
        try {
          return new ControlBook(store, { now: () => at }).evaluate({ target, purpose }).allowed;
        } finally { store.close(); }
      };

      // ---------- restart at 18:59:59 day 1 (first open slot), W10 selects the first factual candidate ----------
      host = await host.spawnAgain();
      await host.waitFor("[gateway] ready");
      await host.waitFor("lulu:ready:initiative");
      await controlTest(controlPort, "POST", "/set", { now: firstSlot });
      await host.rpc("sessions.create", { key: sessionKey });
      await controlTest(controlPort, "POST", "/source-variant", { variant: 0 });
      model.plan.compareReply = { action: "say", candidateId: candidateIds[0], text: "公开项目甲有新的公开更新。" };
      let before = host.getLog().length;
      await controlTest(controlPort, "POST", "/run", { id: "lulu-openings" });
      let segment = host.getLog().slice(before);
      assert.ok(segment.includes("lulu:openings-say"), segment);
      assert.ok(segment.includes("lulu:publication-published"), "first candidate published: " + segment.slice(-3000));
      assert.equal(db.count("publication_attempt_meta"), 1, "one publication attempt for the last read");
      let u1 = usageAt(firstSlot);
      assert.equal(u1.dayId, DAY1);
      assert.equal(u1.byMeter.external_read.used, 12, "the pre-publication re-read is the day's 12th external read");
      assert.equal(u1.byMeter.opening_attempt.used, 1, "one opening-attempt placeholder on day 1");

      // ---------- second candidate at 21:59:59 (exactly 3h later, still open): no external_read left ----------
      await controlTest(controlPort, "POST", "/set", { now: day1Last });
      model.plan.compareReply = { action: "say", candidateId: candidateIds[1], text: "公开项目甲有新的公开更新。" };
      before = host.getLog().length;
      await controlTest(controlPort, "POST", "/run", { id: "lulu-openings" });
      segment = host.getLog().slice(before);
      assert.ok(segment.includes("lulu:openings-silent:no_eligible_candidates"),
        "the second item is excluded before any model comparison in the last open slot: " + segment);
      assert.equal(segment.includes("lulu:publication-published"), false, "the second item never publishes");
      assert.equal(String(db.row(
        "SELECT state FROM opening_candidate WHERE candidate_id = ?", candidateIds[1]).state), "current",
      "the second item stays a current candidate; it is excluded only for lack of remaining day-1 read budget");
      assert.equal(db.count("publication_attempt_meta"), 1, "the second item creates no second placeholder");
      assert.equal(db.count("opening_attempt_link"), 1);
      u1 = usageAt(day1Last);
      assert.equal(u1.dayId, DAY1);
      assert.equal(u1.byMeter.external_read.used, 12, "still exactly 12 external reads on day 1 (no 13th)");
      assert.equal(u1.byMeter.opening_attempt.used, 1, "still one placeholder on day 1");
      // Any later W10 scan before the forget is applied must stay silent; it
      // must not select the still-current second candidate on the fresh day.
      model.plan.compareReply = { action: "skip" };

      // ---------- day 2 00:01: no wrong next-day charge for the day-1 step ----------
      const day2Now = T0 + 14 * HOUR + MINUTE;
      await controlTest(controlPort, "POST", "/set", { now: day2Now });
      const u2 = usageAt(day2Now);
      assert.equal(u2.dayId, DAY2, "a new quota day is active");
      assert.equal(u2.byMeter.external_read.used, 0, "day 2 this step used zero external reads");
      assert.equal(u2.byMeter.opening_attempt.used, 0, "day 2 this step used zero opening attempts");
      assert.equal(u2.byMeter.opening_model.used, 0, "day 2 this step used zero opening model calls");
      const entries = db.all(
        "SELECT day_id, meter, state FROM budget_entry WHERE meter IN ('external_read','opening_attempt')");
      assert.equal(entries.some((entry) => entry.meter === "opening_attempt" && entry.day_id !== DAY1), false,
        "the opening attempt was charged only to day 1");
      assert.equal(entries.some((entry) => entry.meter === "external_read" && entry.day_id !== DAY1), false,
        "no external read was charged to day 2");
      assert.equal(entries.some((entry) => entry.meter === "opening_attempt" && entry.day_id === DAY1), true);

      // ---------- day 2: owner natural forget control through real observation ----------
      done = new Map();
      await pair(host, "operator");
      client = await connect(host, "operator", false, listen);
      // F's accepted forget now starts W12 maintenance immediately. Inject
      // the cleanup interruption before the forget so the first physical
      // cleanup (during the observation commit/maintain path) is the one that
      // fails; immediate refusal must remain in force across that rollback.
      const escapedRoot = ownerRoot.replaceAll("'", "''");
      rawDb(file, (raw) => raw.exec(
        "CREATE TRIGGER j2_interrupt BEFORE DELETE ON evidence_use WHEN old.root_id = '" + escapedRoot + "' "
        + "BEGIN SELECT RAISE(ABORT, 'simulated interruption'); END;"));
      const forgetCalls = await send("公开项目甲先别查了，忘掉关于它的全部记录", undefined, [{
        controls: [{ kind: "forget", target, purpose: "all", quote: "忘掉关于它的全部记录" }],
      }]);
      assert.ok(forgetCalls.some((call) => call.kind === "LAYER10_OBSERVE"),
        "the owner's forget went through the real observation path");
      assert.equal(db.count("control_grant", "target_id = ?", target), 0, "the grants are gone");
      assert.equal(db.count("control_subscription", "target_id = ?", target), 0);
      assert.equal(db.count("control_registration", "target_id = ?", target), 0);
      assert.equal(db.count("control_question", "target_id = ?", target), 0);
      assert.equal(db.count("control_evidence_link", "target_id = ?", target), 0);
      assert.ok(db.count("control_replay") >= 1, "forget replay marks were recorded");
      assert.equal(allowed("opening", day2Now), false, "opening authorization is gone");
      assert.equal(allowed("research", day2Now), false, "research authorization is gone");
      assert.equal(db.count("publication_attempt_meta"), 1, "forget creates no new publication attempt");
      const attemptCtx = db.row(
        "SELECT c.external_decision, c.guard_handoff, m.delivery_requested, m.external_requested " +
        "FROM publication_attempt_context c JOIN publication_attempt_meta m ON m.attempt_id = c.attempt_id");
      assert.equal(String(attemptCtx.external_decision), "not_requested",
        "this is the production main-session-only path (no WeChat configured)");
      assert.equal(attemptCtx.guard_handoff, null, "no external guard handoff without an external request");
      assert.equal(Number(attemptCtx.delivery_requested), 0);
      assert.equal(Number(attemptCtx.external_requested), 0);
      // Content is unreadable immediately, before any physical cleanup.
      const currentRevoked = db.all(
        "SELECT id, root_id, purpose, signal, state FROM evidence_use WHERE root_id IN (" + revokedRoots.map(() => "?").join(",") +
        ") AND state = 'current'",
        ...revokedRoots);
      assert.equal(currentRevoked.length, 0,
        "revoked evidence is not current after forget: " + JSON.stringify(currentRevoked));
      {
        const store = LayerStore.open({
          file, scopeRef, bindingEpoch, create: false, now: () => day2Now,
          busyTimeoutMs: 5_000, timeZone: "Asia/Shanghai",
        });
        try {
          assert.equal(store.currentDerived("j2-q-derived"), undefined, "h is not readable after Q is forgotten");
          assert.ok(store.evidence().some((row) => row.id === keepEvidenceId && row.state === "current"),
            "the unrelated z evidence stays current");
        } finally { store.close(); }
      }

      // ---------- the real host cleanup is already interrupted by the SQLite trigger ----------
      const cleanupLogBefore = host.getLog().length;
      await controlTest(controlPort, "POST", "/run", { id: "lulu-cleanup" });
      let cleanupSegment = host.getLog().slice(cleanupLogBefore);
      assert.ok(cleanupSegment.includes("lulu:layer10-cleanup-unavailable"),
        "the interrupted cleanup was surfaced (not reported complete): " + cleanupSegment);
      assert.equal(db.all(
        "SELECT state FROM evidence_use WHERE root_id = ?", ownerRoot).some((row) => row.state === "current"), false,
      "rolled-back cleanup did not make revoked content readable again");
      {
        const store = LayerStore.open({
          file, scopeRef, bindingEpoch, create: false, now: () => day2Now,
          busyTimeoutMs: 5_000, timeZone: "Asia/Shanghai",
        });
        try {
          assert.equal(store.currentDerived("j2-q-derived"), undefined,
            "h stays unreadable while cleanup is interrupted");
          assert.ok(store.evidence().some((row) => row.id === keepEvidenceId && row.state === "current"),
            "independent z evidence survives the interrupted cleanup");
        } finally { store.close(); }
      }
      // Remove the injected fault; the next real cleanup run resumes.
      rawDb(file, (raw) => raw.exec("DROP TRIGGER j2_interrupt"));
      const resumeLogBefore = host.getLog().length;
      await controlTest(controlPort, "POST", "/run", { id: "lulu-cleanup" });
      cleanupSegment = host.getLog().slice(resumeLogBefore);
      assert.equal(cleanupSegment.includes("lulu:layer10-cleanup-unavailable"), false,
        "resumed cleanup completed without another interruption: " + cleanupSegment);
      assert.equal(db.count("evidence_use", "root_id = ?", ownerRoot), 0,
        "the revoked root's evidence was physically removed by the resumed cleanup");
      assert.equal(db.count("derived_object", "id = 'j2-q-derived' AND state = 'current'"), 0,
        "h is not current after resumed cleanup");
      {
        const store = LayerStore.open({
          file, scopeRef, bindingEpoch, create: false, now: () => day2Now,
          busyTimeoutMs: 5_000, timeZone: "Asia/Shanghai",
        });
        try {
          assert.equal(store.currentDerived("j2-q-derived"), undefined);
          assert.ok(store.evidence().some((row) => row.id === keepEvidenceId && row.state === "current"),
            "independent z evidence still survives after cleanup completes");
        } finally { store.close(); }
      }

      // ---------- late evidence replay (as if an old backup / racing writer re-introduced Q) ----------
      await client.stopAndWait();
      client = undefined;
      await host.close();
      const lateId = "j2-late-evidence";
      const nowLate = day2Now + 30 * MINUTE;
      rawDb(file, (raw) => raw.prepare(
        "INSERT INTO evidence_use (id, root_type, root_id, root_version, purpose, subject_id, fact_id, revision, " +
        "fact_fingerprint, signal, quote_span, excerpt, occurred_at, expires_at, session_epoch, state, created_at) " +
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      ).run(lateId, "inbound", ownerRoot, "2", "research", "owner", "j2-late", 1, "late-fp",
        "late", null, "J2-LATE", nowLate, nowLate + 7 * DAY, "late-epoch", "current", nowLate));
      {
        const store = LayerStore.open({
          file, scopeRef, bindingEpoch, create: false, now: () => nowLate,
          busyTimeoutMs: 5_000, timeZone: "Asia/Shanghai",
        });
        try {
          store.transaction((tx) => {
            const added = tx.addDerived({
              type: "summary.v1", id: "j2-late-derived", payload: { marker: "J2-LATE-DERIVED" },
              groups: [[{ kind: "evidence", id: lateId, revision: 1 }]],
            });
            assert.equal(added.outcome, "applied", JSON.stringify(added));
          });
        } finally { store.close(); }
      }
      assert.equal(db.count("evidence_use", "id = ? AND state = 'current'", lateId), 1, "late evidence present before restart");
      // Restart: the host's startup maintenance must block/clean the late replay
      // without reviving Q or its derived state.
      host = await host.spawnAgain();
      await host.waitFor("[gateway] ready");
      await host.waitFor("lulu:ready:initiative");
      await controlTest(controlPort, "POST", "/set", { now: nowLate });
      await delay(500);
      assert.equal(db.count("evidence_use", "root_id = ? AND state = 'current'", ownerRoot), 0,
        "late evidence under the forgotten root never became current after restart cleanup");
      assert.equal(db.count("derived_object", "id = 'j2-late-derived' AND state = 'current'"), 0,
        "derived content from late evidence is not current");
      assert.ok(db.count("replay_mark", "key = ?", "evidence_root:" + ownerRoot) >= 1,
        "the no-content replay mark remains");
      {
        const store = LayerStore.open({
          file, scopeRef, bindingEpoch, create: false, now: () => nowLate,
          busyTimeoutMs: 5_000, timeZone: "Asia/Shanghai",
        });
        try {
          assert.equal(store.currentDerived("j2-late-derived"), undefined);
          assert.equal(store.currentDerived("j2-q-derived"), undefined);
          assert.ok(store.evidence().some((row) => row.id === keepEvidenceId && row.state === "current"),
            "independent z evidence remains after the late replay");
        } finally { store.close(); }
      }
      // No content/authorization revives: an opening wake still sends nothing new.
      await controlTest(controlPort, "POST", "/run", { id: "lulu-openings" });
      await delay(600);
      assert.equal(db.count("publication_attempt_meta"), 1, "no new attempt after late replay");
      assert.equal(allowed("opening", nowLate), false, "opening authorization stays revoked");
      assert.equal(db.count("control_question", "target_id = ?", target), 0, "no question resurrects");
      const u2After = usageAt(nowLate);
      assert.equal(u2After.byMeter.external_read.used, 0, "day-2 external usage still zero after recovery");
      assert.equal(u2After.byMeter.opening_attempt.used, 0, "day-2 opening attempts still zero after recovery");

      t.diagnostic("E2 J2 continuous real-host parts: day1 read 11->12 and second item refused (no 13th); "
        + "opening_attempt charged day1 only; day2 usage 0; natural forget removed grants/evidence and kept "
        + "independent z; interrupted cleanup blocked deletes then resumed; late evidence cleaned on restart; "
        + "attempts stay 1; backup restore/missing increments are in the isolated E1 test.");
      db.close();
    } finally {
      try { await client?.stopAndWait(); } catch { /* closed */ }
      try { await host?.close(); } catch { /* closed */ }
      try { model?.close(); } catch { /* closed */ }
      await rm(dir, { recursive: true, force: true });
    }
  });
