import { createHash } from "node:crypto";
import { expect, test, vi } from "vitest";
import type { ArtifactVersion } from "../../../packages/personal-service/src/artifacts.ts";
import {
  deviceHandler,
  PersonalService,
  personalClient,
} from "../../../packages/personal-service/src/run.ts";
import { type DeviceCall, dispatchDevice, rendererClient } from "../src/personal/bridge.ts";
import { createOriginalPickup } from "../src/personal/originals.ts";
import { createPersonalStore } from "../src/renderer/src/personal-store.ts";
import type { PersonalEvent } from "../src/shared/personal.ts";

const bytes = new TextEncoder().encode("<p>old</p>");
const version: ArtifactVersion = {
  artifactId: "first",
  title: "../not/a/path\u202e.exe",
  version: 1,
  sourceMessage: "m1",
  kind: "html",
  length: bytes.length,
  digest: createHash("sha256").update(bytes).digest("hex"),
  conflict: false,
};

function target() {
  const choose = vi.fn(async (_name: string): Promise<string | undefined> => "/mock/chosen.html");
  const write = vi.fn(async (_path: string, _bytes: Uint8Array, _opts: unknown) => {});
  return { choose, write };
}

async function fixture() {
  const device = { ownerId: "owner", deviceId: "mac", generation: 1 };
  const transport = {
    identity: vi.fn(async () => ({ ...device })),
    originals: vi.fn(async () => [{ ...version }]),
    original: vi.fn(async (_id: string, _version: number) => bytes),
  };
  const { choose, write } = target();
  const pickup = createOriginalPickup(transport, choose, write);
  await pickup.identity();
  await pickup.originals();
  const save = () => pickup.saveOriginal("first", 1);
  return { pickup, choose, write, device, transport, save };
}

test("a paired desktop saves exactly the listed revision through the main process alone", async () => {
  const s = new PersonalService({ path: ":memory:" });
  try {
    const origin = "https://personal.example";
    const session = s.devices.pair(s.devices.invite("owner"));
    const transport = personalClient(origin, session.token, deviceHandler(origin, s.devices));
    const { title, kind, sourceMessage } = version;
    const first = s.artifacts.save("owner", { title, kind, sourceMessage, requestId: "1", bytes });
    const { artifactId } = first;
    s.artifacts.save("owner", {
      title,
      kind,
      sourceMessage,
      requestId: "2",
      artifactId,
      baseVersion: 1,
      bytes: new Uint8Array([1]),
    });
    s.artifacts.save("someone-else", { title, kind, sourceMessage, requestId: "3", bytes });
    const { choose, write } = target();
    const pickup = createOriginalPickup(transport, choose, write);
    const privileged = { ...transport, ...pickup };
    const calls: DeviceCall[] = [];
    const client = rendererClient((call) => {
      calls.push(call);
      return dispatchDevice(privileged, call);
    }, transport.subscribe);
    await client.identity();
    expect(await client.saveOriginal?.(artifactId, 1)).toBe("unavailable");
    const rows = await client.originals?.();
    expect(rows?.map(({ version }) => version)).toEqual([1, 2]);
    expect(rows?.[0]).toEqual({
      artifactId,
      title,
      kind,
      version: 1,
      length: bytes.length,
      conflict: false,
    });
    for (const extra of [
      { path: "/untrusted" },
      { bytes },
      { filename: "foo" },
      { token: "unknown" },
    ]) {
      const call = { type: "saveOriginal", artifactId, version: 1, ...extra } as DeviceCall;
      expect((await dispatchDevice(privileged, call)).ok).toBe(false);
    }
    expect(choose).not.toHaveBeenCalled();
    expect(await client.saveOriginal?.(artifactId, 1)).toBe("saved");
    expect(calls.at(-1)).toEqual({ type: "saveOriginal", artifactId, version: 1 });
    expect(choose).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^Lulu-[\p{L}\p{N}_-]+-v1\.html$/u),
    );
    expect(write).toHaveBeenCalledExactlyOnceWith("/mock/chosen.html", bytes, {
      flag: "wx",
      mode: 0o600,
    });
    s.devices.revoke("owner", session.deviceId);
    await expect(client.saveOriginal?.(artifactId, 1)).rejects.toThrow("revoked");
    expect(write).toHaveBeenCalledOnce();
  } finally {
    s.close();
  }
});

test("cancellation downloads nothing and a collision cannot be overwritten", async () => {
  const f = await fixture();
  f.choose.mockResolvedValueOnce(undefined);
  expect(await f.save()).toBe("cancelled");
  expect(f.transport.original).not.toHaveBeenCalled();
  f.write.mockRejectedValueOnce(Object.assign(Error("private path"), { code: "EEXIST" }));
  expect(await f.save()).toBe("exists");
  expect(f.write).toHaveBeenCalledOnce();
});

