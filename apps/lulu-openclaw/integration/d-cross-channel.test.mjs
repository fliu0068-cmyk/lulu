// W13 D cross-channel E2 (decisions 08/09) against the locked OpenClaw host.
//
// Synthetic only: temporary profile, scripted loopback model, local SQLite,
// synthetic channel policy facts supplied through the loopback-only test seam
// file. No real model/API/network/WeChat/phone/personal data. Production
// external delivery stays closed; the harness never loads a real channel.
//
// Opt-in: node --test apps/lulu-openclaw/integration/d-cross-channel.test.mjs
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { openProfile } from "../../lulu-pet/profile.mjs";
import { startModel } from "./fixture.mjs";
import { createProfile, launchOptions } from "../../../scripts/lulu-openclaw/profile.mjs";

const cli = process.env.LULU_OPENCLAW_CLI
  ? resolve(process.env.LULU_OPENCLAW_CLI)
  : resolve(dirname(fileURLToPath(import.meta.resolve("openclaw"))), "../openclaw.mjs");

const runCli = promisify(execFile);
const OWNER = "fixture";
const DEVICE_FALLBACK = "fixture-device";
const T0 = Date.parse("2027-02-01T02:00:00Z"); // 10:00 Asia/Shanghai
const DAY = 86_400_000;
const ROUTE = "route-weixin-1";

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

async function until(condition, description, timeout = 20_000) {
  const end = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() >= end) throw Error("Timed out waiting for " + description);
    await delay(150);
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

function layer10Config(root) {
  return {
    observation: true, learning: false, research: false, opening: true,
    budget: { openingAttempt: 10, openingModel: 40, plannedModelTotal: 100, researchModel: 60 },
    query: { publicScope: ["acoustics"], timeWindows: [{ startHour: 0, endHour: 0 }] },
    store: { root, provision: true },
  };
}

/** Authorized local CLI RPC against the isolated gateway. */
async function gatewayCall(profile, name, params = {}) {
  const cmd = launchOptions(profile.root, cli);
  const result = await runCli(process.execPath, [cmd.cli, "gateway", "call", name,
    "--params", JSON.stringify(params), "--json", "--timeout", "15000"], {
    cwd: profile.root, env: { ...cmd.env, CI: "1", OPENCLAW_OFFLINE: "1" },
    timeout: 25_000, maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(result.stdout);
}

/** Boot an isolated host. `testControl` enables the loopback test clock and
 * (optionally) the channel policy seam file. */
async function boot(dir, profile, extraEnv = {}) {
  const root = profile.root;
  const cmd = launchOptions(root, cli);
  const token = cmd.env.OPENCLAW_GATEWAY_TOKEN;
  const child = spawn(process.execPath, [cmd.cli, ...cmd.args], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...cmd.env, CI: "1", OPENCLAW_OFFLINE: "1", OPENCLAW_NO_RESPAWN: "1",
      ...(profile.proactiveReady ? {} : { LULU_TEST_CONTROL_PORT: String(profile.controlPort) }),
      ...(profile.testNow !== undefined ? { LULU_TEST_CONTROL_NOW: String(profile.testNow) } : {}),
      ...extraEnv,
    },
  });
  let log = "";
  for (const output of [child.stdout, child.stderr]) {
    output.setEncoding("utf8").on("data", (part) => { log = (log + part).slice(-300_000); });
  }
  const stopped = once(child, "exit");
  const closed = () => child.exitCode !== null || child.signalCode !== null;
  return {
    profile, log: () => log,
    async waitFor(line, timeout = 50_000) {
      await until(() => {
        if (closed()) throw Error("Isolated Gateway exited before " + line + " | " + log.slice(-3000));
        return log.includes(line);
      }, line, timeout);
    },
    async close() {
      if (closed()) return;
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 12_000);
      try { await stopped; } finally { clearTimeout(timer); }
    },
  };
}

