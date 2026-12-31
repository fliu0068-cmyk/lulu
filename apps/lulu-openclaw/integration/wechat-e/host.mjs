// Isolated OpenClaw + real Lulu plugin + synthetic Weixin channel + loopback
// fake transport for the E handoff/recovery harness. Everything lives under a
// fresh temporary directory; no product profile, shared install, real account
// or non-loopback network target is touched.
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { openProfile } from "../../../lulu-pet/profile.mjs";
import { buildConfig, sessionSettings } from "../../../../scripts/lulu-openclaw/profile.mjs";

const runCli = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const channelPluginDir = join(here, "plugin-channel");
export const cli = process.env.LULU_E_OPENCLAW_CLI
  ? resolve(process.env.LULU_E_OPENCLAW_CLI)
  : resolve(dirname(fileURLToPath(import.meta.resolve("openclaw"))), "../openclaw.mjs");
export const OWNER = "fixture";
export const SESSION_KEY = "agent:main:main";
export const T0 = Date.parse("2027-02-01T02:00:00Z"); // 10:00 Asia/Shanghai
export const DAY = 86_400_000;
export const ROUTE = "route-weixin-1";
export const OLD_TARGET = "owner-e@im.wechat";
export const OLD_ACCOUNT = "fake-account";
export const NEW_TARGET = "owner-e-new@im.wechat";
export const NEW_ACCOUNT = "fake-account-2";
export const CHANNEL = "openclaw-weixin";
export const RECOVERY_BACKOFF_WAIT_MS = 6_500;

const sha = (value, n = 32) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, n);

export function layer10Config(root) {
  return {
    observation: true, learning: false, research: false, opening: true,
    budget: { openingAttempt: 10, openingModel: 40, plannedModelTotal: 100, researchModel: 60 },
    query: { publicScope: ["acoustics"], timeWindows: [{ startHour: 0, endHour: 0 }] },
    store: { root, provision: true },
  };
}

export function initialPolicy(info, overrides = {}) {
  return {
    enabled: true, permission: "granted", capability: "ready", eligibility: "eligible",
    listener: "unique", inbound: "healthy", outbound: "healthy", availability: "available",
    muted: false, bindingEpoch: info.bindingEpoch, routeRef: ROUTE, routeRevision: "rev-1",
    channel: CHANNEL, accountId: info.accountId ?? OLD_ACCOUNT,
    channelBindingRef: "bind:" + createHash("sha256")
      .update(CHANNEL + "\n" + (info.accountId ?? OLD_ACCOUNT)).digest("hex").slice(0, 24),
    petState: "online", petObservedAt: T0, observedAt: T0,
    hostDeliveryApproved: true, externalDelivery: "enabled",
    ...overrides,
  };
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

export async function waitUntil(condition, description, timeout = 25_000) {
  const end = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() >= end) throw Error("Timed out waiting for " + description);
    await delay(120);
  }
}

function parseJson(value) { try { return JSON.parse(value); } catch { return undefined; } }

