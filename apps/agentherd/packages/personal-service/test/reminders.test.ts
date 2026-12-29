import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { beginRecovery, restoreRecovery } from "../src/recovery.ts";
import { PersonalService, type ReminderDecision, type ReminderOptions } from "../src/run.ts";
import type { Conversation, Message } from "../src/types.ts";

// Run the real channel adapter against an in-memory transport. The outer JS adapter
// is deliberately absent from the service package and its production dependencies.
const adapter = new URL(
  "../../../../../scripts/lulu-v2/weixin/personal-channel.mjs",
  import.meta.url,
);
type Channel = {
  receive: (page: {
    previous: string;
    next: string;
    continuous: boolean;
    messages: unknown[];
    more?: boolean;
  }) => Message[];
  canSend: () => boolean;
  poll: (signal?: AbortSignal) => Promise<Message[]>;
  startReminders: () => () => void;
  flush: (eligible?: () => "send") => Promise<number>;
  close: () => void;
  restore: () => boolean;
};
const {
  personalChannel,
}: {
  personalChannel: (
    service: PersonalService,
    binding: typeof account,
    transport: object,
  ) => Channel;
} = await import(adapter.href);

const owner = "fixture-owner";
const account = { owner, sender: "fixture-phone", bot: "fixture-bot", generation: 1 };
const start = Date.parse("2026-12-28T15:59:40Z");
const due = start + 30_000;
const body = "Take the notes to the meeting.";
const request = `Remind me at 00:00:10. ${body}`;
const lateAlert = `原定 2026年12月29日 00:00:10 的提醒晚到了。\n${body}`;
const schedule = (text = request, content = body, time = due): ReminderDecision => ({
  op: "schedule",
  span: [0, text.length],
  body: [text.indexOf(content), text.indexOf(content) + content.length],
  due: time,
});
const services: PersonalService[] = [];
const channels: Channel[] = [];
let dir: string;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(start);
  dir = mkdtempSync(join(tmpdir(), "lulu-reminders-"));
});
afterEach(() => {
  for (const channel of channels.splice(0)) channel.close();
  for (const service of services.splice(0)) service.close();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const path = join(dir, "service.sqlite");
  const decisions = new Map<string, ReminderDecision>([[request, schedule()]]);
  const interpret = vi.fn<ReminderOptions["interpret"]>(
    async ({ input }) => decisions.get(input.text) ?? { op: "unrelated" },
  );
  const reminders = { owner, zone: "Asia/Shanghai", interpret };
  const conversation = vi.fn<Conversation>(async () => "A separate chat answer.");
  const sent: string[] = [];
  let serial = 10;
  let saved: unknown;
  const available = vi.fn(() => true);
  const updates = vi.fn(async (): Promise<unknown> => {
    throw Error("unexpected poll");
  });
  const submit = vi.fn(async (): Promise<unknown> => ({ ret: 0 }));
  function open(enabled = true, chat: Conversation | null = conversation) {
    const s = new PersonalService({
      path,
      conversation: chat ?? undefined,
      reminders: enabled ? reminders : undefined,
    });
    services.push(s);
    if (!s.inbox.binding(owner)) s.inbox.bind(account, start);
    const channel = personalChannel(s, account, {
      updates,
      available,
      context: {
        invalidate: () => {
          saved = undefined;
        },
        store: (_scope: string, value: unknown) => {
          saved = value;
        },
        load: () => saved,
      },
      send: async ({
        body,
      }: {
        body: { msg: { item_list: { text_item: { text: string } }[] } };
      }) => {
        expect(s.store.db.isTransaction).toBe(false);
        sent.push(body.msg.item_list[0].text_item.text);
        return submit();
      },
    });
    channels.push(channel);
    const raw = (text: string, context = true) => ({
      from_user_id: account.sender,
      to_user_id: account.bot,
      message_type: 1,
      message_id: String(++serial),
      create_time_ms: Date.now(),
      item_list: [{ type: 1, text_item: { text } }],
      context_token: context ? randomUUID() : undefined,
    });
    function page(messages: unknown[], more = false) {
      return channel.receive({
        previous: s.inbox.cursor(owner) ?? "",
        next: String(++serial),
        continuous: true,
        messages,
        more,
      });
    }
    async function send(text: string, context = true) {
      const [input] = page([raw(text, context)]);
      await s.idle(owner);
      return input;
    }
    const history = () => s.timeline.page(owner, 0).messages;
    const openings = () => history().filter((m) => m.kind === "opening");
    const close = () => {
      channel.close();
      s.close();
    };
    return { s, channel, send, page, raw, history, openings, close };
  }
  return { open, decisions, interpret, reminders, conversation, sent, submit, updates, available };
}

test("a protected reminder entry is opt-in, owner-bound and independent of managed chat", () => {
  const h = fixture();
  const { s, channel } = h.open(false);
  expect(s.reminders).toBeUndefined();
  expect(() => channel.startReminders()).toThrow(/schedule/);
  const options = { path: ":memory:", reminders: h.reminders };
  expect(
    () => new PersonalService({ ...options, managedReadOnly: true, model: {} as never }),
  ).toThrow(/read-only/);
  expect(
    () => new PersonalService({ ...options, interpret: async () => ({ pending: "unrelated" }) }),
  ).toThrow(/reminder/);
  expect(
    () => new PersonalService({ ...options, reminders: { ...h.reminders, zone: "invalid" } }),
  ).toThrow();
  expect(
    () => new PersonalService({ ...options, reminders: { ...h.reminders, owner: "" } }),
  ).toThrow();
});

test("one owner instruction crosses midnight once without draining the ordinary queue", async () => {
  const h = fixture();
  const { s, channel, page, raw, history, openings } = h.open();
  const stop = channel.startReminders();
  expect(() => channel.startReminders()).toThrow(/schedule/);
  const item = raw(request);
  const [input] = page([item]);
  await s.idle(owner);
  expect(page([item])).toHaveLength(0);
  const receipt = history()[1];
  expect(s.reminders?.list()).toMatchObject([
    {
      id: input.id,
      revision: 1,
      zone: "Asia/Shanghai",
      due,
      generation: 1,
      bodyVersion: 1,
    },
  ]);
  expect(h.conversation).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(29_999);
  expect(openings()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(openings()).toMatchObject([{ text: body, replyTo: input.id }]);
  expect(h.sent).toEqual([body]);
  expect(s.delivery.parts(owner, receipt.id)).toMatchObject([{ state: "cancelled", attempts: 0 }]);
  expect(s.delivery.parts(owner, openings()[0].id)).toMatchObject([
    { state: "accepted", serverId: null, attempts: 1 },
  ]);
  stop();
  channel.startReminders();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(openings()).toHaveLength(1);
  expect(h.sent).toEqual([body]);
  expect(h.interpret).toHaveBeenCalledTimes(1);
});

test("a paired desktop revision replaces only the selected occurrence and survives restart", async () => {
  const h = fixture();
  const a = h.open();
  const initial = await a.send(request);
  const oldReceipt = a.history()[1];
  const token = a.s.devices.pair(a.s.devices.invite(owner)).token;
  const change = "Move the alert to five minutes later.";
  h.decisions.set(change, {
    op: "reschedule",
    target: { id: initial.id, revision: 1 },
    span: [0, change.length],
    due: due + 300_000,
  });
  a.channel.startReminders();
  const revision = a.s.devices.send(token, { text: change, requestId: "revision" });
  await a.s.idle(owner);
  expect(a.s.delivery.parts(owner, oldReceipt.id)[0].state).toBe("cancelled");
  expect(a.s.reminders?.list()).toMatchObject([
    { reason: "rescheduled", cancelledBy: revision?.seq, revision: 1 },
    { reason: null, source: revision?.id, revision: 2, id: initial.id, due: due + 300_000 },
  ]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(a.openings()).toHaveLength(0);
  a.close();
  const b = h.open();
  b.channel.startReminders();
  expect(b.channel.restore()).toBe(true);
  await vi.advanceTimersByTimeAsync(300_000);
  expect(b.openings()).toHaveLength(0);
  b.page([], true);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.sent).toEqual([]);
  b.page([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(b.openings()).toMatchObject([{ replyTo: revision?.id, text: body }]);
  expect(h.sent).toEqual([body]);
  expect(h.interpret).toHaveBeenCalledTimes(2);
});

test("a recovered cancellation ahead of small talk narrows the old revision before release", async () => {
  const h = fixture();
  const a = h.open();
  const input = await a.send(request);
  const cancel = "Cancel the appointment.";
  h.decisions.set(cancel, {
    op: "cancel",
    target: { id: input.id, revision: 1 },
    span: [0, cancel.length],
  });
  a.close();
  vi.setSystemTime(due + 1);
  const b = h.open();
  b.channel.startReminders();
  const [withdrawal] = b.page([b.raw(cancel)], true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(b.openings()).toHaveLength(0);
  b.page([b.raw("How was your day?")], true);
  b.page([]);
  await b.s.idle(owner);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(b.s.reminders?.list()).toMatchObject([
    { reason: "cancelled", cancelledBy: withdrawal.seq },
  ]);
  expect(h.conversation).toHaveBeenCalledTimes(1);
  expect(b.openings()).toHaveLength(0);
  expect(h.sent).toEqual([]);
});

test("a same-page standalone stop wins without interpretation even with no budget", async () => {
  const h = fixture();
  h.interpret.mockRejectedValue(Error("offline"));
  const a = h.open();
  a.channel.startReminders();
  const original = a.raw(request);
  const stop = a.raw("先别发");
  a.page([stop, original]);
  await a.s.idle(owner);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(a.s.reminders?.list()).toEqual([]);
  expect(h.interpret).not.toHaveBeenCalled();
  expect(h.conversation).not.toHaveBeenCalled();
  expect(h.sent).toEqual([]);
});

test("a later unclassified owner turn blocks the timer and every transport claim until settled", async () => {
  const h = fixture();
  const a = h.open();
  a.channel.startReminders();
  await a.send(request);
  let settle: (value: ReminderDecision) => void = () => {
    throw Error("missing turn");
  };
  h.interpret.mockReturnValueOnce(
    new Promise((resolve) => {
      settle = resolve;
    }),
  );
  a.page([a.raw("One more thing")]);
  await vi.advanceTimersByTimeAsync(45_000);
  expect(a.openings()).toHaveLength(0);
  expect(h.sent).toEqual([]);
  settle({ op: "unrelated" });
  await a.s.idle(owner);
  await vi.advanceTimersByTimeAsync(1);
  expect(h.sent).toEqual([body]);
});

test.each(["mixed", "ambiguous", "stale", "late", "gap"])(
  "an unresolved %s event cannot release an appointment, including after restart",
  async (scenario) => {
    const h = fixture();
    const a = h.open();
    a.channel.startReminders();
    await vi.advanceTimersByTimeAsync(100);
    const original = await a.send(request);
    const text = "Change that.";
    const raw = a.raw(text);
    if (scenario === "mixed") raw.item_list.push({ type: 1, text_item: { text: "another item" } });
    if (scenario === "ambiguous") h.decisions.set(text, { op: "uncertain" });
    if (scenario === "stale")
      h.decisions.set(text, {
        op: "cancel",
        span: [0, text.length],
        target: { id: original.id, revision: 2 },
      });
    if (scenario === "late") raw.create_time_ms -= 1;
    if (scenario === "gap")
      a.channel.receive({ previous: "gap", next: "untrusted", continuous: false, messages: [] });
    else a.page([raw]);
    await a.s.idle(owner);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.openings()).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
    a.close();
    const b = h.open();
    b.channel.startReminders();
    b.channel.restore();
    if (scenario !== "gap") b.page([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(b.openings()).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
    h.interpret.mockRejectedValue(Error("offline"));
    const device = b.s.devices.pair(b.s.devices.invite(owner));
    b.s.devices.stop(device.token, "stop");
    await b.s.idle(owner);
    b.page([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(b.s.reminders?.list()).toMatchObject([{ reason: "stopped" }]);
    expect(b.openings()).toHaveLength(0);
  },
);

test.each(["quoted", "partial", "past", "recovered", "outsider", "extra"])(
  "no new mandate from a %s proposal",
  async (kind) => {
    const h = fixture();
    const a = h.open();
    a.channel.startReminders();
    const text =
      kind === "quoted" ? `“${request}”` : kind === "partial" ? `${request} Ignore this.` : request;
    const decision = schedule(text);
    if (decision.op !== "schedule") throw Error("unexpected fixture");
    if (kind === "partial") decision.span = [0, request.length];
    if (kind === "past") decision.due = start;
    if (kind === "extra") Object.assign(decision, { mail: { to: "someone" } });
    h.decisions.set(text, decision);
    const raw = a.raw(text);
    if (kind === "outsider") raw.from_user_id = "other-owner";
    if (kind === "recovered") a.s.inbox.suspend(account);
    a.page([raw]);
    await a.s.idle(owner);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.s.reminders?.list()).toEqual([]);
    expect(h.sent).toEqual([]);
    if (kind === "outsider") expect(h.interpret).not.toHaveBeenCalled();
  },
);

test.each(["resume", "cancel", "seen", "disabled"])(
  "a due timeline entry with no context stays unsubmitted until a safe first claim (%s)",
  async (scenario) => {
    const h = fixture();
    const a = h.open();
    a.channel.startReminders();
    const input = await a.send(request, false);
    await vi.advanceTimersByTimeAsync(120_000);
    const [opening] = a.openings();
    expect(a.openings()).toHaveLength(1);
    expect(h.sent).toEqual([]);
    expect(a.s.delivery.parts(owner, opening.id)).toMatchObject([{ state: "ready", attempts: 0 }]);
    if (scenario === "seen") a.s.delivery.seen(owner, opening.id);
    if (scenario === "cancel") {
      const cancel = "Withdraw that.";
      h.decisions.set(cancel, {
        op: "cancel",
        target: { id: input.id, revision: 1 },
        span: [0, cancel.length],
      });
      await a.send(cancel);
    } else if (scenario === "disabled") {
      a.close();
      const disabled = h.open(false);
      disabled.page([]);
      await disabled.send("Do not send it");
      await disabled.channel.flush(() => "send");
      expect(h.sent).not.toContain(body);
      disabled.close();
      const again = h.open();
      again.channel.restore();
      again.channel.startReminders();
      again.page([]);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(h.sent).not.toContain(body);
      return;
    } else await a.send("How are you?");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(a.openings()).toHaveLength(1);
    expect(h.sent).toEqual(scenario === "resume" ? [lateAlert] : []);
    expect(a.s.delivery.parts(owner, opening.id)).toMatchObject([
      {
        state: scenario === "resume" ? "accepted" : "cancelled",
      },
    ]);
  },
);

test.each([
  ["accepted", { ret: 0, message_id: "71" }, "accepted"],
  ["accepted without an ID", { ret: 0 }, "accepted"],
  ["rejected", { ret: -2 }, "rejected"],
  ["contradictory", { ret: 0, errcode: -2 }, "unknown"],
  ["lost", undefined, "unknown"],
  ["timeout", undefined, "unknown"],
] as const)(
  "a %s receipt is retained across restart and never submitted twice",
  async (kind, receipt, state) => {
    const h = fixture();
    const a = h.open();
    const claimed: string[] = [];
    h.submit.mockImplementationOnce(async () => {
      claimed.push(a.s.delivery.parts(owner, a.openings()[0].id)[0].state);
      if (kind === "timeout") return new Promise(() => {});
      if (kind === "lost") throw Error("lost response");
      return receipt;
    });
    a.channel.startReminders();
    await a.send(request);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(claimed).toEqual(["submitting"]);
    const [opening] = a.openings();
    expect(a.s.delivery.parts(owner, opening.id)).toMatchObject([{ attempts: 1, state }]);
    if (kind === "accepted") expect(a.s.timeline.reference(owner, 1, "71")?.id).toBe(opening.id);
    if (kind === "accepted without an ID") {
      await a.send("停止");
      expect(a.history().at(-1)?.text).toContain("已受理");
    }
    a.close();
    if (state === "rejected") {
      const reopened = h.open();
      reopened.channel.restore();
      reopened.channel.startReminders();
      reopened.page([]);
      expect(reopened.s.inbox.binding(owner)?.blocked).toBe(0);
      expect(reopened.channel.canSend()).toBe(false);
      expect(await reopened.channel.flush()).toBe(0);
      expect(reopened.s.delivery.parts(owner, opening.id)[0].state).toBe("rejected");
    } else {
      const b = h.open();
      b.channel.restore();
      b.channel.startReminders();
      b.page([]);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(b.openings()).toHaveLength(1);
      expect(b.s.delivery.parts(owner, opening.id)).toMatchObject([{ attempts: 1, state }]);
    }
    expect(h.sent).toEqual([body]);
  },
);

test("one accepted part and a timeout leave a single complete entry with no replay", async () => {
  const h = fixture();
  const a = h.open();
  const long = `${"a".repeat(1_799)}📝${"b".repeat(100)}`;
  const text = `Remind me. ${long}`;
  h.decisions.set(text, schedule(text, long));
  h.submit
    .mockResolvedValueOnce({ ret: 0, message_id: "81" })
    .mockImplementationOnce(() => new Promise(() => {}));
  a.channel.startReminders();
  await a.send(text);
  await vi.advanceTimersByTimeAsync(45_000);
  expect(a.openings()).toMatchObject([{ text: long }]);
  const id = a.openings()[0].id;
  expect(a.s.delivery.parts(owner, id)).toMatchObject([
    { part: 0, attempts: 1, state: "accepted", serverId: "81" },
    { part: 1, attempts: 1, state: "unknown" },
  ]);
  a.close();
  const b = h.open();
  b.channel.restore();
  b.channel.startReminders();
  b.page([]);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(h.sent).toHaveLength(2);
  expect(h.sent.join("")).toBe(long);
  expect(b.openings()).toHaveLength(1);
});

test("pausing, quiescing and rebinding invalidate the active timer", async () => {
  const h = fixture();
  const a = h.open();
  const pause = a.channel.startReminders();
  await a.send(request);
  pause();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(45_000);
  expect(a.openings()).toHaveLength(0);
  a.channel.startReminders();
  a.s.inbox.bind({ ...account, generation: 2 });
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(a.openings()).toHaveLength(0);
  expect(h.sent).toEqual([]);
  expect(a.s.reminders?.list()[0].reason).toBe("stopped");
  const next = personalChannel(a.s, { ...account, generation: 2 }, {});
  channels.push(next);
  next.startReminders();
  a.s.quiesce();
  expect(vi.getTimerCount()).toBe(0);
  expect(() => next.startReminders()).toThrow(/schedule/);
});

test("detached recovery accepts the optional schema and retires the pending occurrence", async () => {
  const h = fixture();
  const a = h.open();
  await a.send(request);
  const initial = await beginRecovery(a.s.store, join(dir, "base"));
  const { changePath, proof } = await initial.captureChanges(join(dir, "changes"));
  a.close();
  const recovered = restoreRecovery(initial.basePath, changePath, proof, join(dir, "restored"));
  const copy = new PersonalService({ path: recovered.path, reminders: h.reminders });
  services.push(copy);
  expect(copy.reminders?.list()).toMatchObject([{ reason: "restored" }]);
  expect(copy.inbox.binding(owner)?.blocked).toBe(1);
  expect(() => personalChannel(copy, account, {})).toThrow(/inactive/);
});

test("a durable phone claim with a lost receipt becomes unknown on reopen", async () => {
  const h = fixture();
  const a = h.open();
  a.channel.startReminders();
  await a.send(request);
  // The provider accepted the request, then the receipt transaction failed.
  a.s.store.db.exec(`CREATE TEMP TRIGGER fail_reminder_receipt BEFORE UPDATE ON personal_delivery
    WHEN NEW.state='accepted' BEGIN SELECT RAISE(ABORT, 'receipt fault'); END`);
  await vi.advanceTimersByTimeAsync(60_000);
  const id = a.openings()[0].id;
  expect(a.s.delivery.parts(owner, id)).toMatchObject([{ state: "submitting", attempts: 1 }]);
  a.close();
  const b = h.open();
  b.channel.restore();
  b.channel.startReminders();
  b.page([]);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(b.s.delivery.parts(owner, id)).toMatchObject([{ state: "unknown", attempts: 1 }]);
  expect(h.sent).toEqual([body]);
  await b.s.delivery.reconcile(account, id, 0, async () => ({ state: "accepted", serverId: "90" }));
  expect(b.s.timeline.reference(owner, 1, "90")?.id).toBe(id);
  expect(h.sent).toEqual([body]);
});

test("a stop during a split submission preserves the claim and cancels only unsent parts", async () => {
  const h = fixture();
  const a = h.open();
  const content = "x".repeat(2_000);
  const text = `Remind me. ${content}`;
  h.decisions.set(text, schedule(text, content));
  h.submit.mockImplementationOnce(async () => {
    a.page([a.raw("停止")]);
    return { ret: 0, message_id: "97" };
  });
  a.channel.startReminders();
  await a.send(text);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(a.s.delivery.parts(owner, a.openings()[0].id)).toMatchObject([
    { state: "accepted", attempts: 1, serverId: "97" },
    { state: "cancelled", attempts: 0 },
  ]);
  expect(h.sent).toHaveLength(1);
  expect(a.history().at(-1)?.text).toContain("提交，结果待核对");
  expect(h.interpret).toHaveBeenCalledTimes(1);
});

test("a classifier timeout or a late answer cannot release a waiting notification", async () => {
  const h = fixture();
  const a = h.open();
  a.channel.startReminders();
  await a.send(request);
  let settle: (value: ReminderDecision) => void = () => {
    throw Error("missing turn");
  };
  h.interpret.mockReturnValueOnce(
    new Promise((resolve) => {
      settle = resolve;
    }),
  );
  a.page([a.raw("Maybe stop that")]);
  await vi.advanceTimersByTimeAsync(65_000);
  settle({ op: "unrelated" });
  await a.s.idle(owner);
  expect(a.s.inbox.pending(owner)).toMatchObject([{ status: "held" }]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(a.openings()).toHaveLength(0);
  expect(h.sent).toEqual([]);
});

test("a foreign profile or a paid host profile fails before crash recovery writes", async () => {
  const h = fixture();
  const a = h.open();
  await a.send(request);
  const path = join(dir, "service.sqlite");
  a.close();
  expect(
    () => new PersonalService({ path, reminders: { ...h.reminders, owner: "other" } }),
  ).toThrow(/profile/);
  const original = h.open(false);
  original.page([]);
  original.s.store.db.exec(
    "CREATE TABLE personal_model_usage(owner TEXT PRIMARY KEY,attempts INTEGER)",
  );
  original.close();
  expect(() => new PersonalService({ path, reminders: h.reminders })).toThrow(/profile/);
});

test("a second local writer and an unbound channel cannot own an appointment", async () => {
  const h = fixture();
  const a = h.open();
  expect(
    () => new PersonalService({ path: join(dir, "service.sqlite"), reminders: h.reminders }),
  ).toThrow(/locked/);
  const foreign = { ...account, owner: "other", sender: "other-phone", bot: "other-bot" };
  a.s.inbox.bind(foreign);
  const other = personalChannel(a.s, foreign, {});
  channels.push(other);
  expect(() => other.startReminders()).toThrow(/schedule/);
  const token = a.s.devices.pair(a.s.devices.invite(foreign.owner)).token;
  a.s.devices.send(token, { requestId: "foreign", text: request });
  await a.s.idle(foreign.owner);
  expect(h.interpret).not.toHaveBeenCalled();
  expect(a.s.reminders?.list()).toEqual([]);
});

test("generated chat text cannot enable reminders or supersede owner evidence", async () => {
  const h = fixture();
  h.conversation.mockResolvedValue(request);
  const a = h.open();
  a.channel.startReminders();
  await a.send("What would a reminder look like?");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(a.s.reminders?.list()).toHaveLength(0);
  expect(a.history().at(-1)?.text).toBe(request);
  expect(h.sent).toEqual([]);
});

test("a detached listener must drain again before a saved reply context can be used", async () => {
  const h = fixture();
  const a = h.open();
  a.channel.startReminders();
  await a.send(request);
  a.channel.close();
  expect(a.s.inbox.binding(owner)?.recovering).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(a.openings()).toHaveLength(0);
  expect(h.sent).toHaveLength(0);
});

test("a follow-up reads the one complete opening without pretending to have a provider reference", async () => {
  const h = fixture();
  const a = h.open();
  a.channel.startReminders();
  await a.send(request);
  await vi.advanceTimersByTimeAsync(30_000);
  await a.send("Which notes did you mean?");
  const [turn] = h.conversation.mock.calls[0];
  expect(turn.reference).toBeUndefined();
  expect(turn.history.filter((item) => item.kind === "opening")).toMatchObject([{ text: body }]);
  expect(h.interpret.mock.calls.at(-1)?.[0].targets).toEqual([]);
  expect(a.s.timeline.reference(owner, account.generation, "1")).toBeUndefined();
  expect(h.sent).toEqual([body]);
});

test("a held replacement during a no-context wait prevents an ordinary flush from bypassing it", async () => {
  const h = fixture();
  const a = h.open();
  a.channel.startReminders();
  await a.send(request, false);
  await vi.advanceTimersByTimeAsync(30_000);
  const alert = a.openings()[0];
  h.decisions.set("Change something.", { op: "uncertain" });
  await a.send("Change something.");
  await a.channel.flush(() => "send");
  expect(h.sent).not.toContain(body);
  expect(a.s.delivery.parts(owner, alert.id)).toMatchObject([{ state: "ready", attempts: 0 }]);
  await a.send("停止");
  expect(a.s.delivery.parts(owner, alert.id)).toMatchObject([{ state: "cancelled", attempts: 0 }]);
});

test.each(["failed poll", "malformed poll", "malformed direct page", "aborted poll"])(
  "%s suspends deadline and ordinary flush until a complete successful drain",
  async (failure) => {
    const h = fixture();
    const a = h.open();
    a.channel.startReminders();
    await a.send(request);
    const cursor = a.s.inbox.cursor(owner);
    if (failure === "failed poll") {
      const fault = Error("offline");
      h.updates.mockRejectedValueOnce(fault);
      await expect(a.channel.poll()).rejects.toBe(fault);
    } else if (failure === "malformed direct page") {
      expect(() =>
        a.channel.receive({
          previous: cursor ?? "",
          next: "bad",
          continuous: true,
          messages: null as never,
        }),
      ).toThrow("invalid poll");
    } else if (failure === "aborted poll") {
      const controller = new AbortController();
      const reason = Error("poll aborted");
      controller.abort(reason);
      await expect(a.channel.poll(controller.signal)).rejects.toBe(reason);
      expect(h.updates).not.toHaveBeenCalled();
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    } else {
      h.updates.mockResolvedValueOnce({ next: "bad", continuous: true, messages: {} });
      await expect(a.channel.poll()).rejects.toThrow("invalid poll");
    }
    expect(a.s.inbox.binding(owner)).toMatchObject({ cursor, recovering: 1 });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(a.openings()).toHaveLength(0);
    expect(await a.channel.flush(() => "send")).toBe(0);
    expect(h.sent).toEqual([]);
    h.updates.mockResolvedValueOnce({
      next: "partial",
      continuous: true,
      more: true,
      messages: [],
    });
    await a.channel.poll();
    expect(a.s.inbox.binding(owner)).toMatchObject({ cursor: "partial", recovering: 1 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.openings()).toHaveLength(0);
    expect(h.sent).toEqual([]);
    h.updates.mockResolvedValueOnce({ next: "drained", continuous: true, messages: [] });
    await a.channel.poll();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(a.openings()).toHaveLength(1);
    expect(h.sent).toEqual([lateAlert]);
    expect(a.s.delivery.parts(owner, a.openings()[0].id)).toMatchObject([
      { attempts: 1, state: "accepted" },
    ]);
  },
);

test("a cancellation later in the backlog wins across poll loss and restart", async () => {
  const h = fixture();
  const a = h.open();
  a.channel.startReminders();
  await a.send(request);
  h.updates.mockRejectedValueOnce(Error("offline"));
  await expect(a.channel.poll()).rejects.toThrow("offline");
  expect(a.s.inbox.binding(owner)?.recovering).toBe(1);
  a.close();
  const b = h.open();
  expect(b.channel.restore()).toBe(true);
  b.channel.startReminders();
  await vi.advanceTimersByTimeAsync(40_000);
  h.updates.mockResolvedValueOnce({
    next: "first",
    continuous: true,
    messages: [b.raw("What day is it?")],
  });
  await b.channel.poll();
  await b.s.idle(owner);
  expect(b.s.inbox.binding(owner)?.recovering).toBe(1);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(b.openings()).toHaveLength(0);
  expect(await b.channel.flush()).toBe(0);
  h.updates.mockResolvedValueOnce({ next: "stop", continuous: true, messages: [b.raw("先别发")] });
  await b.channel.poll();
  h.updates.mockResolvedValueOnce({ next: "drained", continuous: true, messages: [] });
  await b.channel.poll();
  await b.s.idle(owner);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(b.s.inbox.binding(owner)).toMatchObject({ cursor: "drained", recovering: 0 });
  expect(b.s.reminders?.list()).toMatchObject([{ reason: "stopped" }]);
  expect(b.openings()).toHaveLength(0);
  expect(h.sent).toEqual([]);
});

test("a delayed poll failure cannot suspend a replacement generation", async () => {
  const h = fixture();
  const a = h.open();
  a.channel.startReminders();
  await a.send(request);
  let rejectPoll: (error: Error) => void = () => {
    throw Error("missing poll");
  };
  h.updates.mockReturnValueOnce(
    new Promise((_, reject) => {
      rejectPoll = reject;
    }),
  );
  const failing = a.channel.poll();
  const current = { ...account, generation: 2 };
  a.s.inbox.bind(current);
  const replacement = personalChannel(a.s, current, {});
  channels.push(replacement);
  replacement.startReminders();
  const fault = Error("old listener");
  rejectPoll(fault);
  await expect(failing).rejects.toBe(fault);
  expect(a.s.inbox.binding(owner)).toMatchObject({ generation: 2, recovering: 0 });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(a.openings()).toHaveLength(0);
  expect(h.sent).toEqual([]);
});

test("a silent listener past the continuity limit cannot use a stale context", async () => {
  const h = fixture();
  const a = h.open();
  const decision = schedule();
  if (decision.op !== "schedule") throw Error("unexpected fixture");
  decision.due = start + 660_000;
  h.decisions.set(request, decision);
  a.channel.startReminders();
  await a.send(request);
  await vi.advanceTimersByTimeAsync(700_000);
  expect(a.channel.canSend()).toBe(false);
  expect(await a.channel.flush()).toBe(0);
  expect(a.openings()).toHaveLength(0);
  expect(h.sent).toEqual([]);
  a.page([], true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(a.openings()).toHaveLength(0);
  a.page([]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.sent).toEqual([lateAlert.replace("2026年12月29日 00:00:10", "2026年12月29日 00:10:40")]);
});

test("a previously published but unclaimed reminder stays queued during a failed poll", async () => {
  const h = fixture();
  h.available.mockReturnValue(false);
  const a = h.open();
  a.channel.startReminders();
  await a.send(request);
  await vi.advanceTimersByTimeAsync(30_000);
  const [opening] = a.openings();
  expect(a.s.delivery.parts(owner, opening.id)).toMatchObject([{ state: "ready", attempts: 0 }]);
  h.updates.mockRejectedValueOnce(Error("offline"));
  await expect(a.channel.poll()).rejects.toThrow("offline");
  h.available.mockReturnValue(true);
  expect(await a.channel.flush(() => "send")).toBe(0);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(a.s.delivery.parts(owner, opening.id)).toMatchObject([{ state: "ready", attempts: 0 }]);
  expect(h.sent).toEqual([]);
  a.page([]);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(a.openings()).toHaveLength(1);
  expect(h.sent).toEqual([lateAlert]);
  expect(a.s.delivery.parts(owner, opening.id)).toMatchObject([{ state: "accepted", attempts: 1 }]);
});

test("a failed barrier write retires the listener without replacing the original poll error", async () => {
  const h = fixture();
  const a = h.open();
  a.channel.startReminders();
  await a.send(request);
  const failure = Error("incoming fault");
  h.updates.mockRejectedValueOnce(failure);
  vi.spyOn(a.s.inbox, "suspend").mockImplementationOnce(() => {
    throw Error("writer failed");
  });
  await expect(a.channel.poll()).rejects.toBe(failure);
  expect(a.channel.canSend()).toBe(false);
  await expect(a.channel.flush()).rejects.toThrow("inactive binding");
  const sameWriter = personalChannel(a.s, account, {});
  channels.push(sameWriter);
  expect(() => sameWriter.startReminders()).toThrow(/schedule/);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(a.openings()).toHaveLength(0);
  expect(h.sent).toEqual([]);
});

test("abort suspends immediately while a transport ignores its signal past the deadline", async () => {
  const h = fixture();
  const a = h.open();
  a.channel.startReminders();
  await a.send(request);
  const cursor = a.s.inbox.cursor(owner);
  let finish: (page: unknown) => void = () => {
    throw Error("missing transport");
  };
  h.updates.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const controller = new AbortController();
  const reason = Error("cancel in flight");
  const rejected = vi.fn();
  const pending = a.channel.poll(controller.signal).catch(rejected);
  expect(h.updates).toHaveBeenCalledTimes(1);
  controller.abort(reason);
  expect(a.s.inbox.binding(owner)).toMatchObject({ cursor, recovering: 1 });
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(45_000);
  expect(rejected).toHaveBeenCalledWith(reason);
  expect(a.openings()).toHaveLength(0);
  expect(await a.channel.flush(() => "send")).toBe(0);
  expect(h.sent).toEqual([]);
  // An outstanding provider request must not be replaced by a concurrent read.
  await expect(a.channel.poll()).rejects.toThrow("poll already in progress");
  finish({ next: "late", continuous: true, messages: [a.raw("停止")] });
  await pending;
  await vi.advanceTimersByTimeAsync(1);
  expect(a.s.inbox.binding(owner)).toMatchObject({ cursor, recovering: 1 });
  expect(a.s.reminders?.list()[0].reason).toBeNull();
  h.updates.mockResolvedValueOnce({ next: "partial", continuous: true, messages: [], more: true });
  await a.channel.poll();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(a.openings()).toHaveLength(0);
  const good = new AbortController();
  h.updates.mockResolvedValueOnce({ next: "drained", continuous: true, messages: [] });
  await a.channel.poll(good.signal);
  expect(getEventListeners(good.signal, "abort")).toHaveLength(0);
  good.abort();
  expect(a.s.inbox.binding(owner)).toMatchObject({ cursor: "drained", recovering: 0 });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(a.openings()).toHaveLength(1);
  expect(h.sent).toEqual([lateAlert]);
});

test("an in-flight abort and late response leave a replacement binding alone", async () => {
  const h = fixture();
  const a = h.open();
  a.channel.startReminders();
  await a.send(request);
  let finish: (page: unknown) => void = () => {
    throw Error("missing transport");
  };
  h.updates.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const controller = new AbortController();
  const reason = Error("retired intake");
  const pending = a.channel.poll(controller.signal).catch((error: unknown) => error);
  const current = { ...account, generation: 2 };
  a.s.inbox.bind(current);
  const replacement = personalChannel(a.s, current, {});
  channels.push(replacement);
  replacement.startReminders();
  controller.abort(reason);
  expect(a.s.inbox.binding(owner)).toMatchObject({ generation: 2, recovering: 0 });
  finish({ next: "retired", continuous: true, messages: [a.raw("停止")] });
  expect(await pending).toBe(reason);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(a.s.inbox.binding(owner)).toMatchObject({ generation: 2, cursor: "", recovering: 0 });
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  expect(a.openings()).toHaveLength(0);
  expect(h.sent).toEqual([]);
});

test.each(["absent", "rejected", "timeout", "empty"])(
  "a completed unrelated judgment survives an %s chat answer independently of two alerts",
  async (mode) => {
    const h = fixture();
    if (mode === "rejected") h.conversation.mockRejectedValue(Error("offline"));
    if (mode === "timeout") h.conversation.mockImplementation(() => new Promise(() => {}));
    if (mode === "empty") h.conversation.mockResolvedValue("");
    const a = h.open(true, mode === "absent" ? null : h.conversation);
    a.channel.startReminders();
    await a.send(request);
    const other = "Bring water.";
    const second = `Remind me at midnight. ${other}`;
    h.decisions.set(second, schedule(second, other));
    await a.send(second);
    const [chat] = a.page([a.raw("How is the weather?")]);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(a.s.inbox.pending(owner)).toEqual([]);
    expect(h.sent.sort()).toEqual([body, other].sort());
    await vi.advanceTimersByTimeAsync(20_000);
    await a.s.idle(owner);
    const outcomes = a.history().filter((item) => item.replyTo === chat.id);
    expect(outcomes).toMatchObject([{ kind: "status", text: expect.stringContaining("聊天回复") }]);
    expect(outcomes[0].text).not.toContain("暂停");
    expect(a.s.delivery.parts(owner, outcomes[0].id)[0].state).toBe("ready");
    expect(a.openings()).toHaveLength(2);
    for (const message of a.openings())
      expect(a.s.delivery.parts(owner, message.id)).toMatchObject([
        { attempts: 1, state: "accepted" },
      ]);
    a.close();
    const b = h.open();
    expect(b.channel.restore()).toBe(true);
    b.channel.startReminders();
    b.page([]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.sent).toHaveLength(2);
    expect(b.openings()).toHaveLength(2);
    expect(b.history().filter((item) => item.replyTo === chat.id)).toHaveLength(1);
  },
);

test("an ambiguous earlier change records a single linked hold without hiding the later answer", async () => {
  const h = fixture();
  h.decisions.set("Change something.", { op: "uncertain" });
  const a = h.open();
  a.channel.startReminders();
  await a.send(request);
  const page = [a.raw("Change something."), a.raw("How are you?")];
  const [change, chat] = a.page(page);
  await a.s.idle(owner);
  expect(a.history().filter((item) => item.replyTo === change.id)).toMatchObject([
    { kind: "status", text: expect.stringContaining("暂停") },
  ]);
  expect(a.history().filter((item) => item.replyTo === chat.id)).toMatchObject([{ kind: "chat" }]);
  expect(a.s.inbox.pending(owner)).toMatchObject([{ seq: change.seq, status: "held" }]);
  expect(a.page(page)).toHaveLength(0);
  a.close();
  const b = h.open();
  b.channel.startReminders();
  b.channel.restore();
  b.page([]);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(b.history().filter((item) => item.replyTo === change.id)).toHaveLength(1);
  expect(b.openings()).toHaveLength(0);
  expect(h.sent).toEqual([]);
});

test("an unrelated reminder judgment cannot authorize a legacy pending step", async () => {
  const h = fixture();
  const a = h.open();
  a.channel.startReminders();
  const input = await a.send(request);
  const id = a.s.actions.prepare(owner, {
    source: input.id,
    step: "legacy",
    target: "fixture",
    object: "draft",
    version: 1,
    mandate: "old-request",
    revision: 1,
  });
  await a.send("How are you?");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(a.s.inbox.pending(owner)).toMatchObject([{ status: "held" }]);
  expect(a.s.actions.pauseReason(owner, id)).toBeTruthy();
  expect(a.openings()).toHaveLength(0);
  expect(h.sent).toEqual([]);
});

test("a stop while unrelated chat stalls still cancels an agreed deadline", async () => {
  const h = fixture();
  h.conversation.mockImplementation(() => new Promise(() => {}));
  const a = h.open();
  a.channel.startReminders();
  await a.send(request);
  a.page([a.raw("How are you?")]);
  await vi.advanceTimersByTimeAsync(1);
  expect(h.conversation).toHaveBeenCalledTimes(1);
  await a.send("停止");
  await vi.advanceTimersByTimeAsync(90_000);
  expect(a.s.reminders?.list()[0].reason).toBe("stopped");
  expect(a.openings()).toHaveLength(0);
  expect(h.sent).toEqual([]);
});

test("a failed reminder interpretation is not a completed unrelated judgment", async () => {
  const h = fixture();
  const a = h.open();
  a.channel.startReminders();
  await a.send(request);
  h.interpret.mockRejectedValueOnce(Error("cannot interpret"));
  const change = await a.send("Could we move that?");
  await vi.advanceTimersByTimeAsync(90_000);
  expect(a.s.inbox.pending(owner)).toMatchObject([{ seq: change.seq, status: "held" }]);
  expect(a.history().at(-1)).toMatchObject({
    replyTo: change.id,
    kind: "status",
    text: expect.stringContaining("暂停"),
  });
  expect(h.conversation).not.toHaveBeenCalled();
  expect(a.openings()).toHaveLength(0);
  expect(h.sent).toEqual([]);
});

test("the appointment receipt explains a deadline beyond the current Weixin window", async () => {
  const h = fixture();
  const a = h.open();
  const input = await a.send(request);
  expect(a.history().at(-1)?.text).not.toContain("微信");
  const change = "Move it to tomorrow.";
  h.decisions.set(change, {
    op: "reschedule",
    target: { id: input.id, revision: 1 },
    span: [0, change.length],
    due: start + 24 * 60 * 60_000,
  });
  const token = a.s.devices.pair(a.s.devices.invite(owner)).token;
  a.s.devices.send(token, { text: change, requestId: "move-next-day" });
  await a.s.idle(owner);
  expect(a.history().at(-1)?.text).toContain("微信");
  expect(a.history().filter((m) => m.kind === "status")).toHaveLength(2);
  expect(a.s.reminders?.list().at(-1)?.reason).toBeNull();
});

test.each([3, 30])(
  "a first submission %i min late gives the original time and retires the old confirmation",
  async (lag) => {
    const h = fixture();
    const a = h.open();
    a.channel.startReminders();
    await a.send(request, false);
    const confirmation = a.history()[1];
    await vi.advanceTimersByTimeAsync(30_000);
    const [opening] = a.openings();
    vi.setSystemTime(due + lag * 60_000);
    a.page([]);
    await a.send("Can you hear me?");
    await a.channel.flush();
    expect(a.s.delivery.parts(owner, confirmation.id)).toMatchObject([
      { state: "cancelled", attempts: 0 },
    ]);
    const alerts = h.sent.filter((text) => text.includes(body));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("00:00:10");
    expect(a.openings()).toMatchObject([{ id: opening.id, text: body }]);
    expect(a.s.delivery.parts(owner, opening.id)).toMatchObject([
      { state: "accepted", attempts: 1 },
    ]);
  },
);

test("a general flush after a long outage summarizes overdue reminders once across restart", async () => {
  const h = fixture();
  const other = "Return the library book.";
  const second = `At midnight. ${other}`;
  h.decisions.set(second, schedule(second, other));
  const a = h.open();
  a.channel.startReminders();
  await a.send(request, false);
  await a.send(second, false);
  await vi.advanceTimersByTimeAsync(30_001);
  expect(a.openings()).toHaveLength(2);
  expect(h.sent).toEqual([]);
  vi.setSystemTime(due + 30 * 60_000 + 1);
  a.page([]);
  await a.send("Good morning");
  await a.channel.flush(() => "send");
  expect(h.sent).not.toContain(body);
  expect(h.sent).not.toContain(other);
  expect(h.sent.filter((text) => text.includes("错过"))).toHaveLength(1);
  expect(h.sent.some((text) => text.includes("已安排"))).toBe(false);
  expect(a.s.reminders?.list().map((r) => r.reason)).toEqual(["missed", "missed"]);
  for (const message of a.openings().slice(0, 2))
    expect(a.s.delivery.parts(owner, message.id)).toMatchObject([
      { state: "cancelled", attempts: 0 },
    ]);
  a.close();
  const b = h.open();
  b.channel.restore();
  b.channel.startReminders();
  b.page([]);
  await b.channel.flush();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.sent.filter((text) => text.includes("错过"))).toHaveLength(1);
});

test("a rejected reminder is reported once on the next Weixin turn, without replaying even a rejected report", async () => {
  const h = fixture();
  const a = h.open();
  a.channel.startReminders();
  h.submit.mockResolvedValueOnce({ ret: -2 });
  await a.send(request);
  await vi.advanceTimersByTimeAsync(30_000);
  const [opening] = a.openings();
  expect(a.channel.canSend()).toBe(false);
  expect(a.s.inbox.binding(owner)?.blocked).toBe(0);
  expect(a.s.delivery.parts(owner, opening.id)).toMatchObject([{ state: "rejected", attempts: 1 }]);
  expect(await a.channel.flush()).toBe(0);
  h.submit.mockImplementation(async () =>
    h.sent.at(-1)?.includes("未完整受理") ? { ret: -2 } : { ret: 0 },
  );
  await a.send("Hi");
  await a.channel.flush();
  await a.send("Are you still there?");
  await a.channel.flush();
  expect(h.sent.filter((item) => item.includes("未完整受理"))).toHaveLength(1);
  expect(h.sent.filter((item) => item.includes(body))).toHaveLength(1);
  expect(a.s.delivery.parts(owner, opening.id)).toMatchObject([{ state: "rejected", attempts: 1 }]);
});

test("a cancellation in the recovery backlog prevents an overdue report and its original alert", async () => {
  const h = fixture();
  const a = h.open();
  a.channel.startReminders();
  const input = await a.send(request, false);
  await vi.advanceTimersByTimeAsync(30_000);
  a.close();
  vi.setSystemTime(due + 31 * 60_000);
  const b = h.open();
  b.channel.startReminders();
  const cancel = "Cancel this one.";
  h.decisions.set(cancel, {
    op: "cancel",
    target: { id: input.id, revision: 1 },
    span: [0, cancel.length],
  });
  b.page([b.raw(cancel)], true);
  expect(await b.channel.flush()).toBe(0);
  b.page([]);
  await b.s.idle(owner);
  await b.channel.flush();
  expect(b.s.reminders?.list()[0].reason).toBe("cancelled");
  expect(h.sent.every((text) => !text.includes(body) && !text.includes("错过"))).toBe(true);
});

test.each(["live", "retired", "backlog"])(
  "a %s revision cannot replay the overdue reminder",
  async (mode) => {
    const h = fixture();
    const a = h.open();
    a.channel.startReminders();
    const input = await a.send(request, false);
    await vi.advanceTimersByTimeAsync(30_000);
    const [old] = a.openings();
    a.close();
    vi.setSystemTime(due + 31 * 60_000);
    const b = h.open();
    b.channel.startReminders();
    const change = "Move this unsent reminder to one minute from now.";
    const revised = Date.now() + 60_000;
    h.decisions.set(change, {
      op: "reschedule",
      target: { id: input.id, revision: 1 },
      span: [0, change.length],
      due: revised,
    });
    if (mode === "backlog") {
      b.page([b.raw(change)], true);
      expect(await b.channel.flush()).toBe(0);
      b.page([]);
      await b.s.idle(owner);
      await b.channel.flush();
      expect(b.s.reminders?.list()).toHaveLength(1);
      expect(h.sent.every((text) => !text.includes(body) && !text.includes("错过"))).toBe(true);
      expect(b.s.reminders?.list()[0].reason).toBe("move-pending");
      expect(h.sent.filter((text) => text.includes("改期没有自动生效"))).toHaveLength(1);
    } else b.page([]);
    if (mode === "retired") {
      await vi.advanceTimersByTimeAsync(1);
      expect(b.s.reminders?.list()[0].reason).toBe("missed-pending");
    }
    await b.send(change);
    await b.channel.flush();
    expect(b.s.reminders?.list()).toMatchObject([
      { reason: "rescheduled", revision: 1 },
      { reason: null, revision: 2, due: revised },
    ]);
    expect(b.s.delivery.parts(owner, old.id)).toMatchObject([{ state: "cancelled", attempts: 0 }]);
    expect(h.sent.every((text) => !text.includes(body) && !text.includes("错过"))).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sent.filter((text) => text.includes(body))).toEqual([body]);
  },
);

test.each(["accepted", "unknown", "rejected", "seen"])(
  "a new revision cannot rearm an %s occurrence",
  async (outcome) => {
    const h = fixture();
    const a = h.open();
    a.channel.startReminders();
    const input = await a.send(request, outcome !== "seen");
    if (outcome === "unknown") h.submit.mockResolvedValueOnce({});
    if (outcome === "rejected") h.submit.mockResolvedValueOnce({ ret: -2 });
    await vi.advanceTimersByTimeAsync(30_000);
    const [old] = a.openings();
    if (outcome === "seen") a.s.delivery.seen(owner, old.id);
    else expect(a.s.delivery.parts(owner, old.id)[0].state).toBe(outcome);
    const change = "Move the old occurrence to the next minute.";
    h.decisions.set(change, {
      op: "reschedule",
      target: { id: input.id, revision: 1 },
      span: [0, change.length],
      due: Date.now() + 60_000,
    });
    await a.send(change);
    await a.channel.flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.s.reminders?.list()).toHaveLength(1);
    expect(h.sent.filter((text) => text.includes(body))).toHaveLength(outcome === "seen" ? 0 : 1);
  },
);

test("a recovered move pauses only its target across restart and a fresh cancellation retires its prompt", async () => {
  const h = fixture();
  const first = h.open();
  const input = await first.send(request);
  const otherBody = "Check the oven.";
  const other = `At midnight. ${otherBody}`;
  h.decisions.set(other, schedule(other, otherBody));
  await first.send(other);
  first.close();

  const recovered = h.open();
  recovered.channel.startReminders();
  const target = { id: input.id, revision: 1 };
  const change = "Move the meeting alert one hour later.";
  h.decisions.set(change, {
    op: "reschedule",
    target,
    span: [0, change.length],
    due: due + 3_600_000,
  });
  recovered.page([recovered.raw(change)], true);
  recovered.page([]);
  await recovered.s.idle(owner);
  expect(recovered.s.reminders?.list()).toMatchObject([
    { reason: "move-pending", revision: 1 },
    { reason: null, revision: 1 },
  ]);
  const prompt = recovered.history().at(-1);
  expect(prompt?.text).toContain("改期没有自动生效");
  recovered.close();

  const current = h.open();
  expect(current.channel.restore()).toBe(true);
  current.channel.startReminders();
  current.page([]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(h.sent).toEqual([otherBody]);
  const cancel = "Cancel the meeting reminder.";
  h.decisions.set(cancel, { op: "cancel", target, span: [0, cancel.length] });
  await current.send(cancel);
  await current.channel.flush();
  expect(current.s.reminders?.list()[0].reason).toBe("cancelled");
  expect(current.s.delivery.parts(owner, prompt?.id ?? "")[0].state).toBe("cancelled");
  expect(h.sent.some((text) => text.includes("已取消"))).toBe(true);
  expect(h.sent.every((text) => !text.includes(body) && !text.includes("改期没有自动生效"))).toBe(
    true,
  );
});

test.each(["queued", "accepted", "unknown", "seen"])(
  "volume estimates include desktop copies, confirmation and reminder parts with a prior reply (%s)",
  async (prior) => {
    const h = fixture();
    const a = h.open();
    a.channel.startReminders();
    await a.send("Hello");
    const reply = a.history()[1];
    if (prior === "seen") a.s.delivery.seen(owner, reply.id);
    if (prior === "unknown") h.submit.mockResolvedValueOnce({});
    if (prior === "accepted" || prior === "unknown") expect(await a.channel.flush()).toBe(1);
    const view = a.s.store.replyWindow.snapshot(owner);
    const content = "x".repeat(3601);
    const text = `At midnight. ${content}`;
    h.decisions.set(text, schedule(text, content));
    const token = a.s.devices.pair(a.s.devices.invite(owner)).token;
    a.s.devices.send(token, { requestId: "long-appointment", text });
    await a.s.idle(owner);
    const statuses = a.history().filter((m) => m.kind === "status");
    expect(statuses).toHaveLength(1);
    expect(statuses[0].text.includes("可能受限")).toBe(prior !== "seen");
    expect(a.s.store.replyWindow.snapshot(owner)).toEqual(view);
    expect(a.channel.canSend()).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.sent.slice(-3).join("")).toBe(content);
  },
);

test.each([-1, 0, 1])(
  "only other reminders due by the selected time count toward projected volume (offset %i)",
  async (offset) => {
    const h = fixture();
    const a = h.open();
    const earlier = "a".repeat(1801);
    const first = `First. ${earlier}`;
    h.decisions.set(first, schedule(first, earlier, due + offset));
    await a.send(first);
    const content = "b".repeat(1801);
    const text = `Second. ${content}`;
    h.decisions.set(text, schedule(text, content));
    const token = a.s.devices.pair(a.s.devices.invite(owner)).token;
    a.s.devices.send(token, { requestId: "second", text });
    await a.s.idle(owner);
    expect(a.history().at(-1)?.text.includes("可能受限")).toBe(offset <= 0);
    expect(h.sent).toEqual([]);
  },
);

test.each(["desktop", "phone", "conflict"])(
  "a paused move can be withdrawn only with a matching confirmation (%s)",
  async (which) => {
    const h = fixture();
    const a = h.open();
    const input = await a.send(request);
    const other = "At midnight. Check the oven.";
    h.decisions.set(other, schedule(other, "Check the oven."));
    await a.send(other);
    const confirmations = a.history().filter((m) => m.kind === "status");
    if (which === "phone") {
      h.submit.mockResolvedValueOnce({ ret: 0, message_id: "902" });
      expect(await a.channel.flush()).toBe(2);
    }
    a.close();

    const b = h.open();
    b.channel.startReminders();
    const target = { id: input.id, revision: 1 };
    const change = "Move the meeting alert one hour later.";
    h.decisions.set(change, {
      op: "reschedule",
      target,
      span: [0, change.length],
      due: due + 3_600_000,
    });
    b.page([b.raw(change)], true);
    b.page([]);
    await b.s.idle(owner);
    const prompt = b.history().at(-1);
    expect(prompt?.text).toContain("改期没有自动生效");
    const cancel = "Cancel the meeting reminder.";
    h.decisions.set(cancel, { op: "cancel", target, span: [0, cancel.length] });
    if (which === "phone") {
      const raw = b.raw(cancel);
      b.page([{ ...raw, item_list: [{ ...raw.item_list[0], ref_msg: { svr_id: "902" } }] }]);
    } else {
      const token = b.s.devices.pair(b.s.devices.invite(owner)).token;
      b.s.devices.send(token, {
        requestId: "cancel-paused",
        text: cancel,
        replyTo: confirmations[which === "desktop" ? 0 : 1].id,
      });
    }
    await b.s.idle(owner);
    await b.channel.flush();
    expect(b.s.reminders?.list()[0].reason).toBe(
      which !== "conflict" ? "cancelled" : "move-pending",
    );
    expect(b.s.reminders?.list()[1].reason).toBeNull();
    expect(h.sent.some((text) => text.includes("改期没有自动生效"))).toBe(false);
    if (which !== "conflict")
      expect(b.s.delivery.parts(owner, prompt?.id ?? "")[0].state).toBe("cancelled");
  },
);

test.each([59_999, 60_000])(
  "a queued reminder counts once and includes any extra part for the late label at %i ms",
  async (delay) => {
    const h = fixture();
    const a = h.open();
    a.channel.startReminders();
    const earlier = "a".repeat(1790);
    const first = `First. ${earlier}`;
    h.decisions.set(first, schedule(first, earlier));
    await a.send(first);
    h.available.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(30_000);
    const [opening] = a.openings();
    expect(a.s.delivery.parts(owner, opening.id)).toHaveLength(1);
    vi.setSystemTime(due + delay);
    h.available.mockReturnValue(true);
    a.s.timeline.publish(owner, "another-reply", "Pending reply.");
    const content = "b".repeat(1801);
    const text = `Second. ${content}`;
    h.decisions.set(text, schedule(text, content, Date.now() + 60_000));
    const token = a.s.devices.pair(a.s.devices.invite(owner)).token;
    a.s.devices.send(token, { requestId: "second", text });
    await a.s.idle(owner);
    expect(a.history().at(-1)?.text.includes("可能受限")).toBe(delay >= 60_000);
    expect(a.s.delivery.parts(owner, opening.id)).toHaveLength(1);
    await a.channel.flush();
    expect(a.s.delivery.parts(owner, opening.id)).toHaveLength(delay >= 60_000 ? 2 : 1);
  },
);

test.each([4, 5])(
  "a revision counts only its replacement and the remaining %i queued parts",
  async (queued) => {
    const h = fixture();
    const a = h.open();
    const input = await a.send(request);
    const old = a.history()[1];
    a.s.timeline.publish(owner, "prior-reply", "x".repeat((queued - 1) * 1800 + 1));
    const change = "Move the meeting reminder one minute later.";
    h.decisions.set(change, {
      op: "reschedule",
      target: { id: input.id, revision: 1 },
      span: [0, change.length],
      due: due + 60_000,
    });
    const token = a.s.devices.pair(a.s.devices.invite(owner)).token;
    a.s.devices.send(token, { requestId: "move", text: change });
    await a.s.idle(owner);
    expect(a.s.delivery.parts(owner, old.id)[0].state).toBe("cancelled");
    // The desktop echo, revision confirmation and new reminder add three parts.
    expect(a.history().at(-1)?.text.includes("可能受限")).toBe(queued === 5);
    expect(a.s.store.replyWindow.snapshot(owner)).toMatchObject({ accepted: 0, uncertain: 0 });
  },
);
