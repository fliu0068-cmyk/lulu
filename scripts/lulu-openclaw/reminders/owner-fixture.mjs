// The only simulated component is the model transport. Each synthetic
// operator connects with the pet's SDK identity, just like the shipped client.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { mainSession } from "../profile.mjs";
import { cancelledMarker, dueMarker, reminder } from "./scenario.mjs";

// Readiness belongs to this process. A previous Gateway's log file is not
// evidence that a restarted service loaded, even when /readyz is healthy.
export function watchLuluService(child) {
  let started = false;
  const marker = "lulu:ready:initiative";
  for (const stream of [child.stdout, child.stderr]) {
    let tail = "";
    stream.setEncoding("utf8").on("data", chunk => {
      if (started) return;
      const text = tail + chunk;
      started = text.includes(marker);
      tail = text.slice(1 - marker.length);
    });
  }
  return async (rpc, signal, waitMs = 3_000) => {
    const result = await rpc("plugins.list");
    const active = result?.plugins?.some(p => p.id === "lulu" && p.enabled === true && p.runtime?.state === "active");
    assert.ok(active, "Gateway is responding but the Lulu plugin is not active");
    const deadline = Date.now() + waitMs;
    while (!started && Date.now() < deadline) await delay(100, undefined, { signal });
    assert.ok(started, "Lulu is listed but its initiative service has not reported ready");
  };
}

export function checkSavedReminder(saved, body) {
  assert.ok(saved?.id && saved.name === body && saved.sessionTarget === "main");
  assert.equal(saved.payload.kind, "systemEvent");
  assert.deepEqual(saved.payload.toolsAllow, []);
  assert.notEqual(saved.payload.text, body);
  assert.match(saved.payload.text, /^LULU_NOTICE_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    "Expected a one-time Lulu marker in place of user text");
  assert.equal(saved.delivery, undefined);
}

export function modelFixture() {
  let step;
  const counts = { chat: 0, observe: 0, due: [] };
  let fault;
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.method, "POST");
      assert.equal(request.url, "/v1/chat/completions");
      let raw = "";
      request.setEncoding("utf8");
      for await (const chunk of request) {
        raw += chunk;
        if (raw.length > 2_000_000) throw Error("Oversized synthetic prompt");
      }
      const data = JSON.parse(raw);
      const last = data.messages.at(-1);
      const delta = { role: "assistant" };
      const tools = data.tools?.map(t => t.function) ?? [];
      if (JSON.stringify(last.content).includes("LULU_OBSERVE")) {
        counts.observe++;
        assert.equal(tools.length, 0);
        delta.content = '{"changes":[]}';
      } else if (step) {
        counts.chat++;
        assert.ok(data.stream);
        const scheduler = tools.find(t => t.name === "automations");
        assert.deepEqual(scheduler?.parameters?.properties?.action?.enum?.toSorted(),
          ["add", "list", "plan", "remove"], "Unexpected ordinary scheduling permissions");
        if (last.role === "tool") step.results.push(JSON.parse(last.content));
        const params = step.actions.shift();
        if (params) {
          delta.tool_calls = [{ index: 0, id: "call_" + randomUUID(), type: "function",
            function: { name: "automations", arguments: JSON.stringify(params) } }];
        } else delta.content = "本地测试已结束。";
      } else {
        counts.due.push(Date.now());
        response.writeHead(503, { "Content-Type": "application/json" })
          .end('{"error":{"type":"server_error","message":"Unexpected scheduled inference"}}');
        return;
      }
      const meta = { id: "chatcmpl-" + randomUUID(), object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000), model: "fixture" };
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      const finish = delta.tool_calls ? "tool_calls" : "stop";
      for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: finish }]) {
        response.write("data: " + JSON.stringify({ ...meta, choices: [{ index: 0, ...choice }] }) + "\n\n");
      }
      response.end("data: [DONE]\n\n");
    } catch (error) {
      fault ??= error;
      response.writeHead(400).end();
    }
  });

  async function arrange(profile, token, signal) {
    const { gateway, isPaired } = await import("../../../apps/lulu-pet/profile.mjs");
    const completed = new Map();
    async function connect(bootstrap) {
      const next = Promise.withResolvers();
      const client = gateway(profile, "operator", {
        onHelloOk: next.resolve, onConnectError: next.reject,
        onEvent: ({ event, payload }) => {
          if (event === "chat" && ["final", "error", "aborted"].includes(payload?.state)) {
            completed.set(payload.runId, payload.state);
          }
        },
      }, bootstrap);
      const timeout = setTimeout(() => next.reject(Error("Test owner connection timeout")), 15_000);
      try {
        client.start();
        assert.equal((await next.promise).auth.role, "operator");
        assert.ok(isPaired(profile, "operator"));
        return client;
      } catch (error) { await client.stopAndWait(); throw error; }
      finally { clearTimeout(timeout); }
    }

    await (await connect(token)).stopAndWait();
    const client = await connect();
    async function send(message, actions) {
      const idempotencyKey = randomUUID();
      const results = [];
      step = { actions, results };
      try {
        const accepted = await client.request("chat.send", {
          sessionKey: mainSession, message, idempotencyKey, deliver: false,
        });
        const run = accepted.runId ?? idempotencyKey;
        const deadline = Date.now() + 25_000;
        while (!completed.has(run) && Date.now() < deadline) await delay(100, undefined, { signal });
        if (fault) throw fault;
        assert.equal(completed.get(run), "final");
        assert.equal(actions.length, 0);
        assert.ok(!results.some(r => r.status === "error"), "OpenClaw declined a foreground reminder operation");
        // A terminal event can arrive before the current reply owner's release.
        // Give the next request a fresh foreground turn, never replay a write.
        await delay(1100, undefined, { signal });
        return results;
      } finally { step = undefined; }
    }
    async function add(body) {
      const [plan, saved] = await send("35秒后提醒我" + body, [
        { action: "plan", names: [body] },
        { action: "add", job: reminder(body, Date.now() + 35_000) },
      ]);
      assert.equal(plan?.type, "automation_creation_plan");
      checkSavedReminder(saved, body);
      return saved;
    }
    try {
      const due = await add(dueMarker);
      const cancelled = await add(cancelledMarker);
      assert.notEqual(due.payload.text, cancelled.payload.text, "Different reminders need independent markers");
      const [list, result] = await send("取消" + cancelledMarker + "的提醒", [
        { action: "list" }, { action: "remove", jobId: cancelled.id },
      ]);
      assert.deepEqual(list.jobs.map(job => job.id).sort(), [due.id, cancelled.id].sort());
      assert.equal(result.removed, true);
      return { due: due.id, at: Date.parse(due.schedule.at),
        cancelled: cancelled.id, lastDue: Date.parse(cancelled.schedule.at) };
    } finally { await client.stopAndWait(); }
  }
  return { server, arrange, counts, check() { if (fault) throw fault; } };
}
