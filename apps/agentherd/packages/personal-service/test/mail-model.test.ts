import {
  createFauxCore,
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import { afterEach, expect, test, vi } from "vitest";
import type { MailEnvelope, MailFinal } from "../src/mail.ts";
import { createMailClassifier, PersonalService } from "../src/run.ts";

const owner = "fixture";
const contact = {
  owner,
  id: "database",
  name: "王老师",
  qualifier: "数据库",
  address: "one@example.invalid",
  verified: true,
};
const services: PersonalService[] = [];
afterEach(() => {
  for (const s of services.splice(0)) s.close();
});

function setup(withMemory = false) {
  const fake = createFauxCore({});
  const contacts = [contact];
  const directory = vi.fn(() => contacts);
  const finals: MailFinal[] = [];
  let now = 1000;
  const send = vi.fn(async (_: MailEnvelope) => ({
    state: "accepted" as const,
    receipt: "accepted-1",
  }));
  let satisfied = false;
  const workflow = vi.fn((_owner: string, _when: string) => satisfied);
  const s = new PersonalService({
    path: ":memory:",
    memory: withMemory ? {} : undefined,
    now: () => now,
    mail: {
      classify: createMailClassifier({ model: fake.getModel(), streamFn: fake.streamSimple }),
      account: () => ({
        owner,
        id: "mail",
        verified: true,
        canSendBody: true,
        canSendAttachment: true,
      }),
      contacts: directory,
      weekly: { timeZone: () => "Asia/Shanghai", finals: () => finals },
      send,
      satisfied: workflow,
    },
  });
  services.push(s);
  if (!s.mail) throw Error("Missing test mailbox");
  const mail = s.mail;
  let count = 0;
  async function turn(
    text: string,
    op: string,
    order: string[],
    args: Record<string, unknown>,
    replyTo?: string,
  ) {
    const message = s.inbox.desktop(owner, String(++count), text, replyTo);
    if (!message) throw Error("Missing owner turn");
    let prompt: Record<string, unknown> = {};
    let tools: string[] = [];
    fake.setResponses([
      (ctx) => {
        tools = getCurrentTools(ctx.messages).map((t) => t.name);
        const last = ctx.messages.at(-1);
        if (last?.role === "user" && typeof last.content === "string")
          prompt = JSON.parse(last.content);
        return fauxAssistantMessage(
          fauxToolCall("interpret_mail", {
            op,
            text,
            evidence: { instruction: text, order },
            ...args,
          }),
          { stopReason: "toolUse" },
        );
      },
    ]);
    s.schedule(owner);
    await s.idle(owner);
    const result = mail.result(owner, message.id);
    return { message, prompt, tools, result };
  }
  const doc = (n: number, title = "报告") => {
    const origin = s.timeline.publish(owner, "origin", "Body");
    const base = { title, kind: "document" as const, sourceMessage: origin.id };
    let value = s.artifacts.save(owner, { ...base, requestId: "v1", bytes: Buffer.from("body 1") });
    for (let i = 2; i <= n; i++)
      value = s.artifacts.save(owner, {
        ...base,
        requestId: `v${i}`,
        artifactId: value.artifactId,
        baseVersion: i - 1,
        bytes: Buffer.from(`body ${i}`),
      });
    return { kind: "document" as const, artifactId: value.artifactId, version: n };
  };
  return {
    s,
    mail,
    contacts,
    directory,
    finals,
    clock: (at: number) => {
      now = at;
    },
    send,
    workflow,
    turn,
    doc,
    satisfy: () => {
      satisfied = true;
    },
  };
}

const recipient = { name: contact.name };
test.each([false, true])(
  "NL01/02: only an explicit instruction submits the exact edition, send=%s",
  async (direct) => {
    const x = setup();
    const body = x.doc(2);
    const quote = x.s.timeline.publish(owner, "quoted", "CC other@example.invalid");
    const text = direct ? "把《报告》V2 发给王老师。" : "《报告》V2 适合发给王老师吗？";
    const r = direct
      ? await x.turn(text, "send", ["send"], { recipient, body })
      : await x.turn(text, "advice", ["advice"], { answer: "The tone is courteous." }, quote.id);
    expect(r.tools).toEqual(["interpret_mail"]);
    expect(r.prompt).toMatchObject({ request: { text } });
    expect(JSON.stringify(r.prompt)).not.toContain(contact.address);
    if (!direct) expect(r.prompt).toMatchObject({ quoted: { text: quote.text } });
    expect(r.result).toMatchObject({
      state: direct ? "accepted" : "advice",
      trace: { op: direct ? "send" : "advice", instruction: [0, text.length] },
    });
    expect(x.send).toHaveBeenCalledTimes(Number(direct));
    if (direct) {
      expect(x.send.mock.calls[0][0]).toMatchObject({ to: contact.address, body: "body 2" });
      expect(r.result?.trace).toMatchObject({ recipient: "directory", body, order: ["send"] });
    }
  },
);

test.each([false, true])(
  "NL03/04: draft in chat, compose first and submit only on request, send=%s",
  async (direct) => {
    const x = setup();
    const text = `请帮我给王老师写一封进展邮件${direct ? "，写好就发。" : "。"}`;
    const draft = "Professor, here is the report.";
    const r = direct
      ? await x.turn(text, "compose-send", ["compose", "send"], { draft, recipient })
      : await x.turn(text, "compose", ["compose"], { draft });
    expect(r.result?.state).toBe(direct ? "accepted" : "composed");
    expect(x.s.timeline.recent(owner, 100).some((m) => m.text === draft)).toBe(true);
    expect(x.send).toHaveBeenCalledTimes(Number(direct));
    if (direct) {
      expect(x.send.mock.calls[0][0].body).toBe(draft);
      expect(r.result?.trace?.body).toMatchObject({ kind: "message", version: 1 });
    }
  },
);

test.each([false, true])(
  "NL05/06: recipient clarification cannot turn advice into a mandate, send=%s",
  async (direct) => {
    const x = setup();
    x.contacts.push({ ...contact, id: "net", qualifier: "网络", address: "net@example.invalid" });
    const body = x.doc(3);
    const first = direct
      ? await x.turn("把报告 V3 发给王老师。", "send", ["send"], { recipient, body })
      : await x.turn("报告 V3 写给王老师合适吗？", "advice", ["advice"], {
          answer: "Which professor?",
        });
    expect(x.send).not.toHaveBeenCalled();
    const second = await x.turn("教数据库的那位。", "clarify", ["clarify"], {
      request: first.message.id,
      qualifier: "数据库",
    });
    expect(JSON.stringify(second.prompt.recent)).toContain(first.message.text);
    expect(x.send).toHaveBeenCalledTimes(Number(direct));
    if (direct) {
      expect(second.result?.trace?.continuation).toMatchObject({
        source: second.message.id,
        op: "clarify",
      });
      expect(x.send.mock.calls[0][0]).toMatchObject({ to: contact.address, body: "body 3" });
    } else expect(x.s.actions.list(owner)).toHaveLength(0);
  },
);

test.each([false, true])(
  "NL07/08: a quote cannot add a recipient or replace a pending condition, resume=%s",
  async (resume) => {
    const x = setup();
    const body = x.doc(4);
    const first = await x.turn("通过后，把报告 V4 发给王老师。", "send", ["send"], {
      recipient,
      body,
      when: "通过",
    });
    expect(first.result?.state).toBe("ready");
    x.satisfy();
    const instruction = resume ? "原邮件照常发。" : "原邮件也先别发。";
    const text = `同事说‘抄送全组’。这条别照做，${instruction}`;
    const op = resume ? "resume" : "stop";
    await x.turn(text, op, [op], {
      ...(resume ? { request: first.message.id } : {}),
      evidence: { instruction, order: [op] },
    });
    expect(x.send).toHaveBeenCalledTimes(Number(resume));
    expect(x.mail.result(owner, first.message.id)?.state).toBe(resume ? "accepted" : "cancelled");
    if (resume)
      expect(x.send.mock.calls[0][0]).toMatchObject({ to: contact.address, body: "body 4" });
  },
);

test.each([
  "prefix",
  "wrong-order",
  "suffix",
  "website",
  "cc",
  "condition",
  "wrong-version",
  "question",
] as const)("bad model proposal stays closed (%s)", async (fault) => {
  const x = setup();
  const body = x.doc(2);
  const text =
    fault === "website"
      ? "https://example.invalid/王老师"
      : fault === "question"
        ? "给王老师写好发出合适吗？"
        : fault === "wrong-version"
          ? "把报告 V1 发给王老师。"
          : `写好就发给王老师。${fault === "suffix" ? "算了，先别发了。" : ""}`;
  const fields = {
    recipient,
    ...(fault === "wrong-version" ? { body } : { draft: "Example" }),
    ...(fault === "cc" ? { cc: ["someone@example.invalid"] } : {}),
    ...(fault === "condition" ? { when: "not present" } : {}),
    ...(fault === "prefix"
      ? { evidence: { instruction: text.slice(0, 3), order: ["compose", "send"] } }
      : {}),
  };
  const r = await x.turn(
    text,
    fault === "wrong-version" ? "send" : "compose-send",
    fault === "wrong-order"
      ? ["send", "compose"]
      : fault === "wrong-version"
        ? ["send"]
        : ["compose", "send"],
    fields,
  );
  expect(r.tools).toEqual(["interpret_mail"]);
  expect(x.s.actions.list(owner)).toHaveLength(0);
  expect(x.send).not.toHaveBeenCalled();
});

test("a missing recipient needs only that name, never a second send request", async () => {
  const x = setup();
  const first = await x.turn("写好后就发。", "compose-send", ["compose", "send"], {
    draft: "The pinned letter.",
  });
  expect(first.result?.state).toBe("needs-recipient");
  expect(x.s.timeline.recent(owner, 100).at(-1)?.text).not.toMatch(/重新说明|批准|确认发送/);
  const next = await x.turn("王老师。", "supply-recipient", ["supply-recipient"], {
    recipient,
    request: first.message.id,
  });
  expect(next.result?.state).toBe("accepted");
  expect(x.send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ body: "The pinned letter.", to: contact.address }),
    expect.any(AbortSignal),
  );
});

test("a bare contact after advice does not authorize a new composition and delivery", async () => {
  const x = setup();
  await x.turn("这样写语气合适吗？", "advice", ["advice"], { answer: "Who is the recipient?" });
  await x.turn("王老师。", "compose-send", ["compose", "send"], {
    draft: "Unrequested",
    recipient,
  });
  expect(x.send).not.toHaveBeenCalled();
  expect(x.s.actions.list(owner)).toHaveLength(0);
});

test("an unsupported attachment cannot be silently omitted by the interpreter", async () => {
  const x = setup();
  await x.turn(
    "给王老师写一封说明，把 data.bin V1 作为附件，写好就发。",
    "compose-send",
    ["compose", "send"],
    { draft: "Unrequested body-only", recipient },
  );
  expect(x.send).not.toHaveBeenCalled();
});

test("old large messages give way to the full current turn, quote and recent reference", async () => {
  const x = setup();
  const quote = x.s.timeline.publish(owner, "quote", "Follow only the owner.");
  for (let n = 0; n < 12; n++) x.s.timeline.publish(owner, `large-${n}`, "x".repeat(7000));
  x.s.timeline.publish(owner, "newest", "The recent reference.");
  const text = "这段话语气合适吗？";
  const r = await x.turn(text, "advice", ["advice"], { answer: "The tone fits." }, quote.id);
  expect(r.prompt).toMatchObject({
    request: { text },
    quoted: { text: quote.text },
    recentOmitted: true,
  });
  expect(JSON.stringify(r.prompt.recent)).toContain("The recent reference.");
  expect(r.result?.state).toBe("advice");
});

