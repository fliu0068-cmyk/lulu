import { createHash } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import type { MailOptions } from "../src/mail.ts";
import { originalsAt } from "../src/originals.ts";
import { interpretOriginals, PersonalService } from "../src/run.ts";
import { file, ref } from "./migration/snapshot.ts";

const owner = "owner";
const account = { owner, sender: "phone", bot: "bound", generation: 2 };
const services: PersonalService[] = [];
afterEach(() => {
  for (const service of services.splice(0)) service.close();
});

function required<T>(value: T | undefined): T {
  if (value === undefined) throw Error("Fixture value missing");
  return value;
}

function setup(mail = false) {
  let now = Date.parse("2026-12-28T04:00:00Z");
  const answer = vi.fn(async () => "Just a conversation");
  const classify = vi.fn<MailOptions["classify"]>(async ({ input }) => ({
    source: input.id,
    text: input.text,
    op: "conversation",
    pending: "unrelated",
  }));
  const s = new PersonalService({
    path: ":memory:",
    now: () => now,
    interpret: interpretOriginals,
    mail: mail
      ? {
          account: () => ({ owner, id: "demo", verified: true, canSendBody: true }),
          contacts: () => [],
          classify,
          send: async () => {
            throw Error("Unexpected outside action");
          },
        }
      : undefined,
    conversation: answer,
  });
  services.push(s);
  s.inbox.bind(account, now - 100);
  const session = s.devices.pair(s.devices.invite(owner));
  let serverId = 100;
  const delivered = new Map<string, string>();
  const deliver = async () => {
    await s.delivery.flush(account, {
      available: () => true,
      send: async (part) => {
        const id = String(++serverId);
        delivered.set(part.body, id);
        return { state: "accepted", serverId: id };
      },
    });
  };
  const phone = async (text: string, quote?: string) => {
    const id = String(++now);
    const [input] = s.receive({
      ...account,
      previous: s.inbox.cursor(owner) ?? "",
      next: id,
      continuous: true,
      messages: [{ ...account, direct: true, id, text, quote, at: now }],
    });
    await s.idle(owner);
    return input;
  };
  const mac = async (requestId: string, text: string, replyTo?: string) => {
    const request = s.devices.send(session.token, { requestId, text, replyTo });
    await s.idle(owner);
    return request;
  };
  const last = () => required(s.timeline.page(owner, 0).messages.at(-1));
  return { s, mac, phone, deliver, delivered, session, last, answer, classify };
}

test("T11: save a quoted draft, replay, edit from Mac and phone, and copy the earlier receipt", async () => {
  const { s, mac, phone, deliver, delivered, last, answer } = setup();
  const text = "First\n\n精确内容 🛶  \n";
  const draft = s.timeline.publish(owner, "draft", text);
  await deliver();
  const request = await phone("先别投，只保存刚才那版为《周报.md》", delivered.get(text));
  const receipt = last();
  expect(receipt.text).toContain("已另存");
  const [first] = s.artifacts.list(owner);
  expect(first).toMatchObject({
    title: "周报.md",
    version: 1,
    sourceMessage: draft.id,
    length: Buffer.byteLength(text),
    digest: createHash("sha256").update(text).digest("hex"),
  });
  expect(s.store.db.prepare("SELECT request FROM pa_versions").get()?.request).toBe(
    `save:${request.id}`,
  );
  const edit = "更新《周报.md》第1版为：正文来自电脑";
  await mac("first-edit", edit, receipt.id);
  await mac("first-edit", edit, receipt.id);
  await deliver();
  await phone("更新《周报.md》第1版为：正文来自手机", delivered.get(receipt.text));
  expect(last().text).toContain("冲突副本");
  const kept = s.artifacts.list(owner);
  expect(kept).toHaveLength(3);
  const conflict = required(kept.find((row) => row.conflict));
  expect(conflict).toMatchObject({ baseVersion: 1, conflictOf: first.artifactId, version: 1 });
  const read = (id: string, version: number) =>
    Buffer.from(required(s.artifacts.read(owner, id, version)).bytes).toString();
  expect(read(first.artifactId, 1)).toBe(text);
  expect(read(first.artifactId, 2)).toBe("正文来自电脑");
  expect(read(conflict.artifactId, 1)).toBe("正文来自手机");
  await mac("next-edit", "更新《周报.md》第2版为：更新后的正文");
  expect(read(first.artifactId, 3)).toBe("更新后的正文");
  await mac("copy", "把这份另存为《周报.md》", receipt.id);
  const copy = required(
    s.artifacts.list(owner).find((v) => !v.conflict && v.artifactId !== first.artifactId),
  );
  expect(copy.version).toBe(1);
  expect(read(copy.artifactId, 1)).toBe(text);
  expect(s.actions.list(owner)).toEqual([]);
  expect(answer).not.toHaveBeenCalled();
});

