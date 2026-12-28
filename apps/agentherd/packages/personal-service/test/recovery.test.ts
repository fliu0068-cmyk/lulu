import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Actions } from "../src/actions.ts";
import { Inbox } from "../src/inbox.ts";
import { PersonalStore } from "../src/store.ts";
import { Timeline } from "../src/timeline.ts";

const account = { owner: "a", bot: "bot", sender: "pa", generation: 1 };
const event = (id: string, text: string) => ({
  id,
  text,
  at: 10,
  sender: "pa",
  bot: "bot",
  direct: true,
});
const batch = (previous: string, next: string, ...messages: ReturnType<typeof event>[]) => ({
  ...account,
  previous,
  next,
  messages,
  continuous: true,
});
const roots: string[] = [];
function path() {
  const root = mkdtempSync(join(tmpdir(), "owner-recovery-"));
  roots.push(root);
  return join(root, "personal.sqlite");
}
const stores: PersonalStore[] = [];
function setup(file = ":memory:", now = 20) {
  const store = new PersonalStore({ path: file, now: () => now });
  stores.push(store);
  const timeline = new Timeline(store);
  const actions = new Actions(store);
  const inbox = new Inbox(store, timeline, actions);
  return { store, timeline, inbox, actions };
}
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const send = vi.fn(async () => ({ state: "accepted" as const, receipt: "r1" }));
const proposal = (source: string) => ({
  source,
  step: "mail",
  target: "teacher-1",
  object: "doc",
  version: 2,
  mandate: "one",
  revision: 1,
});
function prepare(x: ReturnType<typeof setup>) {
  x.inbox.bind(account, 0);
  const [first] = x.inbox.receive(batch("", "c1", event("m1", "发给王老师")));
  x.inbox.resolve("a", first.seq, "unrelated");
  return x.actions.prepare("a", proposal(first.id));
}

describe("admission before model work", () => {
  test("WX01: stop in the same batch wins, even without model budget", async () => {
    const x = setup();
    x.inbox.bind(account, 0);
    const raw = batch("", "c1", event("m1", "发给王老师"), event("m2", "先别发了"));
    const [first] = x.inbox.receive(raw);
    expect(x.inbox.receive(raw)).toHaveLength(0);
    expect(x.timeline.page("a", 0).messages.filter((m) => m.role === "owner")).toHaveLength(2);
    expect(() => x.actions.prepare("a", proposal(first.id))).toThrow();
    expect(x.inbox.cursor("a")).toBe("c1");
    expect(x.actions.list("a")).toHaveLength(0);
  });
  test("rolls back messages, outbox and cursor together on a failed write", () => {
    const x = setup();
    x.inbox.bind(account, 0);
    x.store.db.exec(
      "CREATE TRIGGER broken BEFORE UPDATE OF cursor ON personal_bindings BEGIN SELECT RAISE(ABORT, 'fault'); END",
    );
    expect(() => x.inbox.receive(batch("", "c1", event("m1", "one"), event("m2", "two")))).toThrow(
      "fault",
    );
    expect(x.inbox.cursor("a")).toBe("");
    expect(x.timeline.page("a", 0).latest).toBe(0);
    x.store.db.exec("DROP TRIGGER broken");
    expect(x.inbox.receive(batch("", "c1", event("m1", "one"), event("m2", "two")))).toHaveLength(
      2,
    );
  });
  test("WX02: a late stop cannot undo acceptance or submit again", async () => {
    const file = path();
    const x = setup(file);
    const id = prepare(x);
    const provider = vi.fn(send);
    await x.actions.submit("a", id, provider);
    x.inbox.receive(batch("c1", "c2", event("m2", "先别发了")));
    x.store.close();
    const y = setup(file);
    y.inbox.receive(batch("c2", "c3", event("m2", "先别发了")));
    await y.actions.submit("a", id, provider);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(y.actions.get("a", id)).toMatchObject({
      state: "accepted",
      receipt: "r1",
      stopped: true,
    });
  });
  test.each([true, false])("WX03/WX04: recover before retry, continuous=%s", async (continuous) => {
    const file = path();
    const x = setup(file);
    const id = prepare(x);
    x.store.close();
    const y = setup(file, 500);
    const provider = vi.fn(send);
    await y.actions.submit("a", id, provider);
    if (!continuous) {
      y.inbox.receive({ ...batch("c1", "gap"), continuous: false });
      expect(y.inbox.cursor("a")).toBe("c1");
      expect(y.inbox.binding("a")?.recovering).toBe(1);
      await y.actions.submit("a", id, provider);
    }
    y.inbox.receive(batch("c1", "c2", { ...event("stop", "算了，别发那封邮件"), at: 30 }));
    expect(y.actions.get("a", id).state).toBe("cancelled");
    await y.actions.submit("a", id, provider);
    expect(provider).not.toHaveBeenCalled();
  });
});

