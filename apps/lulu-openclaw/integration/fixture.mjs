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
