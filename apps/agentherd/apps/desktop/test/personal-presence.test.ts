import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { PersonalConversation } from "../src/renderer/src/PersonalConversation.tsx";
import { createPersonalStore } from "../src/renderer/src/personal-store.ts";
import type {
  OriginalSaveResult,
  OriginalSummary,
  PersonalClient,
  PersonalEvent,
} from "../src/shared/personal.ts";

const row: OriginalSummary = {
  artifactId: "source-42",
  title: "<b>旧稿</b>",
  kind: "html",
  conflict: true,
  version: 2,
  length: 90,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { resolve, reject, promise };
}

async function fixture() {
  const device = { ownerId: "one", deviceId: "mac", generation: 1 };
  let emit: (e: PersonalEvent) => void = () => {};
  const client = {
    identity: async () => ({ ...device }),
    history: async () => ({ messages: [], latest: 0 }),
    subscribe: (receive: (e: PersonalEvent) => void) => {
      emit = receive;
      return () => {};
    },
    send: vi.fn(async () => {}),
    stop: async () => {},
    typing: vi.fn(async (_active: boolean) => {}),
    originals: vi.fn(async () => [row]),
    saveOriginal: vi.fn(
      async (_id: string, _version: number): Promise<OriginalSaveResult> => "saved",
    ),
  } satisfies PersonalClient;
  const store = createPersonalStore(client);
  const close = store.start();
  await vi.waitFor(() => expect(store.getState().phase).toBe("online"), { interval: 1 });
  const html = () => renderToStaticMarkup(createElement(PersonalConversation, { session: store }));
  return { client, store, device, emit, close, html };
}

afterEach(() => vi.useRealTimers());

test("refreshes only a visible, unsent draft without forwarding its contents", async () => {
  const { store, client, close } = await fixture();
  vi.useFakeTimers();
  store.edit("secret");
  store.edit("more private text");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(client.typing.mock.calls).toEqual([[true], [true]]);
  store.setVisible(false);
  await vi.advanceTimersByTimeAsync(45_000);
  expect(client.typing.mock.calls).toEqual([[true], [true], [false]]);
  store.setVisible(true);
  await vi.advanceTimersByTimeAsync(0);
  await store.send();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(client.typing.mock.calls.slice(-2)).toEqual([[true], [false]]);
  store.edit("new");
  await vi.advanceTimersByTimeAsync(0);
  close();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(client.typing.mock.calls.slice(-2)).toEqual([[true], [false]]);
  expect(vi.getTimerCount()).toBe(0);
});

test("offline or replaced devices stop leases and cannot retain previous results", async () => {
  const { store, client, device, emit, html, close } = await fixture();
  await store.listOriginals();
  expect(html()).toContain("&lt;b&gt;旧稿&lt;/b&gt;");
  expect(html()).toContain("冲突副本");
  expect(html()).toContain("第 2 版");
  await store.saveOriginal(row.artifactId, 2);
  expect(client.saveOriginal).toHaveBeenCalledExactlyOnceWith(row.artifactId, 2);
  expect(html()).toContain("已保存");
  vi.useFakeTimers();
  store.edit("private");
  emit("offline");
  await store.listOriginals();
  await store.saveOriginal(row.artifactId, 2);
  expect(client.originals).toHaveBeenCalledOnce();
  expect(client.saveOriginal).toHaveBeenCalledOnce();
  expect(html()).not.toContain("旧稿");
  expect(html()).toMatch(/<button[^>]*disabled[^>]*>我的原件/u);
  await vi.advanceTimersByTimeAsync(45_000);
  expect(client.typing).toHaveBeenCalledOnce();
  device.ownerId = "two";
  await store.reconnect();
  await vi.advanceTimersByTimeAsync(45_000);
  expect(store.getState().draft).toBe("");
  expect(store.getState().originals).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
  close();
});

test("a stalled or failed optional feature never blocks chatting or exposes its error", async () => {
  const { store, client, close, html } = await fixture();
  const gate = deferred<OriginalSummary[]>();
  client.originals.mockReturnValueOnce(gate.promise);
  client.typing.mockRejectedValueOnce(Error("sensitive detail"));
  const listing = store.listOriginals();
  store.edit("normal chat");
  await store.send();
  expect(client.send).toHaveBeenCalledOnce();
  gate.reject(Error("sensitive detail"));
  await listing;
  expect(html()).not.toContain("sensitive detail");
  expect(store.getState().phase).toBe("online");
  close();
});

test("ignores old listings and save receipts, including a late denial after a device change", async () => {
  const { store, client, device, html, close } = await fixture();
  const gate = deferred<OriginalSummary[]>();
  client.originals.mockReturnValueOnce(gate.promise);
  const listing = store.listOriginals();
  device.generation++;
  await store.reconnect();
  gate.resolve([row]);
  await listing;
  expect(html()).not.toContain("旧稿");
  await store.listOriginals();
  const receipt = deferred<OriginalSaveResult>();
  client.saveOriginal.mockReturnValueOnce(receipt.promise);
  const download = store.saveOriginal(row.artifactId, 2);
  device.deviceId = "other";
  await store.reconnect();
  receipt.reject(Error("revoked"));
  await download;
  expect(store.getState().phase).toBe("online");
  expect(html()).not.toContain("旧稿");
  close();
});

test.each(["typing", "originals", "saveOriginal"] as const)(
  "a %s revocation erases draft and metadata",
  async (method) => {
    const { store, client, close } = await fixture();
    await store.listOriginals();
    client[method].mockRejectedValueOnce(Error("revoked"));
    store.edit("private");
    if (method === "originals") await store.listOriginals();
    if (method === "saveOriginal") await store.saveOriginal(row.artifactId, 2);
    await vi.waitFor(() => expect(store.getState().phase).toBe("revoked"), { interval: 1 });
    expect(store.getState().draft).toBe("");
    expect(store.getState().originals).toBeUndefined();
    close();
  },
);

test("coalesces a pending pulse and clears it once a draft is hidden", async () => {
  const { store, client, close } = await fixture();
  vi.useFakeTimers();
  const gate = deferred<void>();
  client.typing.mockReturnValueOnce(gate.promise);
  store.edit("not sent");
  await vi.advanceTimersByTimeAsync(45_000);
  store.setVisible(false);
  expect(client.typing.mock.calls).toEqual([[true]]);
  gate.resolve(undefined);
  await vi.advanceTimersByTimeAsync(0);
  expect(client.typing.mock.calls).toEqual([[true], [false]]);
  expect(vi.getTimerCount()).toBe(0);
  close();
});

test.each([false, true])(
  "unmount finishes a pending pulse without clearing a new session (remount %s)",
  async (remount) => {
    const { store, client, close } = await fixture();
    const gate = deferred<void>();
    client.typing.mockReturnValueOnce(gate.promise);
    store.edit("pending lease");
    close();
    expect(client.typing.mock.calls).toEqual([[true]]);
    if (remount) {
      await store.reconnect();
    } else {
      client.typing.mockRejectedValueOnce(Error("offline on exit"));
    }
    gate.resolve(undefined);
    await new Promise<void>((done) => queueMicrotask(done));
    expect(client.typing.mock.calls).toEqual(remount ? [[true]] : [[true], [false]]);
    expect(store.getState().phase).toBe(remount ? "online" : "connecting");
  },
);