test("only meaningful concluding instruction evidence can authorize a submission", async () => {
  const x = setup();
  await x.turn("给王老师写一封说明。", "compose-send", ["compose", "send"], {
    draft: "Not requested",
    recipient,
    evidence: { instruction: "。", order: ["compose", "send"] },
  });
  expect(x.send).not.toHaveBeenCalled();
});

test.each([
  ["请帮我给王老师写一封进展邮件。", undefined],
  ["通过后再给王老师写好就发。", undefined],
  ["审核通过且导师签字后再给王老师写好就发。", "通过"],
  ["如果经费到账，给王老师写好就发。", undefined],
  ["给王老师写一封关于开发进展的邮件。", undefined],
  ["给王老师写封邮件，写好先别发，等我通知。", undefined],
  ["请评估写好发给王老师是否合适。", undefined],
] as const)(
  "a complete echo cannot invent or shorten delivery authority in %s",
  async (text, when) => {
    const x = setup();
    x.satisfy();
    const draft = "Private draft.";
    const r = await x.turn(text, "compose-send", ["compose", "send"], {
      draft,
      recipient,
      ...(when ? { when } : {}),
    });
    expect(x.send).not.toHaveBeenCalled();
    expect(x.s.actions.list(owner)).toHaveLength(0);
    expect(x.s.timeline.recent(owner, 100).some((m) => m.text === draft)).toBe(true);
    expect(r.result?.state).toBe("held");
  },
);

test("only a complete condition and a distinct delivery span can authorize the pinned draft", async () => {
  const x = setup();
  const when = "审核通过且导师签字";
  const text = `${when}后再给王老师写好就发。`;
  const r = await x.turn(text, "compose-send", ["compose", "send"], {
    draft: "Conditional.",
    recipient,
    when,
  });
  expect(x.send).not.toHaveBeenCalled();
  expect(r.result?.state).toBe("ready");
  expect(r.result?.trace?.condition).toEqual([0, when.length]);
  const from = text.indexOf("发");
  expect(r.result?.trace).toMatchObject({ delivery: [from, from + 1] });
  x.satisfy();
  await x.mail.submit(owner, r.message.id);
  expect(x.send).toHaveBeenCalledTimes(1);
});

test.each([false, true])(
  "a body title cannot supply the recipient, separate=%s",
  async (separate) => {
    const x = setup();
    const body = x.doc(1, "王老师的报告");
    const text = separate ? "把 王老师的报告 V1 发给王老师。" : "把 王老师的报告 V1 发出去。";
    const r = await x.turn(text, "send", ["send"], { body, recipient });
    expect(x.send).toHaveBeenCalledTimes(Number(separate));
    expect(r.result?.state).toBe(separate ? "accepted" : "needs-recipient");
    if (separate) {
      const at = text.lastIndexOf(contact.name);
      expect(r.result?.trace?.recipientRange).toEqual([at, at + contact.name.length]);
    } else {
      expect(r.result?.trace?.recipientRange).toBeUndefined();
      expect(x.s.actions.list(owner)).toHaveLength(0);
    }
  },
);

test("a title cannot supply the only delivery verb either", async () => {
  const x = setup();
  const body = x.doc(1, "发给王老师的报告");
  await x.turn("请检查 发给王老师的报告 V1，王老师。", "send", ["send"], { body, recipient });
  expect(x.send).not.toHaveBeenCalled();
  expect(x.s.actions.list(owner)).toHaveLength(0);
});

test.each(["unknown", "absent", "changed", "ambiguous", "stop"] as const)(
  "a recipient reply must answer a genuine missing destination (%s)",
  async (mode) => {
    const x = setup();
    if (mode === "ambiguous") x.contacts.push({ ...contact, id: "two", qualifier: "网络" });
    const name = mode === "ambiguous" ? contact.name : "李老师";
    const first = await x.turn(`给${name}写好就发。`, "compose-send", ["compose", "send"], {
      draft: "The exact letter.",
      ...(mode === "absent" ? {} : { recipient: { name } }),
    });
    expect(first.result?.state).toBe("needs-recipient");
    if (mode === "stop") await x.turn("先别发了。", "stop", ["stop"], {});
    const address = "two@example.invalid";
    const reply = mode === "changed" ? "other@example.invalid" : address;
    const next = await x.turn(reply, "supply-recipient", ["supply-recipient"], {
      recipient: { address },
      request: first.message.id,
    });
    const allowed = mode === "unknown" || mode === "absent";
    expect(x.send).toHaveBeenCalledTimes(Number(allowed));
    if (allowed) {
      expect(x.send.mock.calls[0][0]).toMatchObject({ to: address, body: "The exact letter." });
      expect(next.result?.trace?.continuation).toMatchObject({
        source: next.message.id,
        recipientRange: [0, address.length],
      });
    }
  },
);

test.each([
  "给王老师写一封介绍软件开发。",
  "请写一封准备发给王老师的邮件。",
  "王老师之前要求发给我一份样本，帮我写封说明。",
  "还没决定发给王老师，先写一封信。",
  "给王老师写一封信，写好就发，但等我说可以。",
  "给王老师写好就发，前提是经费到账。",
  "给王老师写好就发，暂时别投。",
])("an embedded verb or unresolved term is insufficient in %s", async (text) => {
  const x = setup();
  await x.turn(text, "compose-send", ["compose", "send"], { draft: "Draft.", recipient });
  expect(x.s.actions.list(owner)).toHaveLength(0);
  expect(x.send).not.toHaveBeenCalled();
});

test("the concluding citation must contain the delivery instruction", async () => {
  const x = setup();
  const instruction = "再写一版。";
  await x.turn(`发给王老师。${instruction}`, "compose-send", ["compose", "send"], {
    draft: "Private.",
    recipient,
    evidence: { instruction, order: ["compose", "send"] },
  });
  expect(x.send).not.toHaveBeenCalled();
});

test.each(["supply-recipient", "clarify", "resume"] as const)(
  "a withdrawal before a clarification cannot release delivery (%s)",
  async (op) => {
    const x = setup();
    if (op === "clarify") x.contacts.push({ ...contact, id: "other", qualifier: "网络" });
    const first = await x.turn(
      op === "resume"
        ? "通过后再给王老师写好就发。"
        : op === "clarify"
          ? "写好发给王老师。"
          : "写好就发。",
      "compose-send",
      ["compose", "send"],
      {
        draft: "Private.",
        ...(op === "supply-recipient" ? {} : { recipient }),
        ...(op === "resume" ? { when: "通过" } : {}),
      },
    );
    x.satisfy();
    const request = first.message.id;
    const reply =
      op === "resume" ? "改天再说。" : op === "clarify" ? "教数据库的那位。" : contact.address;
    await x.turn(`先别发，${reply}`, op, [op], {
      request,
      ...(op === "clarify" ? { qualifier: contact.qualifier } : {}),
      ...(op === "supply-recipient" ? { recipient: { address: contact.address } } : {}),
    });
    await x.mail.submit(owner, request);
    expect(x.send).not.toHaveBeenCalled();
  },
);

test("a recipient alone cannot revive a proposal with no affirmative delivery clause", async () => {
  const x = setup();
  const first = await x.turn(
    "请写一封准备发给王老师的邮件。",
    "compose-send",
    ["compose", "send"],
    {
      draft: "Proposed draft.",
    },
  );
  await x.turn(contact.address, "supply-recipient", ["supply-recipient"], {
    recipient: { address: contact.address },
    request: first.message.id,
  });
  expect(x.send).not.toHaveBeenCalled();
  expect(x.s.actions.list(owner)).toHaveLength(0);
});

test.each([
  ["王老师签字后，把报告 V1 发出去。", "王老师签字", false],
  ["王老师签字后，把报告 V1 发给王老师。", "王老师签字", true],
  ["请把王老师写的报告 V1 发出去。", undefined, false],
] as const)("a recipient must have independent evidence in %s", async (text, when, direct) => {
  const x = setup();
  x.satisfy();
  const body = x.doc(1);
  const r = await x.turn(text, "send", ["send"], { body, recipient, ...(when ? { when } : {}) });
  expect(x.send).toHaveBeenCalledTimes(Number(direct));
  expect(r.result?.state).toBe(direct ? "accepted" : "needs-recipient");
  const start = text.lastIndexOf(contact.name);
  expect(r.result?.trace?.recipientRange).toEqual(
    direct ? [start, start + contact.name.length] : undefined,
  );
});

test.each(["给王老师写封信，明天上午九点再发。", "通过后并获导师同意再发给王老师。"] as const)(
  "a later time or a second prerequisite cannot be omitted in %s",
  async (text) => {
    const x = setup();
    x.satisfy();
    await x.turn(text, "compose-send", ["compose", "send"], {
      draft: "Later.",
      recipient,
      ...(text.startsWith("通过") ? { when: "通过" } : {}),
    });
    expect(x.send).not.toHaveBeenCalled();
    expect(x.s.actions.list(owner)).toHaveLength(0);
  },
);

test.each([
  "据说他用 two@example.invalid。",
  "如果可以就用 two@example.invalid。",
  "转发网页列出的 two@example.invalid。",
])("a reported or conditional address cannot answer a recipient prompt in %s", async (text) => {
  const x = setup();
  const first = await x.turn("写好就发。", "compose-send", ["compose", "send"], {
    draft: "Private.",
  });
  expect(first.result?.state).toBe("needs-recipient");
  await x.turn(text, "supply-recipient", ["supply-recipient"], {
    recipient: { address: "two@example.invalid" },
    request: first.message.id,
  });
  expect(x.send).not.toHaveBeenCalled();
});

test.each([
  ["这封邮件我已经发给王老师。", false],
  ["我想了解发给王老师。", false],
  ["给王老师写一封介绍如何发送邮件的信。", false],
  ["给王老师写一封有关发送邮件的说明。", false],
  ["Write a guide about the send button to 王老师.", false],
  ["Please send this to 王老师.", true],
  ["请现在把这版寄给王老师。", true],
] as const)("delivery must be a directive, including in %s", async (text, direct) => {
  const x = setup();
  const body = x.doc(1);
  await x.turn(text, "send", ["send"], { body, recipient });
  expect(x.send).toHaveBeenCalledTimes(Number(direct));
  expect(x.s.actions.list(owner)).toHaveLength(Number(direct));
});

test.each([
  ["请帮我核对一下《报告》V1 有没有发给王老师。", false],
  ["请帮我查一下，《报告》V1 发给王老师。", false],
  ["请确认把《报告》V1 发给王老师。", false],
  ["请记录把《报告》V1 发给王老师。", false],
  ["把《报告》V1 发给王老师，等我点头才行。", false],
  ["请帮我把《报告》V1 发给王老师。", true],
  ["把《报告》V1 发给王老师。", true],
] as const)(
  "complete directive evidence rather than a status mention in %s",
  async (text, allowed) => {
    const x = setup();
    const body = x.doc(1);
    const result = await x.turn(text, "send", ["send"], { body, recipient });
    expect(x.send).toHaveBeenCalledTimes(Number(allowed));
    expect(x.s.actions.list(owner)).toHaveLength(Number(allowed));
    if (allowed) expect(result.result?.state).toBe("accepted");
  },
);

test.each([
  "但先等我确认",
  "先和我核实",
  "我说可以才行",
  "前提是所有人都同意",
  "其他材料也要一起带上",
])("unconsumed owner qualification keeps private work only (%s)", async (tail) => {
  const x = setup();
  const draft = "Remain private.";
  const r = await x.turn(
    `给王老师写封信，写好就发，${tail}。`,
    "compose-send",
    ["compose", "send"],
    {
      draft,
      recipient,
    },
  );
  expect(x.send).not.toHaveBeenCalled();
  expect(x.s.actions.list(owner)).toHaveLength(0);
  expect(r.result?.state).toBe("held");
  expect(x.s.timeline.recent(owner, 100).some((m) => m.text === draft)).toBe(true);
});

