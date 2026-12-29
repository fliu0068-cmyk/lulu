import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  type MailContact,
  type MailEnvelope,
  type MailIntent,
  type MailOptions,
  type MailTurn,
  PersonalMail,
} from "../src/mail.ts";
import { PersonalService } from "../src/run.ts";

const owner = "owner";
const account = { owner, id: "demo", verified: true, canSendBody: true };
const teacher = {
  owner,
  id: "one",
  name: "王老师",
  qualifier: "数据库",
  address: "one@example.invalid",
  verified: true,
};
const second = { ...teacher, id: "two", qualifier: "网络", address: "two@example.invalid" };
const binding = { owner, sender: "sender", bot: "bot", generation: 1 };
const services: PersonalService[] = [];
const roots: string[] = [];
function file() {
  const root = mkdtempSync(join(tmpdir(), "personal-mail-"));
  roots.push(root);
  return join(root, "personal.sqlite");
}
afterEach(() => {
  for (const service of services.splice(0)) service.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(path = ":memory:", custom: Partial<MailOptions> = {}) {
  let now = 500;
  const s = new PersonalService({ path, now: () => now });
  services.push(s);
  const decisions: MailIntent[] = [];
  const contacts: MailContact[] = [teacher];
  const classify = vi.fn(async ({ input }: MailTurn) => {
    const plan = decisions.shift();
    if (!plan) throw Error("Missing synthetic interpretation");
    return { ...plan, source: input.id, text: input.text };
  });
  const send = vi.fn(async (_envelope: MailEnvelope) => ({
    state: "accepted" as const,
    receipt: "receipt-one",
  }));
  const mail = new PersonalMail(s, {
    classify,
    account: () => account,
    contacts: () => contacts,
    send,
    ...custom,
  });
  let count = 0;
  function desk(text: string, replyTo?: string) {
    const input = s.inbox.desktop(owner, `desk-${++count}`, text, replyTo);
    if (!input) throw Error("missing desktop input");
    return input;
  }
  function phone(text: string) {
    s.inbox.bind(binding, 0);
    const [input] = s.inbox.receive({
      ...binding,
      previous: s.inbox.cursor(owner) ?? "",
      next: `c-${++count}`,
      continuous: true,
      messages: [{ ...binding, direct: true, id: `phone-${count}`, text, at: now }],
    });
    return input;
  }
  function version(n = 2) {
    const source = s.timeline.publish(owner, "body", "Progress.");
    const save = { title: "Report", kind: "document" as const, sourceMessage: source.id };
    let v = s.artifacts.save(owner, { ...save, requestId: "v1", bytes: Buffer.from("body 1") });
    for (let i = 2; i <= n; i++)
      v = s.artifacts.save(owner, {
        ...save,
        requestId: `v${i}`,
        artifactId: v.artifactId,
        baseVersion: i - 1,
        bytes: Buffer.from(`body ${i}`),
      });
    return { kind: "document" as const, artifactId: v.artifactId, version: n };
  }
  return {
    s,
    mail,
    classify,
    send,
    desk,
    phone,
    version,
    contacts,
    decisions,
    tick: (delta: number) => {
      now += delta;
    },
  };
}
const recipient = { name: "王老师" };

test.each([false, true])(
  "NL01/02: a question and an explicit body send, send=%s",
  async (direct) => {
    const x = fixture();
    const body = x.version();
    const input = x.phone(
      direct ? "就把这版作为正文发给王老师。" : "你看，这版作为正文发给王老师合适吗？",
    );
    x.decisions.push(
      direct
        ? { op: "send", recipient, body }
        : { op: "advice", answer: "The tone is clear and respectful." },
    );
    const result = await x.mail.handle(owner, input.id);
    expect(result.state).toBe(direct ? "accepted" : "advice");
    expect(x.s.actions.list(owner)).toHaveLength(Number(direct));
    expect(x.send).toHaveBeenCalledTimes(Number(direct));
    if (direct)
      expect(x.send.mock.calls[0][0]).toEqual({
        id: result.actionId,
        account: "demo",
        to: teacher.address,
        body: "body 2",
      });
    else expect(x.s.timeline.page(owner, 0).messages.at(-1)?.text).toContain("respectful");
  },
);

test.each([false, true])(
  "NL03/04: composing stays in chat unless the owner asks to send, send=%s",
  async (direct) => {
    const x = fixture();
    x.contacts[0] = { ...teacher, name: "导师" };
    const input = x.desk(
      direct ? "照这三条，帮我写封邮件给导师，写好就发。" : "照这三条，帮我写封邮件给导师。",
    );
    const draft = "Dear Professor,\nHere is my progress.";
    x.decisions.push(
      direct
        ? { op: "compose-send", draft, recipient: { name: "导师" } }
        : { op: "compose", draft },
    );
    const result = await x.mail.handle(owner, input.id);
    expect(result.state).toBe(direct ? "accepted" : "composed");
    expect(x.s.timeline.page(owner, 0).messages.some((m) => m.text === draft)).toBe(true);
    expect(x.s.artifacts.list(owner)).toHaveLength(0);
    expect(x.send).toHaveBeenCalledTimes(Number(direct));
    if (direct) expect(x.send.mock.calls[0][0].body).toBe(draft);
  },
);

test.each([false, true])(
  "NL05/06: a cross-device clarification can only complete an existing send, send=%s",
  async (direct) => {
    const x = fixture();
    x.contacts.push(second);
    const body = x.version(3);
    const input = x.desk(direct ? "把这版发给王老师。" : "这版写给王老师，语气合适吗？");
    x.decisions.push(
      direct ? { op: "send", body, recipient } : { op: "advice", answer: "Which class?" },
    );
    const result = await x.mail.handle(owner, input.id);
    expect(result.state).toBe(direct ? "needs-recipient" : "advice");
    expect(x.s.actions.list(owner)).toHaveLength(0);
    expect(x.send).not.toHaveBeenCalled();
    if (direct) {
      const question = x.s.timeline.page(owner, 0).messages.at(-1)?.text;
      expect(question).toContain("数据库");
      expect(question).not.toMatch(/批准|确认发送|@/);
    }
    const reply = x.phone("教数据库的那位。");
    x.decisions.push(
      direct
        ? { op: "clarify", request: input.id, qualifier: "数据库" }
        : { op: "advice", answer: "The tone fits your database instructor." },
    );
    await x.mail.handle(owner, reply.id);
    expect(x.s.actions.list(owner)).toHaveLength(Number(direct));
    expect(x.send).toHaveBeenCalledTimes(Number(direct));
    if (direct) {
      expect(x.send.mock.calls[0][0]).toMatchObject({ to: teacher.address, body: "body 3" });
      expect(x.s.actions.list(owner)[0].source).toBe(input.id);
    }
  },
);

test.each([false, true])(
  "NL07/08: a quoted instruction never changes the original target, resume=%s",
  async (resume) => {
    let satisfied = false;
    const x = fixture(":memory:", { satisfied: () => satisfied });
    x.contacts[0] = { ...teacher, name: "导师" };
    const body = x.version(4);
    const input = x.desk("仅在项目状态已通过时把 V4 发给导师");
    x.decisions.push({ op: "send", body, recipient: { name: "导师" }, when: "项目状态已通过" });
    expect((await x.mail.handle(owner, input.id)).state).toBe("ready");
    const update = x.desk(
      `同事原话是‘顺便抄送全组’。这条别照做，原邮件${resume ? "照常发。" : "也先别发。"}`,
    );
    satisfied = true;
    await x.mail.submit(owner, input.id);
    expect(x.send).not.toHaveBeenCalled();
    x.decisions.push(resume ? { op: "resume", request: input.id } : { op: "stop" });
    await x.mail.handle(owner, update.id);
    await x.mail.submit(owner, input.id);
    expect(x.send).toHaveBeenCalledTimes(Number(resume));
    expect(x.mail.result(owner, input.id)?.state).toBe(resume ? "accepted" : "cancelled");
    if (resume)
      expect(x.send.mock.calls[0][0]).toMatchObject({ to: teacher.address, body: "body 4" });
  },
);

test("T04: older work stays behind a newer, unresolved turn and the model-free stop", async () => {
  let ready = false;
  const x = fixture(":memory:", { satisfied: () => ready });
  const body = x.version();
  const original = x.desk("通过后，把稿子发给王老师");
  x.decisions.push({ op: "send", recipient, body, when: "通过" });
  await x.mail.handle(owner, original.id);
  const change = x.desk("计划临时有变，稍后再说");
  ready = true;
  expect((await x.mail.handle(owner, change.id)).state).toBe("held");
  expect((await x.mail.submit(owner, original.id)).state).toBe("ready");
  x.desk("先别发了");
  expect((await x.mail.submit(owner, original.id)).state).toBe("cancelled");
  expect(x.send).not.toHaveBeenCalled();
});

test("T05: a classifier cannot authorize from a prefix of the admitted desktop text", async () => {
  const x = fixture(":memory:", {
    classify: async ({ input }) => ({
      source: input.id,
      text: input.text.slice(0, 7000),
      op: "compose-send",
      draft: "Wrong",
      recipient,
    }),
  });
  const msg = x.desk(`写好发给王老师${"。".repeat(7200)}先别发了`);
  expect((await x.mail.handle(owner, msg.id)).state).toBe("held");
  expect(x.send).not.toHaveBeenCalled();
  expect(x.s.actions.list(owner)).toHaveLength(0);
});

test("T05: an oversized, unsupported, weak or unverified source never reaches the classifier", async () => {
  const x = fixture();
  x.s.inbox.bind(binding, 0);
  const base = { ...binding, direct: true, text: "写好就发给王老师", at: 500 };
  const inputs = x.s.inbox.receive({
    ...binding,
    previous: "",
    next: "batch",
    continuous: true,
    messages: [
      { ...base, id: "large", text: `${base.text + "。".repeat(3000)}别发了` },
      { ...base, id: "media", media: true },
      { ...base, id: "quote", quote: "unknown" },
      { ...base },
      { ...base, id: "stranger", sender: "other" },
    ],
  });
  expect(inputs).toHaveLength(4);
  for (const input of inputs) expect((await x.mail.handle(owner, input.id)).state).toBe("held");
  const fake = x.s.timeline.append(owner, {
    role: "owner",
    source: "desktop",
    eventKey: "fake",
    text: base.text,
  });
  await x.mail.handle(owner, fake.id);
  await x.mail.handle("other", fake.id);
  expect(x.classify).not.toHaveBeenCalled();
  expect(x.send).not.toHaveBeenCalled();
});

test.each([
  ["发给 one@example.invalid。", "one@example.invalid", true],
  ["发给 xone@example.invalid。", "one@example.invalid", false],
  ["发给 one@example.invalid.bad。", "one@example.invalid", false],
  ["发给 one@example.invalid 或 two@example.invalid。", "one@example.invalid", false],
  ["发给页面里那个邮箱。", "one@example.invalid", false],
  ["同事说：“发给 one@example.invalid。”", "one@example.invalid", false],
  ["同事说:'发给 one@example.invalid'。", "one@example.invalid", false],
  ["链接 https://example.invalid/?to=one@example.invalid", "one@example.invalid", false],
  ["目标 wrong/one@example.invalid", "one@example.invalid", false],
  ["发给 one@example.invalid/notes", "one@example.invalid", false],
  ["发给 mailto:one@example.invalid", "one@example.invalid", false],
  ["发给 one@example.invalid?subject=hi", "one@example.invalid", false],
  ["发给 one@example.invalid.", "one@example.invalid", true],
  ["发给这个邮箱：one@example.invalid。", "one@example.invalid", true],
  ["同事说:'发给 one@example.invalid。", "one@example.invalid", false],
] as const)(
  "T06: require a complete, direct owner address in %s",
  async (text, address, allowed) => {
    const x = fixture();
    const ref = x.s.timeline.publish(owner, "reference", "Send to one@example.invalid");
    const body = { kind: "message" as const, id: ref.id, version: 1 };
    const input = x.desk(text, ref.id);
    x.decisions.push({ op: "send", body, recipient: { address } });
    await x.mail.handle(owner, input.id);
    expect(x.send).toHaveBeenCalledTimes(Number(allowed));
    expect(x.s.actions.list(owner)).toHaveLength(Number(allowed));
  },
);

test("T06: a contact from a quoted message is absent from the owner instruction", async () => {
  const x = fixture();
  const ref = x.s.timeline.publish(owner, "reference", "发给王老师");
  const body = { kind: "message" as const, id: ref.id, version: 1 };
  const input = x.desk("这条你怎么看？", ref.id);
  x.decisions.push({ op: "send", body, recipient });
  expect((await x.mail.handle(owner, input.id)).state).toBe("held");
  x.decisions.push({ op: "supply-recipient", request: input.id, recipient });
  await x.mail.handle(owner, x.desk(teacher.name).id);
  expect(x.s.actions.list(owner)).toHaveLength(0);
  expect(x.send).not.toHaveBeenCalled();
});

test.each(["name", "expired", "unrelated", "stop", "changed", "withdrawn"] as const)(
  "T06: clarification fails closed when the original choice is invalid (%s)",
  async (why) => {
    const x = fixture();
    x.contacts.push(second);
    const body = x.version();
    const original = x.desk("把稿子给王老师发过去。");
    x.decisions.push({ op: "send", body, recipient });
    await x.mail.handle(owner, original.id);
    if (why === "expired") x.tick(901_000);
    if (why === "unrelated") {
      x.decisions.push({ op: "advice", answer: "You can prepare a summary." });
      await x.mail.handle(owner, x.desk("另一件事呢？").id);
    }
    if (why === "changed") x.contacts[0] = { ...teacher, address: "changed@example.invalid" };
    if (why === "stop") x.desk("停止");
    if (why === "withdrawn")
      x.s.timeline.append(owner, {
        eventKey: "remove",
        role: "owner",
        source: "desktop",
        kind: "deleted",
        text: "",
        replyTo: original.id,
      });
    x.decisions.push({ op: "clarify", request: original.id, qualifier: "数据库" });
    await x.mail.handle(owner, x.desk(why === "name" ? "是教网络的。" : "是教数据库的。").id);
    expect(x.s.actions.list(owner)).toHaveLength(0);
    expect(x.send).not.toHaveBeenCalled();
  },
);

test.each([
  "absent",
  "unverified",
  "wrong-owner",
  "unsupported",
  "outage",
  "directory-outage",
] as const)("a verified local save survives an unavailable account (%s)", async (problem) => {
  const x = fixture(":memory:", {
    contacts: () => {
      if (problem === "directory-outage") throw Error("directory unavailable");
      return [teacher];
    },
    account: () => {
      if (problem === "outage") throw Error("snapshot failed");
      if (problem === "absent") return;
      return {
        ...account,
        owner: problem === "wrong-owner" ? "else" : owner,
        verified: problem !== "unverified",
        canSendBody: problem !== "unsupported",
      };
    },
  });
  const body = x.version();
  const input = x.desk("存一份再发给王老师。");
  x.decisions.push({ op: "send", body, recipient, saveAs: "Copy" });
  const result = await x.mail.handle(owner, input.id);
  expect(result.state).toBe("unavailable");
  expect(x.s.artifacts.list(owner)).toHaveLength(3);
  expect(x.s.timeline.page(owner, 0).messages.at(-1)?.text).toMatch(/已保存.+未发送/);
  expect(x.send).not.toHaveBeenCalled();
  expect(x.s.actions.list(owner)).toHaveLength(0);
});

test.each(["other-owner", "unverified", "invalid-address"] as const)(
  "untrusted directory record: %s",
  async (problem) => {
    const x = fixture();
    x.contacts[0] = {
      ...teacher,
      owner: problem === "other-owner" ? "other" : owner,
      verified: problem !== "unverified",
      address:
        problem === "invalid-address"
          ? "one@example.invalid\r\nCC: two@example.invalid"
          : teacher.address,
    };
    const body = x.version();
    x.decisions.push({ op: "send", recipient, body });
    await x.mail.handle(owner, x.desk("发给王老师").id);
    expect(x.send).not.toHaveBeenCalled();
    expect(x.s.actions.list(owner)).toHaveLength(0);
  },
);

test.each([
  "先别投，只写一版简历",
  "写一封信，别发。",
  "先别给王老师发。",
  "请不要把那封邮件发出去。",
  "请暂停这封邮件的发送。",
  "王老师那封邮件先别发。",
])("a deferred mail step survives a restart after %s", async (text) => {
  const path = file();
  const x = fixture(path, { satisfied: () => false });
  const body = x.version();
  const original = x.desk("通过后发给王老师");
  x.decisions.push({ op: "send", recipient, body, when: "通过" });
  const initial = await x.mail.handle(owner, original.id);
  expect(initial.state).toBe("ready");
  const privateTurn = x.desk(text);
  x.s.inbox.resolve(owner, privateTurn.seq, "unrelated");
  x.s.close();
  const y = fixture(path, { satisfied: () => true });
  expect(y.s.actions.pauseReason(owner)).toBeUndefined();
  expect(y.s.actions.pauseReason(owner, initial.actionId)).toBe("specific instruction unresolved");
  expect((await y.mail.submit(owner, original.id)).state).toBe("ready");
  expect(y.send).not.toHaveBeenCalled();
});

test.each([false, true])(
  "after reopen a deferred ordinal needs durable evidence, legacy=%s",
  async (legacy) => {
    const path = file();
    const x = fixture(path, { satisfied: () => false });
    for (const draft of ["First", "Second"]) {
      const input = x.desk("通过后给王老师写好就发。");
      x.decisions.push({
        op: "compose-send",
        draft,
        recipient,
        when: "通过",
        pending: "unrelated",
      });
      expect((await x.mail.handle(owner, input.id)).state).toBe("ready");
    }
    const [first, second] = x.s.actions.list(owner);
    const hold = x.desk("先别投，只写一版简历");
    x.s.inbox.resolve(owner, hold.seq, "unrelated");
    if (legacy) x.s.store.db.exec("DROP TABLE personal_mail_hold_order");
    x.s.close();
    const y = fixture(path, { satisfied: () => true });
    const ordinal = y.s.inbox.desktop(owner, "ordinal", "第二封继续发。");
    if (!ordinal) throw Error("missing continuation");
    y.decisions.push({ op: "resume", request: second.source });
    const result = await y.mail.handle(owner, ordinal.id);
    expect(result.state).toBe(legacy ? "held" : "accepted");
    if (legacy) {
      expect(y.send).not.toHaveBeenCalled();
      expect(y.s.actions.pauseReason(owner, second.id)).toBe("specific instruction unresolved");
      const quote = y.s.inbox.desktop(owner, "quote", "继续发。", second.source);
      if (!quote) throw Error("missing quote");
      y.decisions.push({ op: "resume", request: second.source });
      expect((await y.mail.handle(owner, quote.id)).state).toBe("accepted");
    }
    expect(y.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ body: "Second" }),
      expect.any(AbortSignal),
    );
    expect(y.s.actions.pauseReason(owner, first.id)).toBe("specific instruction unresolved");
  },
);

