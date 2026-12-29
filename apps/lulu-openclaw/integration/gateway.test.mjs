// Opt-in: node --test integration/gateway.test.mjs (roughly 75 s).
// Uses the installed OpenClaw release, the pet's real SDK and loopback only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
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

async function boot(dir, model) {
  const socket = createServer();
  const port = await listen(socket);
  socket.close();
  await once(socket, "close");
  const root = join(dir, "private");
  const profile = openProfile({ LULU_PET_HOME: join(dir, "pet"),
    LULU_GATEWAY_URL: "ws://127.0.0.1:" + port }, true);
  createProfile(root, {
    model: { id: "fixture", baseUrl: model.url }, port,
    proactive: true, intervalMinutes: 1, ownerId: "fixture",
    deviceId: profile.operator.deviceId, macNodeId: profile.node.deviceId,
    policy: { social: true, idleMs: 0, cooldownMs: 0, quietStart: 0, quietEnd: 0 },
    ...(process.env.LULU_TEST_SEARCH_PLUGIN ? { searchPlugin: resolve(process.env.LULU_TEST_SEARCH_PLUGIN) } : {}),
  });
  const cmd = launchOptions(root, cli);
  const token = cmd.env.OPENCLAW_GATEWAY_TOKEN;
  const child = spawn(process.execPath, [cmd.cli, ...cmd.args], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"],
    env: { ...cmd.env, CI: "1", OPENCLAW_OFFLINE: "1" },
  });
  let log = "";
  for (const output of [child.stdout, child.stderr]) {
    output.setEncoding("utf8").on("data", (part) => { log = (log + part).slice(-300_000); });
  }
  const stopped = once(child, "exit");
  const closed = () => child.exitCode !== null || child.signalCode !== null;
  return {
    profile, token, checkProfile: () => launchOptions(root, cli, {}, "check"),
    async waitFor(line, timeout) {
      await until(() => {
        if (closed()) throw Error("Isolated Gateway exited before " + line);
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
      async function send(message, tool) {
        const start = model.calls.length;
        model.plan.tool = tool;
        const id = randomUUID();
        const accepted = await operator.request("chat.send", { sessionKey, message, deliver: false, idempotencyKey: id });
        const run = accepted.runId ?? id;
        await until(() => completed.has(run), "chat completion", 30_000);
        assert.equal(completed.get(run), "final");
        await until(() => model.calls.slice(start).some((c) => c.kind === "OBSERVE"), "observation");
        const calls = model.calls.slice(start);
        const chat = calls.filter((c) => c.kind === "CHAT");
        assert.deepEqual(calls.map((c) => c.kind), tool ? ["CHAT", "CHAT", "OBSERVE"] : ["CHAT", "OBSERVE"]);
        assert.ok(chat[0].identity);
        assert.equal(text((await history()).at(-1)), reply);
        return chat;
      }

      const first = performance.now();
      const [direct] = await send("北极星" + feedback + "。");
      t.diagnostic("First direct answer and observation start after " + Math.round(performance.now() - first) + " ms");
      assert.deepEqual(direct.tools.toSorted(), ["automations", "lulu_find_pdf", "lulu_owner_note", "memory_get",
        "memory_search", "session_status", "web_fetch", ...(process.env.LULU_TEST_SEARCH_PLUGIN ? ["web_search"] : [])]);
      await host.waitFor("lulu:review-accepted", 85_000);
      await host.waitFor("lulu:transcript-only");
      assert.deepEqual(model.calls.map((c) => c.kind), ["CHAT", "OBSERVE", "DECIDE", "VERIFY"]);
      const openings = async () => (await history()).filter((m) => text(m) === opening).map((m) => m.role);
      assert.deepEqual(await openings(), ["assistant"]);
      const [next] = await send("你刚才问了什么？");
      assert.ok(next.reference, "next provider request should include the accepted opening as assistant data");
      assert.ok(next.reflection && next.curiosity, "owner feedback and verified curiosity inform future expression");

      const pdf = { name: "lulu_find_pdf", args: { query } };
      const offline = await send("帮我在 Mac 上找北极星 PDF。", pdf);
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
      const online = await send("再在我的 Mac 搜一下北极星 PDF。", pdf);
      assert.deepEqual(approvals, [query]);
      assert.deepEqual(online[1].toolResult, { state: "ok", names: [fileName], truncated: false });

      const save = { name: "lulu_owner_note", args: { action: "remember" } };
      const read = { name: "memory_get", args: { path: "memory/lulu-owner.md" } };
      const remove = { name: "lulu_owner_note", args: { action: "forget" } };
      assert.equal((await send("记住：我喜欢燕麦奶", save))[1].toolResult.state, "saved");
      assert.match((await send("核对我的笔记", read))[1].toolResult.text, /燕麦奶/);
      assert.equal((await send("忘记这条记忆：我喜欢燕麦奶", remove))[1].toolResult.state, "removed");
      assert.doesNotMatch((await send("重新读这条笔记", read))[1].toolResult.text, /燕麦奶/);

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
      model.plan.rejectChat = true;
      const before = model.calls.length;
      const failureId = randomUUID();
      const failed = await operator.request("chat.send", {
        sessionKey, message: "测试主模型不可用。", deliver: false, idempotencyKey: failureId,
      });
      const failedRun = failed.runId ?? failureId;
      await until(() => completed.has(failedRun), "foreground model failure", 20_000);
      assert.equal(completed.get(failedRun), "error");
      assert.deepEqual(model.calls.slice(before).map(c => c.kind), ["CHAT"]);
      model.plan.rejectChat = false;
      // A recovered native answer can lack a completed-turn anchor. Its
      // transcript remains usable while optional publication stays held.
      const recoveryId = randomUUID();
      const recovery = await operator.request("chat.send", {
        sessionKey, message: "模型恢复后这是一条新消息。", deliver: false, idempotencyKey: recoveryId,
      });
      const recoveryRun = recovery.runId ?? recoveryId;
      await until(() => completed.has(recoveryRun), "next request after a 503", 20_000);
      assert.equal(completed.get(recoveryRun), "final");
      assert.equal(text((await history()).at(-1)), reply);
      assert.equal(model.calls.slice(before).filter(c => c.kind === "CHAT").length, 2);
      assert.deepEqual(await openings(), ["assistant"]);
      assert.equal(host.checkProfile().env.OPENCLAW_SKIP_CHANNELS, "1");
      t.diagnostic("One assistant opening, next-turn reference, offline/online PDF lookup, single 503s in background and foreground, then a successful new request.");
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

test("a context overflow is reported once without a hidden summary, replay or loss of earlier replies",
  { timeout: 120_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "lulu-overflow-"));
    let model, host, client;
    try {
      model = await startModel();
      host = await boot(dir, model);
      await host.waitFor("[gateway] ready", 50_000);
      await host.waitFor("lulu:ready:initiative");
      await pair(host, "operator");
      const { sessionKey } = host.profile;
      const completed = new Map();
      client = await connect(host, "operator", false, ({ event, payload }) => {
        if (event === "chat" && ["final", "error", "aborted"].includes(payload?.state)) {
          completed.set(payload.runId, payload.state);
        }
      });
      async function send(message, expected) {
        const id = randomUUID();
        const accepted = await client.request("chat.send", { sessionKey, message, deliver: false, idempotencyKey: id });
        const run = accepted.runId ?? id;
        await until(() => completed.has(run), "chat response", 20_000);
        assert.equal(completed.get(run), expected);
      }
      const history = () => client.request("chat.history", { sessionKey, limit: 50 });
      for (const word of ["北极星", "北斗", "夏季大三角"]) {
        const start = model.calls.length;
        await send("我们聊聊" + word, "final");
        await until(() => model.calls.slice(start).some(c => c.kind === "OBSERVE"), "initial observation");
      }
      const before = await history();
      const start = model.calls.length;
      model.plan.overflow = true;
      await send("此请求由测试服务返回超窗错误", "error");
      await host.waitFor("lulu:overflow-replay-blocked");
      assert.deepEqual(model.calls.slice(start).map(c => c.kind), ["CHAT"]);
      const after = await history();
      assert.ok(before.sessionId);
      assert.equal(after.sessionId, before.sessionId);
      const replies = h => h.messages.filter(m => m.role === "assistant" && text(m) === reply).length;
      assert.equal(replies(before), 3);
      assert.equal(replies(after), 3);
      await send("这是一条新的请求", "final");
      assert.equal(replies(await history()), 4);
      assert.equal(model.calls.slice(start).filter(c => c.kind === "CHAT").length, 2);
    } finally {
      try {
        await client?.stopAndWait();
        await host?.close();
      } finally {
        model?.close();
        await rm(dir, { recursive: true, force: true });
      }
    }
  });