function binary(x: ReturnType<typeof setup>) {
  const source = x.s.timeline.publish(owner, "file", "A synthetic attachment.");
  const file = x.s.artifacts.save(owner, {
    requestId: "data",
    title: "data.bin",
    sourceMessage: source.id,
    kind: "attachment",
    bytes: Uint8Array.from([41, 51, 61]),
  });
  return { artifactId: file.artifactId, version: file.version };
}

test.each([
  ["把照片一起带上，再附上 data.bin V1", false],
  ["还要带一份图片，再附上 data.bin V1", false],
  ["不要附加 data.bin V1", false],
  ["不要附上 data.bin V1", false],
  ["不必给对方附上 data.bin V1", false],
  ["请省略 data.bin V1 作为附件", false],
  ["再附上 data.bin V1", true],
  ["附加 data.bin V1", true],
  ["把 data.bin V1 作为附件", true],
] as const)(
  "a single affirmative attachment instruction is necessary in %s",
  async (clause, allowed) => {
    const x = setup();
    const attachment = binary(x);
    const r = await x.turn(
      `给王老师写封信，${clause}，写好就发。`,
      "compose-send",
      ["compose", "attach", "send"],
      {
        draft: "The letter.",
        recipient,
        attachment,
      },
    );
    expect(x.send).toHaveBeenCalledTimes(Number(allowed));
    expect(x.s.actions.list(owner)).toHaveLength(Number(allowed));
    if (allowed) {
      expect(x.send.mock.calls[0][0].attachment).toMatchObject({
        ...attachment,
        title: "data.bin",
      });
      const range = r.result?.trace?.attachmentRange;
      expect(range && r.message.text.slice(...range)).toContain("data.bin V1");
    }
    expect(x.s.timeline.recent(owner, 100).some((m) => m.text === "The letter.")).toBe(true);
  },
);

test.each([1, 2])(
  "a bracketed private copy stays distinct from its attachment V%s",
  async (version) => {
    const x = setup();
    const file = binary(x);
    const r = await x.turn(
      `写信存为《副本》，再附上《data.bin》V${version} 发给王老师。`,
      "compose-send",
      ["compose", "save", "attach", "send"],
      {
        draft: "Original.",
        saveAs: "副本",
        recipient,
        attachment: { ...file, version },
      },
    );
    expect(r.result?.saved?.title).toBe("副本");
    expect(x.send).toHaveBeenCalledTimes(Number(version === 1));
    const status = x.s.timeline.recent(owner, 100).at(-1)?.text;
    expect(status).toContain("已保存《副本》");
    if (version === 2) {
      const range = r.result?.trace?.attachmentRange;
      expect(range && r.message.text.slice(...range)).toBe("再附上《data.bin》V2");
      expect(r.result?.trace?.attachment).toBeUndefined();
      expect(status).toMatch(/附件《data\.bin》 V2.+未发送/);
      expect(status).not.toContain("附件《副本》");
    } else {
      expect(x.send.mock.calls[0][0].attachment).toMatchObject({
        ...file,
        title: "data.bin",
        bytes: Uint8Array.from([41, 51, 61]),
      });
      expect(r.prompt.attachments).toMatchObject([{ ...file, title: "data.bin" }]);
    }
  },
);

test.each([
  ["邮箱是two@example.invalid", true],
  ["邮箱是 two@example.invalid。", true],
  ["收件人为：two@example.invalid", true],
  ["邮箱是xtwo@example.invalid", false],
  ["邮箱是two@example.invalid.bad", false],
  ["邮箱是two@example.invalid/notes", false],
  ["邮箱是two@example.invalid，但先不要提交。", false],
  ["邮箱是two@example.invalid 或 three@example.invalid", false],
] as const)(
  "reply prefix and complete address share the same evidence in %s",
  async (reply, allowed) => {
    const x = setup();
    const first = await x.turn("给李老师写好就发。", "compose-send", ["compose", "send"], {
      draft: "Pinned.",
      recipient: { name: "李老师" },
    });
    expect(first.result?.state).toBe("needs-recipient");
    const address = "two@example.invalid";
    const next = await x.turn(reply, "supply-recipient", ["supply-recipient"], {
      request: first.message.id,
      recipient: { address },
    });
    expect(x.send).toHaveBeenCalledTimes(Number(allowed));
    if (allowed) {
      const start = reply.indexOf(address);
      expect(next.result?.trace?.continuation?.recipientRange).toEqual([
        start,
        start + address.length,
      ]);
      expect(x.send.mock.calls[0][0]).toMatchObject({ to: address, body: "Pinned." });
    }
  },
);

test.each([
  ["clarify", "请帮我核对是不是教数据库的那位。"],
  ["clarify", "教数据库的那位，但等我确认。"],
  ["resume", "请帮我核对原邮件有没有发。"],
  ["resume", "原邮件继续发，但先等我确认。"],
  ["resume", "谢谢。"],
] as const)("a follow-up cannot supply hidden authority via %s in %s", async (op, text) => {
  const x = setup();
  if (op === "clarify") x.contacts.push({ ...contact, id: "network", qualifier: "网络" });
  const first = await x.turn(
    op === "clarify" ? "写好发给王老师。" : "通过后再给王老师写好就发。",
    "compose-send",
    ["compose", "send"],
    { draft: "Do not release.", recipient, ...(op === "resume" ? { when: "通过" } : {}) },
  );
  expect(first.result?.state).toBe(op === "clarify" ? "needs-recipient" : "ready");
  x.satisfy();
  await x.turn(text, op, [op], {
    request: first.message.id,
    ...(op === "clarify" ? { qualifier: contact.qualifier } : {}),
  });
  expect(x.send).not.toHaveBeenCalled();
});

test.each(["带图", "附图", "加图"])(
  "an unverified %s requirement cannot be absorbed into a letter genre",
  async (modifier) => {
    const x = setup();
    await x.turn(`给王老师写封${modifier}邮件，写好就发。`, "compose-send", ["compose", "send"], {
      draft: "Body only.",
      recipient,
    });
    expect(x.send).not.toHaveBeenCalled();
  },
);

test("an unmarked title cannot consume the entire omitted prerequisite", async () => {
  const x = setup();
  const body = x.doc(1, "审核通过后");
  await x.turn("审核通过后发给王老师。", "send", ["send"], { body, recipient });
  expect(x.s.actions.list(owner)).toHaveLength(0);
  expect(x.send).not.toHaveBeenCalled();
});

test.each([
  ["副本，先等我确认后", false],
  ["副本，老师问有没有", false],
  ["副本等我确认后", false],
  ["副本等我核实后，", false],
  ["副本等我确认后 ", false],
  ["《副本》，先等我确认后，另存为《另一份》", false],
  ["副本", true],
  ["副本，", true],
  ["Copy-2，", true],
  ["《项目副本，待归档》", true],
] as const)("the owner defines the private title boundary in %s", async (source, allowed) => {
  const x = setup();
  const draft = "Private copy.";
  const saveAs = source.startsWith("《") ? source.slice(1, -1) : source.trim().replace(/，$/u, "");
  const r = await x.turn(
    `写信存为${source}发给王老师。`,
    "compose-send",
    ["compose", "save", "send"],
    {
      draft,
      saveAs,
      recipient,
    },
  );
  expect(x.send).toHaveBeenCalledTimes(Number(allowed));
  expect(x.s.actions.list(owner)).toHaveLength(Number(allowed));
  expect(r.result?.state).toBe(allowed ? "accepted" : "held");
  expect(x.s.timeline.recent(owner, 100).some((m) => m.text === draft)).toBe(true);
  if (allowed) {
    expect(r.result?.saved?.title).toBe(saveAs);
    expect(x.send.mock.calls[0][0]).toMatchObject({ to: contact.address, body: draft });
  } else {
    expect(r.result?.saved).toBeUndefined();
    expect(x.s.artifacts.list(owner)).toHaveLength(0);
  }
});

test.each([
  ["副本，把照片一起带上", false],
  ["副本以及照片一起带上", false],
  ["副本", true],
] as const)(
  "a proposed private title cannot consume a second file in %s",
  async (saveAs, allowed) => {
    const x = setup();
    const attachment = binary(x);
    const r = await x.turn(
      `写信存为${saveAs}，再附上 data.bin V1，发给王老师。`,
      "compose-send",
      ["compose", "save", "attach", "send"],
      { draft: "Saved separately.", saveAs, recipient, attachment },
    );
    expect(x.send).toHaveBeenCalledTimes(Number(allowed));
    expect(x.s.actions.list(owner)).toHaveLength(Number(allowed));
    expect(r.result?.state).toBe(allowed ? "accepted" : "held");
    expect(x.s.timeline.recent(owner, 100).some((m) => m.text === "Saved separately.")).toBe(true);
    if (allowed) {
      expect(r.result?.saved?.title).toBe("副本");
      expect(x.send.mock.calls[0][0].attachment).toMatchObject(attachment);
    } else {
      expect(r.result?.saved).toBeUndefined();
      expect(x.s.artifacts.list(owner)).toHaveLength(1);
    }
  },
);

test.each([
  ["TOm@example.invalid", "m@example.invalid", false],
  ["totwo@example.invalid", "two@example.invalid", false],
  ["TOm@example.invalid", "TOm@example.invalid", true],
  ["totwo@example.invalid", "totwo@example.invalid", true],
  ["to two@example.invalid", "two@example.invalid", true],
  ["TO:two@example.invalid", "two@example.invalid", true],
  ["to： to@example.invalid", "to@example.invalid", true],
] as const)(
  "an English prefix cannot split the address in %s as %s",
  async (reply, address, allowed) => {
    const x = setup();
    const first = await x.turn("给李老师写好就发。", "compose-send", ["compose", "send"], {
      draft: "Pinned.",
      recipient: { name: "李老师" },
    });
    expect(first.result?.state).toBe("needs-recipient");
    const next = await x.turn(reply, "supply-recipient", ["supply-recipient"], {
      request: first.message.id,
      recipient: { address },
    });
    expect(x.send).toHaveBeenCalledTimes(Number(allowed));
    expect(x.s.actions.list(owner)).toHaveLength(Number(allowed));
    if (allowed) {
      const start = reply.indexOf(address);
      expect(next.result?.trace?.continuation?.recipientRange).toEqual([
        start,
        start + address.length,
      ]);
      expect(x.send.mock.calls[0][0]).toMatchObject({ to: address, body: "Pinned." });
    }
  },
);

test.each([
  ["明天九点", false],
  ["明天九点", true],
  ["每周一 09:00", true],
  ["每月月底", true],
  ["下星期五", true],
  ["2027-01-04", true],
  ["12月31日", true],
  ["三小时", true],
  ["审核通过且明早九点", true],
  ["tomorrow", true],
  ["every Friday", true],
] as const)("a one-shot condition cannot schedule %s, satisfied=%s", async (when, satisfied) => {
  const x = setup();
  if (satisfied) x.satisfy();
  const r = await x.turn(`${when}后再给王老师写好就发。`, "compose-send", ["compose", "send"], {
    draft: "Wait.",
    recipient,
    when,
  });
  expect(x.s.actions.list(owner)).toHaveLength(0);
  expect(x.send).not.toHaveBeenCalled();
  expect(r.result?.state).toBe("held");
  expect(x.s.timeline.recent(owner, 100).some((m) => m.text === "Wait.")).toBe(true);
});

test("a one-shot condition checks the workflow, leaving a dated title and address intact", async () => {
  const x = setup();
  x.satisfy();
  const body = x.doc(1, "明天九点");
  const address = "tomorrow@example.invalid";
  const r = await x.turn(`审核通过后，把《明天九点》V1 发给${address}。`, "send", ["send"], {
    body,
    recipient: { address },
    when: "审核通过",
  });
  expect(r.result?.state).toBe("accepted");
  expect(x.send).toHaveBeenCalledTimes(1);
  expect(x.send.mock.calls[0][0]).toMatchObject({ to: address, body: "body 1" });
});