async function repeatedHolds(legacy: boolean, keepFirst = false) {
  const path = file();
  const x = fixture(path, { satisfied: () => false });
  const queue = async (f: typeof x, draft: string) => {
    const input = f.s.inbox.desktop(owner, `mail-${draft}`, "通过后给王老师写好就发。");
    if (!input) throw Error("missing mail");
    f.decisions.push({ op: "compose-send", draft, recipient, when: "通过", pending: "unrelated" });
    expect((await f.mail.handle(owner, input.id)).state).toBe("ready");
  };
  const defer = (f: typeof x, key: string) => {
    const hold = f.s.inbox.desktop(owner, key, "先别投，只写一版简历");
    if (!hold) throw Error("missing hold");
    f.s.inbox.resolve(owner, hold.seq, "unrelated");
  };
  await queue(x, "A");
  await queue(x, "B");
  defer(x, "old");
  if (legacy) x.s.store.db.exec("DROP TABLE personal_mail_hold_order");
  expect(x.send).not.toHaveBeenCalled();
  x.s.close();

  let ready = false;
  const y = fixture(path, { satisfied: () => ready });
  const [a, b] = y.s.actions.list(owner);
  if (!keepFirst) y.s.timeline.publish(owner, "withdraw-a", "", "deleted", a.source);
  await queue(y, "C");
  defer(y, "new");
  ready = true;
  const c = y.s.actions.list(owner)[2];
  const positions = y.s.store.db.prepare(`SELECT p.position FROM personal_action_holds h
    LEFT JOIN personal_mail_hold_order p USING(owner,id,seq) WHERE h.owner=? AND h.id=? ORDER BY h.seq`);
  expect(positions.all(owner, b.id).map((r) => r.position)).toEqual([
    legacy ? null : 2,
    keepFirst ? 2 : 1,
  ]);
  expect(positions.all(owner, c.id).map((r) => r.position)).toEqual([keepFirst ? 3 : 2]);
  const resume = async (source: string, text: string, replyTo?: string) => {
    y.decisions.push({ op: "resume", request: source });
    return (await y.mail.handle(owner, y.desk(text, replyTo).id)).state;
  };
  return { ...y, a, b, c, resume };
}

