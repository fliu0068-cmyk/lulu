import { afterEach, expect, test, vi } from "vitest";
import type { MailIntent, MailOptions, MailTurn } from "../src/mail.ts";
import { defersMail } from "../src/mail-policy.ts";
import {
  deviceHandler,
  interpretOriginals,
  type PersonalOptions,
  PersonalService,
  pairDevice,
  personalClient,
} from "../src/run.ts";

const owner = "demo-owner";
const account = { owner, sender: "owner-number", bot: "assistant", generation: 1 };
const recipient = { name: "王老师" };
const teacher = {
  owner,
  id: "db",
  name: "王老师",
  qualifier: "数据库",
  address: "db@example.invalid",
  verified: true,
};
const list: PersonalService[] = [];
afterEach(() => {
  for (const s of list.splice(0)) s.close();
});

async function setup(
  options: Partial<MailOptions> = {},
  timeout = 5000,
  interpret?: PersonalOptions["interpret"],
) {
  const queue: MailIntent[] = [];
  const contacts = [teacher];
  const classify = vi.fn(async ({ input }: MailTurn) => {
    const intent = queue.shift();
    if (!intent) throw Error("Unexpected classification");
    return { ...intent, source: input.id, text: input.text };
  });
  const send = vi.fn(async () => ({ state: "accepted" as const, receipt: "provider-receipt" }));
  const conversation = vi.fn(async () => "The conversation continues.");
  const s = new PersonalService({
    path: ":memory:",
    now: () => 1000,
    modelTimeoutMs: timeout,
    interpret,
    mail: {
      classify,
      account: () => ({ owner, id: "demo", verified: true, canSendBody: true }),
      contacts: () => contacts,
      send,
      ...options,
    },
    conversation,
  });
  list.push(s);
  s.inbox.bind(account, 0);
  const origin = "https://demo.invalid";
  const port = deviceHandler(origin, s.devices);
  const paired = await pairDevice(origin, s.devices.invite(owner), port);
  const client = personalClient(origin, paired.token, port);
  let count = 0;
  let eventId = 0;
  const batch = (...texts: string[]) => {
    const previous = s.inbox.cursor(owner) ?? "";
    const next = `page-${++count}`;
    return {
      ...account,
      previous,
      next,
      continuous: true,
      messages: texts.map((text) => ({
        ...account,
        text,
        id: String(++eventId),
        at: 1000,
        direct: true,
      })),
    };
  };
  return { s, contacts, client, batch, queue, classify, conversation, send };
}

test("a paired desktop draft + ambiguous phone instruction + desktop clarification share one effect", async () => {
  const x = await setup();
  x.contacts.push({ ...teacher, id: "net", qualifier: "网络", address: "net@example.invalid" });
  x.queue.push({ op: "compose", draft: "Fixed body" });
  await x.client.send({ requestId: "write", text: "帮我写一份稿子。" });
  await x.s.idle(owner);
  const draft = (await x.client.history(0)).messages.at(-1);
  expect(draft?.text).toBe("Fixed body");
  if (!draft) throw Error("missing draft");
  x.queue.push({
    op: "send",
    recipient,
    body: { kind: "message", id: draft.id, version: 1 },
    saveAs: "Copy",
  });
  const batch = x.batch("存一份，把这版作为正文发给王老师。");
  const [request] = x.s.receive(batch);
  await x.s.idle(owner);
  expect(x.s.mail?.result(owner, request.id)?.state).toBe("needs-recipient");
  expect(x.send).not.toHaveBeenCalled();
  x.queue.push({ op: "clarify", request: request.id, qualifier: "数据库" });
  await x.client.send({ requestId: "choice", text: "教数据库的那位。" });
  await x.s.idle(owner);
  expect(x.send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ to: teacher.address, body: "Fixed body" }),
    expect.any(AbortSignal),
  );
  expect(x.s.artifacts.list(owner)).toHaveLength(1);
  expect(x.s.receive(batch)).toEqual([]);
  await x.client.send({ requestId: "choice", text: "教数据库的那位。" });
  await x.s.idle(owner);
  expect(x.send).toHaveBeenCalledTimes(1);
  expect(x.conversation).not.toHaveBeenCalled();
  expect((await x.client.history(0)).messages.at(-1)?.text).toMatch(/已保存.+已受理.+送达未知/);
  await x.client.stop("halt");
  await x.s.idle(owner);
  expect(x.s.mail?.result(owner, request.id)).toMatchObject({ state: "accepted", stopped: true });
  expect(x.classify).toHaveBeenCalledTimes(3);
});

test("a plain conversation keeps the regular read-only path", async () => {
  const x = await setup();
  x.queue.push({ op: "conversation" });
  x.s.receive(x.batch("这份材料是什么意思？"));
  await x.s.idle(owner);
  expect(x.conversation).toHaveBeenCalledTimes(1);
  expect((await x.client.history(0)).messages.at(-1)?.text).toBe("The conversation continues.");
  expect(x.send).not.toHaveBeenCalled();
});

test("WX01: both messages, including a model-free stop, are committed before classification", async () => {
  const x = await setup();
  const page = x.batch("写好就发给王老师", "先别发了");
  const messages = x.s.receive(page);
  await x.s.idle(owner);
  expect(messages).toHaveLength(2);
  expect(x.s.receive(page)).toEqual([]);
  expect(x.classify).not.toHaveBeenCalled();
  expect(x.send).not.toHaveBeenCalled();
  expect(x.s.inbox.pending(owner)).toEqual([]);
  expect(x.s.store.head(owner).stopped).toBe(messages[1].seq);
});