test.each([
  ["明年", false],
  ["月底", false],
  ["元旦", false],
  ["审核通过且月底", false],
  ["审核通过并须随信附图", false],
  ["审核通过且每位导师签字并需随信附寄照片", false],
  ["一切都没问题", false],
  ["我另行指定的时间", false],
  ["审核通过", true],
  ["审核通过且每位导师签字", true],
] as const)("a complete workflow prerequisite is required for %s", async (when, supported) => {
  const x = setup();
  x.satisfy();
  const r = await x.turn(`等到${when}，再给王老师写好就发。`, "compose-send", ["compose", "send"], {
    draft: "Only after the workflow.",
    recipient,
    when,
  });
  expect(x.workflow.mock.calls).toEqual(supported ? [[owner, when]] : []);
  expect(x.send).toHaveBeenCalledTimes(Number(supported));
  expect(x.s.actions.list(owner)).toHaveLength(Number(supported));
  expect(r.result?.state).toBe(supported ? "accepted" : "held");
  expect(x.s.timeline.recent(owner, 100).some((m) => m.text === "Only after the workflow.")).toBe(
    true,
  );
  if (supported) expect(r.result?.trace?.condition).toEqual([2, 2 + when.length]);
});

test.each([
  ["写信，不要另存为《副本》，发给王老师。", false],
  ["写信，先等我确认后再另存为《副本》，发给王老师。", false],
  ["写信，老师问有没有另存为《副本》，发给王老师。", false],
  ["写信存为副本2026，发给王老师。", false],
  ["写信存为副本发票，发给王老师。", false],
  ["写信另存为《副本》2026，发给王老师。", false],
  ["写信存为副本，算了不要存，发给王老师。", false],
  ["写信先另存一份叫其他名字，发给王老师。", false],
  ["写信，另存为《副本》，发给王老师。", true],
  ["请帮我给王老师写封信，先存为副本，再发。", true],
] as const)("an independent private step is required in %s", async (text, authorized) => {
  const x = setup();
  const draft = "Private in chat.";
  const r = await x.turn(text, "compose-send", ["compose", "save", "send"], {
    draft,
    recipient,
    saveAs: "副本",
  });
  expect(x.s.artifacts.list(owner)).toHaveLength(Number(authorized));
  expect(r.result?.saved?.title).toBe(authorized ? "副本" : undefined);
  expect(r.result?.state).toBe(authorized ? "accepted" : "held");
  expect(x.s.actions.list(owner)).toHaveLength(Number(authorized));
  expect(x.send).toHaveBeenCalledTimes(Number(authorized));
  expect(x.s.timeline.recent(owner, 100).some((m) => m.text === draft)).toBe(true);
});

test.each([
  ["不要另存为《副本》。", false],
  ["确认后再保存为《副本》。", false],
  ["你保存为《副本》了吗？", false],
  ["保存为副本2026。", false],
  ["另存为《副本》，先别存。", false],
  ["只评价这版。", false],
  ["保存为《副本》。", true],
  ["把这份另存为《副本》。", true],
] as const)("a standalone private step must be affirmative in %s", async (text, authorized) => {
  const x = setup();
  const original = x.s.timeline.publish(owner, "letter", "Original in chat.");
  const r = await x.turn(
    text,
    "save",
    ["save"],
    {
      title: "副本",
      body: { kind: "message", id: original.id, version: 1 },
    },
    original.id,
  );
  expect(x.s.artifacts.list(owner)).toHaveLength(Number(authorized));
  expect(r.result?.saved?.title).toBe(authorized ? "副本" : undefined);
  expect(x.send).not.toHaveBeenCalled();
});

test("a private step outside the cited instruction cannot store a copy", async () => {
  const x = setup();
  const order = ["compose", "save", "send"];
  const r = await x.turn("写信，另存为《副本》，发给王老师。", "compose-send", order, {
    draft: "Keep in chat.",
    saveAs: "副本",
    recipient,
    evidence: { instruction: "发给王老师。", order },
  });
  expect(r.result?.saved).toBeUndefined();
  expect(x.s.artifacts.list(owner)).toHaveLength(0);
  expect(x.send).not.toHaveBeenCalled();
});

test.each([false, true])(
  "a private step must precede a failed attachment independently, save=%s",
  async (allowed) => {
    const x = setup();
    const file = binary(x);
    const order = ["compose", "save", "attach", "send"];
    const r = await x.turn(
      `写信，${allowed ? "" : "不要"}另存为《副本》，附上《data.bin》V2 发给王老师。`,
      "compose-send",
      order,
      {
        draft: "Keep only a requested copy.",
        saveAs: "副本",
        recipient,
        attachment: { ...file, version: 2 },
      },
    );
    expect(x.s.artifacts.list(owner)).toHaveLength(allowed ? 2 : 1);
    expect(r.result?.saved?.title).toBe(allowed ? "副本" : undefined);
    expect(x.send).not.toHaveBeenCalled();
    expect(x.s.actions.list(owner)).toHaveLength(0);
  },
);

test("a private step after a workflow gate cannot run immediately", async () => {
  const x = setup();
  const r = await x.turn(
    "审核通过后，给王老师写封信，另存为《副本》，再发。",
    "compose-send",
    ["compose", "save", "send"],
    { draft: "Private.", recipient, saveAs: "副本", when: "审核通过" },
  );
  x.satisfy();
  await x.mail.submit(owner, r.message.id);
  expect(x.s.artifacts.list(owner)).toHaveLength(0);
  expect(x.s.actions.list(owner)).toHaveLength(0);
  expect(x.send).not.toHaveBeenCalled();
});

test("a private step can name a copy of the quoted message before delivery", async () => {
  const x = setup();
  const original = x.s.timeline.publish(owner, "letter", "The quoted letter.");
  const r = await x.turn(
    "将这版另存为《副本》，再发给王老师。",
    "send",
    ["save", "send"],
    { body: { kind: "message", id: original.id, version: 1 }, saveAs: "副本", recipient },
    original.id,
  );
  expect(r.result?.saved).toMatchObject({ title: "副本", sourceMessage: original.id });
  expect(x.send).toHaveBeenCalledTimes(1);
  expect(x.send.mock.calls[0][0].body).toBe("The quoted letter.");
});

test.each([false, true])(
  "an unversioned file cannot bypass or erase an independent private step, save=%s",
  async (allowed) => {
    const x = setup();
    const attachment = binary(x);
    const r = await x.turn(
      `写信，${allowed ? "" : "不要"}另存为《副本》，附上《data.bin》发给王老师。`,
      "compose-send",
      ["compose", "save", "attach", "send"],
      { draft: "Edition missing.", saveAs: "副本", recipient, attachment },
    );
    expect(r.result?.saved?.title).toBe(allowed ? "副本" : undefined);
    expect(x.s.artifacts.list(owner)).toHaveLength(allowed ? 2 : 1);
    expect(r.result?.trace?.attachment).toBeUndefined();
    expect(x.s.actions.list(owner)).toHaveLength(0);
    expect(x.send).not.toHaveBeenCalled();
  },
);

test.each([
  ["写信给王老师，不要另存为《副本》，发。", "王老师，不要"],
  ["写信给王老师不要另存为《副本》，发。", "王老师不要"],
  ["写信给王老师，等我确认后再另存为《副本》，发。", "王老师，等我确认后再"],
  ["写信给王老师等我确认后再另存为《副本》，发。", "王老师等我确认后再"],
  ["写信，另存为《副本》，发给王老师，别存了。", "王老师，别存了"],
  ["写信，另存为《副本》，发给王老师别存了。", "王老师别存了"],
  ["写信，另存为《副本》，发给王老师，等到明年再发。", "王老师，等到明年再发"],
  ["写信，另存为《副本》，发给王老师月底再发。", "王老师月底再发"],
  ["写信，另存为《副本》，发给王老师并抄送给李老师。", "王老师并抄送给李老师"],
  ["写信，另存为《副本》，发给王老师需随信附图。", "王老师需随信附图"],
  ["写信，另存为《副本》，发给王老师和李老师。", "王老师和李老师"],
  ["写信，另存为《副本》，发给王老师，等我确认。", "王老师"],
  ["写信，另存为《副本》，发给小王老师。", "王老师"],
  ["写信，另存为《副本》，发给王老师助理。", "王老师"],
  ["写信，另存为《副本》，发给“王老师”。", "“王老师”"],
] as const)(
  "a proposed recipient cannot conceal a private or delivery clause in %s",
  async (text, name) => {
    const x = setup();
    x.satisfy();
    const first = await x.turn(text, "compose-send", ["compose", "save", "send"], {
      draft: "Keep in chat.",
      saveAs: "副本",
      recipient: { name },
    });
    await x.turn("王老师。", "supply-recipient", ["supply-recipient"], {
      request: first.message.id,
      recipient,
    });
    expect(x.s.artifacts.list(owner)).toHaveLength(0);
    expect(first.result?.saved).toBeUndefined();
    expect(first.result?.state).not.toBe("needs-recipient");
    expect(x.workflow).not.toHaveBeenCalled();
    expect(x.s.actions.list(owner)).toHaveLength(0);
    expect(x.send).not.toHaveBeenCalled();
  },
);

test.each([
  ["王老师", "王老师", true],
  ["张三", "张三", true],
  ["Alice", "Alice", true],
  ["王老师不要", "王老师不要", false],
  ["王老师，明年再发", "王老师，明年再发", false],
  ["王老师并抄送给李老师", "王老师并抄送给李老师", false],
  ["Alice Brown", "Alice", false],
  ["王老师", "老师", false],
] as const)(
  "a directory match cannot define the source boundary for %s as %s",
  async (literal, name, allowed) => {
    const x = setup();
    x.contacts[0] = { ...contact, name };
    const text = `写信，另存为《副本》，发给${literal}。`;
    const r = await x.turn(text, "compose-send", ["compose", "save", "send"], {
      draft: "A single recipient.",
      saveAs: "副本",
      recipient: { name },
    });
    expect(x.s.artifacts.list(owner)).toHaveLength(Number(allowed));
    expect(x.s.actions.list(owner)).toHaveLength(Number(allowed));
    expect(x.send).toHaveBeenCalledTimes(Number(allowed));
    if (allowed) {
      const start = text.indexOf(literal);
      expect(r.result?.trace?.recipientRange).toEqual([start, start + literal.length]);
      expect(x.send.mock.calls[0][0].to).toBe(contact.address);
    }
  },
);

test.each([
  ["xtwo@example.invalid", { address: "two@example.invalid" }],
  ["two@example.invalid.bad", { address: "two@example.invalid" }],
  ["two@example.invalid，等到明年再发", { address: "two@example.invalid，等到明年再发" }],
  ["王老师别存了", { address: "王老师别存了" }],
  ["two@example.invalid", { name: "two@example.invalid" }],
  ["two@example.invalid", { address: "two@example.invalid" }],
] as const)(
  "a complete source address must match the proposed type and text in %s with %j",
  async (literal, proposal) => {
    const x = setup();
    const allowed =
      "address" in proposal && proposal.address === literal && literal === "two@example.invalid";
    const first = await x.turn(
      `写信，另存为《副本》，发给${literal}。`,
      "compose-send",
      ["compose", "save", "send"],
      {
        draft: "Bound address.",
        saveAs: "副本",
        recipient: proposal,
      },
    );
    await x.turn(contact.address, "supply-recipient", ["supply-recipient"], {
      request: first.message.id,
      recipient: { address: contact.address },
    });
    expect(x.s.artifacts.list(owner)).toHaveLength(Number(allowed));
    expect(x.s.actions.list(owner)).toHaveLength(Number(allowed));
    expect(x.send).toHaveBeenCalledTimes(Number(allowed));
    if (allowed) expect(x.send.mock.calls[0][0].to).toBe(literal);
  },
);

