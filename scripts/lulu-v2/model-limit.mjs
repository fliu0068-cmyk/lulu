import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export async function limitTransport(count) {
  const { resolveModel } = await import("../../apps/agentherd/packages/herder/src/models.ts");
  const { modelFetch } = await import("../../apps/agentherd/packages/herder/src/model-fetch.ts");
  const service = {
    kind: "builtin",
    id: "deepseek",
    provider: "deepseek",
    models: ["deepseek-flash"],
  };
  const model = resolveModel(service, service.models[0]);
  assert.equal(model.baseUrl, "https://api.deepseek.com");
  assert.equal(model, resolveModel(service, service.models[0]));
  const route = "/" + randomUUID();
  const gate = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== route + "/chat/completions" || !count()) {
      res.writeHead(403).end();
      return;
    }
    try {
      const remote = await modelFetch()("https://api.deepseek.com/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: req.headers.authorization },
        redirect: "error",
        body: req,
        duplex: "half",
        signal: AbortSignal.timeout(90000),
      });
      res.writeHead(remote.status, { "content-type": remote.headers.get("content-type") });
      await pipeline(Readable.fromWeb(remote.body), res);
    } catch {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  await new Promise((resolve) => gate.listen(0, "127.0.0.1", resolve));
  // Mutate only the test process's in-memory pi-ai model. Pi receives the same
  // URL through its native extension. Nothing is written to the user's provider.
  model.baseUrl = "http://127.0.0.1:" + gate.address().port + route;
  return gate;
}