test("a provider with no model budget cannot block a stop, even if it answers later", async () => {
  let resolve!: (intent: MailIntent) => void;
  const wait = new Promise<MailIntent>((r) => {
    resolve = r;
  });
  const classify = vi.fn(async ({ input }: MailTurn) => ({
    ...(await wait),
    source: input.id,
    text: input.text,
  }));
  const x = await setup({ classify });
  x.s.receive(x.batch("写好发给王老师"));
  await vi.waitFor(() => expect(classify).toHaveBeenCalledTimes(1));
  await x.client.stop("no-model");
  await x.s.idle(owner);
  resolve({ op: "compose-send", recipient, draft: "Late response" });
  await Promise.resolve();
  expect(x.s.actions.list(owner)).toEqual([]);
  expect(x.send).not.toHaveBeenCalled();
  expect((await x.client.history(0)).messages.at(-1)?.text).toContain("已停止");
});

test("a timed-out interpretation stays held without bypass through ordinary conversation", async () => {
  const x = await setup({ classify: () => new Promise(() => {}) }, 15);
  x.s.receive(x.batch("存好后发给王老师"));
  await x.s.idle(owner);
  expect(x.s.inbox.pending(owner)[0]?.status).toBe("held");
  expect(x.conversation).not.toHaveBeenCalled();
  expect(x.send).not.toHaveBeenCalled();
});

test("after an unrelated message, a satisfied one-shot request continues only once", async () => {
  let satisfied = false;
  const x = await setup({ satisfied: () => satisfied });
  x.queue.push({ op: "compose-send", draft: "Only this version", recipient, when: "通过" });
  const [request] = x.s.receive(x.batch("通过后写好发给王老师"));
  await x.s.idle(owner);
  expect(x.s.mail?.result(owner, request.id)?.state).toBe("ready");
  satisfied = true;
  x.queue.push({ op: "conversation", pending: "unrelated" });
  await x.client.send({ requestId: "other", text: "另一件事讲讲。" });
  await x.s.idle(owner);
  expect(x.send).toHaveBeenCalledTimes(1);
  expect(x.s.mail?.result(owner, request.id)?.state).toBe("accepted");
});

test.each([
  ["准备好后把简历投给王老师", "准备好"],
  ["通过后把周报发给王老师", "通过"],
])(
  "an instruction about an existing file cannot authorize a replacement draft: %s",
  async (text, when) => {
    const x = await setup({ satisfied: () => true });
    x.queue.push({ op: "compose-send", draft: "Unrequested", recipient, when });
    const [request] = x.s.receive(x.batch(text));
    await x.s.idle(owner);
    expect(x.s.mail?.result(owner, request.id)?.state).toBe("held");
    expect(x.s.actions.list(owner)).toHaveLength(0);
    expect(x.send).not.toHaveBeenCalled();
  },
);

test.each([
  { text: "先别投，只写一版简历", batched: true },
  { text: "先别投，只保存刚才那版为《简历.md》", batched: true },
  { text: "先别投，只写一版简历", batched: false },
  { text: "先别投，只保存刚才那版为《简历.md》", batched: false },
])(
  "a private instruction holds earlier mail through later chats ($text, batched=$batched)",
  async ({ text, batched }) => {
    let ready = false;
    const x = await setup({ satisfied: () => ready }, 5000, interpretOriginals);
    x.queue.push({ op: "compose-send", draft: "Ready", recipient, when: "审核通过" });
    const [request] = x.s.receive(x.batch("审核通过后，写好就发给王老师。"));
    await x.s.idle(owner);
    expect(x.s.mail?.result(owner, request.id)?.state).toBe("ready");
    x.s.timeline.publish(owner, "draft", "Private draft");
    ready = true;
    x.queue.push({ op: "conversation", pending: "unrelated" });
    x.s.receive(x.batch(text, ...(batched ? ["谢谢"] : [])));
    await x.s.idle(owner);
    expect(x.send).not.toHaveBeenCalled();
    expect(x.s.inbox.pending(owner)).toEqual([]);
    if (!batched && text.includes("保存"))
      expect(x.s.artifacts.list(owner)).toMatchObject([{ title: "简历.md" }]);
    else expect(x.conversation).toHaveBeenCalledOnce();
    x.queue.push({ op: "conversation", pending: "unrelated" });
    x.s.receive(x.batch("再聊点别的"));
    await x.s.idle(owner);
    expect((await x.s.mail?.submit(owner, request.id))?.state).toBe("ready");
    expect(x.send).not.toHaveBeenCalled();
  },
);

async function deferredMail(drafts = ["First", "Second"]) {
  let ready = false;
  const x = await setup({ satisfied: () => ready }, 5000, interpretOriginals);
  for (const draft of drafts) {
    x.queue.push({ op: "compose-send", draft, recipient, when: "通过", pending: "unrelated" });
    x.s.receive(x.batch("通过后给王老师写好就发。"));
    await x.s.idle(owner);
  }
  const steps = x.s.actions.list(owner);
  expect(steps.map((s) => s.state)).toEqual(drafts.map(() => "ready"));
  ready = true;
  x.queue.push({ op: "conversation", pending: "unrelated" });
  const [restriction] = x.s.receive(x.batch("先别投，只写一版简历", "谢谢"));
  const held = x.s.store.db
    .prepare("SELECT id FROM personal_action_holds WHERE owner=? AND seq=?")
    .all(owner, restriction.seq);
  expect(new Set(held.map((row) => row.id))).toEqual(new Set(steps.map((s) => s.id)));
  await x.s.idle(owner);
  for (const step of steps) await x.s.mail?.submit(owner, step.source);
  expect(x.send).not.toHaveBeenCalled();
  return { ...x, steps, restriction };
}

