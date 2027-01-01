// Local synthetic OpenAI transport. The installed Gateway, plugin, scheduler,
// device identities, tool dispatch and session transcript all run for real.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

export const opening = "我最近对天文有点好奇，你最想看哪颗星？";
export const feedback = "讲得很清楚，谢谢";
export const query = "北极星";
export const fileName = query + "研究.pdf";
export const reply = "我记得北极星。";

export async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

function stream(response, delta, finish) {
  const meta = { id: "chatcmpl-" + randomUUID(), object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000), model: "fixture" };
  response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
  for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: finish }]) {
    response.write("data: " + JSON.stringify({ ...meta, choices: [{ index: 0, ...choice }] }) + "\n\n");
  }
  response.end("data: [DONE]\n\n");
}

export async function startModel() {
  const calls = [];
  const plan = {
    tool: undefined, rejectObservation: false, rejectChat: false, overflow: false,
    // W13 latency fixtures: delay background observation responses and/or
    // foreground answers without changing any other behaviour.
    observeDelayMs: 0, chatDelayMs: 0,
    // Scripted layer-10 observation JSON (array of item overrides keyed by
    // arrival order). Empty means the valid empty observation for every event.
    layer10Items: undefined,
    // W13 W10 comparison: queue of tool calls consumed on successive CHAT
    // requests (used for automations plan+add), and the reply to
    // LULU_OPENING_COMPARE (default silent skip).
    toolQueue: undefined,
    compareReply: undefined,
  };
  const server = createServer(async (request, response) => {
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
      // W02 C02: the formal host speaks observation.v2; the old v1 fixture is
      // kept for historical tests. A v2 request gets items with the required
      // `requests` array (empty unless the plan scripts one).
      const observeFormat = prompt.includes("LULU_JOINT_OBSERVE_V2") ? "v2"
        : prompt.includes("LULU_JOINT_OBSERVE_V1") ? "v1" : undefined;
      const kind = prompt.includes("Write the context checkpoint for this session now.") ? "CHECKPOINT"
        : observeFormat !== undefined ? "LAYER10_OBSERVE"
          : prompt.includes("LULU_PUBLISH_VERIFY") ? "PUBLISH_VERIFY"
          : prompt.includes("LULU_OPENING_COMPARE") ? "COMPARE"
            : ["OBSERVE", "DECIDE", "VERIFY"].find((k) => prompt.includes("LULU_" + k)) ?? "CHAT";
      const joined = JSON.stringify(data.messages);
      const tools = data.tools?.map((t) => t.function?.name) ?? [];
      const call = { kind, turns: data.messages.length, tools, identity: joined.includes("噜噜"),
        reflection: joined.includes("我喜欢把眼前的小事讲得有趣一些。") && joined.includes("开心"),
        curiosity: joined.replaceAll("\\", "").includes('"interests":["天文"]'),
        reference: joined.includes(opening) && joined.includes("lastAssistantOpening"),
        toolResult: last.role === "tool" ? JSON.parse(last.content) : undefined,
        firstAt: Date.now(), endAt: null };
      calls.push(call);
      if (kind === "COMPARE") {
        const text = typeof last.content === "string" ? last.content : JSON.stringify(last.content);
        try { call.view = JSON.parse(text.split("\n").at(-1)); } catch { call.view = undefined; }
      }
      if (kind === "CHAT" && plan.chatDelayMs) await delay(plan.chatDelayMs);
      if ((kind === "OBSERVE" || kind === "LAYER10_OBSERVE") && plan.observeDelayMs) await delay(plan.observeDelayMs);
      if (kind === "CHAT" && plan.overflow) {
        plan.overflow = false;
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: {
          type: "invalid_request_error", code: "context_length_exceeded",
          message: "This model's maximum context length is 32000 tokens. Please reduce the length of the messages.",
        } }));
        return;
      }
      if (kind === "CHECKPOINT" || (kind === "OBSERVE" && plan.rejectObservation) || (kind === "CHAT" && plan.rejectChat)) {
        response.writeHead(503, { "Content-Type": "application/json" });
        response.end('{"error":{"type":"server_error","message":"local fixture unavailable"}}');
        return;
      }
      if (kind === "CHAT" && tools.length) {
        const queue = Array.isArray(plan.toolQueue) ? plan.toolQueue : undefined;
        const next = queue && queue.length ? queue[0] : plan.tool;
        if (next && tools.includes(next.name)) {
          if (queue && queue.length) queue.shift();
          else plan.tool = undefined;
          stream(response, { role: "assistant", tool_calls: [{ index: 0, id: "call_" + randomUUID(), type: "function",
            function: { name: next.name, arguments: JSON.stringify(next.args) } }] }, "tool_calls");
          return;
        }
      }
      let content = {
        CHAT: reply,
        OBSERVE: JSON.stringify({ changes: [], ...(prompt.includes(feedback)
          ? { feedback: { kind: "appreciation", excerpt: feedback } } : {}) }),
        DECIDE: JSON.stringify({ action: "say", text: opening }),
        VERIFY: JSON.stringify({ grounded: true, curiosity: "天文" }),
        PUBLISH_VERIFY: JSON.stringify({ grounded: true }),
        COMPARE: JSON.stringify(plan.compareReply ?? { action: "skip" }),
      }[kind];
      if (kind === "LAYER10_OBSERVE") {
        const text = typeof last.content === "string" ? last.content : JSON.stringify(last.content);
        const request = JSON.parse(text.split("\n").at(-1));
        const events = Array.isArray(request.events) ? request.events : [];
        content = JSON.stringify({
          format: observeFormat === "v2" ? "observation.v2" : "observation.v1",
          items: events.map((event, index) => {
            const override = Array.isArray(plan.layer10Items) ? plan.layer10Items[index] : undefined;
            return { event: event.event, controls: [], interests: [], feedback: [], amends: [], unresolved: [],
              ...(observeFormat === "v2" ? { requests: [] } : {}),
              ...(override && typeof override === "object" ? override : {}) };
          }),
        });
        call.layer10Prompt = text;
        call.layer10Format = observeFormat;
      }
      stream(response, { role: "assistant", content }, "stop");
      call.endAt = Date.now();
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

