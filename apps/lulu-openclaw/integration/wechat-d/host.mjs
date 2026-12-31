// Isolated OpenClaw 2026.12.23 profile + process control for the D WeChat
// harness. Everything lives under one fresh temporary directory; no product
// profile, shared install or network target is touched.
//
// LULU_OPENCLAW_CLI may point at an experimental isolated copy of the locked
// host. The default is the locked shared package resolved from this worktree.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
export const cli = process.env.LULU_OPENCLAW_CLI
  ? resolve(process.env.LULU_OPENCLAW_CLI)
  : resolve(dirname(fileURLToPath(import.meta.resolve("openclaw"))), "../openclaw.mjs");
const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = join(here, "plugin");
const otherPluginDir = join(here, "plugin-other");
export const mainSession = "agent:main:main";
export const pluginId = "lulu";
export const otherPluginId = "wechat-d-other";
export const channelId = "wechat-d-fake";
const token = "d".repeat(64);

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

export async function waitUntil(condition, description, timeout = 20_000) {
  const end = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() >= end) throw Error("Timed out waiting for " + description);
    await delay(150);
  }
}

function databaseOptions() { return { readOnly: true }; }

function parseJson(value) { try { return JSON.parse(value); } catch { return undefined; } }

export async function createHost(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "lulu-wechat-d-"));
  const port = await freePort();
  const hostCli = options.cli ? resolve(options.cli) : cli;
  const state = {
    dir,
    port,
    transportUrl: options.transportUrl,
    pluginConfig: { transportUrl: options.transportUrl, ...(options.pluginConfig ?? {}) },
    enabled: options.enabled !== false,
    textChunkLimit: options.textChunkLimit ?? 4000,
  };
  for (const name of ["home", "tmp", "state", "state/agents", "state/agents/main",
    "state/agents/main/agent", "workspace"]) {
    await mkdir(join(dir, name), { recursive: true, mode: 0o700 });
  }
  const configPath = join(dir, "state/openclaw.json");
  function config() {
    const channels = state.enabled
      ? { [channelId]: { enabled: true, textChunkLimit: state.textChunkLimit } } : {};
    const entries = {
      "skill-workshop": { enabled: false },
      ...(state.enabled ? {
        [pluginId]: { enabled: true, config: { ...state.pluginConfig } },
        [otherPluginId]: { enabled: true, config: {} },
      } : {}),
    };
    return {
      meta: { migrations: { skillWorkshopPlugin: true } },
      gateway: {
        mode: "local", port, bind: "loopback",
        auth: { mode: "token", token: "${OPENCLAW_GATEWAY_TOKEN}" }, controlUi: { enabled: false },
      },
      discovery: { mdns: { mode: "off" } },
      update: { checkOnStart: false },
      logging: { level: "warn", consoleLevel: "info", file: join(dir, "gateway.log") },
      models: { mode: "replace", providers: { "lulu-model": {
        api: "openai-completions", baseUrl: options.modelUrl ?? "http://127.0.0.1:9/v1",
        apiKey: "local-synthetic",
        models: [{ id: "fixture", name: "fixture", input: ["text"], contextWindow: options.contextWindow ?? 200000, maxTokens: 8192 }],
      } } },
      agents: {
        defaults: {
          workspace: join(dir, "workspace"), model: { primary: "lulu-model/fixture", fallbacks: [] },
          models: { "lulu-model/fixture": {} }, modelPolicy: { allow: ["lulu-model/fixture"] },
          compaction: { enabled: false, idle: false, memoryFlush: { enabled: false } },
          timeoutSeconds: 60, skipBootstrap: true,
        },
        entries: { main: { name: "Lulu" } },
      },
      session: { dmScope: "main" }, cron: { enabled: true }, tools: { toolSearch: false },
      plugins: {
        allow: ["memory-core", "openai", ...(state.enabled ? [pluginId, otherPluginId] : [])],
        load: { paths: state.enabled ? [pluginDir, otherPluginDir] : [] },
        slots: { memory: "memory-core" },
        entries,
      },
      channels,
    };
  }
  async function writeConfig() { await writeFile(configPath, JSON.stringify(config(), null, 2)); }
  await writeConfig();

  const env = {
    PATH: process.env.PATH, LANG: process.env.LANG || "en_US.UTF-8",
    HOME: join(dir, "home"), TMPDIR: join(dir, "tmp"),
    OPENCLAW_HOME: join(dir, "home"), OPENCLAW_STATE_DIR: join(dir, "state"),
    OPENCLAW_CONFIG_PATH: configPath, OPENCLAW_NO_RESPAWN: "1",
    OPENCLAW_DISABLE_BONJOUR: "1", OPENCLAW_SKIP_GMAIL_WATCHER: "1",
    OPENCLAW_DISABLE_CRON_HOST_EXECUTION: "1", OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
    OPENCLAW_SKIP_CANVAS_HOST: "1", OPENCLAW_SKIP_CHANNELS: "1",
    OPENCLAW_GATEWAY_TOKEN: token, CI: "1", OPENCLAW_OFFLINE: "1",
    ...(options.extraEnv ?? {}),
  };
  let child;
  let log = "";
  let stopped;
  const closed = () => !child || child.exitCode !== null || child.signalCode !== null;
  const agentDbPath = join(dir, "state/agents/main/agent/openclaw-agent.sqlite");
  const stateDbPath = join(dir, "state/state/openclaw.sqlite");

  async function start() {
    if (child && !closed()) throw Error("Host already running");
    log = "";
    child = spawn(process.execPath, [hostCli, "gateway", "run", "--bind", "loopback", "--port", String(port)], {
      cwd: dir, env, stdio: ["ignore", "pipe", "pipe"],
    });
    for (const output of [child.stdout, child.stderr]) {
      output.setEncoding("utf8").on("data", (part) => { log = (log + part).slice(-400_000); });
    }
    const exited = once(child, "exit");
    stopped = exited;
    const end = Date.now() + 50_000;
    while (!log.includes("[gateway] ready") && Date.now() < end && !closed()) await delay(150);
    if (!log.includes("[gateway] ready") || closed()) {
      const detail = log.slice(-8000);
      if (!closed()) { child.kill("SIGKILL"); await exited; }
      throw Error("Isolated host did not become ready: " + detail);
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
    try {
      const result = await run(process.execPath, [hostCli, "gateway", "call", name,
        "--params", JSON.stringify(params), "--json", "--timeout", "20000"], {
        cwd: dir, env, timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
      });
      const parsed = parseJson(result.stdout);
      if (parsed === undefined) throw Error("Unparseable gateway output: " + result.stdout.slice(0, 500));
      return parsed;
    } catch (error) {
      const parsed = parseJson(error?.stdout ?? "");
      if (parsed && parsed.ok === false) return parsed;
      throw Error("Gateway call failed: " + (error?.message ?? error) + " | " + (error?.stderr ?? ""));
    }
  }

  async function notice(params) {
    const result = await rpc("wechat-d.notice", params);
    if (result && result.ok === false) throw Error("postSessionNotice failed: " + JSON.stringify(result.error));
    return result;
  }
  async function otherNotice(params) {
    const result = await rpc("wechat-d-other.notice", params);
    if (result && result.ok === false) throw Error("other postSessionNotice failed: " + JSON.stringify(result.error));
    return result;
  }
  async function capture() {
    const result = await rpc("wechat-d.capture", {});
    if (result && result.ok === false) throw Error("capture failed: " + JSON.stringify(result.error));
    return result.generation;
  }

  async function readSessionEntry() {
    const db = new DatabaseSync(agentDbPath, databaseOptions());
    try {
      const row = db.prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?").get(mainSession);
      return row ? JSON.parse(row.entry_json) : undefined;
    } finally { db.close(); }
  }
  async function patchDelivery(delivery) {
    const db = new DatabaseSync(agentDbPath);
    try {
      const row = db.prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?").get(mainSession);
      if (!row) throw Error("Fixture session is missing");
      const entry = JSON.parse(row.entry_json);
      entry.delivery = {
        kind: "external",
        context: { channel: delivery.channel ?? channelId, to: delivery.to, accountId: delivery.accountId },
        route: {
          channel: delivery.channel ?? channelId,
          target: { to: delivery.to },
          accountId: delivery.accountId,
        },
        origin: { provider: delivery.channel ?? channelId, to: delivery.to, accountId: delivery.accountId },
      };
      db.prepare("UPDATE session_nodes SET entry_json = ? WHERE session_key = ?")
        .run(JSON.stringify(entry), mainSession);
    } finally { db.close(); }
  }
  async function createSession() {
    const result = await rpc("sessions.create", { key: mainSession });
    if (result && result.ok === false) throw Error("sessions.create failed: " + JSON.stringify(result.error));
    return result;
  }

  async function readState() {
    const stateDb = new DatabaseSync(stateDbPath, databaseOptions());
    let queue = [];
    try {
      queue = stateDb.prepare("SELECT queue_name, id, status, channel, target, account_id, " +
        "retry_count, last_error, recovery_state, platform_send_started_at, entry_json, enqueued_at, " +
        "updated_at, failed_at FROM delivery_queue_entries ORDER BY enqueued_at, id").all()
        .map((row) => ({ ...row, entry: parseJson(row.entry_json) }));
    } finally { stateDb.close(); }
    const agentDb = new DatabaseSync(agentDbPath, databaseOptions());
    let session;
    let events;
    try {
      const node = agentDb.prepare("SELECT session_key, current_session_id, entry_json FROM session_nodes WHERE session_key = ?").get(mainSession);
      session = node ? { sessionKey: node.session_key, sessionId: node.current_session_id, entry: JSON.parse(node.entry_json) } : undefined;
      events = agentDb.prepare("SELECT session_id, seq, event_json, message_role, navigation_type, navigation_custom_type " +
        "FROM transcript_events ORDER BY session_id, seq").all()
        .map((row) => ({ ...row, event: parseJson(row.event_json) }));
    } finally { agentDb.close(); }
    const notices = [];
    const allTranscript = [];
    const messages = [];
    for (const row of events) {
      const event = row.event;
      if (!event || event.type !== "message") continue;
      const message = event.message ?? {};
      const text = Array.isArray(message.content)
        ? message.content.filter((part) => part?.type === "text").map((part) => part.text).join("") : "";
      allTranscript.push({ sessionId: row.session_id, seq: row.seq, role: message.role, text,
        idempotencyKey: message.idempotencyKey, mirror: message.openclawDeliveryMirror, delivery: message.openclawDelivery });
      messages.push({ role: message.role, text, idempotencyKey: message.idempotencyKey,
        mirror: message.openclawDeliveryMirror });
      if (message.openclawDeliveryMirror?.kind === "plugin-notice") {
        notices.push({ sessionId: row.session_id, seq: row.seq, role: message.role, text,
          idempotencyKey: message.idempotencyKey, pluginId: message.openclawDeliveryMirror.pluginId,
          noticeType: message.openclawDeliveryMirror.type, api: message.api, provider: message.provider,
          model: message.model });
      }
    }
    return { queue, session, notices, transcript: allTranscript, messages, log: log.slice(-40_000) };
  }

  async function updateConfig(patch) {
    if (patch.enabled !== undefined) state.enabled = patch.enabled;
    if (patch.textChunkLimit !== undefined) state.textChunkLimit = patch.textChunkLimit;
    if (patch.pluginConfig !== undefined) {
      state.pluginConfig = { transportUrl: state.transportUrl, ...patch.pluginConfig };
    }
    await writeConfig();
  }

  return {
    dir, port, env, config,
    start, stop,
    crash: () => stop("SIGKILL"),
    restart: async () => { await stop(); await start(); },
    rpc, notice, otherNotice, capture, createSession, patchDelivery, readSessionEntry, readState, updateConfig,
    log: () => log,
    get running() { return !closed(); },
    async cleanup() { try { await stop(); } finally { await rm(dir, { recursive: true, force: true }); } },
  };
}
