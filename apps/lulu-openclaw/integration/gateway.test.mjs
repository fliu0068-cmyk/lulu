// Opt-in: node --test integration/gateway.test.mjs (roughly 75 s).
// Uses the installed OpenClaw release, the pet's real SDK and loopback only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { grantFolder, openPdfNode } from "../../lulu-pet/pdf.mjs";
import { gateway, isPaired, openProfile } from "../../lulu-pet/profile.mjs";
import { feedback, fileName, listen, opening, query, reply, startModel } from "./fixture.mjs";

const plugin = resolve(import.meta.dirname, "..");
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

async function boot(dir, model) {
  const socket = createServer();
  const port = await listen(socket);
  socket.close();
  await once(socket, "close");
  const home = join(dir, "home");
  const state = join(home, ".openclaw");
  const workspace = join(state, "workspace");
  const temp = join(dir, "tmp");
  const config = join(state, "openclaw.json");
  for (const path of [workspace, temp]) await mkdir(path, { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  const profile = openProfile({ LULU_PET_HOME: join(dir, "pet"),
    LULU_GATEWAY_URL: "ws://127.0.0.1:" + port }, true);
  const settings = {
    enabled: true, proactive: true, deliver: false, intervalMinutes: 1, ownerId: "fixture",
    sessionKey: profile.sessionKey, deviceId: profile.operator.deviceId, macNodeId: profile.node.deviceId,
    policy: { social: true, idleMs: 0, cooldownMs: 0, quietStart: 0, quietEnd: 0 },
  };
  const cfg = {
    gateway: { mode: "local", bind: "loopback", port, controlUi: { enabled: false },
      auth: { mode: "token", token: "${OPENCLAW_GATEWAY_TOKEN}" },
      nodes: { commands: { allow: ["lulu.findPdf"] } } },
    agents: { defaults: { workspace, model: { primary: "fixture/fixture", fallbacks: [] },
      models: { "fixture/fixture": {} }, heartbeat: { every: "0m" }, timeoutSeconds: 30, skipBootstrap: true },
      list: [{ id: "main", default: true, name: "Lulu" }] },
    models: { mode: "replace", providers: { fixture: { api: "openai-completions", baseUrl: model.url,
      apiKey: "synthetic", models: [{ id: "fixture", name: "fixture", contextWindow: 32_000, maxTokens: 2048,
        reasoning: false, input: ["text"] }] } } },
    plugins: { allow: ["openai", "lulu"], load: { paths: [plugin] }, slots: { memory: "none" },
      entries: { lulu: { enabled: true, hooks: { allowConversationAccess: true, allowPromptModification: true },
        config: settings } } },
    tools: { allow: ["lulu_find_pdf", "session_status"], toolSearch: false },
    session: { dmScope: "main" }, update: { checkOnStart: false }, discovery: { mdns: { mode: "off" } },
    cron: { enabled: false }, logging: { level: "info", file: join(dir, "gateway.jsonl"), redactSensitive: "tools" },
  };
  await writeFile(config, JSON.stringify(cfg), { mode: 0o600 });
  const child = spawn(process.execPath, [cli, "gateway", "run", "--bind", "loopback", "--port", String(port)], {
    cwd: dir, stdio: ["ignore", "pipe", "pipe"],
    // Do not inherit a real account, its config, provider secrets or proxy.
    env: {
      PATH: process.env.PATH, LANG: "en_US.UTF-8", HOME: home, TMPDIR: temp, CI: "1",
      OPENCLAW_HOME: home, OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: config,
      OPENCLAW_GATEWAY_TOKEN: token, OPENCLAW_NO_RESPAWN: "1", OPENCLAW_DISABLE_BONJOUR: "1",
      OPENCLAW_SKIP_CHANNELS: "1", OPENCLAW_SKIP_GMAIL_WATCHER: "1",
      OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1", OPENCLAW_SKIP_CANVAS_HOST: "1",
    },
  });
  let log = "";
  for (const output of [child.stdout, child.stderr]) {
    output.setEncoding("utf8").on("data", (part) => { log = (log + part).slice(-300_000); });
  }
  const stopped = once(child, "exit");
  const closed = () => child.exitCode !== null || child.signalCode !== null;
  return {
    profile, token,
    async waitFor(line, timeout) {
      await until(() => {
        if (closed()) throw Error("Isolated Gateway exited before " + line);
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

function text(message) {
  return typeof message.content === "string" ? message.content :
    message.content?.filter((v) => v.type === "text").map((v) => v.text).join("");
}

test("Gateway admits paired turns, posts once, exposes the next reference and isolates background failure",
  { timeout: 200_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "lulu-oc-"));
    let model, host, operator, node;
    try {
      model = await startModel();
      host = await boot(dir, model);
      await host.waitFor("[gateway] ready", 50_000);
      await host.waitFor("lulu:ready:initiative");
      await pair(host, "operator");
      const { sessionKey } = host.profile;
      const completed = new Map();
      operator = await connect(host, "operator", false, ({ event, payload }) => {
        if (event === "chat" && ["final", "error", "aborted"].includes(payload?.state)) {
          completed.set(payload.runId, payload.state);
        }
      });
      const history = async () => (await operator.request("chat.history", { sessionKey, limit: 40 })).messages;
      async function send(message, lookup = false) {
        const start = model.calls.length;
        model.plan.lookup = lookup;
        const id = randomUUID();
        const accepted = await operator.request("chat.send", { sessionKey, message, deliver: false, idempotencyKey: id });
        const run = accepted.runId ?? id;
        await until(() => completed.has(run), "chat completion", 30_000);
        assert.equal(completed.get(run), "final");
        await until(() => model.calls.slice(start).some((c) => c.kind === "OBSERVE"), "observation");
        const calls = model.calls.slice(start);
        const chat = calls.filter((c) => c.kind === "CHAT");
        assert.deepEqual(calls.map((c) => c.kind), lookup ? ["CHAT", "CHAT", "OBSERVE"] : ["CHAT", "OBSERVE"]);
        assert.ok(chat[0].identity);
        assert.equal(text((await history()).at(-1)), reply);
        return chat;
      }

      await send("北极星" + feedback + "。");
      await host.waitFor("lulu:review-accepted", 85_000);
      await host.waitFor("lulu:transcript-only");
      assert.deepEqual(model.calls.map((c) => c.kind), ["CHAT", "OBSERVE", "DECIDE", "VERIFY"]);
      const openings = async () => (await history()).filter((m) => text(m) === opening).map((m) => m.role);
      assert.deepEqual(await openings(), ["assistant"]);
      const [next] = await send("你刚才问了什么？");
      assert.ok(next.reference, "next provider request should include the accepted opening as assistant data");
      assert.ok(next.reflection && next.curiosity, "owner feedback and verified curiosity inform future expression");

      const offline = await send("帮我在 Mac 上找北极星 PDF。", true);
      assert.equal(offline[1].toolResult.state, "mac-offline");
      await pair(host, "node");
      const folder = join(dir, "permitted");
      await mkdir(folder, { mode: 0o700 });
      await writeFile(join(folder, fileName), "synthetic");
      await writeFile(join(folder, query + ".txt"), "excluded");
      let connected = false;
      const approvals = [];
      node = openPdfNode(host.profile, await grantFolder(folder), async (q, signal) => {
        approvals.push(q);
        return !signal.aborted && q === query;
      }, (status) => { connected = status === "online"; });
      node.start();
      await until(() => connected, "paired PDF node");
      const online = await send("再在我的 Mac 搜一下北极星 PDF。", true);
      assert.deepEqual(approvals, [query]);
      assert.deepEqual(online[1].toolResult, { state: "ok", names: [fileName], truncated: false });

      model.plan.rejectObservation = true;
      const start = model.calls.length;
      await send("单独测试后台故障。");
      await host.waitFor("lulu:observation-held");
      assert.deepEqual(model.calls.slice(start).map((c) => c.kind), ["CHAT", "OBSERVE"]);
      model.plan.rejectObservation = false;
      await send("前台能继续聊天吗？");
      assert.deepEqual(await openings(), ["assistant"]);
      for (const call of model.calls.filter((c) => c.kind !== "CHAT")) {
        assert.deepEqual(call.tools, []);
        assert.equal(call.turns, 1);
      }
      t.diagnostic("One assistant opening, next-turn reference, offline/online PDF lookup, single 503 observation and continuing chat.");
    } finally {
      try {
        await Promise.allSettled([node?.revoke(), operator?.stopAndWait()]);
        await host?.close();
      } finally {
        model?.close();
        await rm(dir, { recursive: true, force: true });
      }
    }
  });
