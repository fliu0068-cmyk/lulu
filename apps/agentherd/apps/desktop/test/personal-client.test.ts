import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PersonalConversation } from "../src/renderer/src/PersonalConversation.tsx";
import { createPersonalStore, type PersonalStore } from "../src/renderer/src/personal-store.ts";
import type {
  Message,
  PersonalClient,
  PersonalEvent,
  PersonalIdentity,
} from "../src/shared/personal.ts";

const { render } = vi.hoisted(() => ({
  render:
    vi.fn<
      (element: ReactElement<{ children: ReactElement<{ session: PersonalStore }> }>) => void
    >(),
}));
vi.mock("react-dom/client", () => ({ createRoot: () => ({ render }) }));

function line(seq: number, options: Partial<Message> = {}): Message {
  return {
    id: `m${seq}`,
    at: seq * 1000,
    seq,
    text: `Answer ${seq}`,
    role: "assistant",
    source: "service",
    owner: "alpha",
    version: 1,
    ...options,
  };
}

type Page = Awaited<ReturnType<PersonalClient["history"]>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture(messages: Message[] = []) {
  let listener: ((event: PersonalEvent) => void) | undefined;
  const device: PersonalIdentity = { ownerId: "alpha", deviceId: "desk", generation: 1 };
  const client = {
    identity: vi.fn(async () => ({ ...device })),
    history: vi.fn(
      async (after: number): Promise<Page> => ({
        messages: messages.filter((message) => message.seq > after),
        latest: messages.length,
      }),
    ),
    subscribe: vi.fn((callback: (event: PersonalEvent) => void) => {
      listener = callback;
      return () => {
        listener = undefined;
      };
    }),
    send: vi.fn<PersonalClient["send"]>(async () => {}),
    stop: vi.fn<PersonalClient["stop"]>(async () => {}),
  } satisfies PersonalClient;
  const store = createPersonalStore(client);
  return { device, client, store, messages, emit: (event: PersonalEvent) => listener?.(event) };
}

const html = (session: PersonalStore) =>
  renderToStaticMarkup(createElement(PersonalConversation, { session }));
const ready = async (store: PersonalStore) =>
  vi.waitFor(() => expect(store.getState().phase).toBe("online"), { interval: 1 });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  render.mockClear();
});

