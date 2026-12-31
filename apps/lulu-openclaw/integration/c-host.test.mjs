// W02 C01/C02 E2 host tool path. Opt-in:
//   node --test apps/lulu-openclaw/integration/c-host.test.mjs
// Uses the locked OpenClaw host, a synthetic loopback provider, a temporary
// local profile and local SQLite only. No real model, network target, WeChat,
// personal profile or channel is used.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gateway, isPaired, openProfile } from "../../lulu-pet/profile.mjs";
import { createProfile, launchOptions, servicesReady } from "../../../scripts/lulu-openclaw/profile.mjs";
import { ControlBook, LayerStore } from "../core/index.ts";

const cli = process.env.LULU_OPENCLAW_CLI
  ? resolve(process.env.LULU_OPENCLAW_CLI)
  : resolve(dirname(fileURLToPath(import.meta.resolve("openclaw"))), "../openclaw.mjs");
const SEARCH_PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), "../node_modules/@openclaw/duckduckgo-plugin");

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

function stream(response, delta, finish) {
  const meta = {
    id: "chatcmpl-" + randomUUID(), object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000), model: "fixture",
  };
  response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
  for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: finish }]) {
    response.write("data: " + JSON.stringify({ ...meta, choices: [{ index: 0, ...choice }] }) + "\n\n");
  }
  response.end("data: [DONE]\n\n");
}

// Local synthetic OpenAI transport, self-contained in this W02 test file so
// the W13-locked shared fixture is left untouched.
async function startModel() {
  const calls = [];
  const plan = { toolQueue: undefined, layer10Items: undefined };
  const server = createHttpServer(async (request, response) => {
    try {
      if (request.url === "/v1/models") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ object: "model", id: "fixture" }] }));
        return;
      }
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") throw Error("Unexpected endpoint");
      let body = "";
      request.setEncoding("utf8");
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 2_000_000) throw Error("Oversized fixture request");
      }
      const data = JSON.parse(body);
      if (!data.stream || data.model !== "fixture") throw Error("Wrong provider");
      const last = data.messages.at(-1);
      const prompt = JSON.stringify(last.content);
      const kind = prompt.includes("LULU_JOINT_OBSERVE_V2") ? "LAYER10_OBSERVE" : "CHAT";
      const tools = data.tools?.map((tool) => tool.function?.name) ?? [];
      const call = {
        kind, tools,
        toolResult: last.role === "tool" ? JSON.parse(last.content) : undefined,
      };
      calls.push(call);
      if (kind === "CHAT" && tools.length) {
        const queue = Array.isArray(plan.toolQueue) ? plan.toolQueue : undefined;
        const next = queue && queue.length ? queue[0] : undefined;
        if (next && tools.includes(next.name)) {
          queue.shift();
          stream(response, { role: "assistant", tool_calls: [{ index: 0, id: "call_" + randomUUID(),
            type: "function", function: { name: next.name, arguments: JSON.stringify(next.args) } }] }, "tool_calls");
          return;
        }
      }
      let content = "我记下了。";
      if (kind === "LAYER10_OBSERVE") {
        const text = typeof last.content === "string" ? last.content : JSON.stringify(last.content);
        const requestData = JSON.parse(text.split("\n").at(-1));
        const events = Array.isArray(requestData.events) ? requestData.events : [];
        content = JSON.stringify({
          format: "observation.v2",
          items: events.map((event, index) => {
            const override = Array.isArray(plan.layer10Items) ? plan.layer10Items[index] : undefined;
            return {
              event: event.event, controls: [], interests: [], feedback: [], amends: [], unresolved: [], requests: [],
              ...(override && typeof override === "object" ? override : {}),
            };
          }),
        });
      }
      stream(response, { role: "assistant", content }, "stop");
    } catch {
      response.writeHead(400).end();
    }
  });
  const port = await listen(server);
  return {
    calls, plan, url: "http://127.0.0.1:" + port + "/v1",
    close() { server.close(); server.closeAllConnections(); },
  };
}

async function until(condition, description, timeout = 15_000) {
  const end = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() >= end) throw Error("Timed out waiting for " + description);
    await delay(100);
  }
}

