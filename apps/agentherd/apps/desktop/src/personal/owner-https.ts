// The only remote endpoint is the loopback service at the far end of a private pipe.
import { X509Certificate } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Agent, request } from "node:https";
import type { Duplex } from "node:stream";
import { checkServerIdentity, connect, TLSSocket } from "node:tls";

const loopback = "127.0.0.1";
const route = /^\/v1\/(?:pair|identity|history|ack|send|stop|typing|originals?)$/u;
const unavailable = () => Error("device unavailable");

function verify(pin: X509Certificate) {
  const now = Date.now();
  if (
    !pin.checkIP(loopback) ||
    !(pin.validFromDate.getTime() <= now && now < pin.validToDate.getTime())
  )
    throw unavailable();
}

async function payload(req: Request, signal: AbortSignal) {
  const reader = req.body?.getReader();
  if (!reader) throw unavailable();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const parts: Uint8Array[] = [];
    let length = 0;
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(parts);
      length += value.byteLength;
      if (length > 128 * 1024) {
        cancel();
        break;
      }
      parts.push(value);
    }
    throw unavailable();
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

async function receive(res: IncomingMessage, path: string) {
  const status = res.statusCode ?? 0;
  const limit = path === "/v1/original" ? 32 * 1024 * 1024 : 4 * 1024 * 1024;
  if (
    status < 200 ||
    (status >= 300 && status < 400) ||
    Number(res.headers["content-length"]) > limit
  ) {
    res.destroy();
    throw unavailable();
  }
  const parts: Buffer[] = [];
  let length = 0;
  for await (const chunk of res) {
    length += chunk.length;
    if (length > limit) throw unavailable();
    parts.push(chunk);
  }
  if (!res.complete) throw unavailable();
  const headers = new Headers();
  for (const name of ["content-type", "content-length", "x-original-digest"]) {
    const value = res.headers[name];
    if (typeof value === "string") headers.set(name, value);
  }
  return new Response(Buffer.concat(parts), { status, headers });
}

/** Each pin has its own pool. A lost request is final, even on a stale keep-alive socket. */
export function pinnedTransport(
  origin: string,
  cert: string,
  tunnel: () => Duplex,
  lifetime: AbortSignal,
) {
  let pin: X509Certificate;
  let port: number;
  try {
    port = Number(new URL(origin).port);
    if (origin !== `https://${loopback}:${port}` || port < 1024 || cert.length > 65536)
      throw unavailable();
    pin = new X509Certificate(cert);
    if (cert.trim() !== pin.toString().trim()) throw unavailable();
    verify(pin);
  } catch {
    throw unavailable();
  }

  const agent = new Agent({
    keepAlive: true,
    maxFreeSockets: 1,
    maxCachedSessions: 0,
    timeout: 4800,
  });
  lifetime.addEventListener("abort", () => agent.destroy(), { once: true });
  agent.createConnection = () => {
    const pipe = tunnel();
    const socket = connect({
      socket: pipe,
      host: loopback,
      minVersion: "TLSv1.2",
      ca: pin.toString(),
      rejectUnauthorized: true,
      checkServerIdentity: (_, peer) =>
        peer.raw.equals(pin.raw) ? checkServerIdentity(loopback, peer) : unavailable(),
    });
    // After a burst the agent removes its request listeners before destroying
    // excess idle sockets. Duplex.from can report an asynchronous AbortError
    // during that teardown. Active requests still receive their own error.
    socket.on("error", () => socket.destroy());
    socket.once("close", () => pipe.destroy());
    return socket;
  };

  let active = 0;
  return async (req: Request): Promise<Response> => {
    if (active >= 4) throw unavailable();
    active++;
    try {
      const signal = AbortSignal.any([lifetime, req.signal, AbortSignal.timeout(10_000)]);
      const path = new URL(req.url).pathname;
      const authorization = req.headers.get("authorization");
      if (
        signal.aborted ||
        req.method !== "POST" ||
        req.url !== origin + path ||
        !route.test(path) ||
        req.headers.get("content-type") !== "application/json" ||
        !authorization ||
        !/^Bearer [a-zA-Z0-9_-]{43}$/u.test(authorization)
      )
        throw unavailable();
      const body = await payload(req, signal);
      signal.throwIfAborted();
      verify(pin);
      return await new Promise<Response>((resolve, reject) => {
        const send = request(
          {
            host: loopback,
            port,
            agent,
            method: "POST",
            path,
            signal,
            maxHeaderSize: 8192,
            headers: {
              authorization,
              "content-type": "application/json",
              "content-length": body.length,
            },
          },
          (res) => resolve(receive(res, path)),
        );
        send.once("error", reject);
        send.once("upgrade", (_, socket) => {
          socket.destroy();
          reject(unavailable());
        });
        // Never flush headers or body before authentication, including on the first pairing.
        send.once("socket", (socket) => {
          if (!(socket instanceof TLSSocket)) return send.destroy(unavailable());
          const submit = () => {
            if (!socket.authorized || signal.aborted) send.destroy(unavailable());
            else send.end(body);
          };
          if (socket.authorized) submit();
          else socket.once("secureConnect", submit);
        });
      });
    } catch {
      throw unavailable();
    } finally {
      active--;
    }
  };
}
