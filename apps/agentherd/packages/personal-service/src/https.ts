// The operator supplies TLS material and explicitly chooses where to listen.
// Constructing this server never binds a port, discovers credentials or opens a profile.
import { createServer, type ServerOptions } from "node:https";
import type { DeviceApi } from "./device-api.ts";
import { deviceHandler } from "./device-transport.ts";

const limit = 128 * 1024;
export function personalHttps(
  origin: string,
  devices: DeviceApi | (() => DeviceApi),
  tls: Pick<ServerOptions, "key" | "cert">,
) {
  if (!tls.key || !tls.cert) throw Error("TLS identity required");
  let handler = typeof devices === "function" ? undefined : deviceHandler(origin, devices);
  const target = new URL(origin);
  const server = createServer(
    { key: tls.key, cert: tls.cert, minVersion: "TLSv1.2", maxHeaderSize: 8192 },
    async (req, res) => {
      const fail = (status: number) => {
        if (!res.headersSent)
          res.writeHead(status, { "cache-control": "no-store", connection: "close" });
        res.end();
      };
      try {
        if (
          req.method !== "POST" ||
          req.headers.host !== target.host ||
          !/^\/v1\/[a-z]+$/u.test(req.url ?? "")
        )
          return fail(404);
        if (Number(req.headers["content-length"]) > limit) return fail(413);
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of req) {
          const data = Buffer.from(chunk);
          total += data.length;
          if (total > limit) return fail(413);
          chunks.push(data);
        }
        const headers = new Headers();
        for (const name of ["authorization", "content-type", "origin"] as const) {
          const value = req.headers[name];
          if (typeof value === "string") headers.set(name, value);
        }
        if (!handler && typeof devices === "function") handler = deviceHandler(origin, devices());
        if (!handler) return fail(503);
        const response = await handler(
          new Request(new URL(req.url ?? "/", target), {
            method: "POST",
            body: Buffer.concat(chunks),
            headers,
          }),
        );
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      } catch {
        fail(400);
      }
    },
  );
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  return server;
}
