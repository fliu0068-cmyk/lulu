import { afterEach, expect, test } from "vitest";
import { verifyDatabase } from "../src/recovery-schema.ts";
import { PersonalService } from "../src/run.ts";

const account = { owner: "owner", bot: "bot", sender: "sender", generation: 1 };
const day = 86_400_000;
const owner = account.owner;
const services: PersonalService[] = [];
afterEach(() => {
  for (const service of services.splice(0)) service.close();
});

function required<T>(value: T | undefined): T {
  if (value === undefined) throw Error("Expected a valid attempt");
  return value;
}

function setup() {
  let now = Date.UTC(2026, 11, 29, 2);
  const service = new PersonalService({ path: ":memory:", now: () => now });
  services.push(service);
  service.inbox.bind(account, now - 100);
  function receive(id: string, at = now, binding = account) {
    const previous = service.inbox.cursor(owner) ?? "";
    service.inbox.receive({
      ...binding,
      previous,
      next: id,
      continuous: true,
      messages: [
        {
          sender: account.sender,
          bot: account.bot,
          direct: true,
          id,
          at,
          text: `Synthetic message ${id}`,
        },
      ],
    });
    return { at, id, checkpoint: service.inbox.receivedCheckpoint(owner, binding.generation) };
  }
  return {
    service,
    win: service.store.replyWindow,
    receive,
    advance(ms: number) {
      now += ms;
    },
  };
}

test("the service never takes an empty poll, stale checkpoint or a desktop turn as a new window", () => {
  const { win, receive, service, advance } = setup();
  expect(win.snapshot(owner).state).toBe("waiting");
  const a = receive("5");
  expect(win.attach(account, { ...a, at: a.at + 1 })).toBe(false);
  expect(win.attach(account, a)).toBe(true);
  expect(win.snapshot(owner)).toMatchObject({
    state: "open",
    asOf: a.at,
    lastInboundAt: a.at,
    expiresAt: a.at + day,
  });
  expect(win.warning(owner, a.at + 60_000)).toBe("");
  expect(win.warning(owner, a.at + day)).toContain("微信");
  expect(win.warning(owner, a.at + day - 1)).toContain("微信");
  advance(day - 1);
  expect(win.snapshot(owner).state).toBe("open");
  advance(1);
  expect(win.snapshot(owner).state).toBe("elapsed");
  expect(win.begin(account, a)).toBeUndefined();
  const b = receive("6");
  expect(win.attach(account, b)).toBe(true);
  expect(win.attach(account, { ...a, checkpoint: b.checkpoint })).toBe(false);
  expect(win.snapshot(owner).lastInboundAt).toBe(b.at);
  expect(service.inbox.binding(owner)?.blocked).toBe(0);
});

test("receipt counters and ordinary rejections belong only to the captured reply window", () => {
  const { win, receive, service } = setup();
  const a = receive("51");
  expect(win.attach(account, a)).toBe(true);
  const first = required(win.begin(account, a));
  expect(win.snapshot(owner).uncertain).toBe(1);
  win.finish(first, { state: "accepted" });
  win.finish(first, { state: "accepted" });
  expect(win.snapshot(owner)).toMatchObject({ accepted: 1, uncertain: 0 });
  const pending = required(win.begin(account, a));
  win.finish(required(win.begin(account, a)), { state: "rejected" }, -2);
  win.detach(account);
  expect(win.allows(account, a)).toBe(false);
  expect(win.attach(account, a)).toBe(true);
  expect(win.snapshot(owner)).toMatchObject({ state: "limited", accepted: 1, uncertain: 1 });
  expect(win.begin(account, a)).toBeUndefined();
  const b = receive("52");
  expect(win.attach(account, b)).toBe(true);
  win.finish(pending, { state: "rejected" }, -2);
  expect(win.snapshot(owner)).toMatchObject({ state: "open", accepted: 0, uncertain: 0 });
  expect(win.snapshot("other").lastInboundAt).toBeNull();
  expect(service.inbox.binding(owner)?.blocked).toBe(0);
  expect(() => verifyDatabase(service.store.db)).not.toThrow();
});

test("volume is advisory, unavailable evidence is never promoted to a delivery guarantee", () => {
  const { win, receive } = setup();
  const a = receive("57");
  win.attach(account, a);
  for (let n = 0; n < 11; n++) win.finish(required(win.begin(account, a)), { state: "accepted" });
  expect(win.snapshot(owner)).toMatchObject({ state: "open", accepted: 11 });
  expect(win.warning(owner, a.at + 60_000)).toContain("微信");
  expect(win.allows(account, a)).toBe(true);
  win.finish(required(win.begin(account, a)), { state: "unknown" });
  expect(win.snapshot(owner)).toMatchObject({ state: "open", accepted: 11, uncertain: 1 });
  expect(JSON.stringify(win.snapshot(owner))).not.toMatch(
    /owner|sender|bot|checkpoint|token|message/i,
  );
  expect(win.allows({ ...account, bot: "other" }, a)).toBe(false);
});

