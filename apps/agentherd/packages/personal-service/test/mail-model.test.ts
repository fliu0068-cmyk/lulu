import {
  createFauxCore,
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import { afterEach, expect, test, vi } from "vitest";
import type { MailEnvelope } from "../src/mail.ts";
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

function setup() {
  const fake = createFauxCore({});
  const contacts = [contact];
  const send = vi.fn(async (_: MailEnvelope) => ({
    state: "accepted" as const,
    receipt: "accepted-1",
  }));
  let satisfied = false;
  const s = new PersonalService({
    path: ":memory:",
    now: () => 1000,
    mail: {
      classify: createMailClassifier({ model: fake.getModel(), streamFn: fake.streamSimple }),
      account: () => ({ owner, id: "mail", verified: true, canSendBody: true }),
      contacts: () => contacts,
      send,
      satisfied: () => satisfied,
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
  const doc = (n: number) => {
    const origin = s.timeline.publish(owner, "origin", "Body");
    const base = { title: "报告", kind: "document" as const, sourceMessage: origin.id };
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
    send,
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
