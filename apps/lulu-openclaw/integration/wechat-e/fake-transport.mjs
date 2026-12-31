// Loopback fake channel transport for the E handoff/recovery harness. It
// records every actual channel transport call and lets each scenario choose
// the response. Only 127.0.0.1 is ever contacted.
import { once } from "node:events";
import { createServer } from "node:http";

async function defaultHandler(_call, count) {
  // Mirrors Tencent 2.4.10's outer outbound shape: only a client id is
  // returned; no trusted server id/segments/receipt reach the host.
  return { result: { channel: "openclaw-weixin", messageId: "client-" + count } };
}

export async function startFakeTransport() {
  const calls = [];
  const entered = [];
  let handler = defaultHandler;
  const server = createServer(async (request, response) => {
    try {
      let body = "";
      request.setEncoding("utf8");
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 1_000_000) throw Error("Oversized synthetic request");
      }
      const data = body ? JSON.parse(body) : {};
      if (request.url === "/entered") {
        entered.push({ ...data, at: Date.now() });
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
        return;
      }
      if (request.url !== "/send") {
        response.writeHead(404).end();
        return;
      }
      calls.push({ ...data, at: Date.now() });
      const reply = await handler(data, calls.length);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(reply));
    } catch (error) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ throw: String(error?.message ?? error) }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  return {
    url: "http://127.0.0.1:" + port,
    calls,
    entered,
    setHandler(next) { handler = next ?? defaultHandler; },
    reset() { calls.length = 0; entered.length = 0; handler = defaultHandler; },
    close() { server.closeAllConnections?.(); server.close(); },
  };
}