/** Create the synthetic profile + store, return shared facts and a launcher. */
async function setup(dir, model, { policyFile, externalDeliveryEnv } = {}) {
  const port = await freePort();
  const controlPort = await freePort();
  const root = join(dir, "private");
  const layer10Root = join(dir, "layer10");
  const petProfile = openProfile({
    LULU_PET_HOME: join(dir, "pet"), LULU_GATEWAY_URL: "ws://127.0.0.1:" + port,
  }, true);
  const deviceId = petProfile.operator.deviceId ?? DEVICE_FALLBACK;
  await mkdir(layer10Root, { recursive: true, mode: 0o700 });
  createProfile(root, {
    model: { id: "fixture", baseUrl: model.url }, port,
    proactive: true, intervalMinutes: 1, ownerId: OWNER, deviceId,
    policy: { social: true, idleMs: 0, cooldownMs: 0, quietStart: 0, quietEnd: 0 },
    layer10: layer10Config(layer10Root),
  });
  const bindingEpoch = "b." + sha([OWNER, deviceId, null, null, null]);
  const scopeRef = "lulu.scope." + sha([OWNER]);
  const file = join(layer10Root, bindingEpoch + ".db");
  const sessionKey = petProfile.sessionKey;
  const policyPath = policyFile ? join(dir, "channel-policy.json") : undefined;
  const profile = {
    root, port, controlPort, layer10Root, bindingEpoch, scopeRef, file, sessionKey, deviceId,
    testNow: T0, proactiveReady: false, policyPath, extraEnv: {},
  };
  if (policyPath) {
    const initial = {
      enabled: true, permission: "not_requested", capability: "ready", eligibility: "eligible",
      listener: "unique", inbound: "healthy", outbound: "healthy", availability: "available",
      muted: false, bindingEpoch, routeRef: ROUTE, routeRevision: "rev-1",
      petState: "online", petObservedAt: T0, observedAt: T0,
      hostDeliveryApproved: true, externalDelivery: externalDeliveryEnv ? "enabled" : "closed",
    };
    await writeFile(policyPath, JSON.stringify(initial));
    profile.extraEnv.LULU_TEST_CHANNEL_POLICY_FILE = policyPath;
    if (externalDeliveryEnv) profile.extraEnv.LULU_TEST_EXTERNAL_DELIVERY = "1";
  }
  const bootHost = () => {
    profile.proactiveReady = false;
    const host = boot(dir, profile, profile.extraEnv);
    return host;
  };
  // First boot creates the isolated store/profile, then stops.
  let host = await bootHost();
  await host.waitFor("[gateway] ready");
  await host.waitFor("lulu:ready:initiative");
  await host.close();
  return {
    ...profile, host: () => {
      profile.proactiveReady = false;
      profile.testNow = T0;
      return boot(dir, profile, profile.extraEnv);
    },
    firstBoot: () => {
      profile.proactiveReady = false;
      profile.testNow = T0;
      return boot(dir, profile, profile.extraEnv);
    },
  };
}

/** Seed one opening grant + one W10 candidate directly in the same W01 store. */
async function seedOpening(setupInfo, target, { routeRef = null, now = T0 } = {}) {
  const { LayerStore, ControlBook, OpeningBook } = await import("../core/index.ts");
  const store = LayerStore.open({
    file: setupInfo.file, scopeRef: setupInfo.scopeRef, bindingEpoch: setupInfo.bindingEpoch,
    create: false, now: () => now, busyTimeoutMs: 100, timeZone: "Asia/Shanghai",
  });
  try {
    const controls = new ControlBook(store, { now: () => now });
    const grant = controls.grant({
      target, purpose: "opening", evidence: { eventId: "grant:" + target, quote: "授权 " + target },
      expiresAt: now + 60 * DAY,
    });
    assert.equal(grant.result, "applied", JSON.stringify(grant));
    const book = new OpeningBook({
      store, now: () => now, controls, rules: { timeZone: "Asia/Shanghai" },
    });
    const added = book.registerCandidate({
      contentEventId: "ce:" + target, version: "v1", origin: "owner_update", target,
      contentKey: "ck:" + target, classId: "owner_update", factual: false,
      validUntil: now + 30 * DAY, requiredGrants: [{ target, purpose: "opening" }],
      ...(routeRef ? { routeRef } : {}), title: "标题 " + target, body: "内容 " + target,
    });
    assert.equal(added.outcome, "applied", JSON.stringify(added));
    return added.candidate.candidateId;
  } finally {
    store.close();
  }
}

