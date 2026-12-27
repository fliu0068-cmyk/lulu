import { setImmediate } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { rendererClient } from "../src/personal/bridge.ts";
import { ownerDevice } from "../src/personal/owner-device.ts";
import { createPersonalStore } from "../src/renderer/src/personal-store.ts";
import type { Message, PersonalIpcEvent } from "../src/shared/personal.ts";

const identity = { ownerId: "fixture", deviceId: "desk", generation: 1 };
function row(seq: number, role: Message["role"] = "assistant"): Message {
  return {
    seq,
    id: `m${seq}`,
    at: seq,
    role,
    source: "service",
    text: `line ${seq}`,
    version: 1,
    owner: identity.ownerId,
  };
}

function fixture(initialFailure?: string) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const rows = [row(1)];
  const calls: { action: string; after?: number; requestId?: string }[] = [];
  const count = (action: string) => calls.filter((call) => call.action === action).length;
  let failure = initialFailure;
  let status = 503;
  let pending: { action: string; promise: Promise<void> } | undefined;
  let receive: ((event: PersonalIpcEvent) => void) | undefined;
  const device = ownerDevice(
    { ...identity, origin: "https://personal.example", token: "x".repeat(43) },
    async (request) => {
      const action = new URL(request.url).pathname.slice("/v1/".length);
      const { after, requestId } = await request.json();
      calls.push({ action, after, requestId });
      if (action === "send" && count("send") === 1) rows.push(row(2, "owner"));
      if (pending?.action === action) {
        const { promise } = pending;
        pending = undefined;
        await promise;
      }
      if (failure === action) {
        failure = undefined;
        return new Response(null, { status });
      }
      if (action === "identity") return Response.json(identity);
      if (action === "history")
        return Response.json({ messages: rows.filter((m) => m.seq > after), latest: rows.length });
      if (action === "originals") return Response.json([]);
      return Response.json({});
    },
    async () => undefined,
    (event) => receive?.(event),
  );
  const client = rendererClient(device.request, (listener) => {
    receive = listener;
    return () => {
      receive = undefined;
    };
  });
  const store = createPersonalStore(client);
  store.setVisible(false);
  const close = store.start();
  onTestFinished(() => {
    close();
    device.close();
    vi.useRealTimers();
  });
  return {
    store,
    calls,
    count,
    rows,
    closeDevice: device.close,
    fail(action: string, code = 503) {
      failure = action;
      status = code;
    },
    hold(action: string) {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      pending = { action, promise };
      return release;
    },
    async poll() {
      await vi.advanceTimersByTimeAsync(3500);
      await setImmediate();
    },
  };
}

it.each(["send", "stop"] as const)(
  "a healthy poll reconciles an unconfirmed %s exactly once",
  async (action) => {
    const f = fixture();
    await setImmediate();
    f.store.edit("keep my draft");
    f.store.reply("m1");
    f.fail(action);
    await f.store[action]();
    const retained = { draft: "keep my draft", replyTo: "m1", notice: `${action}-unknown` };
    expect(f.store.getState()).toMatchObject({ phase: "offline", sequence: 1, ...retained });

    // For send the poll advances its cursor past the accepted input. For stop its page is empty.
    await f.poll();
    expect(f.store.getState()).toMatchObject({
      phase: "online",
      sequence: f.rows.length,
      ...retained,
    });
    expect(f.store.getState().messages.map((message) => message.id)).toEqual(
      f.rows.map((m) => m.id),
    );
    expect(f.calls.filter((call) => call.action === "history").map((call) => call.after)).toEqual([
      0, 1, 1,
    ]);
    await f.poll();
    expect(f.count("identity")).toBe(2);
    expect(f.count("send") + f.count("stop")).toBe(1);
    await f.store.listOriginals();
    expect(f.store.getState().originals).toEqual({ rows: [] });
    await f.store[action]();
    const keys = f.calls.filter((call) => call.action === action).map((call) => call.requestId);
    expect(keys).toEqual([expect.any(String), keys[0]]);
  },
);

it.each(["identity", "history", "ack", "catch-up"])(
  "recovers failed %s using the existing subscription",
  async (action) => {
    const f = fixture(action === "catch-up" ? undefined : action);
    await setImmediate();
    if (action === "catch-up") {
      f.store.edit("submitted");
      f.fail("history");
      await f.store.send();
      expect(f.store.getState().draft).toBe("");
    }
    expect(f.store.getState().phase).toBe("offline");
    f.store.edit("later draft");
    const draft = f.store.getState().draft;
    await f.poll();
    expect(f.store.getState()).toMatchObject({ phase: "online", sequence: f.rows.length, draft });
    await f.poll();
    expect(f.count("identity")).toBe(2);
    expect(f.count("send")).toBe(action === "catch-up" ? 1 : 0);
    expect(f.count("stop")).toBe(0);
  },
);

it("polls at the normal interval while reauthentication fails or is still in flight", async () => {
  const f = fixture("identity");
  await setImmediate();
  f.fail("identity");
  await f.poll();
  expect(f.store.getState().phase).toBe("offline");
  expect(f.count("identity")).toBe(2);
  const release = f.hold("identity");
  await f.poll();
  await f.poll();
  expect(f.store.getState().phase).toBe("connecting");
  expect(f.count("identity")).toBe(3);
  release();
  await setImmediate();
  expect(f.store.getState().phase).toBe("online");
});

it("keeps a newer owner turn online when a superseded stop fails", async () => {
  const f = fixture();
  await setImmediate();
  const release = f.hold("stop");
  const stopping = f.store.stop();
  await setImmediate();
  f.rows.push(row(2, "owner"));
  await f.poll();
  f.store.edit("another draft");
  f.fail("stop");
  release();
  await stopping;
  await f.poll();
  expect(f.store.getState()).toMatchObject({
    phase: "online",
    sequence: 2,
    draft: "another draft",
    stopping: false,
    notice: undefined,
  });
  expect(f.count("identity")).toBe(1);
  expect(f.count("stop")).toBe(1);
});

it("still recovers an outage detected by the subscription itself", async () => {
  const f = fixture();
  await setImmediate();
  f.fail("history");
  await f.poll();
  expect(f.store.getState().phase).toBe("offline");
  await f.poll();
  await f.poll();
  expect(f.store.getState().phase).toBe("online");
  expect(f.count("identity")).toBe(2);
});

it.each(["close", "revoke"])("ignores a late poll after %s", async (end) => {
  const f = fixture();
  await setImmediate();
  const release = f.hold("history");
  await f.poll();
  f.fail("stop", end === "revoke" ? 401 : 503);
  await f.store.stop();
  if (end === "close") f.closeDevice();
  const phase = end === "close" ? "offline" : "revoked";
  expect(f.store.getState().phase).toBe(phase);
  release();
  await setImmediate();
  await f.poll();
  expect(f.store.getState().phase).toBe(phase);
  expect(f.count("identity")).toBe(1);
  expect(f.count("stop")).toBe(1);
});