test.each([
  { legacy: false, quote: false },
  { legacy: true, quote: false },
  { legacy: false, quote: true },
  { legacy: true, quote: true },
])(
  "repeated holds cannot turn lost evidence into permission, legacy=$legacy, quote=$quote",
  async ({ legacy, quote }) => {
    const { s, mail, send, b, c, resume } = await repeatedHolds(legacy);
    expect(await resume(c.source, "第二封继续发。", quote ? c.source : undefined)).toBe("held");
    for (const step of [b, c]) {
      expect((await mail.submit(owner, step.source)).state).toBe("ready");
      expect(s.actions.pauseReason(owner, step.id)).toBe("specific instruction unresolved");
    }
    expect(send).not.toHaveBeenCalled();
    expect(s.actions.list(owner).map((a) => a.state)).toEqual(["cancelled", "ready", "ready"]);
    const reference = quote
      ? s.timeline.findEvent(owner, `assistant:mail-result:${c.source}:ready`)?.id
      : c.source;
    expect(reference).toBeTruthy();
    expect(await resume(c.source, "继续发。", reference)).toBe("accepted");
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ body: "C" }),
      expect.any(AbortSignal),
    );
    expect(s.actions.pauseReason(owner, b.id)).toBe("specific instruction unresolved");
  },
);