test("withdrawn and corrected source messages cannot authorize delayed work", async () => {
  for (const kind of ["deleted", "correction"] as const) {
    const x = setup();
    const id = prepare(x);
    const source = x.actions.get("a", id).source;
    x.timeline.append("a", {
      eventKey: "withdraw",
      source: "desktop",
      role: "owner",
      kind,
      text: kind === "deleted" ? "" : "Change this",
      replyTo: source,
    });
    const provider = vi.fn(send);
    expect((await x.actions.submit("a", id, provider)).state).toBe("cancelled");
    expect(provider).not.toHaveBeenCalled();
    expect(() => x.actions.prepare("a", { ...proposal(source), step: "other" })).toThrow();
  }
});

test("a semantic correction before an unrelated question must be interpreted too, even beyond recent history", async () => {
  const { PersonalService } = await import("../src/run.ts");
  const seen: string[] = [];
  const service = new PersonalService({
    path: ":memory:",
    now: () => 100,
    conversation: async () => "The weather is mild",
    interpret: async ({ input }) => {
      seen.push(input.text);
      return { pending: input.text === "晚些再说" ? "stop" : "unrelated" };
    },
  });
  stores.push(service.store);
  const id = prepare({ ...service });
  service.receive(
    batch(
      "c1",
      "c2",
      { ...event("change", "晚些再说"), at: 11 },
      ...Array.from({ length: 65 }, (_, i) => ({ ...event(`other-${i}`, "天气呢？"), at: 12 + i })),
    ),
  );
  await service.idle("a");
  expect(seen[0]).toBe("晚些再说");
  expect(seen).toHaveLength(66);
  const provider = vi.fn(send);
  expect((await service.actions.submit("a", id, provider)).state).toBe("cancelled");
  expect(provider).not.toHaveBeenCalled();
});

test("empty polling does not interrupt the current model turn", async () => {
  const { PersonalService } = await import("../src/run.ts");
  let answer!: (value: string) => void;
  const service = new PersonalService({
    path: ":memory:",
    now: () => 100,
    conversation: async () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  });
  stores.push(service.store);
  service.inbox.bind(account, 0);
  service.receive(batch("", "c1", event("m1", "hello")));
  await Promise.resolve();
  service.receive(batch("c1", "c2"));
  answer("answer");
  await service.idle("a");
  expect(service.timeline.page("a", 0).messages.map((m) => m.text)).toEqual(["hello", "answer"]);
});

test("an input in a known long polling gap cancels before cursor advance, without a restart", async () => {
  let now = 20;
  const { PersonalService } = await import("../src/run.ts");
  const service = new PersonalService({ path: ":memory:", now: () => now });
  stores.push(service.store);
  const id = prepare({ ...service });
  now = 900_100;
  service.receive(batch("c1", "c2", { ...event("stop", "停止"), at: 80 }));
  await service.idle("a");
  const provider = vi.fn(send);
  await service.actions.submit("a", id, provider);
  expect(provider).not.toHaveBeenCalled();
  expect(service.inbox.cursor("a")).toBe("c2");
  expect(service.actions.get("a", id).state).toBe("cancelled");
});

test("an older profile with no numeric checkpoint holds an equal-time question and honors a stop", () => {
  const x = setup();
  x.inbox.bind(account, 0);
  x.inbox.receive(batch("", "c1", event("19", "最初的提问")));
  x.store.db.exec("DROP TABLE personal_receive_order");
  x.inbox.receive(batch("c1", "c2", event("20", "顺序不明")));
  expect(x.inbox.pending("a").at(-1)).toMatchObject({
    status: "held",
    reason: "uncertain order",
    actionable: 0,
  });
  x.inbox.receive(batch("c2", "c3", event("21", "停止")));
  expect(x.inbox.pending("a")).toEqual([]);
  expect(x.timeline.page("a", 0).messages.at(-1)?.text).toContain("已停止");
});

test("a late instruction can still restrict an existing action without superseding the newer turn", async () => {
  const x = setup();
  const id = prepare(x);
  const [fresh] = x.inbox.receive(batch("c1", "c2", { ...event("23", "新话题"), at: 13 }));
  x.inbox.resolve("a", fresh.seq, "unrelated");
  x.inbox.receive(batch("c2", "c3", { ...event("22", "那件事再考虑一下"), at: 12 }));
  expect(x.store.head("a").latest).toBe(fresh.seq);
  expect(x.actions.pauseReason("a", id)).toBe("specific instruction unresolved");
  const provider = vi.fn(send);
  await x.actions.submit("a", id, provider);
  expect(provider).not.toHaveBeenCalled();
});