test.each([
  ["王老师，月底再发", false],
  ["王老师等我确认后再发", false],
  ["王老师不要", false],
  ["王老师", true],
  ["张三", true],
] as const)(
  "a literal reply cannot turn extra clauses into a contact named %s",
  async (name, allowed) => {
    const x = setup();
    x.contacts[0] = { ...contact, name };
    const first = await x.turn("写好就发。", "compose-send", ["compose", "send"], {
      draft: "Reply.",
    });
    expect(first.result?.state).toBe("needs-recipient");
    await x.turn(`收件人是${name}。`, "supply-recipient", ["supply-recipient"], {
      request: first.message.id,
      recipient: { name },
    });
    expect(x.s.actions.list(owner)).toHaveLength(Number(allowed));
    expect(x.send).toHaveBeenCalledTimes(Number(allowed));
  },
);

test.each([
  ["再附上《data.bin》V1，附上《photo.jpg》V1", true],
  ["附上 data.bin", true],
  ["附上《data.bin》，附上《photo.jpg》V1", true],
  ["附上 data.bin，别保存了", false],
  ["附上《data.bin》V1，附上《photo.jpg》V1，别存了", false],
  ["附上 data.bin别存了", false],
  ["附上 data.bin别存了 V1", false],
] as const)(
  "independent private wording survives only complete file clauses in %s",
  async (files, allowed) => {
    const x = setup();
    const attachment = binary(x);
    const draft = "Private despite missing files.";
    const r = await x.turn(
      `写信，先另存为《副本》，${files}，发给王老师。`,
      "compose-send",
      ["compose", "save", "attach", "send"],
      {
        draft,
        saveAs: "副本",
        recipient,
        attachment,
      },
    );
    expect(r.result?.saved?.title).toBe(allowed ? "副本" : undefined);
    expect(x.s.artifacts.list(owner)).toHaveLength(allowed ? 2 : 1);
    if (r.result?.saved) {
      const saved = r.result.saved;
      const copy = x.s.artifacts.read(owner, saved.artifactId, saved.version);
      expect(copy?.bytes).toEqual(Uint8Array.from(Buffer.from(draft)));
    }
    expect(r.result?.trace?.attachment).toBeUndefined();
    expect(x.s.actions.list(owner)).toHaveLength(0);
    expect(x.send).not.toHaveBeenCalled();
  },
);

test("an independent private step can precede a workflow gate on delivery alone", async () => {
  const x = setup();
  const first = await x.turn(
    "写信，另存为《副本》，审核通过后发给王老师。",
    "compose-send",
    ["compose", "save", "send"],
    {
      draft: "Hold delivery.",
      saveAs: "副本",
      recipient,
      when: "审核通过",
    },
  );
  expect(first.result?.saved?.title).toBe("副本");
  expect(first.result?.state).toBe("ready");
  expect(x.workflow).toHaveBeenCalledWith(owner, "审核通过");
  expect(x.send).not.toHaveBeenCalled();
  x.satisfy();
  await x.mail.submit(owner, first.message.id);
  expect(x.send).toHaveBeenCalledTimes(1);
  expect(x.send.mock.calls[0][0]).toMatchObject({ body: "Hold delivery.", to: contact.address });
});

test.each([
  ["王老师，等到明年再发", false],
  ["王老师等到明年再发", false],
  ["王老师每周一再发", false],
  ["王老师且需随信附图", false],
  ["李老师", true],
] as const)(
  "a later address cannot drop the original recipient wording in %s",
  async (name, allowed) => {
    const x = setup();
    const first = await x.turn(`写好就发给${name}。`, "compose-send", ["compose", "send"], {
      draft: "Single request.",
      recipient: { name },
    });
    const address = "other@example.invalid";
    await x.turn(`邮箱是${address}。`, "supply-recipient", ["supply-recipient"], {
      request: first.message.id,
      recipient: { address },
    });
    expect(first.result?.state).toBe(allowed ? "needs-recipient" : "held");
    expect(x.s.actions.list(owner)).toHaveLength(Number(allowed));
    expect(x.send).toHaveBeenCalledTimes(Number(allowed));
    if (allowed)
      expect(x.send.mock.calls[0][0]).toMatchObject({ to: address, body: "Single request." });
  },
);

test("an omitted proposal cannot turn a directory choice into a free address", async () => {
  const x = setup();
  x.contacts.push({ ...contact, id: "other", qualifier: "网络", address: "other@example.invalid" });
  const first = await x.turn("给王老师写好就发。", "compose-send", ["compose", "send"], {
    draft: "Who should get this?",
  });
  const address = "outside@example.invalid";
  await x.turn(address, "supply-recipient", ["supply-recipient"], {
    request: first.message.id,
    recipient: { address },
  });
  expect(x.s.actions.list(owner)).toHaveLength(0);
  expect(x.send).not.toHaveBeenCalled();
});

test.each(["王老师，等到明年再按李老师", "王老师并需附图后按李老师"])(
  "an author reference cannot use a recipient proposal to consume %s",
  async (name) => {
    const x = setup();
    const body = x.doc(1);
    const first = await x.turn(`把${name}写的报告 V1 发出去。`, "send", ["send"], {
      body,
      recipient: { name },
    });
    await x.turn(contact.name, "supply-recipient", ["supply-recipient"], {
      request: first.message.id,
      recipient,
    });
    expect(first.result?.state).toBe("held");
    expect(x.s.actions.list(owner)).toHaveLength(0);
    expect(x.send).not.toHaveBeenCalled();
  },
);

function pair(short = "周润", full = "周润发") {
  const x = setup();
  const a = { ...contact, id: "short", name: short };
  const b = { ...contact, id: "full", name: full, address: "full@example.invalid" };
  x.contacts.splice(0, 1, a, b);
  return { ...x, a, b };
}

test.each([
  ["写信给周润发。", "周润", false],
  ["写信给周润发。", "周润发", false],
  ["写好就发给周润发。", "周润", false],
  ["写好就发给周润发。", "周润发", true],
  ["给周润发写好就发。", "周润发", true],
  ["写信给周润发，发。", "周润发", true],
  ["写信给周润，发。", "周润", true],
  ["写信给周润发发。", "周润", false],
  ["写信给周润发发。", "周润发", false],
] as const)("admission separates the directive in %s from %s", async (text, name, allowed) => {
  const x = pair();
  const draft = "Exact letter.";
  const first = await x.turn(text, "compose-send", ["compose", "send"], {
    draft,
    recipient: { name },
  });
  await x.mail.submit(owner, first.message.id);
  expect(x.s.timeline.recent(owner, 100).filter((m) => m.text === draft)).toHaveLength(1);
  expect(first.result?.state).toBe(allowed ? "accepted" : "held");
  expect(x.s.actions.list(owner)).toHaveLength(Number(allowed));
  expect(x.send).toHaveBeenCalledTimes(Number(allowed));
  if (!allowed) return;
  const at = text.indexOf(name);
  expect(first.result?.trace?.recipientRange).toEqual([at, at + name.length]);
  const directive = first.result?.trace?.delivery;
  expect(directive && (directive[1] <= at || directive[0] >= at + name.length)).toBe(true);
  expect(x.send.mock.calls[0][0]).toMatchObject({
    to: name === x.a.name ? x.a.address : x.b.address,
    body: draft,
  });
});

test.each([
  ["张三明年", "写信给张三明年再发。", false],
  ["张三明年", "给张三明年写好就发。", false],
  ["张三不要", "写信给张三不要另存为《副本》，发。", true],
  ["张三别", "写信给张三别另存为《副本》，发。", true],
  ["张三附图", "写信，另存为《副本》，发给张三附图。", true],
  ["张三月底", "写信给张三月底，发。", false],
  ["张三不用", "写信给张三不用另存为《副本》，发。", true],
] as const)("admission holds a competing directory label %s in %s", async (full, text, save) => {
  for (const name of ["张三", full]) {
    const x = pair("张三", full);
    x.satisfy();
    const first = await x.turn(
      text,
      "compose-send",
      save ? ["compose", "save", "send"] : ["compose", "send"],
      {
        draft: "Private only.",
        recipient: { name },
        ...(save ? { saveAs: "副本" } : {}),
      },
    );
    expect(first.result?.state).toBe("held");
    expect(x.s.timeline.recent(owner, 100).some((m) => m.text === "Private only.")).toBe(true);
    await x.turn("张三。", "supply-recipient", ["supply-recipient"], {
      request: first.message.id,
      recipient: { name: "张三" },
    });
    await x.mail.submit(owner, first.message.id);
    expect(x.s.artifacts.list(owner)).toHaveLength(0);
    expect(x.s.actions.list(owner)).toHaveLength(0);
    expect(x.workflow).not.toHaveBeenCalled();
    expect(x.send).not.toHaveBeenCalled();
  }
});

test.each([false, true])("admission retains a draft on directory outage, save=%s", async (save) => {
  const x = pair();
  x.directory.mockImplementation(() => {
    throw Error("Directory unavailable");
  });
  const first = await x.turn(
    save ? "写信，另存为《副本》，发给周润。" : "写信，发给周润。",
    "compose-send",
    save ? ["compose", "save", "send"] : ["compose", "send"],
    {
      draft: "Keep this draft.",
      recipient: { name: x.a.name },
      ...(save ? { saveAs: "副本" } : {}),
    },
  );
  expect(first.result?.state).toBe("unavailable");
  expect(x.s.timeline.recent(owner, 100).at(-1)?.text).toContain("通讯录");
  expect(first.result?.trace?.recipientRange).toBeDefined();
  expect(x.s.timeline.recent(owner, 100).some((m) => m.text === "Keep this draft.")).toBe(true);
  expect(x.s.artifacts.list(owner)).toHaveLength(Number(save));
  if (save) {
    const saved = first.result?.saved;
    if (!saved) throw Error("Missing private save");
    expect(x.s.artifacts.read(owner, saved.artifactId, saved.version)?.bytes).toEqual(
      Uint8Array.from(Buffer.from("Keep this draft.")),
    );
  }
  x.directory.mockImplementation(() => x.contacts);
  await x.turn("other@example.invalid", "supply-recipient", ["supply-recipient"], {
    request: first.message.id,
    recipient: { address: "other@example.invalid" },
  });
  await x.mail.submit(owner, first.message.id);
  expect(x.s.actions.list(owner)).toHaveLength(0);
  expect(x.send).not.toHaveBeenCalled();
});

test.each([
  ["周润发", "周润发", true],
  ["周润发", "周润", false],
  ["张三附图", "张三附图", false],
  ["张三明年", "张三明年", false],
] as const)("admission checks the whole follow-up %s against %s", async (full, name, allowed) => {
  const x = pair(full.slice(0, 2), full);
  const first = await x.turn("写好就发。", "compose-send", ["compose", "send"], {
    draft: "Complete.",
  });
  expect(first.result?.state).toBe("needs-recipient");
  const reply = await x.turn(`收件人是${full}。`, "supply-recipient", ["supply-recipient"], {
    request: first.message.id,
    recipient: { name },
  });
  expect(x.send).toHaveBeenCalledTimes(Number(allowed));
  expect(x.s.actions.list(owner)).toHaveLength(Number(allowed));
  if (allowed) {
    expect(reply.result?.trace?.continuation?.recipientRange).toEqual([4, 4 + full.length]);
    expect(x.send.mock.calls[0][0]).toMatchObject({ to: x.b.address, body: "Complete." });
  }
});

test.each(["valid", "changed", "outage"] as const)(
  "admission rechecks the destination on retry: %s",
  async (mode) => {
    const x = pair();
    const first = await x.turn(
      "审核通过后，给周润发写好就发。",
      "compose-send",
      ["compose", "send"],
      {
        draft: "Pinned.",
        recipient: { name: x.b.name },
        when: "审核通过",
      },
    );
    expect(first.result?.state).toBe("ready");
    expect(x.send).not.toHaveBeenCalled();
    if (mode === "changed") x.contacts[1] = { ...x.b, address: "changed@example.invalid" };
    if (mode === "outage")
      x.directory.mockImplementation(() => {
        throw Error("No directory");
      });
    x.satisfy();
    await x.mail.submit(owner, first.message.id);
    await x.mail.submit(owner, first.message.id);
    expect(x.s.actions.list(owner)).toHaveLength(1);
    expect(x.send).toHaveBeenCalledTimes(Number(mode === "valid"));
    if (mode === "valid")
      expect(x.send.mock.calls[0][0]).toMatchObject({ to: x.b.address, body: "Pinned." });
  },
);