export async function createEHost(options = {}) {
  const dir = options.dir ?? await mkdtemp(join(tmpdir(), "lulu-wechat-e-"));
  const port = await freePort();
  const controlPort = await freePort();
  const hostCli = options.cli ? resolve(options.cli) : cli;
  const policyEnabled = options.policy !== false;
  const external = options.external === true;
  const root = join(dir, "private");
  const layer10Root = join(dir, "layer10");
  const petProfile = openProfile({
    LULU_PET_HOME: join(dir, "pet"), LULU_GATEWAY_URL: "ws://127.0.0.1:" + port,
  }, true);
  const deviceId = petProfile.operator.deviceId ?? "fixture-device";
  const sessionKey = petProfile.sessionKey;
  const accountId = options.accountId ?? OLD_ACCOUNT;
  const senderId = options.senderId ?? OLD_TARGET;
  const bindingEpoch = "b." + sha([OWNER, deviceId, CHANNEL, accountId, senderId]);
  const scopeRef = "lulu.scope." + sha([OWNER]);
  const file = join(layer10Root, bindingEpoch + ".db");
  await mkdir(layer10Root, { recursive: true, mode: 0o700 });
  for (const name of ["workspace", "home", "tmp", "state", "state/agents", "state/agents/main",
    "state/agents/main/agent"]) {
    await mkdir(join(root, name), { recursive: true, mode: 0o700 });
  }
  const cfg = buildConfig(root, {
    ownerId: OWNER, deviceId, port,
    model: { id: "fixture", baseUrl: options.modelUrl ?? "http://127.0.0.1:9/v1" },
    proactive: true, intervalMinutes: 1,
    policy: { social: true, idleMs: 0, cooldownMs: 0, quietStart: 0, quietEnd: 0 },
    layer10: layer10Config(layer10Root),
  });
  // Register the synthetic channel under the production channel id and give
  // the real Lulu plugin its synthetic Weixin recipient. No real adapter or
  // account is loaded.
  cfg.channels = { [CHANNEL]: { enabled: true, textChunkLimit: options.textChunkLimit ?? 4000 } };
  cfg.plugins.allow.push("wechat-e-fake");
  cfg.plugins.load.paths.push(channelPluginDir);
  cfg.plugins.entries["wechat-e-fake"] = { enabled: true, config: {} };
  cfg.plugins.entries.lulu.config = {
    ...cfg.plugins.entries.lulu.config,
    weixin: { channel: CHANNEL, accountId, senderId },
    deliver: true,
  };
  const configPath = join(root, "state/openclaw.json");
  await writeFile(configPath, JSON.stringify(cfg, null, 2));
  await writeFile(join(root, "state/agents/main/agent/settings.json"), JSON.stringify(sessionSettings, null, 2));
  const token = randomBytes(32).toString("hex");
  await writeFile(join(root, "gateway.key"), token + "\n");
  const policyPath = join(dir, "channel-policy.json");
  const info = {
    dir, root, port, controlPort, layer10Root, bindingEpoch, scopeRef, file, sessionKey, deviceId,
    configPath, policyPath, token, accountId, senderId,
  };
  if (policyEnabled) {
    await writeFile(policyPath, JSON.stringify(options.policy ?? initialPolicy(info), null, 2));
  }
  const env = {
    PATH: process.env.PATH, LANG: process.env.LANG || "en_US.UTF-8",
    HOME: join(dir, "home"), TMPDIR: join(dir, "tmp"),
    OPENCLAW_HOME: join(dir, "home"), OPENCLAW_STATE_DIR: join(root, "state"),
    OPENCLAW_CONFIG_PATH: configPath, OPENCLAW_NO_RESPAWN: "1",
    OPENCLAW_DISABLE_BONJOUR: "1", OPENCLAW_SKIP_GMAIL_WATCHER: "1",
    OPENCLAW_DISABLE_CRON_HOST_EXECUTION: "1", OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
    OPENCLAW_SKIP_CANVAS_HOST: "1",
    OPENCLAW_GATEWAY_TOKEN: token, CI: "1", OPENCLAW_OFFLINE: "1",
    LULU_E_TRANSPORT_URL: options.transportUrl,
    LULU_E_ACCOUNT_ID: accountId,
    LULU_TEST_CONTROL_PORT: String(controlPort),
    LULU_TEST_CONTROL_NOW: String(options.testNow ?? T0),
    ...(policyEnabled ? { LULU_TEST_CHANNEL_POLICY_FILE: policyPath } : {}),
    ...(external ? { LULU_TEST_EXTERNAL_DELIVERY: "1" } : {}),
    ...(options.gate ? { OPENCLAW_LULU_PRE_DELIVERY_GATE: "enabled" } : {}),
    ...(options.barrierDir ? { LULU_TEST_HANDOFF_BARRIER: options.barrierDir } : {}),
    ...(options.holdBeforeTransport ? { LULU_E_HOLD_BEFORE_TRANSPORT: "1" } : {}),
    ...(options.extraEnv ?? {}),
  };
  const agentDbPath = join(root, "state/agents/main/agent/openclaw-agent.sqlite");
  const stateDbPath = join(root, "state/state/openclaw.sqlite");
  let child;
  let log = "";
  let stopped;
  const closed = () => !child || child.exitCode !== null || child.signalCode !== null;

  async function start() {
    if (child && !closed()) throw Error("Host already running");
    log = "";
    child = spawn(process.execPath, [hostCli, "gateway", "run", "--bind", "loopback", "--port", String(port)], {
      cwd: root, env, stdio: ["ignore", "pipe", "pipe"],
    });
    for (const output of [child.stdout, child.stderr]) {
      output.setEncoding("utf8").on("data", (part) => { log = (log + part).slice(-500_000); });
    }
    const exited = once(child, "exit");
    stopped = exited;
    const end = Date.now() + 60_000;
    while (!(log.includes("[gateway] ready") && log.includes("lulu:ready:")) && Date.now() < end && !closed()) {
      await delay(150);
    }
    if (!(log.includes("[gateway] ready") && log.includes("lulu:ready:")) || closed()) {
      const detail = log.slice(-12000);
      if (!closed()) { child.kill("SIGKILL"); await exited; }
      throw Error("Isolated E host did not become ready: " + detail);
    }
    return { log };
  }

  async function stop(signal = "SIGTERM") {
    if (!child || closed()) return;
    child.kill(signal);
    const timer = setTimeout(() => { if (!closed()) child.kill("SIGKILL"); }, 12_000);
    try { await stopped; } finally { clearTimeout(timer); }
    await delay(150);
  }

  async function rpc(name, params = {}) {
    const result = await runCli(process.execPath, [hostCli, "gateway", "call", name,
      "--params", JSON.stringify(params), "--json", "--timeout", "20000"], {
      cwd: root, env, timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
    });
    const parsed = parseJson(result.stdout);
    if (parsed === undefined) throw Error("Unparseable gateway output: " + result.stdout.slice(0, 500));
    return parsed;
  }

  async function control(method, path, body) {
    const response = await fetch("http://127.0.0.1:" + controlPort + path, {
      method,
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    if (!response.ok) throw Error("test control " + method + " " + path + " -> " + response.status);
    return response.json();
  }

  async function patchDelivery(delivery) {
    const db = new DatabaseSync(agentDbPath);
    try {
      const row = db.prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?").get(sessionKey);
      if (!row) throw Error("Fixture session is missing");
      const entry = JSON.parse(row.entry_json);
      entry.delivery = {
        kind: "external",
        context: { channel: delivery.channel ?? CHANNEL, to: delivery.to, accountId: delivery.accountId },
        route: {
          channel: delivery.channel ?? CHANNEL,
          target: { to: delivery.to },
          accountId: delivery.accountId,
        },
        origin: { provider: delivery.channel ?? CHANNEL, to: delivery.to, accountId: delivery.accountId, chatType: "direct" },
      };
      db.prepare("UPDATE session_nodes SET entry_json = ? WHERE session_key = ?")
        .run(JSON.stringify(entry), sessionKey);
    } finally { db.close(); }
  }

  async function createSession() {
    const result = await rpc("sessions.create", { key: sessionKey });
    if (result && result.ok === false) throw Error("sessions.create failed: " + JSON.stringify(result.error));
    return result;
  }

  async function readState() {
    const stateDb = new DatabaseSync(stateDbPath, { readOnly: true });
    let queue = [];
    let session;
    let notices = [];
    let messages = [];
    try {
      queue = stateDb.prepare("SELECT queue_name, id, status, channel, target, account_id, " +
        "retry_count, last_error, recovery_state, platform_send_started_at, entry_json, enqueued_at, " +
        "updated_at, failed_at FROM delivery_queue_entries ORDER BY enqueued_at, id").all()
        .map((row) => ({ ...row, entry: parseJson(row.entry_json) }));
    } finally { stateDb.close(); }
    const agentDb = new DatabaseSync(agentDbPath, { readOnly: true });
    let events = [];
    try {
      const node = agentDb.prepare("SELECT session_key, current_session_id, entry_json FROM session_nodes WHERE session_key = ?").get(sessionKey);
      session = node ? { sessionKey: node.session_key, sessionId: node.current_session_id, entry: JSON.parse(node.entry_json) } : undefined;
      events = agentDb.prepare("SELECT session_id, seq, event_json, message_role, navigation_type, navigation_custom_type " +
        "FROM transcript_events ORDER BY session_id, seq").all()
        .map((row) => ({ ...row, event: parseJson(row.event_json) }));
    } finally { agentDb.close(); }
    for (const row of events) {
      const event = row.event;
      if (!event || event.type !== "message") continue;
      const message = event.message ?? {};
      const text = Array.isArray(message.content)
        ? message.content.filter((part) => part?.type === "text").map((part) => part.text).join("") : "";
      messages.push({ role: message.role, text, idempotencyKey: message.idempotencyKey,
        mirror: message.openclawDeliveryMirror });
      if (message.openclawDeliveryMirror?.kind === "plugin-notice") {
        notices.push({ sessionId: row.session_id, seq: row.seq, role: message.role, text,
          idempotencyKey: message.idempotencyKey, pluginId: message.openclawDeliveryMirror.pluginId,
          noticeType: message.openclawDeliveryMirror.type });
      }
    }
    return { queue, session, notices, messages, log: log.slice(-60_000) };
  }

  return {
    info, dir, port, controlPort, root, env, config: cfg,
    start, stop, crash: () => stop("SIGKILL"), restart: async () => { await stop(); await start(); },
    rpc, control, createSession, patchDelivery, readState,
    setPolicy: (patch) => writeFile(policyPath, JSON.stringify({ ...initialPolicy(info), ...patch }, null, 2)),
    setRawPolicy: (text) => writeFile(policyPath, text),
    log: () => log,
    get running() { return !closed(); },
    async cleanup() { try { await stop(); } finally { await rm(dir, { recursive: true, force: true }); } },
  };
}

/** Seed one W10 opening grant + candidate directly in the E store. */
export async function seedOpening(info, target, { routeRef = ROUTE, now = T0, body = null, text = null } = {}) {
  const { LayerStore, ControlBook, OpeningBook } = await import("../../core/index.ts");
  const store = LayerStore.open({
    file: info.file, scopeRef: info.scopeRef, bindingEpoch: info.bindingEpoch,
    create: false, now: () => now, busyTimeoutMs: 100, timeZone: "Asia/Shanghai",
  });
  try {
    const controls = new ControlBook(store, { now: () => now });
    const grant = controls.grant({
      target, purpose: "opening", evidence: { eventId: "grant:" + target, quote: "授权 " + target },
      expiresAt: now + 60 * DAY,
    });
    if (grant.result !== "applied" && grant.result !== "duplicate") throw Error("grant failed: " + JSON.stringify(grant));
    const book = new OpeningBook({ store, now: () => now, controls, rules: { timeZone: "Asia/Shanghai" } });
    const added = book.registerCandidate({
      contentEventId: "ce:" + target + ":" + now, version: "v1", origin: "owner_update", target,
      contentKey: "ck:" + target + ":" + now, classId: "owner_update", factual: false,
      validUntil: now + 30 * DAY, requiredGrants: [{ target, purpose: "opening" }],
      ...(routeRef ? { routeRef } : {}), title: text ?? ("标题 " + target), body: body ?? ("内容 " + target),
    });
    if (added.outcome !== "applied") throw Error("candidate failed: " + JSON.stringify(added));
    return added.candidate.candidateId;
  } finally {
    store.close();
  }
}

export async function readJson(path) {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return undefined; }
}

/** Writable SQLite handle for synthetic state changes (test-only). */
export function openLuluDb(info, readOnly = false) {
  return new DatabaseSync(info.file, readOnly ? { readOnly: true } : {});
}