async function boot(dir, model) {
  const socket = createServer();
  const port = await new Promise((done) => {
    socket.listen(0, "127.0.0.1");
    socket.once("listening", () => done(socket.address().port));
  });
  socket.close();
  await once(socket, "close");
  const root = join(dir, "private");
  const storeRoot = join(dir, "layer10-store");
  const controlPort = await freePort();
  await mkdir(storeRoot, { recursive: true, mode: 0o700 });
  const profile = openProfile({ LULU_PET_HOME: join(dir, "pet"), LULU_GATEWAY_URL: "ws://127.0.0.1:" + port }, true);
  createProfile(root, {
    model: { id: "fixture", baseUrl: model.url }, port,
    proactive: false, intervalMinutes: 1, ownerId: "fixture",
    deviceId: profile.operator.deviceId,
    // W07 local synthetic full-text wiring: only the test process sets the
    // fixture switch; the real `postSessionNotice`/tool/scheduler paths run.
    searchPlugin: SEARCH_PLUGIN,
    publicSources: [{ topic: "acoustics", query: "acoustics", origin: "https://alpha.example" }],
    layer10: {
      observation: true, learning: false, research: true, opening: true,
      query: { publicScope: ["acoustics"], timeWindows: [{ startHour: 0, endHour: 0 }] },
      store: { root: storeRoot, provision: true },
    },
  });
  const cmd = launchOptions(root, cli);
  const token = cmd.env.OPENCLAW_GATEWAY_TOKEN;
  const child = spawn(process.execPath, [cmd.cli, ...cmd.args], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...cmd.env, CI: "1", OPENCLAW_OFFLINE: "1", OPENCLAW_NO_RESPAWN: "1",
      LULU_TEST_CONTROL_PORT: String(controlPort), LULU_TEST_SOURCE_FIXTURE: "1",
    },
  });
  let log = "";
  for (const output of [child.stdout, child.stderr]) {
    output.setEncoding("utf8").on("data", (part) => { log = (log + part).slice(-200_000); });
  }
  const stopped = once(child, "exit");
  const closed = () => child.exitCode !== null || child.signalCode !== null;
  return {
    profile, storeRoot, token, controlPort,
    async waitFor(line, timeout) {
      await until(() => {
        if (closed()) throw Error("Isolated Gateway exited before " + line + " | " + log.slice(-2000));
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

async function controlTest(port, method, path, body) {
  const response = await fetch("http://127.0.0.1:" + port + path, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  assert.equal(response.ok, true, "test control " + method + " " + path + " -> " + response.status);
  return response.json();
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

async function storeFile(root) {
  const names = await readdir(root);
  const file = names.find((name) => name.endsWith(".db"));
  assert.ok(file, "layer-10 store exists");
  return join(root, file);
}

test("E2 C-host: registered tools, dual/missed delegation dedupe, status trace and stop-opening", { timeout: 240_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "lulu-c-host-"));
  let model, host, operator;
  try {
    model = await startModel();
    host = await boot(dir, model);
    await host.waitFor("[gateway] ready", 50_000);
    await host.waitFor("lulu:ready:chat", 50_000);
    await pair(host, "operator");
    const { sessionKey } = host.profile;
    const completed = new Map();
    operator = await connect(host, "operator", false, ({ event, payload }) => {
      if (event === "chat" && ["final", "error", "aborted"].includes(payload?.state)) {
        completed.set(payload.runId, payload.state);
      }
    });
    const file = await storeFile(host.storeRoot);
    const scalar = (table, where = "") => {
      const database = new DatabaseSync(file, { readOnly: true });
      try {
        const exists = database.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
        if (!exists) return 0;
        return Number((database.prepare("SELECT count(*) AS n FROM " + table + " " + where).get()).n);
      } finally { database.close(); }
    };
    const row = (sql, ...params) => {
      const database = new DatabaseSync(file, { readOnly: true });
      try { return database.prepare(sql).get(...params); } finally { database.close(); }
    };
    async function openBook() {
      const meta = row("SELECT scope_ref, binding_epoch FROM store_meta WHERE id = 1");
      const store = LayerStore.open({
        file, scopeRef: meta.scope_ref, bindingEpoch: meta.binding_epoch, busyTimeoutMs: 2000,
      });
      return { store, book: new ControlBook(store) };
    }
    async function send(message, toolQueue, layer10Items) {
      const start = model.calls.length;
      model.plan.toolQueue = toolQueue;
      model.plan.layer10Items = layer10Items;
      const id = randomUUID();
      const accepted = await operator.request("chat.send", { sessionKey, message, deliver: false, idempotencyKey: id });
      const run = accepted.runId ?? id;
      await until(() => completed.has(run), "chat completion", 45_000);
      assert.equal(completed.get(run), "final");
      // The service clock is the opt-in test clock: advance past the 1.5 s
      // observation silence window and run the due batch job explicitly.
      await delay(150);
      await controlTest(host.controlPort, "POST", "/advance", { ms: 2_000 });
      await controlTest(host.controlPort, "POST", "/run-due", {});
      await until(() => model.calls.slice(start).some((call) => call.kind === "LAYER10_OBSERVE"),
        "layer-10 observation", 30_000);
      await delay(400);
      return model.calls.slice(start);
    }

    const researchText = "未来两周帮我查公开项目甲的官方更新，有影响升级的变化就告诉我";
    const researchQuote = "未来两周帮我查公开项目甲的官方更新";
    const openingQuote = "有影响升级的变化就告诉我";
    const delegateArgs = {
      target: "slot:1", purpose: "research", quote: researchQuote, term: "explicit",
      new_label: "公开项目甲", time_quote: "未来两周",
    };

    // 1) Both paths: main tool + observation.v2 propose the same research
    // delegation for this event; the observation also proposes the separate
    // opening purpose with the same target.
    const calls1 = await send(researchText, [{
      name: "lulu_request_delegation", args: delegateArgs,
    }], [{
      requests: [
        {
          kind: "delegate", target: "slot:1", purpose: "research", quote: researchQuote,
          term: "explicit", new_label: "公开项目甲", time_quote: "未来两周",
        },
        {
          kind: "delegate", target: "slot:1", purpose: "opening", quote: openingQuote,
          term: "short", new_label: "公开项目甲",
        },
      ],
    }]);
    const chats1 = calls1.filter((call) => call.kind === "CHAT");
    assert.equal(chats1.length, 2, "one tool round trip");
    for (const name of ["lulu_request_delegation", "lulu_answer_clarification", "lulu_owner_status"]) {
      assert.ok(chats1[0].tools.includes(name), "host exposes registered tool " + name);
    }
    const toolResult1 = chats1[1].toolResult;
    assert.equal(toolResult1.outcome, "applied");
    assert.equal(toolResult1.registration_state, "pending_verification");
    assert.ok(toolResult1.op_id);
    assert.equal(scalar("control_grant"), 2, "one research and one opening grant");
    assert.equal(scalar("control_decision"), 2, "one decision per purpose");
    assert.equal(scalar("control_registration"), 1, "only research has a registration todo");
    assert.equal(scalar("control_registration", "WHERE state = 'pending'"), 1,
      "the registration is durable but still pending verification/registration");
    assert.equal(scalar("control_decision", "WHERE target_id = '" + String(row("SELECT target_id FROM control_grant WHERE purpose = 'research'").target_id).replaceAll("'", "''") + "' AND purpose = 'research'"), 1,
      "the observation proposal deduped to the same decision");
    const grants1 = row("SELECT count(*) AS n FROM control_grant");
    assert.equal(Number(grants1.n), 2);
    const targetA = String(row("SELECT target_id FROM control_grant WHERE purpose = 'research'").target_id);
    assert.ok(targetA.startsWith("evt."));
    // Consume the registration through the real host W08 wiring (the
    // `lulu-research` job runs the W08 cycle, which consumes the W03 todo,
    // creates the stable question and performs a local synthetic full-text
    // research step). No manual/synthetic W08 callback is involved.
    await controlTest(host.controlPort, "POST", "/run", { id: "lulu-research" });
    await until(() => scalar("control_registration", "WHERE state = 'registered'") === 1,
      "W08 registration consumed by the real host", 15_000);
    const registrationRow = row("SELECT question_id, plan_revision FROM control_registration WHERE target_id = ?", targetA);
    assert.ok(registrationRow?.question_id, "the registration has the W08 question id");
    assert.equal(scalar("research_question", "WHERE question_id = '" + String(registrationRow.question_id).replaceAll("'", "''") + "'"), 1,
      "W08 created exactly one stable question for the delegation");
    const questionRow = row(
      "SELECT s.kind AS subject_kind, q.grant_target FROM research_question q "
      + "JOIN research_subject s ON s.subject_id = q.subject_id WHERE q.question_id = ?",
      registrationRow.question_id,
    );
    assert.equal(questionRow.subject_kind, "owner_watch");
    assert.equal(questionRow.grant_target, targetA);
    // The local synthetic full-text path produced a complete verified source
    // record (no real internet; LULU_TEST_SOURCE_FIXTURE=1).
    await until(() => scalar("research_document", "WHERE state = 'current'") >= 1,
      "W08 research step stored a complete source record", 15_000);
    const document = row("SELECT record_json FROM research_document WHERE state = 'current' LIMIT 1");
    const sourceRecord = JSON.parse(document.record_json);
    assert.equal(sourceRecord.completeness, "complete");
    assert.equal(sourceRecord.integrity, "verified");
    assert.ok(sourceRecord.normalizedText.length > sourceRecord.excerpt.length);
    assert.equal(scalar("control_registration", "WHERE state = 'registered'"), 1);
    assert.equal(scalar("control_registration"), 1);

    // 2) Missed main tool call: only observation.v2 proposes the next topic.
    const missedText = "请帮我研究公开项目乙";
    const calls2 = await send(missedText, undefined, [{
      requests: [{
        kind: "delegate", target: "slot:2", purpose: "research", quote: missedText,
        term: "short", new_label: "公开项目乙",
      }],
    }]);
    assert.equal(calls2.filter((call) => call.kind === "CHAT").length, 1, "no tool round trip was needed");
    await until(() => scalar("control_grant") === 3, "backfilled grant", 5_000);
    const targetB = String(row("SELECT target_id FROM control_grant WHERE quote_span = ?", missedText).target_id);
    assert.equal(scalar("control_registration"), 2);
    assert.equal(scalar("control_decision"), 3, "two purposes for A plus research for B");
    assert.equal(scalar("control_registration", "WHERE state = 'pending'"), 1, "B waits for W08 registration");
    // Different events reuse slot:2 without colliding with slot:1/A.
    assert.notEqual(targetA, targetB);

    // 3) Owner status query through the host tool: read-only and traceable.
    const revisionBefore = Number(row("SELECT control_revision AS n FROM scope_state WHERE id = 1").n);
    const calls3 = await send("你在跟进什么", [{
      name: "lulu_owner_status", args: { target: targetA },
    }], undefined);
    const chats3 = calls3.filter((call) => call.kind === "CHAT");
    assert.equal(chats3.length, 2);
    const status = chats3[1].toolResult;
    assert.equal(status.outcome, "applied");
    assert.equal(status.known, true);
    assert.equal(status.trace.registrations[0].state, "registered");
    assert.equal(status.trace.registrations[0].questionId, registrationRow.question_id);
    assert.equal(Number(row("SELECT control_revision AS n FROM scope_state WHERE id = 1").n), revisionBefore,
      "the status query did not mutate control state");

    // 4) Stop only the opening purpose: research grant and registration remain.
    const calls4 = await send("先别推，资料继续查", undefined, [{
      controls: [{ kind: "stop", target: targetA, purpose: "opening", quote: "先别推" }],
      requests: [],
    }]);
    assert.equal(calls4.filter((call) => call.kind === "CHAT").length, 1);
    await until(() => {
      const database = new DatabaseSync(file, { readOnly: true });
      try {
        return String(database.prepare(
          "SELECT state FROM control_grant WHERE target_id = ? AND purpose = 'opening'",
        ).get(targetA)?.state) === "revoked";
      } finally { database.close(); }
    }, "opening grant revoked", 5_000);
    assert.equal(String(row("SELECT state FROM control_grant WHERE target_id = '" + targetA + "' AND purpose = 'research'").state), "active");
    assert.equal(String(row("SELECT state FROM control_registration WHERE target_id = '" + targetA + "'").state), "registered");
    assert.equal(scalar("opening_attempt"), 0, "no opening attempt was created");
    assert.equal(scalar("publication_attempt"), 0, "no publication attempt was created");
  } finally {
    await operator?.stopAndWait().catch(() => {});
    await host?.close().catch(() => {});
    await model?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