test("a draft corrected while an interpreter is working cannot be saved from the old quote", async () => {
  let resume!: () => void;
  const pending = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const s = new PersonalService({
    path: ":memory:",
    conversation: async () => "OK",
    interpret: async ({ reference }) => {
      await pending;
      return { pending: "unrelated", save: { message: required(reference).id, title: "Report" } };
    },
  });
  services.push(s);
  const { token } = s.devices.pair(s.devices.invite(owner));
  const draft = s.timeline.publish(owner, "draft", "First");
  s.devices.send(token, { requestId: "save", text: "保存刚才那版", replyTo: draft.id });
  await Promise.resolve();
  s.timeline.publish(owner, "edit", "Second", "correction", draft.id);
  resume();
  await s.idle(owner);
  expect(s.artifacts.list(owner)).toEqual([]);
  expect(s.actions.list(owner)).toEqual([]);
});

test("MG01/03: match the source date, title and revision of a historical HTML, then separate phone evidence", async () => {
  const { s, phone, deliver, delivered, last } = setup();
  const item = (name: string, at: string) => ({
    ...file("html", name, Buffer.from(`<p>${name}</p>`)),
    at: Date.parse(at),
    title: "Notes.html",
  });
  const old = item("before", "2026-12-25T18:00:00Z");
  const newer = item("after", "2026-12-27T18:00:00Z");
  const batch = {
    profile: "old",
    verifiedOwner: owner,
    binding: 1,
    rows: [
      { ...ref("message", "M1"), role: "assistant" as const, at: 12, text: "Archived reply" },
      old,
      newer,
    ],
  };
  s.importHistory(owner, batch);
  const input = await phone("把2026-12-26的《Notes.html》第1版发到我的微信");
  expect(originalsAt(s.store, input, { date: "2026-12-26" })).toHaveLength(1);
  const send = vi.fn(async () => ({ state: "accepted" as const, receipt: "997" }));
  await deliver();
  expect(await s.pickups.flush(account, { available: () => true, send })).toBe(1);
  expect(send).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({
      digest: old.digest,
      length: old.length,
      bytes: new Uint8Array(required(old.bytes)),
    }),
    expect.any(AbortSignal),
  );
  const proof = last();
  const [step] = s.actions.list(owner);
  expect(s.pickups.status(owner, step.id)).toMatchObject({
    state: "accepted",
    version: 1,
    seen: false,
    opened: false,
  });
  await deliver();
  await phone("我看到了原件", delivered.get(proof.text));
  expect(s.pickups.status(owner, step.id)).toMatchObject({ seen: true, opened: false });
  await phone("我已打开原件", delivered.get(proof.text));
  expect(s.pickups.status(owner, step.id)).toMatchObject({ seen: true, opened: true });
  expect(s.actions.list(owner)).toHaveLength(1);
  expect(s.archive.audit(owner, "old").filter((r) => r.type === "decision")).toEqual([]);
});

test("an invalid claimed title, an unquoted example or withdrawal cannot become an operation", async () => {
  const { s, mac, phone } = setup();
  const draft = s.timeline.publish(owner, "draft", "First");
  for (const [i, text] of [
    "保存这版为《../name.md》",
    "保存这版为《bill.exe》",
    "她说“保存这版为《私稿》”",
    "先保存这版为《报告》，算了别保存",
  ].entries())
    await mac(`refuse-${i}`, text, draft.id);
  await phone("“把《报告》第1版发到我的微信”");
  await phone("把《报告》第1版发到我的微信，等等别发");
  expect(s.artifacts.list(owner)).toEqual([]);
  expect(s.actions.list(owner)).toEqual([]);
});