test("a private instruction holds every waiting body at intake and releases only the requested one", async () => {
  const x = await deferredMail();
  const { steps } = x;
  x.queue.push({ op: "resume", request: steps[1].source });
  await x.client.send({ requestId: "resume-second", text: "第二封按原条件继续发。" });
  await x.s.idle(owner);
  await x.s.mail?.submit(owner, steps[0].source);
  expect(x.send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ body: "Second" }),
    expect.any(AbortSignal),
  );
  expect(x.s.actions.list(owner).map((s) => s.state)).toEqual(["ready", "accepted"]);
});

test.each([
  { text: "第二封按原条件继续发。" },
  { text: "第九封按原条件继续发。" },
  { text: "第0封继续发。" },
  { text: "第一二封继续发。" },
  { text: "继续发。" },
  { text: "之前那封按原条件继续发。" },
  { text: "第一封继续发。", reference: "second" },
  { text: "第二封继续发。", reference: "first" },
  { text: "继续发。", reference: "second" },
  { text: "第一封继续发。", reference: "unrelated" },
])(
  "a deferred request stays held on a mismatched or ambiguous target: $text / $reference",
  async ({ text, reference }) => {
    const x = await deferredMail();
    const [first, second] = x.steps;
    const replyTo =
      reference === "first"
        ? first.source
        : reference === "second"
          ? second.source
          : reference === "unrelated"
            ? x.restriction.id
            : undefined;
    x.queue.push({ op: "resume", request: first.source });
    await x.client.send({ requestId: "mismatch", text, replyTo });
    await x.s.idle(owner);
    for (const step of x.steps) {
      await x.s.mail?.submit(owner, step.source);
      expect(x.s.actions.pauseReason(owner, step.id)).toBe("specific instruction unresolved");
    }
    expect(x.send).not.toHaveBeenCalled();
    expect(x.s.actions.list(owner).map((step) => step.state)).toEqual(["ready", "ready"]);
  },
);

test.each(["request", "receipt", "both"] as const)(
  "a matching deferred mail %s authorizes only the referenced request",
  async (reference) => {
    const x = await deferredMail();
    const [first, second] = x.steps;
    const replyTo =
      reference === "receipt"
        ? x.s.timeline.findEvent(owner, `assistant:mail-result:${second.source}:ready`)?.id
        : second.source;
    expect(replyTo).toBeTruthy();
    x.queue.push({ op: "resume", request: second.source });
    await x.client.send({
      requestId: "referenced",
      text: reference === "both" ? "第2封邮件，按原条件继续发。" : "继续发。",
      replyTo,
    });
    await x.s.idle(owner);
    expect(x.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ body: "Second" }),
      expect.any(AbortSignal),
    );
    expect(x.s.actions.pauseReason(owner, first.id)).toBe("specific instruction unresolved");
  },
);

test.each(["ordinal", "quote", "receipt"] as const)(
  "a released first request cannot retarget the second by a stale %s",
  async (mode) => {
    const x = await deferredMail();
    const [first, second] = x.steps;
    x.queue.push({ op: "resume", request: first.source });
    await x.client.send({ requestId: "first", text: "第一封继续发。" });
    await x.s.idle(owner);
    expect(x.send).toHaveBeenCalledOnce();
    x.queue.push({ op: "resume", request: second.source });
    await x.client.send({
      requestId: "stale",
      text: mode === "ordinal" ? "第一封继续发。" : "继续发。",
      replyTo:
        mode === "ordinal"
          ? undefined
          : mode === "quote"
            ? first.source
            : x.s.timeline.findEvent(owner, `assistant:mail-result:${first.source}:ready`)?.id,
    });
    await x.s.idle(owner);
    await x.s.mail?.submit(owner, second.source);
    expect(x.send).toHaveBeenCalledTimes(1);
    expect(x.s.actions.pauseReason(owner, second.id)).toBe("specific instruction unresolved");
    x.queue.push({ op: "resume", request: second.source });
    await x.client.send({ requestId: "second", text: "第二封继续发。" });
    await x.s.idle(owner);
    expect(x.send).toHaveBeenCalledTimes(2);
    expect(x.s.actions.list(owner).map((step) => step.state)).toEqual(["accepted", "accepted"]);
  },
);

test("a corrected waiting receipt cannot select a deferred mail", async () => {
  const x = await deferredMail(["Only"]);
  const [step] = x.steps;
  const receipt = x.s.timeline.findEvent(owner, `assistant:mail-result:${step.source}:ready`);
  if (!receipt) throw Error("missing receipt");
  x.s.timeline.publish(owner, "correct-ready", "Corrected", "correction", receipt.id);
  x.queue.push({ op: "resume", request: step.source });
  await x.client.send({ requestId: "corrected", text: "继续发。", replyTo: receipt.id });
  await x.s.idle(owner);
  expect(x.send).not.toHaveBeenCalled();
  expect(x.s.actions.pauseReason(owner, step.id)).toBe("specific instruction unresolved");
});