describe("Lulu personal conversation", () => {
  it("WX09 catches up from the last contiguous sequence silently and quotes the selected answer", async () => {
    const f = fixture(Array.from({ length: 40 }, (_, i) => line(i + 1)));
    const notify = vi.fn();
    vi.stubGlobal("Notification", notify);
    const close = f.store.start();
    await ready(f.store);
    const synced = f.store.getState().lastSyncAt;
    f.emit("offline");
    f.store.edit("Expand the second point");
    await f.store.send();
    await f.store.stop();
    expect(html(f.store)).toContain("上次同步于");
    expect(html(f.store)).toContain("草稿仅保留在本窗口");
    const missed = deferred<Page>();
    f.client.history.mockReturnValueOnce(missed.promise);
    f.emit("reconnect");
    await vi.waitFor(() => expect(f.client.history).toHaveBeenLastCalledWith(40), { interval: 1 });
    const opening = line(41, { kind: "opening" });
    const question = line(42, { role: "owner", source: "weixin" });
    const answer = line(43, { text: "One. Two. Three." });
    f.messages.push(opening, question, answer);
    f.emit(answer);
    f.emit(answer);
    expect(f.store.getState()).toMatchObject({ sequence: 40, lastSyncAt: synced });
    expect(f.store.getState().messages).toHaveLength(40);
    missed.resolve({ messages: [question, opening, question], latest: 43 });
    await ready(f.store);
    f.emit("offline");
    await f.store.reconnect();
    expect(f.client.history).toHaveBeenLastCalledWith(43);
    expect(
      f.store
        .getState()
        .messages.slice(40)
        .map((m) => m.seq),
    ).toEqual([41, 42, 43]);
    expect(f.client.send).not.toHaveBeenCalled();
    expect(f.client.stop).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    f.store.reply(answer.id);
    await f.store.send();
    expect(f.client.send).toHaveBeenCalledExactlyOnceWith({
      text: "Expand the second point",
      replyTo: "m43",
      requestId: expect.any(String),
    });
    expect(f.store.getState().draft).toBe("");
    close();
    expect(f.store.getState().messages).toHaveLength(0);
  });

  it("queues early events during reauthentication and discards them if the generation changes", async () => {
    const f = fixture([line(1)]);
    f.store.start();
    await ready(f.store);
    const same = deferred<PersonalIdentity>();
    f.client.identity.mockReturnValueOnce(same.promise);
    f.client.history.mockResolvedValueOnce({ messages: [line(2)], latest: 3 });
    const reconnect = f.store.reconnect();
    f.emit(line(3));
    same.resolve({ ...f.device });
    await reconnect;
    expect(f.store.getState().sequence).toBe(3);
    const next = deferred<PersonalIdentity>();
    f.client.identity.mockReturnValueOnce(next.promise);
    const changed = f.store.reconnect();
    f.emit(line(4, { text: "late from old generation" }));
    next.resolve({ ...f.device, generation: 2 });
    await changed;
    expect(f.store.getState().sequence).toBe(1);
    expect(f.store.getState().phase).toBe("online");
    expect(html(f.store)).not.toContain("late from old generation");
  });

  it("discards stale history and delayed send failures after a switch", async () => {
    const f = fixture([line(1)]);
    f.store.start();
    await ready(f.store);
    f.store.edit("old account draft");
    const result = deferred<void>();
    f.client.send.mockImplementationOnce(async () => {
      await result.promise;
      throw new Error("revoked");
    });
    const sending = f.store.send();
    const late = deferred<Page>();
    f.client.history.mockReturnValueOnce(late.promise);
    f.emit(line(3));
    f.device.ownerId = "beta";
    f.messages.splice(0, 1, line(1, { owner: "beta", text: "new view" }));
    await f.store.reconnect();
    f.store.edit("new account draft");
    late.resolve({ messages: [line(2)], latest: 3 });
    result.resolve();
    await sending;
    expect(f.store.getState()).toMatchObject({
      phase: "online",
      sequence: 1,
      draft: "new account draft",
      messages: [{ owner: "beta", text: "new view" }],
    });
  });

  it("handles synchronous rejection of the subscription without exposing history", () => {
    const f = fixture([line(1)]);
    f.client.subscribe.mockImplementationOnce(() => {
      throw new Error("revoked");
    });
    const close = f.store.start();
    expect(f.store.getState().phase).toBe("revoked");
    expect(f.client.history).not.toHaveBeenCalled();
    close();
  });

  it("WX10 drops a late page, a pending send, the quote, cache and draft after revocation", async () => {
    const f = fixture([line(1)]);
    f.store.start();
    await ready(f.store);
    f.store.reply("m1");
    f.store.edit("Private draft");
    const sending = deferred<void>();
    f.client.send.mockReturnValueOnce(sending.promise);
    const result = f.store.send();
    const stale = deferred<Page>();
    f.client.history.mockReturnValueOnce(stale.promise);
    f.emit(line(3));
    f.emit("revoked");
    stale.resolve({ messages: [line(2)], latest: 3 });
    sending.resolve();
    await result;
    f.emit(line(2));
    f.emit("reconnect");
    expect(f.store.getState()).toEqual({
      phase: "revoked",
      messages: [],
      sequence: 0,
      draft: "",
      sending: false,
      stopping: false,
    });
    expect(html(f.store)).not.toMatch(/Private draft|Answer 1|引用|textarea/);
    expect(html(f.store)).toContain("解除绑定");
    expect(f.client.identity).toHaveBeenCalledOnce();
  });

  it.each(["ownerId", "deviceId", "generation"] as const)(
    "resets history on %s change",
    async (key) => {
      const f = fixture([line(1)]);
      f.store.start();
      await ready(f.store);
      f.store.edit("old");
      f.store.reply("m1");
      if (key === "generation") f.device.generation++;
      else f.device[key] = "beta";
      f.messages.splice(0, 1, line(1, { owner: f.device.ownerId, text: "new owner view" }));
      await f.store.reconnect();
      expect(f.client.history).toHaveBeenLastCalledWith(0);
      expect(f.store.getState().draft).toBe("");
      expect(f.store.getState().replyTo).toBeUndefined();
      expect(f.store.getState().messages.map((m) => m.text)).toEqual(["new owner view"]);
      f.store.edit("new");
      await f.store.send();
      expect(f.client.send.mock.calls[0]?.[0]).toEqual({
        text: "new",
        requestId: expect.any(String),
      });
    },
  );

  it("fails closed on a cross-owner page or denied device, without showing private text", async () => {
    const f = fixture([line(1, { owner: "beta" })]);
    await f.store.reconnect();
    expect(f.store.getState().phase).toBe("revoked");
    expect(f.store.getState().messages).toEqual([]);
    const other = fixture([line(1)]);
    await other.store.reconnect();
    other.client.history.mockRejectedValueOnce({ code: "revoked" });
    await other.store.reconnect();
    expect(other.store.getState().phase).toBe("revoked");
    expect(other.store.getState().messages).toHaveLength(0);
  });

  it("pages through a large backlog and bounds missing-page retries without skipping", async () => {
    const f = fixture([line(1), line(2), line(3)]);
    f.client.history.mockResolvedValueOnce({ messages: [line(1)], latest: 3 });
    f.client.history.mockResolvedValueOnce({ messages: [line(1), line(2)], latest: 3 });
    await f.store.reconnect();
    expect(f.client.history.mock.calls).toEqual([[0], [1], [2]]);
    const lastSyncAt = f.store.getState().lastSyncAt;
    f.client.history.mockResolvedValue({ messages: [line(5)], latest: 5 });
    await f.store.reconnect();
    expect(f.client.history.mock.calls.slice(3)).toEqual([[3], [3]]);
    expect(f.store.getState()).toMatchObject({
      phase: "offline",
      sequence: 3,
      lastSyncAt,
      notice: "gap",
    });
    expect(f.store.getState().messages).toHaveLength(3);
  });

  it("keeps corrections and erases only the deleted reply both live and on reload", async () => {
    const original = line(1);
    const reply = line(2, { replyTo: "m1", text: "removed secret" });
    const correction = line(3, { kind: "correction", replyTo: "m1", text: "Revised" });
    const deletion = line(4, { kind: "deleted", replyTo: "m2", text: "" });
    const f = fixture([original, reply, correction]);
    f.store.start();
    await ready(f.store);
    f.store.reply("m2");
    f.emit(deletion);
    expect(f.store.getState().replyTo).toBeUndefined();
    const reloaded = fixture([
      original,
      line(2, { kind: "deleted", text: "", version: 2 }),
      correction,
      deletion,
    ]);
    await reloaded.store.reconnect();
    for (const session of [f.store, reloaded.store]) {
      expect(session.getState().sequence).toBe(4);
      expect(html(session)).toContain("Answer 1");
      expect(html(session)).toContain("已更正");
      expect(html(session)).toContain("这条消息已删除");
      expect(JSON.stringify(session.getState())).not.toContain("removed secret");
    }
  });

  it("retries an uncertain send only on request with the prior request ID and keeps newer edits", async () => {
    const f = fixture();
    await f.store.reconnect();
    f.store.edit("First");
    f.client.send.mockRejectedValueOnce(new Error("lost response"));
    await f.store.send();
    expect(f.store.getState()).toMatchObject({
      phase: "offline",
      draft: "First",
      notice: "send-unknown",
    });
    await f.store.reconnect();
    expect(f.client.send).toHaveBeenCalledOnce();
    const pending = deferred<void>();
    f.client.send.mockReturnValueOnce(pending.promise);
    const retry = f.store.send();
    await f.store.send();
    f.store.edit("Second");
    pending.resolve();
    await retry;
    expect(f.client.send).toHaveBeenCalledTimes(2);
    expect(f.client.send.mock.calls[0]).toEqual(f.client.send.mock.calls[1]);
    expect(f.store.getState().draft).toBe("Second");
    await f.store.send();
    expect(f.client.send.mock.calls[2]?.[0].requestId).not.toBe(
      f.client.send.mock.calls[0]?.[0].requestId,
    );
  });

  it.each(["send", "stop"] as const)(
    "restores the unknown %s result when a history gap closes without confirmation",
    async (action) => {
      const f = fixture([line(1)]);
      await f.store.reconnect();
      f.store.edit("private draft");
      f.store.reply("m1");
      f.client[action].mockRejectedValueOnce(new Error("lost response"));
      await f.store[action]();
      const hole = { messages: [line(3)], latest: 3 };
      f.client.history.mockResolvedValueOnce(hole).mockResolvedValueOnce(hole);
      await f.store.reconnect();
      expect(f.store.getState()).toMatchObject({ sequence: 1, phase: "offline", notice: "gap" });
      f.messages.push(line(2), line(3));
      await f.store.reconnect();
      expect(f.store.getState()).toMatchObject({
        phase: "online",
        sequence: 3,
        notice: `${action}-unknown`,
        draft: "private draft",
        replyTo: "m1",
      });
      expect(f.client[action]).toHaveBeenCalledOnce();
    },
  );

  it("retries a lost stop response for the same owner turn, even after assistant updates", async () => {
    const f = fixture([line(1, { role: "owner", source: "desktop" })]);
    await f.store.reconnect();
    f.client.stop.mockRejectedValueOnce(new Error("lost response"));
    await f.store.stop();
    expect(f.store.getState().notice).toBe("stop-unknown");
    f.messages.push(line(2, { kind: "status" }));
    await f.store.reconnect();
    expect(f.client.stop).toHaveBeenCalledOnce();
    await f.store.stop();
    expect(f.client.stop.mock.calls[1]).toEqual(f.client.stop.mock.calls[0]);
  });

  it("does not let a previously accepted stop suppress the next desktop stop before its echo", async () => {
    const f = fixture([line(1, { role: "owner", source: "desktop" })]);
    await f.store.reconnect();
    const accepted = new Set<string>();
    f.client.stop.mockImplementation(async (key) => {
      accepted.add(key);
      if (accepted.size === 1) throw new Error("lost acknowledgment");
    });
    await f.store.stop();
    await f.store.reconnect();
    f.store.edit("Another request");
    await f.store.send();
    await f.store.stop();
    expect(accepted.size).toBe(2);
    expect(f.store.getState().notice).toBe("stop-submitted");
  });

  it.each(["live", "backfill"])("uses a new stop after a %s phone input", async (delivery) => {
    const f = fixture([line(1, { role: "owner", source: "desktop" })]);
    f.store.start();
    await ready(f.store);
    f.client.stop.mockRejectedValueOnce(new Error("lost response"));
    await f.store.stop();
    const phone = line(2, { role: "owner", source: "weixin" });
    if (delivery === "live") {
      await f.store.reconnect();
      f.messages.push(phone);
      f.emit(phone);
    } else {
      f.messages.push(phone);
      await f.store.reconnect();
    }
    expect(f.store.getState().notice).toBeUndefined();
    await f.store.stop();
    expect(f.client.stop.mock.calls[1]?.[0]).not.toBe(f.client.stop.mock.calls[0]?.[0]);
  });

  it("does not apply an earlier acknowledgment to a stop for a new phone turn", async () => {
    const f = fixture([line(1, { role: "owner", source: "desktop" })]);
    f.store.start();
    await ready(f.store);
    const first = deferred<void>();
    const second = deferred<void>();
    f.client.stop.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const previous = f.store.stop();
    const phone = line(2, { role: "owner", source: "weixin" });
    f.messages.push(phone);
    f.emit(phone);
    const next = f.store.stop();
    expect(f.client.stop).toHaveBeenCalledTimes(2);
    first.resolve();
    await previous;
    expect(f.store.getState().stopping).toBe(true);
    expect(f.store.getState().notice).toBeUndefined();
    second.resolve();
    await next;
    expect(f.store.getState().notice).toBe("stop-submitted");
  });

  it.each(["send", "stop", "history", "identity"] as const)(
    "honors a delayed %s revocation after reconnecting to the same device",
    async (operation) => {
      const f = fixture([line(1)]);
      await f.store.reconnect();
      f.store.edit("Sensitive local draft");
      f.store.reply("m1");
      const response = deferred<void>();
      const deny = async (): Promise<never> => {
        await response.promise;
        throw new Error("revoked");
      };
      f.client[operation].mockImplementationOnce(deny);
      const stale =
        operation === "history" || operation === "identity"
          ? f.store.reconnect()
          : f.store[operation]();
      await vi.waitFor(
        () =>
          expect(f.client[operation]).toHaveBeenCalledTimes(
            operation === "history" || operation === "identity" ? 2 : 1,
          ),
        { interval: 1 },
      );
      await f.store.reconnect();
      expect(f.store.getState().phase).toBe("online");
      response.resolve();
      await stale;
      expect(f.store.getState()).toEqual({
        phase: "revoked",
        messages: [],
        sequence: 0,
        draft: "",
        sending: false,
        stopping: false,
      });
    },
  );

  it("allows an immediate stop while a submission is still unresolved", async () => {
    const f = fixture();
    await f.store.reconnect();
    f.store.edit("Work");
    const pending = deferred<void>();
    f.client.send.mockReturnValueOnce(pending.promise);
    const sending = f.store.send();
    await f.store.stop();
    expect(f.client.stop).toHaveBeenCalledExactlyOnceWith(expect.any(String));
    expect(f.store.getState().notice).toBe("stop-submitted");
    pending.resolve();
    await sending;
  });

  it.each(["root", "pet"])(
    "uses the device client in the real %s entry without looking up the legacy host",
    async (id) => {
      const f = fixture([line(1, { text: "<script>blocked()</script>" })]);
      const getElementById = vi.fn(() => ({}));
      vi.stubGlobal("document", { getElementById });
      vi.stubGlobal("window", {
        luluPersonal: f.client,
        get agentherd() {
          throw new Error("legacy host probe");
        },
      });
      if (id === "pet") await import("../src/renderer/src/pet/main.tsx");
      else await import("../src/renderer/src/main.tsx");
      expect(getElementById).toHaveBeenCalledExactlyOnceWith(id);
      expect(render).toHaveBeenCalledOnce();
      const tree = render.mock.calls[0]?.[0];
      if (!tree) throw new Error("missing personal root");
      const session = tree.props.children.props.session;
      const close = session.start();
      await ready(session);
      const markup = renderToStaticMarkup(tree);
      expect(markup).toContain("编程扩展未安装");
      expect(markup).toContain("&lt;script&gt;blocked()&lt;/script&gt;");
      expect(markup).not.toContain("<script>");
      expect(markup).toContain("textarea");
      expect(f.client.history).toHaveBeenCalledExactlyOnceWith(0);
      close();
    },
  );
});