// ---- E batch in-process real-plugin harness --------------------------------
// The real plugin register entry, real Service, real tools and real W03/
// W06/W08/W09 books run over a temporary SQLite store and controllable clock.
// Only the host model, search/full-text source and loopback test seams are
// synthetic. No real model/API/network/WeChat/phone/personal data is used.
import pluginEntry from "../index.ts";
import { ControlBook, LayerStore } from "../core/index.ts";
import { createHash } from "node:crypto";
import { mkdirSync as mkdirSyncFs } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const T0 = Date.parse("2027-02-01T02:00:00Z");
const OWNER = "fixture";
const DEVICE = "fixture-device";
const SESSION = "agent:main:main";
export const sha = (value, n = 32) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, n);

export function reader(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  const exists = (table) => !!db.prepare(
    "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(table);
  return {
    all: (sql, ...params) => { try { return db.prepare(sql).all(...params); } catch { return []; } },
    row: (sql, ...params) => { try { return db.prepare(sql).get(...params); } catch { return undefined; } },
    count: (table, where = "", ...params) => exists(table)
      ? Number(db.prepare("SELECT count(*) AS n FROM " + table + " " + where).get(...params).n) : 0,
    close: () => db.close(),
  };
}

export async function startPluginHost({
  dir, layer10, publicSources, env = {}, reflection = true, proactive = false,
}) {
  const stateDir = join(dir, "state");
  const layer10Root = join(dir, "layer10");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await mkdir(layer10Root, { recursive: true, mode: 0o700 });
  const previous = new Map();
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  const jobs = new Map();
  const logs = [];
  const hooks = new Map();
  const tools = new Map();
  const services = new Map();
  // Scripted layer-10 observation items for each batched event (same shape as
  // the gateway fixture's plan.layer10Items). Tests only; unset means the
  // valid empty observation is returned.
  const plan = { layer10Items: undefined };
  const abort = new AbortController();
  let now = T0;
  const pluginConfig = {
    enabled: true, ownerId: OWNER, deviceId: DEVICE, sessionKey: SESSION, proactive,
    layer10: {
      observation: true, learning: false, research: true, reflection, opening: false, ...layer10,
      store: { root: layer10Root, provision: true, ...(layer10?.store ?? {}) },
    },
    publicSources,
  };
  const logger = { info: (line) => logs.push(String(line)), warn: (line) => logs.push("WARN:" + String(line)) };
  const api = {
    registrationMode: "full", pluginConfig, config: {},
    logger,
    runtime: {
      version: "2026.12.23",
      system: {
        captureSessionGeneration: async () => ({ agentId: "main", sessionKey: SESSION, storePath: "fixture", sessionId: "session", lifecycleRevision: null }),
        postSessionNotice: async () => ({ status: "posted", delivered: false }),
      },
      agent: { session: { getSessionEntryAsync: async () => ({ sessionId: "session", updatedAt: now }) } },
      llm: {
        complete: async (request) => {
          const prompt = String(request?.messages?.at(-1)?.content ?? "");
          let text = "{}";
          if (prompt.includes("LULU_JOINT_OBSERVE_V2")) {
            const parsed = JSON.parse(prompt.split("\n").at(-1));
            const events = Array.isArray(parsed.events) ? parsed.events : [];
            text = JSON.stringify({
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
          return {
            agentId: "main", model: "fixture", provider: "fixture", stopReason: "stop",
            execution: { mode: "direct-provider" }, text,
          };
        },
      },
      modelConfig: { resolveDefaultModelForAgent: () => ({ provider: "fixture", model: "fixture" }) },
      webSearch: { search: async () => { throw Error("real webSearch is unreachable in the synthetic host"); } },
      nodes: {},
    },
    registerTool(definition, meta) { tools.set(meta.name, definition); },
    on(event, handler) {
      const list = hooks.get(event) ?? [];
      list.push(handler);
      hooks.set(event, list);
    },
    registerService(definition) { services.set(definition.id, definition); },
  };
  pluginEntry.register(api);
  const service = services.get("lulu");
  if (!service) throw Error("the real lulu service was not registered");
  const scheduler = {
    now: () => now,
    signal: abort.signal,
    schedule: (job) => { jobs.set(job.id, { job, dueAt: now + (job.delayMs ?? 0) }); },
  };
  await service.start({ scheduler, stateDir, logger });
  const fire = (event, payload, context) => {
    for (const handler of hooks.get(event) ?? []) handler(payload, context);
  };
  let turns = 0;
  function admit(text, runId = "run-" + (++turns), messageId = "msg-" + turns) {
    const ctx = {
      agentId: "main", sessionKey: SESSION, requesterDeviceId: DEVICE, trigger: "user",
      runId, sessionId: "session-" + turns,
    };
    fire("before_prompt_build", { currentUserMessage: text, currentUserMessageId: messageId }, ctx);
    return ctx;
  }
  async function delegate(ctx, args) {
    const tool = tools.get("lulu_request_delegation").create(ctx);
    if (!tool) throw Error("the real delegation tool is unavailable");
    const result = await tool.execute(randomUUID(), args, abort.signal);
    // Complete the foreground turn so W03/W08 can verify the input; the
    // scripted model returns the valid empty observation.v2 batch.
    fire("agent_end", { success: true, messages: [{ role: "assistant", stopReason: "stop" }] }, {
      ...ctx, completedTurn: { sessionId: ctx.sessionId, entryId: "entry-" + ctx.runId },
    });
    now += 2_000;
    for (const [id, entry] of [...jobs]) {
      if (!id.startsWith("lulu-observe:") && id !== "lulu-layer10-batch") continue;
      jobs.delete(id);
      await entry.job.run();
    }
    return result.details;
  }
  async function dueObservationJobs() {
    for (let guard = 0; guard < 30; guard++) {
      const due = [...jobs].filter(([id, entry]) =>
        (id.startsWith("lulu-observe:") || id === "lulu-layer10-batch") && entry.dueAt <= now);
      if (due.length === 0) return;
      for (const [id] of due) {
        const entry = jobs.get(id);
        jobs.delete(id);
        await entry.job.run();
      }
    }
    throw Error("observation jobs did not settle");
  }
  // One real owner turn with scripted observation items. The model, Service,
  // W02 observer, W03/W06 books and SQLite are the real documented path.
  async function message(text, items) {
    plan.layer10Items = items;
    const ctx = admit(text);
    fire("agent_end", { success: true, messages: [{ role: "assistant", stopReason: "stop" }] }, {
      ...ctx, completedTurn: { sessionId: ctx.sessionId, entryId: "entry-" + ctx.runId },
    });
    now += 2_500;
    await dueObservationJobs();
    plan.layer10Items = undefined;
  }
  async function runJob(id) {
    const entry = jobs.get(id);
    if (!entry) throw Error("scheduled job " + id + " does not exist");
    await entry.job.run();
    return entry;
  }
  return {
    dir, stateDir, layer10Root, logs, jobs, tools, hooks, pluginConfig, service, plan,
    get now() { return now; },
    advance(ms) { now += ms; },
    setNow(value) { now = value; },
    admit, delegate, fire, runJob, message, dueObservationJobs,
    async runResearch() { return runJob("lulu-research"); },
    async db() {
      const files = (await readdir(layer10Root)).filter((name) => name.endsWith(".db"));
      if (files.length !== 1) throw Error("expected exactly one layer-10 store file");
      return reader(join(layer10Root, files[0]));
    },
    async close() {
      try { service.stop(); } catch { /* already stopped */ }
      abort.abort();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

export async function withPluginHost(options, body) {
  const dir = await mkdtemp(join(tmpdir(), "lulu-e-host-"));
  let host;
  try {
    host = await startPluginHost({ dir, ...options });
    return await body(host);
  } finally {
    try { await host?.close(); } catch { /* closed */ }
    await rm(dir, { recursive: true, force: true });
  }
}

export function seedControlStore({ dir, now = T0, grants = [], watches = [], ownGrants = [] }) {
  const layer10Root = join(dir, "layer10");
  const deviceId = DEVICE;
  const bindingEpoch = "b." + sha([OWNER, deviceId, null, null, null]);
  const scopeRef = "lulu.scope." + sha([OWNER]);
  const file = join(layer10Root, bindingEpoch + ".db");
  mkdirSyncFs(layer10Root, { recursive: true, mode: 0o700 });
  const seed = LayerStore.open({
    file, scopeRef, bindingEpoch, create: true, now: () => now, timeZone: "Asia/Shanghai",
  });
  try {
    const controls = new ControlBook(seed, { now: () => now });
    for (const grant of grants) {
      const result = controls.grant({
        target: grant.target, purpose: grant.purpose ?? "research",
        evidence: { eventId: "seed-grant:" + grant.target + ":" + (grant.purpose ?? "research"), quote: grant.quote ?? ("授权 " + grant.target) },
        expiresAt: grant.expiresAt ?? now + 60 * 86_400_000,
      });
      if (result.result !== "applied") throw Error("seed grant failed: " + result.result);
    }
    for (const watch of watches) {
      const result = controls.observe({
        sourceNamespace: "pet", sourceMessageId: "seed-watch:" + watch.target,
        contentFingerprint: createHash("sha256").update("seed-watch:" + watch.target).digest("hex"),
        receivedAt: now, text: watch.text ?? ("关注" + watch.target), incidentId: "seed-watch:" + watch.target,
        controls: [{ kind: "watch", target: watch.target, purpose: watch.purpose ?? "research", quote: watch.text ?? ("关注" + watch.target) }],
        catalog: watch.catalog ?? {
          targets: [{ id: watch.target, label: watch.label ?? watch.target }], globalTargets: ["*"], newSlots: [],
        },
      });
      if (result.outcome !== "applied") throw Error("seed watch failed: " + result.outcome);
    }
    for (const grant of ownGrants) {
      const result = controls.grant({
        target: grant.target, purpose: "research",
        evidence: { eventId: "seed-idea-grant:" + grant.target, quote: grant.quote ?? ("批准 " + grant.target) },
        expiresAt: grant.expiresAt ?? now + 60 * 86_400_000,
      });
      if (result.result !== "applied") throw Error("seed own grant failed: " + result.result);
    }
  } finally {
    seed.close();
  }
  return { file, layer10Root, scopeRef, bindingEpoch, deviceId };
}