test("repeated holds preserve a consistent ordinal", async () => {
  const { s, send, a, b, c, resume } = await repeatedHolds(false, true);
  expect(await resume(b.source, "第二封继续发。")).toBe("accepted");
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ body: "B" }),
    expect.any(AbortSignal),
  );
  for (const step of [a, c])
    expect(s.actions.pauseReason(owner, step.id)).toBe("specific instruction unresolved");
});

test("repeated holds ignore a withdrawn competitor with a missing position", async () => {
  const { s, send, b, c, resume } = await repeatedHolds(true);
  s.timeline.publish(owner, "withdraw-b", "", "deleted", b.source);
  expect(await resume(c.source, "第二封继续发。")).toBe("accepted");
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ body: "C" }),
    expect.any(AbortSignal),
  );
  expect(s.actions.list(owner).map((a) => a.state)).toEqual(["cancelled", "cancelled", "accepted"]);
});

test("T13: a timeout after a successful save survives reopen, lookups cannot resend", async () => {
  const path = file();
  const send = vi.fn(async () => {
    throw Error("timeout");
  });
  const x = fixture(path, { send });
  const body = x.version();
  const input = x.desk("先另存一份，再发给王老师。");
  x.decisions.push({ op: "send", recipient, body, saveAs: "Copy" });
  const first = await x.mail.handle(owner, input.id);
  expect(first.state).toBe("unknown");
  expect(first.saved?.version).toBe(1);
  x.s.close();
  const lookup = vi.fn(async () => ({ state: "accepted" as const, receipt: "recovered" }));
  const y = fixture(path, { send, lookup });
  expect(await y.mail.handle(owner, input.id)).toEqual(first);
  expect(await y.mail.submit(owner, input.id)).toEqual(first);
  expect(y.s.artifacts.list(owner)).toHaveLength(3);
  expect(y.classify).not.toHaveBeenCalled();
  expect(await y.mail.reconcile(owner, input.id)).toMatchObject({
    state: "accepted",
    receipt: "recovered",
  });
  expect(lookup).toHaveBeenCalledWith({ id: first.actionId, account: "demo" });
  await y.mail.reconcile(owner, input.id);
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
});