test("after cancellation and a second hold, conflicting positions require a direct reference", async () => {
  const x = await deferredMail();
  const [first, second] = x.steps;
  x.s.timeline.publish(owner, "withdraw", "", "deleted", first.source);
  expect(x.s.actions.get(owner, first.id).state).toBe("cancelled");
  x.queue.push({ op: "conversation", pending: "unrelated" });
  x.s.receive(x.batch("先别投，只写一版简历"));
  await x.s.idle(owner);
  x.queue.push({ op: "resume", request: second.source });
  await x.client.send({ requestId: "renumbered", text: "第一封继续发。" });
  await x.s.idle(owner);
  expect(x.send).not.toHaveBeenCalled();
  expect(x.s.actions.pauseReason(owner, second.id)).toBe("specific instruction unresolved");
  x.queue.push({ op: "resume", request: second.source });
  await x.client.send({ requestId: "pinned", text: "继续发。", replyTo: second.source });
  await x.s.idle(owner);
  expect(x.send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ body: "Second" }),
    expect.any(AbortSignal),
  );
});

test("a deferred mail continuation cannot release another step under the same request", async () => {
  const x = await deferredMail(["Only"]);
  const [mail] = x.steps;
  const pickup = x.s.actions.prepare(owner, {
    source: mail.source,
    step: "pickup:original",
    object: "synthetic-copy",
    version: 1,
    target: "owner-phone",
    mandate: "separate-pickup",
    revision: 1,
  });
  x.s.actions.assess(owner, x.restriction.seq, "uncertain");
  x.queue.push({ op: "resume", request: mail.source, pending: "unrelated" });
  await x.client.send({ requestId: "mail-only", text: "继续发。" });
  await x.s.idle(owner);
  expect(x.send).toHaveBeenCalledOnce();
  expect(x.s.actions.pauseReason(owner, pickup)).toBe("specific instruction unresolved");
});

test("a sole deferred request stays addressable without counting another owner's steps", async () => {
  const x = await deferredMail(["Only"]);
  const other = "other-owner";
  const original = x.s.inbox.desktop(other, "other-mail", "通过后发给王老师");
  if (!original) throw Error("missing original");
  x.s.inbox.resolve(other, original.seq, "unrelated");
  const id = x.s.actions.prepare(other, {
    source: original.id,
    step: "mail:body",
    object: "other-copy",
    version: 1,
    target: "other-recipient",
    mandate: "other-mandate",
    revision: 1,
  });
  x.s.inbox.desktop(other, "other-hold", "先别投，只写一版简历");
  x.queue.push({ op: "resume", request: x.steps[0].source });
  await x.client.send({ requestId: "sole", text: "之前那封按原条件继续发。" });
  await x.s.idle(owner);
  expect(x.send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ body: "Only" }),
    expect.any(AbortSignal),
  );
  expect(x.s.actions.pauseReason(other, id)).toBe("specific instruction unresolved");
});

test.each(["先别投，只写一版简历", "谢谢"])(
  "a classifier cannot resume a deferred request on %s",
  async (text) => {
    let ready = false;
    const x = await setup({ satisfied: () => ready }, 5000, interpretOriginals);
    x.queue.push({ op: "compose-send", draft: "Private", recipient, when: "通过" });
    const [request] = x.s.receive(x.batch("通过后写好发给王老师"));
    await x.s.idle(owner);
    ready = true;
    x.queue.push({ op: "resume", request: request.id });
    x.s.receive(x.batch("先别投，只保存刚才那版为《简历.md》", text));
    await x.s.idle(owner);
    await x.s.mail?.submit(owner, request.id);
    expect(x.send).not.toHaveBeenCalled();
    expect(x.s.mail?.result(owner, request.id)?.state).toBe("ready");
  },
);

test("a stalled submission becomes unknown without blocking the next conversation", async () => {
  const send = vi.fn(() => new Promise<never>(() => {}));
  const x = await setup({ send, timeoutMs: 20 });
  x.queue.push({ op: "compose-send", draft: "One copy", recipient });
  const [source] = x.s.receive(x.batch("写好就发给王老师。"));
  await x.s.idle(owner);
  expect(x.s.mail?.result(owner, source.id)?.state).toBe("unknown");
  x.queue.push({ op: "conversation" });
  await x.client.send({ requestId: "chat", text: "你好" });
  await x.s.idle(owner);
  await x.s.mail?.submit(owner, source.id);
  expect(send).toHaveBeenCalledTimes(1);
  expect(x.conversation).toHaveBeenCalledTimes(1);
});

test("a quoted draft cannot be replaced by a different document at the classifier boundary", async () => {
  const x = await setup();
  const draft = x.s.timeline.publish(owner, "A", "The quoted draft");
  const other = x.s.timeline.publish(owner, "B", "Unrelated text");
  const wrong = x.s.artifacts.save(owner, {
    kind: "document",
    requestId: "B",
    sourceMessage: other.id,
    title: "Other",
    bytes: Buffer.from(other.text),
  });
  x.queue.push({
    op: "send",
    recipient,
    body: { kind: "document", artifactId: wrong.artifactId, version: 1 },
  });
  await x.client.send({ requestId: "quoted", text: "把这版发给王老师。", replyTo: draft.id });
  await x.s.idle(owner);
  expect(x.send).not.toHaveBeenCalled();
  expect(x.s.actions.list(owner)).toHaveLength(0);
});

