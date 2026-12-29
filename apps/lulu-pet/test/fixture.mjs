import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { openProfile } from "../profile.mjs";

export function fixture(t, url = "ws://127.0.0.1:18789") {
  const home = mkdtempSync(join(tmpdir(), "lulu-pet-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return openProfile({ LULU_PET_HOME: home, LULU_GATEWAY_URL: url }, true);
}

export async function until(predicate, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw Error("Fixture timed out.");
    await delay(12);
  }
}

export function fakeConnection(request) {
  const host = { calls: [] };
  host.factory = (_profile, role, handlers) => {
    host.role = role;
    host.callbacks = handlers;
    host.connect = () => handlers.onHelloOk({
      auth: { role, scopes: role === "operator" ? ["operator.read", "operator.write"] : [] },
    });
    host.event = (event, payload) => handlers.onEvent({ event, payload });
    return {
      connected: true, start: host.connect, stop() {}, async stopAndWait() {},
      async request(method, params) {
        host.calls.push({ method, params });
        if (method === "sessions.messages.subscribe") return { key: params.key, subscribed: true };
        return request(method, params);
      },
    };
  };
  return host;
}

// An isolated, short-lived protocol peer for the official SDK and Electron.
// No real Gateway, phone binding, account, model or source files are touched.
export async function testGateway({ rejectSend } = {}) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const url = "ws://127.0.0.1:" + server.address().port;
  const sessionKey = "agent:main:main";
  const messages = [{ role: "user", content: "微信里的北极星" },
    { role: "assistant", content: [{ type: "text", text: "记住了。" }] }];
  const calls = [];
  const control = {
    url, calls, messages, sessionKey,
    disconnect() { for (const socket of server.clients) socket.terminate(); },
    async close() {
      control.disconnect();
      await new Promise(resolve => server.close(resolve));
    },
  };
  server.on("connection", socket => {
    const send = obj => { if (socket.readyState === 1) socket.send(JSON.stringify(obj)); };
    const signal = (event, payload) => send({ type: "event", event, payload });
    signal("connect.challenge", { nonce: "fixture-nonce", ts: Date.now() });
    socket.on("message", encoded => {
      const { id, method, params } = JSON.parse(encoded.toString());
      calls.push({ method, params });
      const ok = payload => send({ type: "res", id, ok: true, payload });
      if (method === "connect") {
        ok({
          type: "hello-ok", protocol: 4, server: { version: "2026.12.23", connId: "test-conn" },
          features: { methods: ["chat.history", "chat.send", "sessions.messages.subscribe"], events: ["chat"] },
          snapshot: { presence: [], health: {}, stateVersion: { presence: 1, health: 1 }, uptimeMs: 1 },
          auth: { role: params.role, scopes: params.scopes },
          policy: { maxPayload: 1_048_576, maxBufferedBytes: 2_097_152, tickIntervalMs: 30_000 },
        });
      } else if (method === "sessions.messages.subscribe") {
        ok({ key: sessionKey, subscribed: true, agentId: "main" });
      } else if (method === "chat.history") {
        ok({ sessionKey, sessionId: "test-session", messages, sessionInfo: { hasActiveRun: false } });
      } else if (method === "chat.send") {
        const runId = params.idempotencyKey;
        if (rejectSend) {
          send({ type: "res", id, ok: false, ...rejectSend(runId) });
          return;
        }
        messages.push({ role: "user", content: params.message });
        ok({ status: "started", runId });
        messages.push({ role: "assistant", content: "接着微信的话题说，北极星。" });
        signal("session.message", { sessionKey, message: messages.at(-1) });
        signal("chat", { sessionKey, runId, seq: 1, state: "final", message: messages.at(-1) });
      } else {
        send({ type: "res", id, ok: false, error: { code: "INVALID_REQUEST", message: "Unexpected RPC" } });
      }
    });
  });
  return control;
}