test.each(["length", "digest", "retired", "replacement"])(
  "does not write after a %s mismatch",
  async (why) => {
    const f = await fixture();
    f.transport.original.mockImplementationOnce(async () => {
      if (why === "retired") f.transport.originals.mockResolvedValue([]);
      if (why === "replacement")
        f.transport.originals.mockResolvedValue([{ ...version, title: "new" }]);
      if (why === "length") return bytes.slice(1);
      return why === "digest" ? new Uint8Array(bytes.length) : bytes;
    });
    expect(await f.save()).toBe("unavailable");
    expect(f.write).not.toHaveBeenCalled();
  },
);

test.each(["dialog", "download"])(
  "a changed device during %s cannot save an old selection",
  async (where) => {
    const f = await fixture();
    if (where === "dialog")
      f.choose.mockImplementationOnce(async () => {
        f.device.generation++;
        return "/mock/chosen";
      });
    else
      f.transport.original.mockImplementationOnce(async () => {
        f.device.ownerId = "another";
        return bytes;
      });
    await expect(f.save()).rejects.toThrow("revoked");
    expect(f.write).not.toHaveBeenCalled();
  },
);

test("one dialog at a time, invalidated on disconnect even if the device reauthenticates", async () => {
  const f = await fixture();
  let choose!: (path: string) => void;
  f.choose.mockReturnValueOnce(
    new Promise<string>((done) => {
      choose = done;
    }),
  );
  const previous = f.save();
  await vi.waitFor(() => expect(f.choose).toHaveBeenCalledOnce(), { interval: 1 });
  expect(await f.save()).toBe("unavailable");
  f.pickup.invalidate();
  await f.pickup.identity();
  await f.pickup.originals();
  choose("/mock/chosen");
  expect(await previous).toBe("unavailable");
  expect(f.write).not.toHaveBeenCalled();
});

test("bad metadata never reaches the chat view or leaves an older selection writable", async () => {
  const f = await fixture();
  f.transport.originals.mockResolvedValueOnce([{ ...version, length: -1 }]);
  await expect(f.pickup.originals()).rejects.toThrow();
  expect(await f.save()).toBe("unavailable");
  expect(f.choose).not.toHaveBeenCalled();
});

test("metadata is invalidated on a changed identity even before the first save", async () => {
  const f = await fixture();
  f.device.deviceId = "other";
  await expect(f.pickup.originals()).rejects.toThrow("revoked");
  expect(await f.save()).toBe("unavailable");
  expect(f.choose).not.toHaveBeenCalled();
});

test("a denied download retires the selection before another request can use it", async () => {
  const f = await fixture();
  f.transport.original.mockRejectedValueOnce(Error("revoked"));
  await expect(f.save()).rejects.toThrow("revoked");
  expect(await f.save()).toBe("unavailable");
  expect(f.choose).toHaveBeenCalledOnce();
  expect(f.write).not.toHaveBeenCalled();
});

test.each(["send", "history", "stop"] as const)(
  "a %s outage during a save invalidates the dialog before any poll reports it",
  async (method) => {
    const f = await fixture();
    const device = {
      ...f.pickup,
      history: vi.fn(async () => ({ messages: [], latest: 0 })),
      send: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      subscribe: () => () => {},
    };
    const client = rendererClient((call) => dispatchDevice(device, call), device.subscribe);
    const store = createPersonalStore(client);
    await store.reconnect();
    await store.listOriginals();
    let choose!: (path: string) => void;
    f.choose.mockReturnValueOnce(
      new Promise<string>((done) => {
        choose = done;
      }),
    );
    const save = store.saveOriginal(version.artifactId, version.version);
    await vi.waitFor(() => expect(f.choose).toHaveBeenCalledOnce(), { interval: 1 });
    device[method].mockRejectedValueOnce(Error("temporary outage"));
    store.edit("chat");
    if (method === "stop") await store.stop();
    else await store.send();
    expect(store.getState().phase).toBe("offline");
    // The transport can now respond, but no reconnect has authenticated a new selection.
    choose("/mock/chosen");
    await save;
    expect(f.transport.original).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
  },
);

test("a delayed chat failure cannot retire another connection's new selection", async () => {
  const f = await fixture();
  let fail!: (error: Error) => void;
  const device = {
    ...f.pickup,
    history: async () => ({ messages: [], latest: 0 }),
    send: () =>
      new Promise<void>((_, reject) => {
        fail = reject;
      }),
    stop: async () => {},
    subscribe: () => () => {},
  };
  const old = dispatchDevice(device, { type: "send", input: { requestId: "1", text: "chat" } });
  await device.identity();
  await device.originals();
  fail(Error("delayed outage"));
  expect(await old).toEqual({ ok: false, reason: "offline" });
  expect(await f.save()).toBe("saved");
});