test("ordinary conversation answers while a specific old step awaits clarification", async () => {
  let ready = false;
  const x = await setup({ satisfied: () => ready });
  x.queue.push({ op: "compose-send", draft: "Only one", recipient, when: "通过" });
  const [request] = x.s.receive(x.batch("通过后写好发给王老师"));
  await x.s.idle(owner);
  ready = true;
  x.queue.push({ op: "conversation" });
  await x.client.send({ requestId: "chat", text: "另外，解释一下第一段？" });
  await x.s.idle(owner);
  expect(x.conversation).toHaveBeenCalledTimes(1);
  expect((await x.client.history(0)).messages.at(-1)?.text).toContain("conversation continues");
  await x.s.mail?.submit(owner, request.id);
  expect(x.send).not.toHaveBeenCalled();
  x.queue.push({ op: "resume", request: request.id });
  await x.client.send({ requestId: "resume", text: "之前那封按原条件继续发。" });
  await x.s.idle(owner);
  expect(x.send).toHaveBeenCalledTimes(1);
});

test.each([true, false])(
  "a separate save is not authority to resume an older mail, explicit stop=%s",
  async (explicit) => {
    let ready = false;
    const x = await setup({ satisfied: () => ready });
    x.queue.push({ op: "compose-send", draft: "For review", recipient, when: "通过" });
    const [request] = x.s.receive(x.batch("通过后写好发给王老师"));
    await x.s.idle(owner);
    const draft = (await x.client.history(0)).messages.find((m) => m.text === "For review");
    if (!draft) throw Error("missing draft");
    x.queue.push({
      op: "save",
      body: { kind: "message", id: draft.id, version: 1 },
      title: "Copy",
      pending: explicit ? { stop: request.id } : undefined,
    });
    await x.client.send({
      requestId: "copy",
      text: "之前那封先别发，先保存这版。",
      replyTo: draft.id,
    });
    await x.s.idle(owner);
    expect(x.s.artifacts.list(owner)).toHaveLength(1);
    ready = true;
    x.queue.push({ op: "conversation", pending: "unrelated" });
    await x.client.send({ requestId: "plain", text: "另一个话题。" });
    await x.s.idle(owner);
    await x.s.mail?.submit(owner, request.id);
    expect(x.s.mail?.result(owner, request.id)?.state).toBe(explicit ? "cancelled" : "ready");
    expect(x.send).not.toHaveBeenCalled();
  },
);

test("a receipt exposes the fixed document without a caller supplying a database ID", async () => {
  const classify = vi.fn(async ({ input, documents }: MailTurn) => {
    const [item] = documents;
    if (item?.title !== "Report") throw Error("Missing document selection");
    const body = { kind: "document" as const, artifactId: item.artifactId, version: item.version };
    return { op: "send" as const, source: input.id, text: input.text, recipient, body };
  });
  const x = await setup({ classify });
  const first = x.s.timeline.publish(owner, "draft", "Note");
  const plan = { title: "Report", sourceMessage: first.id, kind: "document" as const };
  const v1 = x.s.artifacts.save(owner, { ...plan, requestId: "one", bytes: Buffer.from("First") });
  x.s.artifacts.save(owner, {
    ...plan,
    requestId: "two",
    artifactId: v1.artifactId,
    baseVersion: 1,
    bytes: Buffer.from("Second"),
  });
  await x.client.send({ requestId: "title", text: "把已存《Report》第二版发给王老师。" });
  await x.s.idle(owner);
  expect(x.send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ body: "Second" }),
    expect.any(AbortSignal),
  );
  expect(classify.mock.calls[0][0].documents.map((d) => d.version)).toEqual([2, 1]);
  expect(Object.keys(classify.mock.calls[0][0].documents[0]).sort()).toEqual([
    "artifactId",
    "title",
    "version",
  ]);
});

test("a reply to a private save receipt selects only that original even among identically titled copies", async () => {
  let selected = false;
  const x = await setup({
    classify: async ({ input, documents, reference }) => {
      const base = { source: input.id, text: input.text };
      if (!reference) return { ...base, op: "compose", draft: "Original text" };
      if (reference.kind === "chat")
        return {
          ...base,
          op: "save",
          body: { kind: "message", id: reference.id, version: 1 },
          title: "Shared title",
        };
      selected = documents.length === 1;
      const [doc] = documents;
      return {
        ...base,
        op: "send",
        recipient,
        body: { kind: "document", artifactId: doc.artifactId, version: doc.version },
      };
    },
  });
  await x.client.send({ requestId: "draft", text: "写一份稿子" });
  await x.s.idle(owner);
  const draft = (await x.client.history(0)).messages.at(-1);
  await x.client.send({ requestId: "save", text: "保存为 Shared title", replyTo: draft?.id });
  await x.s.idle(owner);
  const receipt = (await x.client.history(0)).messages.at(-1);
  x.s.artifacts.save(owner, {
    title: "Shared title",
    kind: "document",
    requestId: "other",
    bytes: Buffer.from("Different"),
    sourceMessage: draft?.id ?? "",
  });
  await x.client.send({ requestId: "send", text: "按这一版给王老师发正文", replyTo: receipt?.id });
  await x.s.idle(owner);
  expect(selected).toBe(true);
  expect(x.send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ body: "Original text" }),
    expect.any(AbortSignal),
  );
});