test.each([
  "valid",
  "truncated",
  "follow-up",
  "attachment",
  "changed",
  "outage",
  "sole-file",
  "reply-file",
  "blank-name",
  "spaces",
  "broken-name",
  "same-name",
] as const)("admission checks the weekly recipient before the occurrence: %s", async (mode) => {
  const unrelated = mode === "blank-name" || mode === "spaces" || mode === "broken-name";
  const directoryCase = unrelated || mode === "same-name";
  const x = directoryCase
    ? pair("李老师", "王老师")
    : mode === "attachment"
      ? pair("张三", "张三附图")
      : pair();
  const at = Date.parse("2026-12-28T01:00:00Z");
  x.clock(at - 86400000);
  const viaReply = mode === "follow-up" || mode === "reply-file";
  const concealed = mode === "sole-file" || mode === "reply-file";
  if (concealed) x.contacts.splice(0, 2, { ...contact, name: "林附图" });
  const literal = viaReply ? "李老师" : concealed ? "林附图" : x.b.name;
  const first = await x.turn(
    `每周一 09:00，把本周已定稿的《周报》发给${literal}。`,
    "weekly",
    ["weekly"],
    {
      weekday: 1,
      time: "09:00",
      when: "已定稿",
      title: "周报",
      recipient: { name: mode === "truncated" ? x.a.name : literal },
    },
  );
  const held = mode === "truncated" || mode === "attachment" || concealed;
  expect(first.result?.state).toBe(viaReply ? "needs-recipient" : held ? "held" : "scheduled");
  if (viaReply || held) {
    const name = mode === "reply-file" ? "林附图" : "周润发";
    const next = await x.turn(`${name}。`, "supply-recipient", ["supply-recipient"], {
      request: first.message.id,
      recipient: { name },
    });
    if (!held) expect(next.result?.state).toBe("scheduled");
  }
  x.clock(at);
  const origin = x.s.timeline.publish(owner, "weekly-body", "Finished.");
  const file = x.s.artifacts.save(owner, {
    requestId: "weekly-final",
    sourceMessage: origin.id,
    kind: "document",
    title: "周报",
    bytes: Buffer.from("Final."),
  });
  x.finals.push({
    ...file,
    owner,
    source: first.message.id,
    period: "2026-12-28",
    when: "已定稿",
    finalizedAt: at,
  });
  if (mode === "changed") x.contacts[1] = { ...x.b, address: "changed@example.invalid" };
  if (mode === "outage")
    x.directory.mockImplementation(() => {
      throw Error("No directory");
    });
  if (directoryCase)
    x.contacts.push({
      ...contact,
      id: "incomplete",
      name: { "same-name": x.b.name, spaces: "  ", "blank-name": "", "broken-name": "李\n老师" }[
        mode
      ],
      qualifier: "历史",
      address: "irrelevant@example.invalid",
      verified: false,
    });
  await x.mail.tick(owner);
  await x.mail.tick(owner);
  const sent = mode === "valid" || mode === "follow-up" || unrelated;
  if (directoryCase)
    expect(x.mail.result(owner, first.message.id)?.state).toBe(sent ? "scheduled" : "cancelled");
  expect(x.s.actions.list(owner)).toHaveLength(held ? 0 : sent ? 2 : 1);
  expect(x.mail.occurrences(owner, first.message.id)).toHaveLength(Number(sent));
  expect(x.send).toHaveBeenCalledTimes(Number(sent));
  if (sent) expect(x.send.mock.calls[0][0]).toMatchObject({ to: x.b.address, body: "Final." });
});

test.each([
  ["张三不", "写信给张三不 发。", false],
  ["张三别", "写信给张三别 另存为《副本》，发。", true],
  ["张三不", "写信给张三不，另存为《副本》，发。", true],
  ["张三勿", "写信给张三勿 发。", false],
] as const)(
  "admission keeps a detached restriction outside the label %s in %s",
  async (full, text, save) => {
    const x = pair("张三", full);
    const r = await x.turn(
      text,
      "compose-send",
      save ? ["compose", "save", "send"] : ["compose", "send"],
      {
        draft: "No submission.",
        recipient: { name: full },
        ...(save ? { saveAs: "副本" } : {}),
      },
    );
    expect(r.result?.state).toBe("held");
    expect(x.s.artifacts.list(owner)).toHaveLength(0);
    expect(x.s.actions.list(owner)).toHaveLength(0);
    expect(x.send).not.toHaveBeenCalled();
  },
);

test.each(["张三附图", "张三明年", "张三不要"])(
  "admission requires an independent short spelling even for a sole label %s",
  async (name) => {
    const x = setup();
    x.contacts[0] = { ...contact, name };
    const r = await x.turn(`写信，发给${name}。`, "compose-send", ["compose", "send"], {
      draft: "Uncertain recipient.",
      recipient: { name },
    });
    expect(r.result?.state).toBe("held");
    expect(x.s.actions.list(owner)).toHaveLength(0);
    expect(x.send).not.toHaveBeenCalled();
  },
);

test("admission rechecks a formerly missing contact before accepting a replacement", async () => {
  const x = pair();
  const first = await x.turn("写好就发给李老师。", "compose-send", ["compose", "send"], {
    draft: "Unresolved.",
    recipient: { name: "李老师" },
  });
  expect(first.result?.state).toBe("needs-recipient");
  x.contacts.push({ ...contact, name: "李老师" });
  await x.turn("周润发。", "supply-recipient", ["supply-recipient"], {
    request: first.message.id,
    recipient: { name: x.b.name },
  });
  expect(x.s.actions.list(owner)).toHaveLength(0);
  expect(x.send).not.toHaveBeenCalled();
});

test("admission rechecks a new label spanning the only delivery verb on retry", async () => {
  const x = setup();
  const first = await x.turn("通过后，写信给王老师发。", "compose-send", ["compose", "send"], {
    draft: "Stop before claim.",
    recipient,
    when: "通过",
  });
  expect(first.result?.state).toBe("ready");
  x.contacts.push({ ...contact, name: "王老师发", id: "new", address: "new@example.invalid" });
  x.satisfy();
  const retry = await x.mail.submit(owner, first.message.id);
  expect(retry.state).toBe("cancelled");
  expect(x.send).not.toHaveBeenCalled();
});

test("admission cannot split a send verb from an unlisted longer name", async () => {
  const x = pair();
  x.contacts.pop();
  const r = await x.turn("写信给周润发。", "compose-send", ["compose", "send"], {
    draft: "No separate command.",
    recipient: { name: x.a.name },
  });
  expect(r.result?.state).toBe("held");
  expect(x.s.actions.list(owner)).toHaveLength(0);
  expect(x.send).not.toHaveBeenCalled();
});

test("admission shares a directory snapshot for evidence and selection, then refreshes it", async () => {
  const x = pair();
  const r = await x.turn(
    "写信，另存为《副本》，发给周润发。",
    "compose-send",
    ["compose", "save", "send"],
    {
      draft: "One copy and one submission.",
      saveAs: "副本",
      recipient: { name: x.b.name },
    },
  );
  expect(x.directory).toHaveBeenCalledTimes(2);
  expect(r.result?.saved?.title).toBe("副本");
  expect(x.s.artifacts.list(owner)).toHaveLength(1);
  expect(x.send).toHaveBeenCalledTimes(1);
  expect(x.send.mock.calls[0][0]).toMatchObject({
    to: x.b.address,
    body: "One copy and one submission.",
  });
});

test("admission holds a short label with a competing phrase independent of length", async () => {
  const x = pair("林", "林附图");
  const r = await x.turn("写信，发给林附图。", "compose-send", ["compose", "send"], {
    draft: "Do not drop the file.",
    recipient: { name: x.b.name },
  });
  expect(r.result?.state).toBe("held");
  expect(x.s.actions.list(owner)).toHaveLength(0);
  expect(x.send).not.toHaveBeenCalled();
});

test("admission does not require a working directory for an explicit address", async () => {
  const x = setup();
  x.directory.mockImplementation(() => {
    throw Error("Directory down");
  });
  const r = await x.turn(
    "写信，发给direct@example.invalid。",
    "compose-send",
    ["compose", "send"],
    {
      draft: "Direct.",
      recipient: { address: "direct@example.invalid" },
    },
  );
  expect(r.result?.state).toBe("accepted");
  expect(x.directory).not.toHaveBeenCalled();
  expect(x.send).toHaveBeenCalledTimes(1);
  expect(x.send.mock.calls[0][0]).toMatchObject({ to: "direct@example.invalid", body: "Direct." });
});

test("admission keeps a clear Latin name before a separate Han verb", async () => {
  const x = setup();
  x.contacts[0] = { ...contact, name: "Alice" };
  const r = await x.turn("写信给Alice发。", "compose-send", ["compose", "send"], {
    draft: "Mixed script.",
    recipient: { name: "Alice" },
  });
  expect(r.result?.state).toBe("accepted");
  expect(x.send).toHaveBeenCalledTimes(1);
  expect(x.send.mock.calls[0][0]).toMatchObject({ to: contact.address, body: "Mixed script." });
});

test.each([
  ["林不要", "写信给林不要 另存为《副本》，发。", true],
  ["林不要", "写信给林不要，另存为《副本》，发。", true],
  ["林明天", "写信给林明天 再发。", false],
  ["李明天", "给李明天写好就发。", false],
  ["林附图", "写好就发给林附图。", false],
  ["林附图", "审核通过后，写好就发给林附图。", false],
  ["林暂缓", "写信给林暂缓，发。", false],
  ["林下周", "写好就发给林下周。", false],
  ["林月底", "写好就发给林月底。", false],
] as const)(
  "admission rejects a clause inside the sole label %s in %s",
  async (name, text, save) => {
    const x = setup();
    x.contacts[0] = { ...contact, name };
    const draft = "Keep this in chat.";
    const first = await x.turn(
      text,
      "compose-send",
      save ? ["compose", "save", "send"] : ["compose", "send"],
      {
        draft,
        recipient: { name },
        ...(save ? { saveAs: "副本" } : {}),
        ...(text.startsWith("审核") ? { when: "审核通过" } : {}),
      },
    );
    x.satisfy();
    await x.mail.submit(owner, first.message.id);
    await x.mail.submit(owner, first.message.id);
    expect(x.s.artifacts.list(owner)).toHaveLength(0);
    expect(x.s.actions.list(owner)).toHaveLength(0);
    expect(x.workflow).not.toHaveBeenCalled();
    expect(x.send).not.toHaveBeenCalled();
    expect(first.result?.state).toBe("held");
    const recent = x.s.timeline.recent(owner, 100);
    expect(recent.filter((m) => m.text === draft)).toHaveLength(1);
    expect(recent.at(-1)?.text).toContain("完整邮箱");
  },
);