test("a superseded authentication cannot invalidate a newer handshake still in progress", async () => {
  const f = await fixture();
  f.pickup.invalidate();
  const device = {
    ...f.pickup,
    history: async () => ({ messages: [], latest: 0 }),
    send: async () => {},
    stop: async () => {},
    subscribe: () => () => {},
  };
  let accept!: (device: typeof f.device) => void;
  const gate = new Promise<typeof f.device>((done) => {
    accept = done;
  });
  f.transport.identity.mockResolvedValueOnce(f.device).mockReturnValueOnce(gate);
  const first = dispatchDevice(device, { type: "identity" });
  const next = dispatchDevice(device, { type: "identity" });
  expect((await first).ok).toBe(false);
  accept(f.device);
  expect((await next).ok).toBe(true);
});

test.each([false, true])(
  "a superseded stop failure requires a fresh list on the same device (changed generation %s)",
  async (changed) => {
    const f = await fixture();
    let emit!: (event: PersonalEvent) => void;
    let fail!: (error: Error) => void;
    const device = {
      ...f.pickup,
      history: async () => ({ messages: [], latest: 0 }),
      send: async () => {},
      stop: () =>
        new Promise<void>((_, reject) => {
          fail = reject;
        }),
      subscribe: (listener: (event: PersonalEvent) => void) => {
        emit = listener;
        return () => {};
      },
    };
    const client = rendererClient((call) => dispatchDevice(device, call), device.subscribe);
    const store = createPersonalStore(client);
    const close = store.start();
    await vi.waitFor(() => expect(store.getState().phase).toBe("online"), { interval: 1 });
    await store.listOriginals();
    let choose!: (path: string) => void;
    f.choose.mockReturnValueOnce(
      new Promise<string>((done) => {
        choose = done;
      }),
    );
    const oldSave = store.saveOriginal(version.artifactId, version.version);
    await vi.waitFor(() => expect(f.choose).toHaveBeenCalledOnce(), { interval: 1 });
    const oldStop = store.stop();
    emit({
      id: "m2",
      seq: 1,
      owner: f.device.ownerId,
      role: "owner",
      source: "weixin",
      at: 1,
      text: "new request",
      version: 1,
    });
    fail(Error("previous request lost"));
    await oldStop;
    expect(store.getState().phase).toBe("online");
    choose("/mock/old-dialog");
    await oldSave;
    expect(f.transport.original).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
    expect(await f.save()).toBe("unavailable");

    if (changed) f.device.generation++;
    await store.listOriginals();
    if (changed) {
      expect(store.getState().phase).toBe("revoked");
      expect(store.getState().originals).toBeUndefined();
      expect(f.write).not.toHaveBeenCalled();
    } else {
      expect(store.getState().originals?.rows).toHaveLength(1);
      await store.saveOriginal(version.artifactId, version.version);
      expect(store.getState().originals?.notice).toBe("saved");
      expect(f.write).toHaveBeenCalledOnce();
    }
    close();
  },
);

test("two overlapping stops invalidate a refreshed picker on the same connection", async () => {
  const f = await fixture();
  const failures: ((error: Error) => void)[] = [];
  const device = {
    ...f.pickup,
    history: async () => ({ messages: [], latest: 0 }),
    send: async () => {},
    stop: () =>
      new Promise<void>((_, reject) => {
        failures.push(reject);
      }),
    subscribe: () => () => {},
  };
  const client = rendererClient((call) => dispatchDevice(device, call), device.subscribe);
  const store = createPersonalStore(client);
  await store.reconnect();
  await store.listOriginals();
  const first = store.stop();
  store.edit("new turn");
  await store.send();
  const second = store.stop();
  expect(failures).toHaveLength(2);
  failures[0](Error("old stop failed"));
  await first;
  expect(store.getState()).toMatchObject({ phase: "online", stopping: true });
  await store.listOriginals();
  expect(store.getState().originals?.rows).toHaveLength(1);
  let choose!: (path: string) => void;
  f.choose.mockReturnValueOnce(
    new Promise<string>((done) => {
      choose = done;
    }),
  );
  const saving = store.saveOriginal(version.artifactId, version.version);
  await vi.waitFor(() => expect(f.choose).toHaveBeenCalledOnce(), { interval: 1 });
  failures[1](Error("current stop failed"));
  await second;
  expect(store.getState().phase).toBe("offline");
  choose("/mock/chosen");
  await saving;
  expect(f.transport.original).not.toHaveBeenCalled();
  expect(f.write).not.toHaveBeenCalled();
  expect(await f.save()).toBe("unavailable");
});