test.each(["uncertain", "unavailable", "batch", "contradiction", "pickup"] as const)(
  "a fresh scoped instruction is needed after %s",
  async (mode) => {
    let ready = false;
    const x = await setup(
      { satisfied: () => ready },
      1000,
      mode === "uncertain"
        ? async () => ({ pending: "uncertain" })
        : mode === "pickup"
          ? async ({ input }) => ({
              pending: "unrelated",
              pickup: { title: "Report", version: 1, source: input.id, text: input.text },
            })
          : undefined,
    );
    const origin = x.s.timeline.publish(owner, "report", "Original");
    x.s.artifacts.save(owner, {
      kind: "document",
      requestId: "v",
      sourceMessage: origin.id,
      title: "Report",
      bytes: Buffer.from("Report"),
    });
    x.queue.push({ op: "compose-send", draft: "Ready document", recipient, when: "通过" });
    const [request] = x.s.receive(x.batch("通过后写好发给王老师"));
    await x.s.idle(owner);
    expect(x.s.mail?.result(owner, request.id)?.state).toBe("ready");
    ready = true;
    if (mode === "unavailable") x.classify.mockRejectedValueOnce(Error("No budget"));
    else if (mode === "contradiction")
      x.queue.push({ op: "resume", request: request.id, pending: { stop: request.id } });
    else if (mode === "pickup") x.queue.push({ op: "conversation", pending: { stop: request.id } });
    else x.queue.push({ op: "conversation" });
    x.s.receive(
      mode === "batch"
        ? x.batch("之前那个再说", "另一个问题呢")
        : mode === "pickup"
          ? x.batch("旧信先别发，把 Report 第 1 版给我。")
          : x.batch("另一个问题？"),
    );
    await x.s.idle(owner);
    expect(x.send).not.toHaveBeenCalled();
    if (mode === "uncertain") expect(x.conversation).toHaveBeenCalledTimes(1);
    if (mode === "pickup") {
      expect(x.s.mail?.result(owner, request.id)?.state).toBe("cancelled");
      expect(x.s.actions.list(owner).find((a) => a.step === "pickup:original")?.state).toBe(
        "ready",
      );
      return;
    }
    if (mode === "contradiction") {
      expect(x.s.inbox.pending(owner)[0].status).toBe("held");
      return;
    }
    x.queue.push({ op: "resume", request: request.id });
    x.s.receive(x.batch("之前那封按原来条件继续发。"));
    await x.s.idle(owner);
    expect(x.send).toHaveBeenCalledTimes(1);
  },
);

test.each([true, false])(
  "older exact titles remain discoverable, hidden duplicate=%s",
  async (duplicate) => {
    const x = await setup({
      classify: async ({ input, documents }) => {
        const [doc] = documents;
        return {
          op: "send",
          source: input.id,
          text: input.text,
          recipient,
          body: { kind: "document", artifactId: doc.artifactId, version: doc.version },
        };
      },
    });
    const origin = x.s.timeline.publish(owner, "original", "Same source");
    for (let n = 0; n < 12; n++)
      x.s.artifacts.save(owner, {
        title: n === 0 || (duplicate && n === 11) ? "Old report" : `Recent ${n}`,
        requestId: `copy-${n}`,
        kind: "document",
        sourceMessage: origin.id,
        bytes: Buffer.from(`Body ${n}`),
      });
    x.s.receive(x.batch("把 Old report 第一版发给王老师。"));
    await x.s.idle(owner);
    expect(x.send).toHaveBeenCalledTimes(duplicate ? 0 : 1);
    if (!duplicate)
      expect(x.send).toHaveBeenCalledWith(
        expect.objectContaining({ body: "Body 0" }),
        expect.any(AbortSignal),
      );
  },
);

test.each(["missing", "shorter", "exact", "two", "broken"] as const)(
  "a delimited document title cannot be silently changed (%s)",
  async (mode) => {
    const x = await setup();
    const source = x.s.timeline.publish(owner, "source", "Published");
    const save = (name: string) =>
      x.s.artifacts.save(owner, {
        title: name,
        kind: "document",
        sourceMessage: source.id,
        requestId: name,
        bytes: Buffer.from(name),
      });
    const other = save(mode === "shorter" ? "报告" : "旅行报告");
    const exact = mode === "missing" ? undefined : save("项目报告");
    const chosen = mode === "exact" ? exact : other;
    if (!chosen) throw Error("Missing synthetic document");
    x.queue.push({
      op: "send",
      body: { kind: "document", artifactId: chosen.artifactId, version: 1 },
      recipient,
    });
    x.s.receive(
      x.batch(
        mode === "broken"
          ? "把《项目报告发给王老师。"
          : mode === "two"
            ? "把《旅行报告》和《项目报告》发给王老师。"
            : "把《项目报告》第一版发给王老师。",
      ),
    );
    await x.s.idle(owner);
    expect(x.send).toHaveBeenCalledTimes(Number(mode === "exact"));
    if (mode === "missing") expect(x.classify.mock.calls[0][0].documents).toHaveLength(0);
    if (mode === "shorter")
      expect(x.classify.mock.calls[0][0].documents.map((d) => d.title)).toEqual(["项目报告"]);
  },
);

