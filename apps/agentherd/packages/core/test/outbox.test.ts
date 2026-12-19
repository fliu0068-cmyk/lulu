import { FakeChannel } from "@agentherd/channel-fake";
import type { View } from "@agentherd/protocol";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../src/clock.ts";
import { Outbox, retryDelay } from "../src/outbox.ts";
import { Store } from "../src/store.ts";

const text = (t: string): View => ({ kind: "text", text: t });

function sendGate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function failing(channel: FakeChannel) {
  const send = channel.send.bind(channel);
  const state = { offline: true, tries: 0 };
  channel.send = async (view: View) => {
    state.tries += 1;
    if (state.offline) throw new Error("offline");
    return send(view);
  };
  return state;
}

describe("Outbox", () => {
  it("a local retry skips host rows even when they arrive after startup", async () => {
    const channel = new FakeChannel("owner");
    const state = failing(channel);
    const store = Store.open(":memory:");
    const clock = new FakeClock();
    const local = new Outbox(channel, store, clock, undefined, "local");
    local.start();
    await local.send(text("local"));
    const foreign = new Outbox(channel, store, clock).prepare(text("host"));
    store.addOutbox(foreign);
    expect(local.pending()).toBe(1);
    state.offline = false;
    await local.attempt(foreign);
    await clock.advance(2000);
    expect(channel.messages.map((m) => m.view)).toEqual([text("local")]);
    expect(local.pending()).toBe(0);
    expect(local.drop(() => true)).toBe(0);
    expect(store.outbox()).toEqual([foreign]);
    local.stop();
  });

  it("rechecks queued messages after waiting for an earlier delivery", async () => {
    const store = Store.open(":memory:");
    const clock = new FakeClock();
    const channel = new FakeChannel("owner");
    const box = new Outbox(channel, store, clock);
    const other = new Outbox(channel, store, clock);
    const first = box.prepare(text("first"));
    const revoked = box.prepare(text("revoked"));
    const delivered = box.prepare(text("already sent"));
    const deferred = box.prepare(text("later"));
    for (const row of [first, revoked, delivered, deferred]) store.addOutbox(row);
    const gate = sendGate();
    const send = channel.send.bind(channel);
    channel.send = async (view, opts) => {
      if (opts?.key === first.id) await gate.promise;
      return send(view, opts);
    };
    box.start();
    expect(box.drop((view) => view.kind === "text" && view.text === "revoked")).toBe(1);
    await other.attempt(delivered);
    store.addOutbox({
      ...deferred,
      attempts: 1,
      nextAt: new Date(clock.now().getTime() + 5000).toISOString(),
    });
    gate.release();
    await new Promise((resolve) => setImmediate(resolve));
    await clock.advance(100);
    expect(channel.messages.map((m) => m.view)).toEqual([delivered.view, first.view]);
    expect(channel.repeats).toEqual([]);
    await clock.advance(4900);
    expect(channel.messages.map((m) => m.view)).toEqual([
      delivered.view,
      first.view,
      deferred.view,
    ]);
    box.stop();
  });

  it("a late rejection cannot put a withdrawn message back in the queue", async () => {
    const store = Store.open(":memory:");
    const clock = new FakeClock();
    const channel = new FakeChannel("owner");
    const box = new Outbox(channel, store, clock);
    const other = new Outbox(channel, store, clock);
    const gate = sendGate();
    channel.send = async () => {
      await gate.promise;
      throw new Error("timeout");
    };
    const pending = box.send(text("cancelled"));
    expect(other.drop(() => true)).toBe(1);
    gate.release();
    await pending;
    expect(store.outbox()).toEqual([]);
  });

  it("waits 2 s, then twice as long each time, at most a minute", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(retryDelay)).toEqual([
      2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000,
    ]);
  });

  it("sends at once and keeps nothing when the channel takes it", async () => {
    const channel = new FakeChannel("owner");
    const store = Store.open(":memory:");
    const outbox = new Outbox(channel, store, new FakeClock());
    outbox.start();
    const ref = await outbox.send(text("hi"), "task-1");
    expect(ref).toBeDefined();
    expect(store.outbox()).toEqual([]);
    expect(store.taskOfMessage(ref?.id as string)).toBe("task-1");
  });

  it("repairs a failed reply link after restart without contacting the channel again", async () => {
    const store = Store.open(":memory:");
    const clock = new FakeClock();
    const channel = new FakeChannel("owner");
    const observed: string[] = [];
    const sent = () => {
      observed.push("sent");
    };
    const before = new Outbox(channel, store, clock, sent);
    before.start();
    const link = store.linkMessage.bind(store);
    store.linkMessage = () => {
      throw new Error("link failed");
    };
    const ref = await before.send(text("report"), "task-1");
    expect(ref).toBeDefined();
    expect(store.auditRows("send.error")).toHaveLength(0);
    expect(store.auditRows("send.receipt.error")).toHaveLength(1);
    expect(store.taskOfMessage(ref?.id as string)).toBe("task-1");
    expect(before.drop(() => true)).toBe(0);
    before.stop();
    store.linkMessage = link;
    const after = new Outbox(channel, store, clock, sent);
    after.start();
    await clock.advance(2000);
    expect(store.taskOfMessage(ref?.id as string)).toBe("task-1");
    expect(channel.repeats).toEqual([]);
    expect(channel.messages).toHaveLength(1);
    expect(observed).toEqual(["sent"]);
    expect(store.outbox()).toEqual([]);
    after.stop();
  });

  it("keeps the confirmed reply target in memory through a failed fallback write", async () => {
    const store = Store.open(":memory:");
    const clock = new FakeClock();
    const channel = new FakeChannel("owner");
    const box = new Outbox(channel, store, clock);
    box.start();
    const confirm = store.confirmOutbox.bind(store);
    const save = store.setState.bind(store);
    store.confirmOutbox = store.setState = () => {
      throw new Error("read only");
    };
    const ref = await box.send(text("report"), "task-2");
    if (!ref) throw new Error("missing channel reference");
    expect(box.taskOfReply(ref)).toBe("task-2");
    await clock.advance(2000);
    store.confirmOutbox = confirm;
    store.setState = save;
    await clock.advance(4000);
    expect(store.taskOfMessage(ref.id)).toBe("task-2");
    expect(channel.repeats).toEqual([]);
    expect(store.outbox()).toEqual([]);
    box.stop();
  });

  it("retries with growing delays and keeps the order", async () => {
    const channel = new FakeChannel("owner");
    const state = failing(channel);
    const store = Store.open(":memory:");
    const clock = new FakeClock();
    const outbox = new Outbox(channel, store, clock);
    outbox.start();
    expect(await outbox.send(text("one"))).toBeUndefined();
    expect(await outbox.send(text("two"))).toBeUndefined();
    expect(store.outbox().map((r) => r.attempts)).toEqual([1, 1]);
    await clock.advance(2000);
    expect(store.outbox().map((r) => r.attempts)).toEqual([2, 2]);
    state.offline = false;
    await clock.advance(4000);
    expect(channel.messages.map((m) => (m.view as { text: string }).text)).toEqual(["one", "two"]);
    expect(store.outbox()).toEqual([]);
  });

  it("sends what an earlier run left behind once started", async () => {
    const store = Store.open(":memory:");
    const first = new FakeChannel("owner");
    failing(first);
    const before = new Outbox(first, store, new FakeClock());
    await before.send(text("left over"), "task-9");
    before.stop();
    const channel = new FakeChannel("owner");
    const after = new Outbox(channel, store, new FakeClock());
    after.start();
    await new Promise((r) => setTimeout(r, 20));
    expect(channel.messages.map((m) => (m.view as { text: string }).text)).toEqual(["left over"]);
    expect(store.outbox()).toEqual([]);
  });

  it("drops a message the channel refused for a day", async () => {
    const channel = new FakeChannel("owner");
    failing(channel);
    const store = Store.open(":memory:");
    const clock = new FakeClock();
    const outbox = new Outbox(channel, store, clock);
    outbox.start();
    await outbox.send(text("lost"));
    await clock.advance(25 * 60 * 60 * 1000);
    expect(store.outbox()).toEqual([]);
    expect(store.auditRows("send.dropped")).toHaveLength(1);
  });

  it("does not send twice when the channel took a message whose send then failed (ADR 0115)", async () => {
    const channel = new FakeChannel("owner");
    const send = channel.send.bind(channel);
    let tries = 0;
    // The message arrives, then the answer is lost on the way back.
    channel.send = async (view, opts) => {
      tries += 1;
      const ref = await send(view, opts);
      if (tries === 1) throw new Error("socket hang up");
      return ref;
    };
    const store = Store.open(":memory:");
    const clock = new FakeClock();
    const outbox = new Outbox(channel, store, clock);
    outbox.start();
    expect(await outbox.send(text("once"))).toBeUndefined();
    await clock.advance(2000);
    expect(tries).toBe(2);
    expect(channel.messages.map((m) => (m.view as { text: string }).text)).toEqual(["once"]);
    expect(channel.repeats).toHaveLength(1);
    expect(store.outbox()).toEqual([]);
  });

  it("does not send twice after a crash between sending and forgetting (ADR 0115)", async () => {
    const store = Store.open(":memory:");
    const channel = new FakeChannel("owner");
    // The first run's message went out with its row's id; then AgentHerd died before deleting it.
    const now = new Date().toISOString();
    store.addOutbox({
      id: "row-1",
      view: text("before the crash"),
      attempts: 0,
      nextAt: now,
      createdAt: now,
    });
    await channel.send(text("before the crash"), { key: "row-1" });
    const after = new Outbox(channel, store, new FakeClock());
    after.start();
    await new Promise((r) => setTimeout(r, 20));
    expect(channel.messages).toHaveLength(1);
    expect(channel.repeats).toEqual(["row-1"]);
    expect(store.outbox()).toEqual([]);
  });
});