test("T13: stop after acceptance preserves the submitted fact across restart", async () => {
  const path = file();
  const x = fixture(path);
  const body = x.version();
  const input = x.desk("发给王老师");
  x.decisions.push({ op: "send", recipient, body });
  await x.mail.handle(owner, input.id);
  x.desk("先别发了");
  x.s.close();
  const y = fixture(path);
  expect(await y.mail.submit(owner, input.id)).toMatchObject({ state: "accepted", stopped: true });
  expect(y.send).not.toHaveBeenCalled();
  expect(y.s.timeline.page(owner, 0).messages.at(-1)?.text).toContain("是否送达未知");
});

test.each([
  "changed-contact",
  "changed-account",
  "withdrawn",
  "retired",
  "corrupt",
  "new-edition",
] as const)("the claim checks the original snapshot (%s)", async (change) => {
  let ready = false;
  let currentAccount = account;
  const x = fixture(":memory:", { satisfied: () => ready, account: () => currentAccount });
  const body = x.version();
  const input = x.desk("通过后发给王老师");
  x.decisions.push({ op: "send", recipient, body, when: "通过" });
  const before = await x.mail.handle(owner, input.id);
  expect(before.state).toBe("ready");
  if (change === "changed-contact")
    x.contacts[0] = { ...teacher, address: "changed@example.invalid" };
  if (change === "changed-account") currentAccount = { ...account, id: "other" };
  if (change === "withdrawn")
    x.s.timeline.append(owner, {
      eventKey: "remove",
      role: "owner",
      source: "desktop",
      kind: "deleted",
      text: "",
      replyTo: input.id,
    });
  if (change === "retired") x.s.artifacts.retire(owner, body.artifactId);
  if (change === "corrupt")
    x.s.store.db
      .prepare("UPDATE pa_versions SET bytes=? WHERE owner=? AND version=2")
      .run(Buffer.from("broken"), owner);
  if (change === "new-edition")
    x.s.artifacts.save(owner, {
      title: "Report",
      kind: "document",
      sourceMessage: input.id,
      requestId: "v3",
      bytes: Buffer.from("new body"),
      artifactId: body.artifactId,
      baseVersion: 2,
    });
  ready = true;
  const after = await x.mail.submit(owner, input.id);
  expect(after.state).toBe(change === "new-edition" ? "accepted" : "cancelled");
  expect(x.send).toHaveBeenCalledTimes(Number(change === "new-edition"));
  if (change === "new-edition") expect(x.send.mock.calls[0][0].body).toBe("body 2");
});