test.each(["message", "compose-send"] as const)(
  "a named original cannot be substituted with %s text",
  async (source) => {
    const x = await setup();
    const unrelated = x.s.timeline.publish(owner, "recent", "An unrelated message");
    x.queue.push(
      source === "message"
        ? { op: "send", recipient, body: { kind: "message", id: unrelated.id, version: 1 } }
        : { op: "compose-send", recipient, draft: "Invented text" },
    );
    await x.client.send({
      requestId: "explicit",
      text: "把已保存的《项目报告》第一版发给王老师。",
    });
    await x.s.idle(owner);
    expect(x.send).not.toHaveBeenCalled();
    expect(x.s.actions.list(owner)).toHaveLength(0);
  },
);
test("a quoted original may be privately saved under a new title without being sent", async () => {
  const x = await setup();
  const draft = x.s.timeline.publish(owner, "draft", "Body of original");
  x.queue.push({ op: "save", title: "原稿", body: { kind: "message", id: draft.id, version: 1 } });
  await x.client.send({ requestId: "first", text: "保存为《原稿》", replyTo: draft.id });
  await x.s.idle(owner);
  const receipt = (await x.client.history(0)).messages.at(-1);
  const first = x.s.artifacts.list(owner)[0];
  x.queue.push({
    op: "save",
    title: "新稿",
    body: { kind: "document", artifactId: first.artifactId, version: first.version },
  });
  await x.client.send({ requestId: "another", text: "把这份另存为《新稿》", replyTo: receipt?.id });
  await x.s.idle(owner);
  const copy = x.s.artifacts.list(owner).find((item) => item.title === "新稿");
  expect(copy?.digest).toBe(first.digest);
  expect(copy?.artifactId).not.toBe(first.artifactId);
  expect(x.send).not.toHaveBeenCalled();
  expect(x.classify.mock.calls[1][0].documents.map((d) => d.title)).toEqual(["原稿"]);
});

test("a restriction composes with a request prefix, an addressee and a letter object", () => {
  for (const lead of ["", "请先把", "帮我把", "麻烦你暂时先将"]) {
    for (const object of ["邮件", "王老师那封", "王老师的邮件", "发给王老师的那封信"]) {
      for (const decision of ["取消", "暂停一下", "先停一下", "先不要发"]) {
        const text = `${lead}${object}${decision}。`;
        expect(defersMail(text), text).toBe(true);
        expect(defersMail(`他原话是“${text}”`), text).toBe(false);
      }
    }
    for (const object of ["邮件订阅", "这份私稿", "王老师的电话"])
      expect(defersMail(`${lead}${object}先停一下。`)).toBe(false);
  }
});

test.each([
  ["先别发了，只写一版材料。", true],
  ["写一封信，别发。", true],
  ["先暂停发送。", true],
  ["请把那封邮件取消。", true],
  ["请暂停这封邮件的发送。", true],
  ["那封邮件先暂停一下。", true],
  ["给王老师的那封邮件先暂停一下。", true],
  ["先暂停一下发送。", true],
  ["邮件暂时先别发。", true],
  ["王老师那封邮件先别发。", true],
  ["王老师的邮件先别发了。", true],
  ["先把发给王老师的那封邮件暂停一下。", true],
  ["请把刚才那封邮件先停一下。", true],
  ["请先把邮件取消。", true],
  ["王老师那封先不要发。", true],
  ["邮件先停一下。", true],
  ["帮我把给王老师的邮件先取消。", true],
  ["麻烦你暂时先将发给王老师的那一封信停一下吧。", true],
  ["请你帮我把刚才那封邮件的发送先暂停一下。", true],
  ["请先把邮件订阅取消。", false],
  ["请取消发给王老师的邮件订阅。", false],
  ["帮我先把这份私稿停一下，原邮件照常。", false],
  ["请先把《王老师的邮件先别发了》收录到书单。", false],
  ["他原话是‘请先把邮件取消。’", false],
  ["请先帮我把王老师的电话挂断。", false],
  ["麻烦你将给王老师的那封邮件先撤回一下吧。", true],
  ["王老师的那封邮件先取消吧。", true],
  ["他原话是‘请把那封邮件取消’。", false],
  ["他原话是“先暂停发送”。", false],
  ["请暂停一下邮件订阅。", false],
  ["这份私稿先暂停一下，原邮件照常。", false],
  ["请讲讲《先暂停一下发送》这本书。", false],
  ["先别给王老师发了，只写一版。", true],
  ["请不要把那封邮件发出去。", true],
  ["先不要给王老师寄这封信。", true],
  ["先别把那封信发给王老师。", true],
  ["他原话是“先别给王老师发”。", false],
  ["先别给王老师发言稿打分。", false],
  ["先别给王小发打电话。", false],
  ["别替王小发问好。", false],
  ["请给王老师的那封信先不要寄。", true],
  ["先别给王小发发邮件。", true],
  ["给王老师的那封邮件先别发。", true],
  ["先暂停给王老师的那封邮件。", true],
  ["请取消给王老师的邮件。", true],
  ["那封给王老师的信先撤回吧。", true],
  ["那封邮件先取消。", true],
  ["取消邮件订阅。", false],
  ["他原话是“取消给王老师的邮件”。", false],
  ["那封给王老师的邮件先不要发了。", true],
  ["先别把《周报》发给王老师。", true],
  ["先不要把这段文字发布到网上。", false],
  ["先别投，只写一版材料。", true],
  ["只写一版，先不要再寄了。", true],
  ["谢谢。", false],
  ["他原话是“先别发了，只写一版材料。”", false],
  ["再讲讲《先暂停发送》这篇文章。", false],
  ["这份私稿别发，原邮件照常。", false],
] as const)(
  "intake protects earlier mail despite an unrelated classification: %s",
  async (text, hold) => {
    let ready = false;
    const x = await setup({ satisfied: () => ready });
    x.queue.push({ op: "compose-send", draft: "Original", recipient, when: "审核通过" });
    const [request] = x.s.receive(x.batch("审核通过后，写好就发给王老师。"));
    await x.s.idle(owner);
    expect(x.s.mail?.result(owner, request.id)?.state).toBe("ready");
    ready = true;
    x.queue.push({ op: "conversation", pending: "unrelated" });
    await x.client.send({ requestId: "decision", text });
    await x.s.idle(owner);
    expect(x.conversation).toHaveBeenCalledOnce();
    await x.s.mail?.submit(owner, request.id);
    expect.soft(defersMail(text)).toBe(hold);
    expect(x.send).toHaveBeenCalledTimes(Number(!hold));
    if (hold) {
      expect(x.s.mail?.result(owner, request.id)?.state).toBe("ready");
      x.queue.push({ op: "resume", request: request.id });
      await x.client.send({
        requestId: "resume",
        text: "原邮件按原条件继续发。",
        replyTo: request.id,
      });
      await x.s.idle(owner);
      expect(x.send).toHaveBeenCalledOnce();
    }
  },
);