test("a Beijing day includes midnight and excludes the previous and following millisecond boundaries", async () => {
  const { s, mac } = setup();
  const start = Date.parse("2026-12-24T16:00:00.000Z");
  const rows = [-1, 0, 86_399_999, 86_400_000].map((offset) => ({
    ...file("document", String(offset), Buffer.from(String(offset))),
    title: "Diary.md",
    sourceMessage: undefined,
    at: start + offset,
  }));
  s.importHistory(owner, { profile: "time", verifiedOwner: owner, binding: 1, rows });
  const input = await mac("day", "找《Diary.md》");
  const lookup = (date: string) =>
    originalsAt(s.store, required(input), { date })
      .map((v) => v.digest)
      .sort();
  expect(lookup("2026-12-24")).toEqual([rows[0].digest]);
  expect(lookup("2026-12-25")).toEqual([rows[1].digest, rows[2].digest].sort());
  expect(lookup("2026-12-26")).toEqual([rows[3].digest]);
  expect(lookup("2026-12-25T00:00")).toEqual([]);
  expect(lookup("2026-12-32")).toEqual([]);
});

test("a phone draft-only instruction can still receive a chat answer without writing or submitting", async () => {
  const { s, phone, answer, last } = setup();
  await phone("先别投，只写一版简历");
  expect(answer).toHaveBeenCalledOnce();
  expect(last().text).toBe("Just a conversation");
  expect(s.actions.list(owner)).toEqual([]);
  expect(s.artifacts.list(owner)).toEqual([]);
});

test("a failed readback preserves the last version and cannot establish a basis for sending", async () => {
  const { s, mac, last } = setup();
  const draft = s.timeline.publish(owner, "draft", "First");
  await mac("good", "保存这版为《周报.md》", draft.id);
  const receipt = last();
  s.store.db.exec(`CREATE TRIGGER bad_disk AFTER INSERT ON pa_versions
    BEGIN UPDATE pa_versions SET bytes=zeroblob(length(bytes)) WHERE version=new.version; END`);
  const failed = await mac("bad", "更新《周报.md》第1版为：second", receipt.id);
  expect(last().text).toContain("未保存");
  const versions = s.artifacts.list(owner);
  expect(versions).toHaveLength(1);
  expect(
    Buffer.from(required(s.artifacts.read(owner, versions[0].artifactId, 1)).bytes).toString(),
  ).toBe("First");
  expect(
    s.store.db
      .prepare("SELECT actionable FROM personal_inbox WHERE owner=? AND seq=?")
      .get(owner, required(failed).seq)?.actionable,
  ).toBe(0);
  expect(s.actions.list(owner)).toEqual([]);
});

test("a quoted conflict can be retrieved, while its title alone cannot select either branch", async () => {
  const { s, phone, mac, deliver, delivered, last } = setup();
  const draft = s.timeline.publish(owner, "draft", "First");
  await mac("save", "保存这版为《Report》", draft.id);
  const receipt = last();
  await mac("a", "更新《Report》第1版为：A", receipt.id);
  await mac("b", "更新《Report》第1版为：B", receipt.id);
  const conflict = last();
  await deliver();
  await phone("把《Report》第1版发给我");
  expect(s.actions.list(owner)).toHaveLength(0);
  await phone("把这个原件发回我的微信", delivered.get(conflict.text));
  const sent: string[] = [];
  await s.pickups.flush(account, {
    available: () => true,
    send: async (_step, item) => {
      sent.push(Buffer.from(item.bytes).toString());
      return { state: "accepted" };
    },
  });
  expect(sent).toEqual(["B"]);
});

test("a failed or unreferenced confirmation never upgrades unknown provider evidence", async () => {
  const { s, phone, mac, deliver, delivered, last } = setup();
  s.timeline.publish(owner, "draft", "First");
  await mac("copy", "保存刚才那版为《Report》");
  await phone("把《Report》第1版发给我");
  await s.pickups.flush(account, {
    available: () => true,
    send: async () => ({ state: "unknown" }),
  });
  const proof = last();
  await deliver();
  await phone("我已打开原件");
  await phone("我已打开原件", delivered.get(proof.text));
  const [action] = s.actions.list(owner);
  expect(s.pickups.status(owner, action.id)).toMatchObject({
    state: "unknown",
    seen: false,
    opened: false,
  });
  expect(s.pickups.status("other", action.id)).toBeUndefined();
});