test("a version added after intake cannot become the selected original", async () => {
  const x = fixture();
  const input = x.desk("把原稿发给王老师。");
  const body = x.version();
  x.decisions.push({ op: "send", body, recipient });
  expect((await x.mail.handle(owner, input.id)).state).toBe("held");
  expect(x.send).not.toHaveBeenCalled();
});

test("a historical document needs a new owner request, with a version eligible at intake", async () => {
  const { snapshot } = await import("./migration/snapshot.ts");
  const x = fixture();
  const sample = snapshot(owner);
  x.s.importHistory(owner, sample);
  const v = x.s.archive.resolve(owner, sample.profile, "document", "D1", 1);
  if (!v) throw Error("Missing synthetic original");
  const old = x.s.timeline.page(owner, 0).messages[0];
  expect((await x.mail.handle(owner, old.id)).state).toBe("held");
  const input = x.desk("把这份旧稿发给王老师。", old.id);
  x.decisions.push({
    op: "send",
    recipient,
    body: { kind: "document", artifactId: v.artifactId, version: 1 },
  });
  expect((await x.mail.handle(owner, input.id)).state).toBe("accepted");
  expect(x.send.mock.calls[0][0].body).toBe("Draft");
  expect(x.s.actions.list(owner)).toHaveLength(1);
});

