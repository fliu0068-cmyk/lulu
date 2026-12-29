import { createHash } from "node:crypto";
import type { ArtifactVersion } from "./artifacts.ts";
import type {
  DeviceApi,
  DeviceEvent,
  DeviceInput,
  Identity,
  OriginalCatalog,
  Session,
} from "./device-api.ts";
import type { Message } from "./types.ts";

type RequestPort = (request: Request) => Promise<Response>;
const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers });
function target(origin: string) {
  const url = new URL(origin);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw Error("HTTPS origin required");
  return url.origin;
}

/** Attach only behind an authenticated TLS termination point. No administrative routes. */
export function deviceHandler(origin: string, devices: DeviceApi): RequestPort {
  const allowed = target(origin);
  return async (request) => {
    const url = new URL(request.url);
    if (
      request.method !== "POST" ||
      url.origin !== allowed ||
      url.search ||
      url.hash ||
      (request.headers.has("origin") && request.headers.get("origin") !== allowed)
    )
      return json({ error: "unavailable" }, 404);
    if (request.headers.get("content-type") !== "application/json")
      return json({ error: "unsupported" }, 415);
    const token = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]{43})$/u)?.[1];
    if (!token) return json({ error: "revoked" }, 401);
    try {
      const payload = await request.text();
      if (payload.length > 128 * 1024) return json({ error: "too large" }, 413);
      const data = JSON.parse(payload);
      if (!data || typeof data !== "object" || Array.isArray(data)) throw Error("invalid payload");
      if (url.pathname === "/v1/pair") return json(devices.pair(token));
      const identity = devices.identity(token);
      switch (url.pathname) {
        case "/v1/identity":
          return json(identity);
        case "/v1/history":
          return json(devices.history(token, data.after));
        case "/v1/ack":
          return json(devices.acknowledge(token, data.after, data.through));
        case "/v1/send":
          devices.send(token, {
            requestId: data.requestId,
            text: data.text,
            replyTo: data.replyTo,
          });
          return json({ recorded: true });
        case "/v1/stop":
          devices.stop(token, data.requestId);
          return json({ recorded: true });
        case "/v1/typing":
          if (Object.keys(data).length !== 1 || !Object.hasOwn(data, "active"))
            throw Error("invalid activity");
          devices.typing(token, data.active);
          return json({ recorded: true });
        case "/v1/originals":
          return json(
            data.catalog === true ? devices.catalog(token, data.verify) : devices.list(token),
          );
        case "/v1/original": {
          const item = devices.read(token, data.artifactId, data.version);
          if (!item) return json({ error: "unavailable" }, 404);
          return new Response(new Uint8Array(item.bytes), {
            headers: {
              ...headers,
              "content-disposition": "attachment",
              "content-type": "application/octet-stream",
              "x-original-digest": item.digest,
              "content-length": String(item.length),
            },
          });
        }
        default:
          return json({ error: "unavailable" }, 404);
      }
    } catch (error) {
      if (error instanceof Error && error.message === "revoked")
        return json({ error: "revoked" }, 401);
      return json({ error: "invalid request" }, 400);
    }
  };
}

function requestWith(origin: string, token: string, port: RequestPort) {
  const base = target(origin);
  return async (path: string, data: unknown = {}) => {
    const response = await port(
      new Request(`${base}/v1/${path}`, {
        method: "POST",
        redirect: "error",
        credentials: "omit",
        body: JSON.stringify(data),
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10_000),
      }),
    );
    if (response.status === 401) throw Error("revoked");
    if (!response.ok) throw Error("device request failed");
    return response;
  };
}
export async function pairDevice(
  origin: string,
  invite: string,
  port: RequestPort = fetch,
): Promise<Session> {
  return (await requestWith(origin, invite, port)("pair")).json();
}

/** Privileged side of the desktop bridge. Tokens never reach the renderer. */
export function personalClient(
  origin: string,
  token: string,
  port: RequestPort = fetch,
  intervalMs = 5_000,
) {
  const request = requestWith(origin, token, port);
  let progress = 0;
  const history = async (after: number): Promise<{ messages: Message[]; latest: number }> => {
    const page = (await (await request("history", { after })).json()) as {
      messages: Message[];
      latest: number;
    };
    if (page.messages.every((m, i) => m.seq === after + i + 1) && after <= progress) {
      const end = after + page.messages.length;
      progress = Math.max(progress, end);
      await request("ack", { after, through: end });
    }
    return page;
  };
  return {
    identity: async (): Promise<Identity> => (await request("identity")).json(),
    history,
    send: async (input: DeviceInput) => {
      await request("send", input);
    },
    stop: async (requestId: string) => {
      await request("stop", { requestId });
    },
    typing: async (active: boolean) => {
      if (typeof active !== "boolean") throw Error("invalid activity");
      await request("typing", { active });
    },
    originals: async (): Promise<ArtifactVersion[]> => (await request("originals")).json(),
    catalog: async (verify?: { artifactId: string; version: number }): Promise<OriginalCatalog> => {
      const result = await (await request("originals", { catalog: true, verify })).json();
      // Older personal servers only return the list of published originals.
      return Array.isArray(result) ? { originals: result, pending: [] } : result;
    },
    original: async (artifactId: string, version: number): Promise<Uint8Array> => {
      const response = await request("original", { artifactId, version });
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (
        response.headers.get("content-type") !== "application/octet-stream" ||
        response.headers.get("content-length") !== String(bytes.byteLength) ||
        response.headers.get("x-original-digest") !==
          createHash("sha256").update(bytes).digest("hex")
      )
        throw Error("invalid original");
      return bytes;
    },
    subscribe(listener: (event: DeviceEvent) => void, onHealthyPoll?: () => void) {
      let active = true;
      let offline = false;
      let timer: ReturnType<typeof setTimeout>;
      const tick = async () => {
        try {
          const page = await history(progress);
          if (!active) return;
          if (offline || page.latest > progress) listener("reconnect");
          else {
            for (const message of page.messages) if (active) listener(message);
            if (active) onHealthyPoll?.();
          }
          offline = false;
        } catch (error) {
          if (!active) return;
          if (error instanceof Error && error.message === "revoked") {
            active = false;
            listener("revoked");
            return;
          }
          if (!offline) listener("offline");
          offline = true;
        }
        if (active) timer = setTimeout(tick, intervalMs);
      };
      timer = setTimeout(tick, intervalMs);
      return () => {
        active = false;
        clearTimeout(timer);
      };
    },
  };
}
