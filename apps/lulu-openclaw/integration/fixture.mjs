// Local synthetic OpenAI transport. The installed Gateway, plugin, scheduler,
// device identities, tool dispatch and session transcript all run for real.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";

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
  const plan = { tool: undefined, rejectObservation: false, rejectChat: false, overflow: false };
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
      const kind = prompt.includes("Write the context checkpoint for this session now.") ? "CHECKPOINT"
        : ["OBSERVE", "DECIDE", "VERIFY"].find((k) => prompt.includes("LULU_" + k)) ?? "CHAT";
      const joined = JSON.stringify(data.messages);
      const tools = data.tools?.map((t) => t.function?.name) ?? [];
      calls.push({ kind, turns: data.messages.length, tools, identity: joined.includes("噜噜"),
        reflection: joined.includes("我喜欢把眼前的小事讲得有趣一些。") && joined.includes("开心"),
        curiosity: joined.replaceAll("\\", "").includes('"interests":["天文"]'),
        reference: joined.includes(opening) && joined.includes("lastAssistantOpening"),
        toolResult: last.role === "tool" ? JSON.parse(last.content) : undefined });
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
      if (kind === "CHAT" && plan.tool && tools.includes(plan.tool.name)) {
        const { name, args } = plan.tool;
        plan.tool = undefined;
        stream(response, { role: "assistant", tool_calls: [{ index: 0, id: "call_" + randomUUID(), type: "function",
          function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
        return;
      }
      const content = {
        CHAT: reply,
        OBSERVE: JSON.stringify({ changes: [], ...(prompt.includes(feedback)
          ? { feedback: { kind: "appreciation", excerpt: feedback } } : {}) }),
        DECIDE: JSON.stringify({ action: "say", text: opening }),
        VERIFY: JSON.stringify({ grounded: true, curiosity: "天文" }),
      }[kind];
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