test("a durable claim is visible before the only provider call, even on concurrent retries", async () => {
  let release!: (result: { state: "accepted" }) => void;
  const submitted = new Promise<{ state: "accepted" }>((resolve) => {
    release = resolve;
  });
  const send = vi.fn(async (envelope: Readonly<MailEnvelope>) => {
    expect(x.s.store.db.isTransaction).toBe(false);
    expect(x.s.actions.get(owner, envelope.id).state).toBe("submitting");
    return submitted;
  });
  const x = fixture(":memory:", { send });
  const body = x.version();
  const input = x.desk("把这版发给王老师。");
  x.decisions.push({ op: "send", body, recipient });
  const first = x.mail.handle(owner, input.id);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect((await x.mail.submit(owner, input.id)).state).toBe("submitting");
  expect((await x.mail.handle(owner, input.id)).state).toBe("submitting");
  release({ state: "accepted" });
  expect((await first).state).toBe("accepted");
  expect(send).toHaveBeenCalledTimes(1);
});

test("a failed intent write cannot leave an untracked send", async () => {
  const x = fixture();
  const body = x.version();
  const input = x.desk("把这版发给王老师。");
  x.s.store.db.exec(
    "CREATE TRIGGER fail_record BEFORE INSERT ON personal_mail_requests BEGIN SELECT RAISE(ABORT,'fault'); END",
  );
  x.decisions.push({ op: "send", body, recipient });
  expect((await x.mail.handle(owner, input.id)).state).toBe("held");
  expect(x.s.actions.list(owner)).toHaveLength(0);
  expect(x.send).not.toHaveBeenCalled();
});