test("an owner can ask about this turn without exposing IDs, credentials or stale chat history", async () => {
  const { win, receive, service, advance } = setup();
  const a = receive("65");
  win.attach(account, a);
  let ready = true;
  const release = win.observe(account, () => ready);
  const through = service.store.head(owner).latest;
  const scope = { owner, through, signal: new AbortController().signal };
  const { conversationTools } = await import("../src/conversation-tools.ts");
  const { tools } = conversationTools(
    {
      lookup: () => {
        throw Error("history is unnecessary");
      },
      replyStatus: ({ owner, through }) => win.reader(owner, through),
    },
    scope,
  );
  const tool = tools.find((t) => t.name === "lookup_weixin_reply_window");
  expect(tool).toBeDefined();
  const read = async () => JSON.stringify(await tool?.execute("check", {} as never));
  advance(45_000);
  const text = await read();
  expect(text).toContain("86355000");
  expect(text).not.toMatch(/Synthetic message|sender|checkpoint|token|owner|bot|scope/);
  expect(win.reader("another", through)).toBeUndefined();
  ready = false;
  expect(win.reader(owner, through)?.().canAttempt).toBe(false);
  expect(win.warning(owner, a.at + 120_000)).toContain("目前微信");
  expect(win.reader(owner, through)?.().accepted).toBe(0);
  receive("66", a.at + 45_000);
  await expect(read()).rejects.toThrow("unavailable");
  release();
  expect(win.reader(owner, service.store.head(owner).latest)).toBeUndefined();
});

test("a first valid phone message does not replay old desktop echoes or retired confirmations", () => {
  const { win, receive, service } = setup();
  const echo = service.timeline.append(owner, {
    role: "owner",
    source: "desktop",
    text: "Earlier",
    eventKey: "desktop:1",
  });
  const status = service.timeline.publish(owner, "appointment:1", "Old appointment", "status");
  const opening = service.timeline.publish(owner, "reminder:1", "Scheduled", "opening");
  const a = receive("81");
  expect(win.attach(account, a)).toBe(true);
  for (const item of [echo, status])
    expect(service.delivery.parts(owner, item.id)[0].state).toBe("cancelled");
  expect(service.delivery.parts(owner, opening.id)[0].state).toBe("ready");
});

test("non-owner material or an unresolved reference cannot renew a limited window", () => {
  const { win, service, receive } = setup();
  const a = receive("11");
  win.attach(account, a);
  win.finish(required(win.begin(account, a)), { state: "rejected" }, -2);
  service.inbox.receive({
    ...account,
    previous: "11",
    next: "12",
    continuous: true,
    messages: [
      {
        sender: account.sender,
        bot: account.bot,
        direct: true,
        id: "12",
        at: a.at,
        text: "Ambiguous",
        quote: "981",
      },
    ],
  });
  expect(
    win.attach(account, {
      id: "12",
      at: a.at,
      checkpoint: service.inbox.receivedCheckpoint(owner, 1),
    }),
  ).toBe(false);
  expect(win.snapshot(owner).state).toBe("limited");
});

test("a backwards clock cannot reopen a window that has already elapsed", () => {
  const { win, receive, advance, service } = setup();
  const original = receive("701");
  expect(win.attach(account, original)).toBe(true);
  advance(day);
  const changes = () => service.store.db.prepare("SELECT total_changes() AS n").get()?.n;
  const before = changes();
  expect(win.snapshot(owner).state).toBe("elapsed");
  advance(-90_000);
  expect(win.snapshot(owner).state).toBe("unknown");
  expect(changes()).toBe(before);
  expect(win.allows(account, original)).toBe(false);
  expect(win.begin(account, original)).toBeUndefined();
  win.detach(account);
  expect(win.attach(account, original)).toBe(true);
  expect(win.snapshot(owner).state).not.toBe("open");
  const fresh = receive("702");
  expect(win.attach(account, fresh)).toBe(true);
  expect(win.allows(account, fresh)).toBe(true);
});

test("a rolled-back poll cannot discard observed expiry or prevent a later checkpoint", () => {
  const { service, win, receive, advance } = setup();
  const original = receive("711");
  expect(win.attach(account, original)).toBe(true);
  advance(day);
  expect(() =>
    service.store.write(() => {
      win.checkpointTime(owner, service.store.now());
      expect(win.snapshot(owner).state).toBe("elapsed");
      throw Error("poll failed");
    }),
  ).toThrow("poll failed");
  advance(-1000);
  expect(win.snapshot(owner).state).toBe("unknown");
  win.detach(account);
  expect(win.attach(account, original)).toBe(true);
  expect(win.allows(account, original)).toBe(false);
});

test("fresh context preserves only the last refusal for this binding without inheriting its gate", () => {
  const { win, receive, service, advance } = setup();
  const evidence = () =>
    service.store.db
      .prepare("SELECT lastCode,outcomeAt FROM personal_reply_window WHERE owner=?")
      .get(owner);
  const a = receive("721");
  expect(win.attach(account, a)).toBe(true);
  const delayed = required(win.begin(account, a));
  win.finish(required(win.begin(account, a)), { state: "rejected" }, -2);
  expect(evidence()).toEqual({ lastCode: -2, outcomeAt: a.at });
  advance(100);
  const b = receive("722");
  expect(win.attach(account, b)).toBe(true);
  win.finish(delayed, { state: "rejected" }, -3);
  win.finish(required(win.begin(account, b)), { state: "accepted" });
  expect(win.snapshot(owner)).toMatchObject({ state: "open", accepted: 1, uncertain: 0 });
  expect(evidence()).toEqual({ lastCode: -2, outcomeAt: a.at });
  expect(JSON.stringify(win.snapshot(owner))).not.toMatch(/lastCode|outcomeAt/);
  advance(100);
  win.finish(required(win.begin(account, b)), { state: "rejected" }, -4);
  expect(evidence()).toEqual({ lastCode: -4, outcomeAt: a.at + 200 });

  const next = { ...account, generation: 2 };
  service.inbox.bind(next);
  const c = receive("723", a.at + 200, next);
  expect(win.attach(next, c)).toBe(true);
  expect(evidence()).toEqual({ lastCode: null, outcomeAt: null });
  expect(win.snapshot(owner)).toMatchObject({ state: "open", accepted: 0, uncertain: 0 });
});