function readDb(file) {
  const database = new DatabaseSync(file, { readOnly: true });
  const exists = (table) => !!database.prepare(
    "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(table);
  const count = (table, where = "") => {
    if (!exists(table)) return 0;
    return Number(database.prepare("SELECT count(*) AS n FROM " + table + " " + where).get().n);
  };
  const row = (sql, ...params) => {
    try { return database.prepare(sql).get(...params); } catch { return undefined; }
  };
  return { database, exists, count, row, close: () => database.close() };
}

test("E2 D-cross-channel: default production wiring publishes only the main-session opening, never externally",
  { timeout: 240_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "lulu-d-channel-default-"));
    let model, host;
    try {
      model = await startModel();
      const info = await setup(dir, model);
      const candidateId = await seedOpening(info, "T-default");
      host = await info.host();
      await host.waitFor("[gateway] ready");
      await host.waitFor("lulu:ready:initiative");
      await gatewayCall(info, "sessions.create", { key: info.sessionKey });
      await controlTest(info.controlPort, "POST", "/set", { now: T0 });
      model.plan.compareReply = { action: "say", candidateId, text: "公开更新提醒。" };
      const before = host.log().length;
      await controlTest(info.controlPort, "POST", "/run", { id: "lulu-openings" });
      const segment = host.log().slice(before);
      assert.ok(segment.includes("lulu:openings-say"), "W10 selected the candidate: " + segment);
      assert.ok(segment.includes("lulu:publication-published"), "main-session publication succeeded: " + segment);
      assert.equal(segment.includes("lulu:channel-submitted"), false, "no external channel submission");
      const db = readDb(info.file);
      try {
        assert.equal(db.count("opening_proposal", "WHERE state = 'consumed'"), 1, "one selected proposal");
        assert.equal(db.count("opening_attempt_link"), 1, "one opening attempt");
        assert.equal(db.count("publication_attempt_meta"), 1, "one publication attempt");
        const meta = db.row("SELECT delivery_requested, external_requested FROM publication_attempt_meta");
        assert.equal(Number(meta.delivery_requested), 0, "external delivery not requested by default");
        assert.equal(Number(meta.external_requested), 0);
        const context = db.row("SELECT external_decision, external_reason, external_snapshot_json FROM publication_attempt_context");
        assert.equal(String(context.external_decision), "not_requested", "the production policy port records no independent permission");
        assert.ok(context.external_snapshot_json, "the conservative production policy snapshot was evaluated and recorded");
        const snapshot = JSON.parse(String(context.external_snapshot_json));
        assert.equal(snapshot.permission, "not_requested", "production never claims an independent WeChat permission");
        assert.equal(snapshot.availability, "unknown");
        assert.equal(snapshot.binding, null, "no binding is inferred from the main-session opening");
        assert.equal(snapshot.pet.state, "unknown");
        assert.equal(typeof snapshot.observedAt, "number");
        const proposal = db.row("SELECT external_decision FROM opening_proposal WHERE state = 'consumed'");
        assert.equal(String(proposal.external_decision), "not_requested");
      } finally { db.close(); }
      t.diagnostic("default-closed E2: publication-published, delivery_requested=0, external_requested=0");
    } finally {
      await host?.close().catch(() => {});
      await model?.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

test("E2 D-cross-channel: loopback synthetic policy seam drives the real host W10/W11 path (X14 subset)",
  { timeout: 360_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "lulu-d-channel-seam-"));
    let model, host;
    try {
      model = await startModel();
      const info = await setup(dir, model, { policyFile: true });
      const targets = [
        "T-not-requested", "T-sync-closed", "T-unavailable-online", "T-offline",
        "T-unknown", "T-duplicate-online", "T-muted",
      ];
      const candidates = {};
      for (const [index, target] of targets.entries()) {
        candidates[target] = await seedOpening(info, target, { routeRef: ROUTE, now: T0 + index * DAY });
      }
      host = await info.host();
      await host.waitFor("[gateway] ready");
      await host.waitFor("lulu:ready:initiative");
      await gatewayCall(info, "sessions.create", { key: info.sessionKey });
      let now = T0;
      const ready = {
        permission: "not_requested", capability: "ready", eligibility: "eligible",
        listener: "unique", inbound: "healthy", outbound: "healthy", availability: "available",
        muted: false, bindingEpoch: info.bindingEpoch, routeRef: ROUTE, routeRevision: "rev-1",
        petState: "online", petObservedAt: now, observedAt: now,
        hostDeliveryApproved: true, externalDelivery: "enabled",
        channel: null, accountId: null, channelBindingRef: null,
      };
      async function policy(patch) {
        return controlTest(info.controlPort, "POST", "/channel-policy", { ...patch, observedAt: now, petObservedAt: now });
      }
      async function run(target, patch) {
        await controlTest(info.controlPort, "POST", "/set", { now });
        await policy(patch);
        model.plan.compareReply = { action: "say", candidateId: candidates[target], text: "公开更新提醒。" };
        const offset = host.log().length;
        await controlTest(info.controlPort, "POST", "/run", { id: "lulu-openings" });
        return host.log().slice(offset);
      }
      const db = () => readDb(info.file);
      const decision = (target) => {
        const handle = db();
        try {
          return handle.row(
            "SELECT external_decision, external_reason FROM opening_proposal WHERE content_event_id = ? ORDER BY created_at DESC LIMIT 1",
            "ce:" + target,
          );
        } finally { handle.close(); }
      };
      const publications = () => {
        const handle = db();
        try { return handle.count("publication_attempt_meta"); } finally { handle.close(); }
      };

      // 1) No independent permission: main session publishes; external not requested.
      now += DAY;
      let segment = await run("T-not-requested", { ...ready, permission: "not_requested" });
      assert.ok(segment.includes("lulu:openings-say"), segment);
      assert.ok(segment.includes("lulu:publication-published"), segment);
      assert.equal(segment.includes("lulu:channel-submitted"), false, "no external channel submission");
      assert.equal(String(decision("T-not-requested").external_decision), "not_requested");
      let handle = db();
      try {
        const meta = handle.row(
          "SELECT m.delivery_requested, m.external_requested FROM publication_attempt_meta m JOIN publication_attempt_context c ON c.attempt_id = m.attempt_id WHERE c.target = ?",
          "T-not-requested",
        );
        assert.equal(Number(meta.delivery_requested), 0);
        assert.equal(Number(meta.external_requested), 0);
      } finally { handle.close(); }

      // 2) All conditions sync, but product external delivery stays closed: the
      //    real host records a main-only fallback for the same attempt once.
      const before2 = publications();
      now += DAY;
      segment = await run("T-sync-closed", { ...ready, permission: "granted" });
      assert.ok(segment.includes("lulu:publication-published"), segment);
      assert.equal(segment.includes("lulu:channel-submitted"), false, "closed external delivery never reaches a channel");
      assert.equal(publications(), before2 + 1, "one attempt");
      handle = db();
      try {
        const context = handle.row(
          "SELECT c.external_decision, c.external_reason, m.delivery_requested, m.external_requested FROM publication_attempt_context c JOIN publication_attempt_meta m ON m.attempt_id = c.attempt_id WHERE c.target = ?",
          "T-sync-closed",
        );
        assert.equal(String(context.external_decision), "main_only_fallback");
        assert.equal(String(context.external_reason), "external_delivery_closed");
        assert.equal(Number(context.delivery_requested), 0);
        assert.equal(Number(context.external_requested), 0, "closed external delivery records no external request");
      } finally { handle.close(); }

      // 3) Confirmed WeChat unavailable + fresh online pet: main only, never backfilled.
      now += DAY;
      segment = await run("T-unavailable-online", {
        ...ready, permission: "granted", availability: "unavailable", petState: "online",
      });
      assert.ok(segment.includes("lulu:publication-published"), segment);
      assert.equal(segment.includes("lulu:channel-submitted"), false);
      assert.equal(String(decision("T-unavailable-online").external_decision), "main_only_fallback");
      // Later availability change does not backfill the already published event.
      const publications3 = publications();
      now += DAY;
      await controlTest(info.controlPort, "POST", "/set", { now });
      await policy({ ...ready, permission: "granted", availability: "available" });
      await controlTest(info.controlPort, "POST", "/run", { id: "lulu-publication" });
      assert.equal(publications(), publications3, "recovery/reconcile does not resend or backfill");

      // 4) Unavailable + offline pet: deferred, no attempt/placeholder; the
      //    candidate stays re-evaluable and old content does not get pushed.
      const before4 = publications();
      now += DAY;
      segment = await run("T-offline", {
        ...ready, permission: "granted", availability: "unavailable", petState: "offline",
      });
      assert.ok(segment.includes("lulu:openings-say"), segment);
      assert.equal(segment.includes("lulu:publication-published"), false, segment);
      assert.equal(publications(), before4, "offline deferral creates no attempt");
      assert.equal(String(decision("T-offline").external_decision), "deferred_pending_recheck");

      // 5) Unknown availability is never guessed: deferred, no attempt.
      const before5 = publications();
      now += DAY;
      segment = await run("T-unknown", {
        ...ready, permission: "granted", availability: "unknown",
      });
      assert.equal(segment.includes("lulu:publication-published"), false, segment);
      assert.equal(publications(), before5);
      assert.equal(String(decision("T-unknown").external_decision), "deferred_pending_recheck");

      // 6) Duplicate cloud listener is a confirmed fault; online pet may get
      //    the main-session message but nothing external.
      now += DAY;
      segment = await run("T-duplicate-online", {
        ...ready, permission: "granted", listener: "duplicate", petState: "online",
      });
      assert.ok(segment.includes("lulu:publication-published"), segment);
      assert.equal(segment.includes("lulu:channel-submitted"), false);
      assert.equal(String(decision("T-duplicate-online").external_decision), "main_only_fallback");

      // 7) Mute blocks before any placeholder/count.
      const before7 = publications();
      now += DAY;
      segment = await run("T-muted", { ...ready, permission: "granted", muted: true });
      assert.ok(segment.includes("lulu:openings-say"), segment);
      assert.equal(segment.includes("lulu:publication-published"), false, segment);
      assert.equal(publications(), before7, "muted opening is not handed off");
      assert.equal(String(decision("T-muted").external_decision), "blocked");
      t.diagnostic("seam E2: not_requested/sync-closed/main_only(degrade)/deferred(offline,unknown)/duplicate/muted evaluated on the real host");
    } finally {
      await host?.close().catch(() => {});
      await model?.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

test("E2 D-cross-channel: loopback external-delivery opt-in requests sync once for the synthetic route (no real channel)",
  { timeout: 240_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "lulu-d-channel-sync-"));
    let model, host;
    try {
      model = await startModel();
      const info = await setup(dir, model, { policyFile: true, externalDeliveryEnv: true });
      const candidateId = await seedOpening(info, "T-sync-enabled", { routeRef: ROUTE });
      host = await info.host();
      await host.waitFor("[gateway] ready");
      await host.waitFor("lulu:ready:initiative");
      await gatewayCall(info, "sessions.create", { key: info.sessionKey });
      await controlTest(info.controlPort, "POST", "/set", { now: T0 });
      const policy = await controlTest(info.controlPort, "POST", "/channel-policy", {
        permission: "granted", capability: "ready", eligibility: "eligible",
        listener: "unique", inbound: "healthy", outbound: "healthy", availability: "available",
        muted: false, bindingEpoch: info.bindingEpoch, routeRef: ROUTE, routeRevision: "rev-1",
        petState: "online", petObservedAt: T0, observedAt: T0, hostDeliveryApproved: true,
        externalDelivery: "enabled", channel: null, accountId: null, channelBindingRef: null,
      });
      assert.equal(policy.externalDelivery, "enabled", "the explicit loopback opt-in is active");
      model.plan.compareReply = { action: "say", candidateId, text: "公开更新提醒。" };
      const offset = host.log().length;
      await controlTest(info.controlPort, "POST", "/run", { id: "lulu-openings" });
      const segment = host.log().slice(offset);
      assert.ok(segment.includes("lulu:openings-say"), segment);
      assert.ok(segment.includes("lulu:openings-external-sync"), "W10 recorded the sync decision: " + segment);
      const db = readDb(info.file);
      try {
        const context = db.row(
          "SELECT c.external_decision, c.external_reason, m.delivery_requested, m.external_requested FROM publication_attempt_context c JOIN publication_attempt_meta m ON m.attempt_id = c.attempt_id",
        );
        assert.ok(context, "a publication attempt exists");
        assert.equal(String(context.external_decision), "sync");
        assert.equal(context.external_reason, null);
        assert.equal(Number(context.delivery_requested), 1, "the same selected opening requested external delivery once");
        assert.equal(Number(context.external_requested), 1);
        assert.equal(db.count("opening_attempt_link"), 1, "one selection/attempt placeholder");
        assert.equal(db.count("publication_attempt_meta"), 1, "one publication attempt");
        // No fake or real WeChat channel was configured/loaded in this profile:
        // the synthetic route facts only prove the host-side request path.
        assert.equal(db.count("publication_receipt", "WHERE layer = 'channel' AND value = 'accepted'"), 0,
          "no channel acceptance is claimed without a real synthetic channel adapter");
      } finally { db.close(); }
      t.diagnostic("sync seam E2: one attempt, delivery_requested=1, external decision sync, no channel adapter loaded");
    } finally {
      await host?.close().catch(() => {});
      await model?.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