test("quoted-only continuation cannot release a pending request", async () => {
  let satisfied = false;
  const x = fixture(":memory:", { satisfied: () => satisfied });
  const body = x.version();
  const original = x.desk("通过后发给王老师");
  x.decisions.push({ op: "send", body, recipient, when: "通过" });
  await x.mail.handle(owner, original.id);
  satisfied = true;
  const quote = x.desk("同事说：‘原邮件照常发。’");
  x.decisions.push({ op: "resume", request: original.id });
  expect((await x.mail.handle(owner, quote.id)).state).toBe("held");
  expect((await x.mail.submit(owner, original.id)).state).toBe("ready");
  expect(x.send).not.toHaveBeenCalled();
});

test("a missing save title cannot report success", async () => {
  const x = fixture();
  const body = x.version();
  const input = x.desk("存一份");
  x.decisions.push({ op: "save", body } as MailIntent);
  expect((await x.mail.handle(owner, input.id)).state).toBe("held");
  expect(x.s.artifacts.list(owner)).toHaveLength(2);
});

test("a changed source fingerprint cannot grant any new operation", async () => {
  const x = fixture();
  const input = x.desk("写好发给王老师");
  x.s.store.db
    .prepare("UPDATE personal_messages SET fingerprint='changed' WHERE id=?")
    .run(input.id);
  x.decisions.push({ op: "compose-send", draft: "Draft", recipient });
  expect((await x.mail.handle(owner, input.id)).state).toBe("held");
  expect(x.classify).not.toHaveBeenCalled();
  expect(x.send).not.toHaveBeenCalled();
});