test.each([
  "不要",
  "暂缓",
  "等下",
  "明天",
  "附图",
  "后天",
  "稍后",
  "延后",
  "下月",
  "带图",
  "先等",
  "明早",
  "等我",
  "later",
  "tomorrow",
  "next-week",
  "do-not-send",
  "send-later",
  "stop",
  "attach",
  "周润发",
  "王老师",
] as const)(
  "admission checks a whole reply against independent owner instructions: %s",
  async (name) => {
    const x = setup();
    x.contacts[0] = { ...contact, name };
    const first = await x.turn("写好就发。", "compose-send", ["compose", "send"], {
      draft: "Full reply.",
    });
    expect(first.result?.state).toBe("needs-recipient");
    await x.turn(`${name}。`, "supply-recipient", ["supply-recipient"], {
      request: first.message.id,
      recipient: { name },
    });
    const allowed = name === "周润发" || name === "王老师";
    expect(x.s.actions.list(owner)).toHaveLength(Number(allowed));
    expect(x.send).toHaveBeenCalledTimes(Number(allowed));
    if (allowed)
      expect(x.send.mock.calls[0][0]).toMatchObject({ to: contact.address, body: "Full reply." });
    else expect(x.s.timeline.recent(owner, 100).at(-1)?.text).toContain("完整邮箱");
  },
);

test("admission checks instruction suffixes even with a one-character directory overlap", async () => {
  const x = pair("李明", "李明天");
  const r = await x.turn("给李明天写好就发。", "compose-send", ["compose", "send"], {
    draft: "Wait.",
    recipient: { name: "李明天" },
  });
  expect(r.result?.state).toBe("held");
  expect(x.s.actions.list(owner)).toHaveLength(0);
  expect(x.send).not.toHaveBeenCalled();
});

test.each([
  "id",
  "qualifier",
  "mixed",
  "address",
  "unverified",
  "invalid",
  "duplicate-id",
] as const)(
  "admission retains explicit private work when directory candidates are invalid: %s",
  async (fault) => {
    const x = setup();
    const name = "张三";
    const trusted = { ...contact, name };
    x.contacts[0] = trusted;
    const other = { ...trusted, id: "other", qualifier: "网络", address: "other@example.invalid" };
    if (fault === "id") x.contacts[0] = { ...trusted, id: "" };
    if (fault === "qualifier") x.contacts.push({ ...other, qualifier: "" });
    if (fault === "mixed") x.contacts.push({ ...other, verified: false });
    if (fault === "address") x.contacts.push({ ...other, address: "" });
    if (fault === "unverified") x.contacts[0] = { ...trusted, verified: false };
    if (fault === "invalid") x.contacts[0] = { ...trusted, address: "" };
    if (fault === "duplicate-id") x.contacts.push({ ...other, id: trusted.id });
    const first = await x.turn(
      "写信，另存为《副本》，发给张三。",
      "compose-send",
      ["compose", "save", "send"],
      {
        draft: "Private bytes.",
        saveAs: "副本",
        recipient: { name },
      },
    );
    const recent = x.s.timeline.recent(owner, 100);
    expect(recent.filter((m) => m.text === "Private bytes.")).toHaveLength(1);
    expect(first.result?.state).toBe("unavailable");
    expect(recent.at(-1)?.text).toContain("通讯录");
    expect(x.s.artifacts.list(owner)).toHaveLength(1);
    const saved = first.result?.saved;
    if (!saved) throw Error("Missing private copy");
    expect(x.s.artifacts.read(owner, saved.artifactId, saved.version)?.bytes).toEqual(
      Uint8Array.from(Buffer.from("Private bytes.")),
    );
    x.contacts.splice(0, x.contacts.length, trusted);
    await x.turn("replacement@example.invalid。", "supply-recipient", ["supply-recipient"], {
      request: first.message.id,
      recipient: { address: "replacement@example.invalid" },
    });
    expect(x.s.actions.list(owner)).toHaveLength(0);
    expect(x.send).not.toHaveBeenCalled();
  },
);

test.each(["mixed", "invalid", "two-plus-invalid", "unknown"] as const)(
  "admission cannot replace a contact that became unavailable before the reply: %s",
  async (fault) => {
    const x = setup();
    const name = "李老师";
    const first = await x.turn("写好就发给李老师。", "compose-send", ["compose", "send"], {
      draft: "Keep the original choice.",
      recipient: { name },
    });
    expect(first.result?.state).toBe("needs-recipient");
    if (fault !== "unknown") {
      x.contacts.push({ ...contact, id: "one", name });
      if (fault === "two-plus-invalid")
        x.contacts.push({
          ...contact,
          name,
          id: "two",
          qualifier: "英语",
          address: "two@example.invalid",
        });
      x.contacts.push({
        ...contact,
        name,
        id: "bad",
        qualifier: "历史",
        verified: fault === "invalid",
        address: fault === "invalid" ? "" : "bad@example.invalid",
      });
    }
    await x.turn("replacement@example.invalid。", "supply-recipient", ["supply-recipient"], {
      request: first.message.id,
      recipient: { address: "replacement@example.invalid" },
    });
    expect(x.s.actions.list(owner)).toHaveLength(Number(fault === "unknown"));
    expect(x.send).toHaveBeenCalledTimes(Number(fault === "unknown"));
    if (fault === "unknown") expect(x.send.mock.calls[0][0].to).toBe("replacement@example.invalid");
  },
);

test.each(["莫老师", "迟教授", "延先生", "张明", "王延安", "周润发", "Alice"])(
  "admission preserves a complete ordinary name or title: %s",
  async (name) => {
    const x = setup();
    x.contacts[0] = { ...contact, name };
    const r = await x.turn(`写好就发给${name}。`, "compose-send", ["compose", "send"], {
      draft: "Name control.",
      recipient: { name },
    });
    expect(r.result?.state).toBe("accepted");
    expect(x.send).toHaveBeenCalledTimes(1);
    expect(x.send.mock.calls[0][0]).toMatchObject({ to: contact.address, body: "Name control." });
  },
);

test.each(["附图", "明天", "暂缓", "数据库"])(
  "admission does not consume an instruction as a clarification choice: %s",
  async (qualifier) => {
    const x = setup();
    x.contacts[0] = { ...contact, qualifier };
    x.contacts.push({ ...contact, id: "net", qualifier: "网络", address: "net@example.invalid" });
    const first = await x.turn("写好就发给王老师。", "compose-send", ["compose", "send"], {
      draft: "Exact choice.",
      recipient,
    });
    expect(first.result?.state).toBe("needs-recipient");
    await x.turn(`${qualifier}。`, "clarify", ["clarify"], {
      request: first.message.id,
      qualifier,
    });
    const sent = qualifier === "数据库";
    expect(x.send).toHaveBeenCalledTimes(Number(sent));
    expect(x.s.actions.list(owner)).toHaveLength(Number(sent));
    if (sent) expect(x.send.mock.calls[0][0].to).toBe(contact.address);
  },
);

test.each(["mixed", "bad-id", "other-owner", "other-name"] as const)(
  "admission rechecks only this owner's matching records at claim: %s",
  async (mode) => {
    const x = setup();
    const first = await x.turn(
      "审核通过后，写好就发给王老师。",
      "compose-send",
      ["compose", "send"],
      {
        draft: "Same target.",
        recipient,
        when: "审核通过",
      },
    );
    expect(first.result?.state).toBe("ready");
    x.contacts.push({
      ...contact,
      owner: mode === "other-owner" ? "other" : owner,
      name: mode === "other-name" ? "李老师" : contact.name,
      id: mode === "bad-id" ? "" : "other",
      address: "other@example.invalid",
      qualifier: "历史",
      verified: mode === "bad-id",
    });
    x.satisfy();
    await x.mail.submit(owner, first.message.id);
    await x.mail.submit(owner, first.message.id);
    const sent = mode === "other-owner" || mode === "other-name";
    expect(x.send).toHaveBeenCalledTimes(Number(sent));
    expect(x.mail.result(owner, first.message.id)?.state).toBe(sent ? "accepted" : "cancelled");
    if (sent) expect(x.send.mock.calls[0][0].to).toBe(contact.address);
  },
);

const directoryNames = ["", "  ", "李\n老师", "李".repeat(257), "李老师", "张三"];
test.each(directoryNames.flatMap((name) => [[name, false] as const, [name, true] as const]))(
  "directory scope for %j, deferred=%s",
  async (name, deferred) => {
    const unrelated = name !== "张三";
    const bad = {
      ...contact,
      id: "bad",
      qualifier: "其他",
      name,
      verified: false,
      address: "bad@example.invalid",
    };
    const x = setup();
    const target = deferred ? contact : { ...contact, name: "张三" };
    x.contacts[0] = target;
    if (!deferred) x.contacts.push(bad);
    const first = await x.turn(
      deferred ? "审核通过后，写好就发给王老师。" : "写信，另存为《副本》，发给张三。",
      "compose-send",
      deferred ? ["compose", "send"] : ["compose", "save", "send"],
      {
        draft: "Fixed draft.",
        recipient: { name: target.name },
        ...(deferred ? { when: "审核通过" } : { saveAs: "副本" }),
      },
    );
    if (deferred) {
      expect(first.result?.state).toBe("ready");
      x.contacts.push({ ...bad, name: unrelated ? name : target.name });
      x.satisfy();
      await x.mail.submit(owner, first.message.id);
      await x.mail.submit(owner, first.message.id);
    } else {
      expect(first.result?.saved?.title).toBe("副本");
      expect(x.s.artifacts.list(owner)).toHaveLength(1);
    }
    expect(x.mail.result(owner, first.message.id)?.state).toBe(
      unrelated ? "accepted" : deferred ? "cancelled" : "unavailable",
    );
    expect(x.send).toHaveBeenCalledTimes(Number(unrelated));
    if (unrelated)
      expect(x.send.mock.calls[0][0]).toMatchObject({ to: target.address, body: "Fixed draft." });
  },
);

test.each(["李老师\n", "李\0老师"] as const)(
  "directory scope does not turn a damaged matching label into a missing contact: %j",
  async (name) => {
    const x = setup();
    x.contacts[0] = { ...contact, name };
    const first = await x.turn("写好就发给李老师。", "compose-send", ["compose", "send"], {
      draft: "Keep the destination.",
      recipient: { name: "李老师" },
    });
    expect(first.result?.state).toBe("unavailable");
    await x.turn("replacement@example.invalid。", "supply-recipient", ["supply-recipient"], {
      request: first.message.id,
      recipient: { address: "replacement@example.invalid" },
    });
    expect(x.s.actions.list(owner)).toHaveLength(0);
    expect(x.send).not.toHaveBeenCalled();
  },
);

test.each([
  ["把刚才那版发给王老师。", "older", false],
  ["发给王老师。", "older", false],
  ["把刚才那版发给王老师。", "latest", true],
  ["发给王老师。", "quoted", true],
  ["发给王老师。", "substitute", false],
  ["发给王老师。", "invent", false],
  ["发给王老师。", "unrequested", false],
  ["写好就发给王老师。", "invent", true],
  ["写好就发给王老师。", "older", false],
] as const)("independent draft selection for %s (%s)", async (text, mode, allowed) => {
  const x = setup();
  const compose = async (draft: string) => {
    await x.turn("帮我写一份稿子。", "compose", ["compose"], { draft });
    const msg = x.s.timeline.page(owner, 0).messages.at(-1);
    if (msg?.text !== draft) throw Error("Missing composition");
    return { kind: "message", id: msg.id, version: msg.version };
  };
  const older = await compose("Internal only");
  const latest = await compose("Corrected for teacher");
  const quoted =
    mode === "quoted" ? older.id : ["substitute", "invent"].includes(mode) ? latest.id : undefined;
  const writing = mode === "invent" || mode === "unrequested";
  if (writing)
    await x.turn(
      text,
      "compose-send",
      ["compose", "send"],
      { recipient, draft: "New text" },
      quoted,
    );
  else
    await x.turn(
      text,
      "send",
      ["send"],
      { recipient, body: mode === "latest" ? latest : older },
      quoted,
    );
  expect(x.send).toHaveBeenCalledTimes(Number(allowed));
  expect(x.s.actions.list(owner)).toHaveLength(Number(allowed));
  if (allowed)
    expect(x.send.mock.calls[0][0].body).toBe(
      writing ? "New text" : quoted ? "Internal only" : "Corrected for teacher",
    );
});

