import { afterEach, expect, test, vi } from "vitest";
import { Actions } from "../src/actions.ts";
import { Delivery, type Receipt, type Route } from "../src/delivery.ts";
import { Inbox } from "../src/inbox.ts";
import { PersonalStore } from "../src/store.ts";
import { Timeline } from "../src/timeline.ts";

const account = { owner: "alice", sender: "a", bot: "bot", generation: 1 };
const stores: PersonalStore[] = [];
function open() {
  const store = new PersonalStore({ path: ":memory:", now: () => 100 });
  stores.push(store);
  const t = new Timeline(store);
  const inbox = new Inbox(store, t, new Actions(store));
  inbox.bind(account, 1);
  return { t, store, inbox, d: new Delivery(store, t) };
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
const original = "南京 Java 后端实习，符合你的地点和方向。原文 https://example.test/jobs/1";
const route = (result: Receipt = { state: "accepted" }): Route => ({
  available: () => true,
  eligible: () => "send",
  send: vi.fn(async () => result),
});

test("WX05: no context is unsubmitted; recheck once, accepted with a real reference", async () => {
  const { t, d, inbox } = open();
  const a = t.publish("alice", "opening", original, "opening");
  const r = route({ state: "accepted", serverId: "42" });
  expect(await d.flush(account, { ...r, available: () => false })).toBe(0);
  expect(d.parts("alice", a.id)[0]).toMatchObject({ state: "ready", attempts: 0 });
  expect(await d.flush(account, r)).toBe(1);
  expect(await d.flush(account, r)).toBe(0);
  expect(r.send).toHaveBeenCalledWith(
    expect.objectContaining({ body: original }),
    expect.any(AbortSignal),
  );
  const [reply] = inbox.receive({
    ...account,
    previous: "",
    next: "a",
    continuous: true,
    messages: [
      { sender: "a", bot: "bot", direct: true, id: "7", at: 99, text: "还差什么？", quote: "42" },
    ],
  });
  expect(reply.replyTo).toBe(a.id);
  expect(d.parts("alice", reply.id)).toEqual([]);
  expect(t.page("alice", 0).latest).toBe(2);
});
test("WX06: a stale or already seen opening is never delivered", async () => {
  const { t, d, inbox } = open();
  const a = t.publish("alice", "old", original, "opening");
  const b = t.publish("alice", "seen", "earlier", "opening");
  d.seen("alice", b.id);
  const m = inbox.desktop("alice", "d1", "这家公司不看了，其他照旧。");
  if (!m) throw Error("input lost");
  inbox.resolve("alice", m.seq, "unrelated");
  const r = route();
  await d.flush(account, { ...r, eligible: () => "skip" });
  expect(d.parts("alice", a.id)[0].state).toBe("cancelled");
  expect(d.parts("alice", b.id)[0].attempts).toBe(0);
  expect(r.send).toHaveBeenCalledTimes(1);
  expect(r.send).toHaveBeenCalledWith(
    expect.objectContaining({ body: expect.stringContaining("你在电脑上说") }),
    expect.anything(),
  );
});
test("WX07: accepted without a server id is not a fabricated reference", async () => {
  const { t, d } = open();
  const a = t.publish("alice", "opening", original, "opening");
  const r = route();
  await Promise.all([d.flush(account, r), d.flush(account, r)]);
  expect(d.parts("alice", a.id)[0]).toMatchObject({ state: "accepted", serverId: null });
  expect(t.reference("alice", 1, "1")).toBeUndefined();
  expect(r.send).toHaveBeenCalledTimes(1);
});
test("WX08: a timeout is unknown, never an excuse to send a second time", async () => {
  const { t, d } = open();
  const a = t.publish("alice", "opening", original, "opening");
  const r = route();
  r.send = vi.fn(() => new Promise<Receipt>(() => {}));
  await d.flush(account, { ...r, timeoutMs: 3 });
  expect(await d.flush(account, r)).toBe(0);
  expect(d.parts("alice", a.id)[0].state).toBe("unknown");
  expect(r.send).toHaveBeenCalledTimes(1);
});
test("later chunks wait for the unknown part; a lookup continues without repeating the prefix", async () => {
  const { t, d } = open();
  const body = "字".repeat(1799) + "🙂" + "文".repeat(2100);
  const a = t.publish("alice", "long", body);
  const r = route();
  r.send = vi.fn(async (part) =>
    part.part === 1
      ? { state: "unknown" as const }
      : { state: "accepted" as const, serverId: String(10 + part.part) },
  );
  expect(await d.flush(account, r)).toBe(2);
  expect(await d.flush(account, r)).toBe(0);
  expect(
    d
      .parts("alice", a.id)
      .map((p) => p.body)
      .join(""),
  ).toBe(body);
  await d.reconcile(account, a.id, 1, async () => ({ state: "accepted", serverId: "11" }));
  expect(await d.flush(account, r)).toBe(1);
  expect(d.parts("alice", a.id).map((p) => p.attempts)).toEqual([1, 1, 1]);
  expect(t.reference("alice", 1, "11")?.id).toBe(a.id);
});
test("deliberate refusal pauses this account, and a new binding invalidates old receipts", async () => {
  const { t, d, inbox } = open();
  t.publish("alice", "r1", "hello");
  t.publish("alice", "r2", "there");
  expect(await d.flush(account, route({ state: "rejected" }))).toBe(1);
  expect(await d.flush(account, route())).toBe(0);
  inbox.bind({ ...account, generation: 2 });
  expect(await d.flush(account, route())).toBe(0);
  expect(await d.flush({ ...account, generation: 2 }, route())).toBe(0);
  expect(t.page("alice", 0).latest).toBe(2);
});

test("only commits containing an ordinary change wake the general queue for that owner", () => {
  const { t, store } = open();
  const listener = vi.fn();
  store.subscribe(listener);
  expect(() =>
    store.write(() => {
      t.publish("alice", "rolled-back", "reply");
      throw Error("rollback");
    }),
  ).toThrow("rollback");
  store.write(() => {
    t.publish("alice", "opening", original, "opening");
    t.publish("bob", "reply", "Ready");
    t.publish("bob", "opening", original, "opening");
  });
  store.write(() => {
    t.publish("alice", "second", original, "opening");
    t.publish("alice", "answer", "Here");
  });
  expect(listener.mock.calls).toEqual([
    ["alice", "opening"],
    ["bob", "general"],
    ["alice", "general"],
  ]);
});