async function editBatch(mail: boolean, extra: boolean, change?: "stop" | "rebind" | "withdraw") {
  const { s, mac, session, deliver, delivered, last, classify } = setup(mail);
  s.timeline.publish(owner, "draft", "Base");
  await mac("save", "保存这版为《Report》");
  const receipt = last();
  await deliver();
  if (extra) s.devices.send(session.token, { requestId: "other", text: "谢谢" });
  const first = s.devices.send(session.token, {
    text: "更新《Report》第1版为：Mac",
    requestId: "Mac",
    replyTo: receipt.id,
  });
  if (change)
    classify.mockImplementationOnce(async ({ input }) => {
      const current = { source: input.id, text: input.text };
      if (change === "stop") return { ...current, op: "stop" };
      if (change === "rebind") s.inbox.bind({ ...account, generation: account.generation + 1 });
      if (change === "withdraw")
        s.timeline.publish(owner, "withdraw", "", "deleted", required(first).id);
      return { ...current, op: "conversation", pending: "unrelated" };
    });
  const [second] = s.receive({
    ...account,
    previous: "",
    next: "mobile",
    continuous: true,
    messages: [
      {
        ...account,
        at: s.store.now(),
        direct: true,
        id: "412",
        text: "更新《Report》第1版为：Phone",
        quote: delivered.get(receipt.text),
      },
    ],
  });
  await s.idle(owner);
  expect(classify).toHaveBeenCalledTimes(mail ? 2 : 0);
  return { s, first, second, last };
}

test.each([
  { mail: false, extra: false },
  { mail: true, extra: false },
  { mail: false, extra: true },
  { mail: true, extra: true },
])(
  "both devices keep their private edits before the worker runs (mail=$mail, extra=$extra)",
  async ({ mail, extra }) => {
    const { s, first, second, last } = await editBatch(mail, extra);
    const files = s.artifacts.list(owner);
    const bodies = files.map((row) =>
      Buffer.from(required(s.artifacts.read(owner, row.artifactId, row.version)).bytes).toString(),
    );
    expect(bodies.sort()).toEqual(["Base", "Mac", "Phone"]);
    expect(files.filter((item) => item.conflict)).toMatchObject([
      {
        baseVersion: 1,
        sourceMessage: second.id,
        conflictOf: files.find((item) => item.version === 2)?.artifactId,
      },
    ]);
    expect(last().text).toContain("冲突副本");
    expect(new Set(files.filter((v) => v.baseVersion).map((v) => v.sourceMessage))).toEqual(
      new Set([first?.id, second.id]),
    );
    expect(s.actions.list(owner)).toEqual([]);
  },
);

test.each(["stop", "rebind", "withdraw"] as const)(
  "a %s during final classification cannot publish the earlier edit",
  async (change) => {
    const { s, first, second } = await editBatch(true, true, change);
    const files = s.artifacts.list(owner);
    expect(files.some((row) => row.sourceMessage === first?.id)).toBe(false);
    expect(files.some((row) => row.conflict)).toBe(false);
    expect(files).toHaveLength(change === "withdraw" ? 2 : 1);
    if (change === "withdraw")
      expect(files.some((row) => row.sourceMessage === second.id)).toBe(true);
    expect(s.actions.list(owner)).toEqual([]);
  },
);

test("an unsupported file name is rejected before a claim, even with a matching version", async () => {
  const { s, phone, last } = setup();
  const draft = s.timeline.publish(owner, "draft", "First");
  s.artifacts.save(owner, {
    requestId: "unsupported",
    title: "Report.exe",
    kind: "attachment",
    sourceMessage: draft.id,
    bytes: Buffer.from("sample"),
  });
  await phone("把《Report.exe》第1版发给我");
  expect(last().text).toContain("不支持微信取件");
  expect(s.actions.list(owner)).toEqual([]);
});