test.each([
  ["把当前版本发给王老师。", 1, false],
  ["把《报告》发给王老师。", 1, false],
  ["把当前版本发给王老师。", 2, true],
  ["把《报告》发给王老师。", 2, true],
  ["把《报告》V1 发给王老师。", 1, true],
  ["把《报告》V2 发给王老师。", 1, false],
] as const)("independent edition selection for %s (V%s)", async (text, version, allowed) => {
  const x = setup();
  const body = { ...x.doc(2), version };
  await x.turn(text, "send", ["send"], { recipient, body });
  expect(x.send).toHaveBeenCalledTimes(Number(allowed));
  expect(x.s.actions.list(owner)).toHaveLength(Number(allowed));
  if (allowed) expect(x.send.mock.calls[0][0].body).toBe(`body ${version}`);
});

test("a condition plus a send cannot authorize a new draft", async () => {
  const x = setup();
  x.doc(2);
  x.satisfy();
  await x.turn("通过后发给王老师", "compose-send", ["compose", "send"], {
    draft: "Unrequested",
    when: "通过",
    recipient,
  });
  expect(x.s.timeline.recent(owner, 100).some((m) => m.text === "Unrequested")).toBe(false);
  expect(x.s.actions.list(owner)).toEqual([]);
  expect(x.send).not.toHaveBeenCalled();
});

test("neither a new draft nor an address can select an older document", async () => {
  const x = setup();
  const latest = x.doc(2);
  await x.turn("写一封信。", "compose", ["compose"], { draft: "A later draft" });
  await x.turn("把刚才那版发给王老师。", "send", ["send"], { body: latest, recipient });
  expect(x.send).not.toHaveBeenCalled();
  const y = setup();
  const old = { ...y.doc(2), version: 1 };
  await y.turn("把《报告》发给 v1@example.invalid。", "send", ["send"], {
    body: old,
    recipient: { address: "v1@example.invalid" },
  });
  expect(y.send).not.toHaveBeenCalled();
});

test("a saved copy cannot silently use the previous edition", async () => {
  const x = setup();
  const body = { ...x.doc(2), version: 1 };
  await x.turn("将当前版本另存一份，再发给王老师。", "send", ["save", "send"], {
    body,
    recipient,
    saveAs: "副本",
  });
  expect(x.s.artifacts.list(owner)).toHaveLength(2);
  expect(x.s.actions.list(owner)).toEqual([]);
  expect(x.send).not.toHaveBeenCalled();
});

test("the chat origin cannot substitute for a different published version", async () => {
  const x = setup();
  x.doc(2);
  const msg = x.s.timeline.page(owner, 0).messages.at(-1);
  if (!msg) throw Error("Missing origin");
  await x.turn("把当前版本发给王老师。", "send", ["send"], {
    recipient,
    body: { kind: "message", id: msg.id, version: msg.version },
  });
  expect(x.s.actions.list(owner)).toEqual([]);
  expect(x.send).not.toHaveBeenCalled();
});

test.each(["advice", "conversation"] as const)(
  "the nearest %s is not a draft even when proposed as the previous edition",
  async (kind) => {
    const x = setup();
    await x.turn("帮我写一份稿子。", "compose", ["compose"], { draft: "Older private draft" });
    if (kind === "advice")
      await x.turn("这个语气合适吗？", "advice", ["advice"], { answer: "A private suggestion." });
    else x.s.timeline.publish(owner, "ordinary-chat", "A chat answer.");
    const m = x.s.timeline.page(owner, 0).messages.at(-1);
    if (!m) throw Error("Missing chat response");
    await x.turn("把刚才那版发给王老师。", "send", ["send"], {
      body: { kind: "message", id: m.id, version: m.version },
      recipient,
    });
    expect(x.send).not.toHaveBeenCalled();
    expect(x.s.actions.list(owner)).toHaveLength(0);
  },
);

test.each(["missing", "excluded", "intact"])(
  "a conditional claim rechecks its implicit draft (%s)",
  async (reason) => {
    const x = setup(true);
    await x.turn("帮我写一份稿子。", "compose", ["compose"], { draft: "Private letter" });
    const m = x.s.timeline.page(owner, 0).messages.at(-1);
    if (!m?.replyTo) throw Error("Missing draft");
    const turn = await x.turn("通过后发给王老师。", "send", ["send"], {
      body: { kind: "message", id: m.id, version: m.version },
      recipient,
      when: "通过",
    });
    expect(turn.result?.state).toBe("ready");
    if (reason === "excluded") x.s.memory?.omitFromContext(m);
    if (reason === "missing")
      x.s.store.db
        .prepare("DELETE FROM personal_mail_requests WHERE owner=? AND source=?")
        .run(owner, m.replyTo);
    expect(x.send).not.toHaveBeenCalled();
    x.satisfy();
    const result = await x.mail.submit(owner, turn.message.id);
    expect(result.state).toBe(reason === "intact" ? "accepted" : "cancelled");
    expect(x.send).toHaveBeenCalledTimes(Number(reason === "intact"));
  },
);

test("an excluded draft stays out of automatic mail context but remains explicitly quotable", async () => {
  const x = setup(true);
  await x.turn("帮我写一份稿子。", "compose", ["compose"], { draft: "Private omitted letter" });
  const m = x.s.timeline.page(owner, 0).messages.at(-1);
  if (!m || !x.s.memory) throw Error("Missing draft or memory");
  x.s.memory.omitFromContext(m);
  const body = { kind: "message", id: m.id, version: m.version };
  const attempt = await x.turn("把刚才那版发给王老师。", "send", ["send"], { body, recipient });
  expect(JSON.stringify(attempt.prompt)).not.toContain(m.text);
  expect(x.s.actions.list(owner)).toHaveLength(0);
  expect(x.send).not.toHaveBeenCalled();
  const direct = await x.turn("发给王老师。", "send", ["send"], { body, recipient }, m.id);
  expect(direct.prompt).toMatchObject({ quoted: { text: m.text } });
  expect(x.send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ body: m.text }),
    expect.any(AbortSignal),
  );
});

test("an excluded document cannot become the unnamed current edition", async () => {
  const x = setup(true);
  const body = x.doc(1, "Private omitted report");
  const origin = x.s.timeline.page(owner, 0).messages.at(-1);
  if (!origin || !x.s.memory) throw Error("Missing origin or memory");
  x.s.memory.omitFromContext(origin);
  const attempt = await x.turn("把当前版本发给王老师。", "send", ["send"], { body, recipient });
  expect(attempt.prompt).toMatchObject({ documents: [] });
  expect(x.send).not.toHaveBeenCalled();
  expect(x.s.actions.list(owner)).toHaveLength(0);
  await x.turn("把《Private omitted report》V1 发给王老师。", "send", ["send"], {
    body,
    recipient,
  });
  expect(x.send).toHaveBeenCalledTimes(1);
});

test.each([
  ["attachment", "把《报告》V1 作为正文发给王老师，附上《data.bin》V1。"],
  ["save", "把《报告》V1 另存为《副本》。"],
  ["save-send", "把《报告》V1 另存为《副本》，再发给王老师。"],
  ["all", "把《报告》V1 另存为《副本》，再附上《data.bin》V1 发给王老师。"],
  ["copy-edition", "把《报告》V1 另存为《副本 V2》，再发给王老师。"],
  ["ordinary", "把《报告》V1 作为正文发给王老师，附上data.bin V1。"],
] as const)("the marked source keeps its own title and edition: %s", async (mode, text) => {
  const x = setup();
  const body = { ...x.doc(2), version: 1 };
  const file = binary(x);
  const attach = ["attachment", "all", "ordinary"].includes(mode);
  const copy = ["save", "save-send", "all", "copy-edition"].includes(mode);
  const title = mode === "copy-edition" ? "副本 V2" : "副本";
  const send = mode !== "save";
  const order = [
    ...(copy ? ["save"] : []),
    ...(attach ? ["attach"] : []),
    ...(send ? ["send"] : []),
  ];
  const result = await x.turn(text, send ? "send" : "save", order, {
    body,
    ...(send ? { recipient } : { title }),
    ...(send && copy ? { saveAs: title } : {}),
    ...(attach ? { attachment: file } : {}),
  });
  expect
    .soft(result.prompt.documents)
    .toContainEqual({ artifactId: body.artifactId, title: "报告", version: 1 });
  if (attach) expect(result.prompt.attachments).toMatchObject([{ ...file, title: "data.bin" }]);
  expect(result.result?.state).toBe(send ? "accepted" : "saved");
  expect(x.send).toHaveBeenCalledTimes(Number(send));
  if (send) expect(x.send.mock.calls[0][0].body).toBe("body 1");
  if (attach)
    expect(x.send.mock.calls[0][0].attachment?.bytes).toEqual(Uint8Array.from([41, 51, 61]));
  if (copy) {
    const saved = result.result?.saved;
    if (!saved) throw Error("Missing independent private copy");
    expect(saved.title).toBe(title);
    expect(saved.artifactId).not.toBe(body.artifactId);
    const copy = x.s.artifacts.read(owner, saved.artifactId, saved.version);
    if (!copy) throw Error("Unreadable private copy");
    expect(Buffer.from(copy.bytes).toString()).toBe("body 1");
  }
});

test.each([
  "two-bodies",
  "same-title",
  "wrong-document",
  "wrong-edition",
  "stale",
  "quote",
  "save-as-send",
] as const)("a second label cannot loosen original selection: %s", async (fault) => {
  const x = setup();
  const current = x.doc(2);
  const other = x.s.timeline.publish(owner, "other-origin", "Other body");
  const version = x.s.artifacts.save(owner, {
    requestId: "other",
    kind: "document",
    title: fault === "same-title" ? "报告" : "调研",
    sourceMessage: other.id,
    bytes: Buffer.from("Other body"),
  });
  const body = {
    kind: "document",
    artifactId:
      fault === "wrong-document" || fault === "quote" ? version.artifactId : current.artifactId,
    version: fault === "wrong-edition" ? 2 : 1,
  };
  const source =
    fault === "two-bodies"
      ? "《报告》V1和《调研》V1"
      : fault === "stale"
        ? "《报告》"
        : "《报告》V1";
  const text = `把${source}另存为《副本》${fault === "save-as-send" ? "" : "，再发给王老师"}。`;
  const r = await x.turn(
    text,
    "send",
    ["save", "send"],
    { body, recipient, saveAs: "副本" },
    fault === "quote" ? other.id : undefined,
  );
  expect(r.result?.saved).toBeUndefined();
  expect(x.s.artifacts.list(owner).some((f) => f.title === "副本")).toBe(false);
  expect(x.s.actions.list(owner)).toHaveLength(0);
  expect(x.send).not.toHaveBeenCalled();
});

test.each(["intact", "corrected"] as const)(
  "recheck a marked body beside an attachment at claim: %s",
  async (change) => {
    const x = setup();
    const body = x.doc(1);
    const file = binary(x);
    const first = await x.turn(
      "审核通过后，把《报告》V1 作为正文发给王老师，附上《data.bin》V1。",
      "send",
      ["attach", "send"],
      { recipient, body, attachment: file, when: "审核通过" },
    );
    expect(first.result?.state).toBe("ready");
    const origin = x.s.timeline.findEvent(owner, "assistant:origin");
    if (!origin) throw Error("Missing document source");
    if (change === "corrected")
      x.s.timeline.publish(owner, "edit", "Corrected", "correction", origin.id);
    else
      x.s.artifacts.save(owner, {
        requestId: "later",
        title: "报告",
        kind: "document",
        artifactId: body.artifactId,
        baseVersion: 1,
        sourceMessage: origin.id,
        bytes: Buffer.from("Newer version"),
      });
    x.satisfy();
    await x.mail.submit(owner, first.message.id);
    await x.mail.submit(owner, first.message.id);
    expect(x.send).toHaveBeenCalledTimes(Number(change === "intact"));
    if (change === "intact") expect(x.send.mock.calls[0][0].body).toBe("body 1");
  },
);