test.each([
  "先别给王老师发了，只写一版材料。",
  "请把那封邮件取消。",
  "给王老师的那封邮件先暂停一下。",
])("a later chat in the same page cannot undo %s or block a fresh draft", async (text) => {
  let ready = false;
  const x = await setup({ satisfied: () => ready }, 5000, async () => ({ pending: "unrelated" }));
  x.queue.push({ op: "compose-send", draft: "Original", recipient, when: "通过" });
  const [request] = x.s.receive(x.batch("通过后写好发给王老师。"));
  await x.s.idle(owner);
  const id = x.s.mail?.result(owner, request.id)?.actionId;
  if (!id) throw Error("Missing action");
  ready = true;
  x.queue.push({ op: "conversation", pending: "unrelated" });
  x.s.receive(x.batch(text, "谢谢。"));
  expect(x.s.actions.pauseReason(owner, id)).toBe("specific instruction unresolved");
  await x.s.idle(owner);
  x.queue.push({ op: "compose", draft: "Private only", pending: "unrelated" });
  x.s.receive(x.batch("写一封信，别发。"));
  await x.s.idle(owner);
  expect(x.s.timeline.page(owner, 0).messages.at(-1)?.text).toBe("Private only");
  await x.s.mail?.submit(owner, request.id);
  expect(x.send).not.toHaveBeenCalled();
  x.queue.push({
    op: "compose-send",
    draft: "Requested separately",
    recipient,
    pending: "unrelated",
  });
  x.s.receive(x.batch("给王老师写好就发。"));
  await x.s.idle(owner);
  expect(x.send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ body: "Requested separately" }),
    expect.any(AbortSignal),
  );
  expect(x.s.actions.pauseReason(owner, id)).toBe("specific instruction unresolved");
});

test.each(
  (["supply-recipient", "clarify"] as const).flatMap((op) =>
    (["chat", "lookalike", "corrected", "question", "request", "none"] as const).map(
      (reference) => ({ op, reference }),
    ),
  ),
)(
  "a recipient answer belongs to the pending question: $op / $reference",
  async ({ op, reference }) => {
    const x = await setup();
    const old = x.s.timeline.publish(owner, "chat", "你之前说的授课老师是哪位？");
    const clarify = op === "clarify";
    if (clarify)
      x.contacts.push({ ...teacher, id: "net", qualifier: "网络", address: "net@example.invalid" });
    x.queue.push({
      op: "compose-send",
      draft: "Pinned",
      recipient: clarify ? recipient : undefined,
    });
    const [request] = x.s.receive(x.batch(clarify ? "写好就发给王老师。" : "写好就发。"));
    await x.s.idle(owner);
    expect(x.s.mail?.result(owner, request.id)?.state).toBe("needs-recipient");
    const question = x.s.timeline.page(owner, 0).messages.at(-1);
    if (!question) throw Error("Missing question");
    const ids = {
      chat: old.id,
      lookalike:
        reference === "lookalike"
          ? x.s.timeline.publish(owner, "lookalike", question.text, "status", request.id).id
          : undefined,
      corrected: question.id,
      question: question.id,
      request: request.id,
      none: undefined,
    };
    if (reference === "corrected")
      x.s.timeline.publish(owner, "correct-question", "Changed", "correction", question.id);
    x.queue.push(
      clarify
        ? { op, request: request.id, qualifier: "数据库" }
        : { op, request: request.id, recipient },
    );
    await x.client.send({
      requestId: "answer",
      text: clarify ? "教数据库的那位。" : "王老师。",
      replyTo: ids[reference],
    });
    await x.s.idle(owner);
    const allowed = ["question", "request", "none"].includes(reference);
    expect(x.send).toHaveBeenCalledTimes(Number(allowed));
    expect(x.s.actions.list(owner)).toHaveLength(Number(allowed));
    expect(x.classify.mock.calls.at(-1)?.[0].clarification?.request).toBe(
      allowed ? request.id : undefined,
    );
    if (allowed)
      expect(x.send).toHaveBeenCalledWith(
        expect.objectContaining({ body: "Pinned", to: teacher.address }),
        expect.any(AbortSignal),
      );
  },
);
