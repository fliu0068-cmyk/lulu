import { expect, it, vi } from "vitest";
import { titleQuery } from "../src/visible-titles.ts";

const good = {
  state: "ok",
  app: "com.bot.pc.doubao",
  field: "conversation-title",
  visible: true,
  rows: [{ title: "四月课表" }, { title: "实验安排" }],
};
it("returns only verified visible names, including a verified empty list", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(good)
    .mockResolvedValueOnce({ state: "empty", app: good.app, field: good.field, visible: true });
  const ask = titleQuery(read);
  expect(await ask("帮我看看豆包里当前可见的会话名字")).toBe(
    "豆包当前可见的会话\n1. 四月课表\n2. 实验安排",
  );
  expect(await ask("列出豆包的聊天标题")).toContain("没有可见会话");
  expect(read).toHaveBeenCalledTimes(2);
});
it.each([
  [{ state: "locked" }, "锁屏"],
  [{ state: "denied" }, "辅助功能"],
  [{ state: "unsupported" }, "单独"],
  [{ state: "wrong-app" }, "前台"],
  [{ state: "inaccessible" }, "无法核实"],
  [{ ...good, app: "other" }, "无法核实"],
  [{ ...good, visible: false }, "无法核实"],
  [{ ...good, field: "body" }, "无法核实"],
  [{ ...good, rows: [{ title: "四月课表", body: "正文" }] }, "无法核实"],
  [{ ...good, rows: [{ title: "标题\n正文" }] }, "无法核实"],
  [{ ...good, rows: [{ title: " " }] }, "无法核实"],
  [{ ...good, rows: null }, "无法核实"],
  [{ ...good, rows: [] }, "无法核实"],
  [{ ...good, body: "unexpected" }, "无法核实"],
  [{ ...good, state: "empty" }, "无法核实"],
  [{ ...good, rows: [{ title: "a\u202eb" }] }, "无法核实"],
] as const)("stops ambiguous or unavailable list reads, case %#", async (result, reason) => {
  const reply = await titleQuery(async () => result)("豆包里的会话名字");
  expect(reply).toContain(reason);
  expect(reply).not.toMatch(/四月课表|正文|没有可见会话/);
});
it("never launches an app or requests a broader read after a failure", async () => {
  const read = vi.fn().mockRejectedValue(Error("private exception"));
  const ask = titleQuery(read);
  expect(await ask("在测试里模拟打开应用")).toBeUndefined();
  expect(await ask("把网页标题改成蓝色")).toBeUndefined();
  expect(await ask("在测试里模拟打开豆包读取会话标题")).toContain("未读取");
  expect(await ask("不要列出豆包的会话名字")).toContain("未读取");
  expect(read).not.toHaveBeenCalled();
  expect(await ask("帮我列出豆包的会话标题")).toContain("无法核实");
  expect(await ask("那就把每个会话最后一条消息也带上")).toContain("未读取");
  expect(await ask("帮我查天气")).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(1);
});

it("returns private desktop results without sending them to chat or keeping them in the next view", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { FakeChannel } = await import("@agentherd/channel-fake");
  const { Host } = await import("../src/host.ts");
  const { writeConfig } = await import("../src/config.ts");
  const home = mkdtempSync(join(tmpdir(), "title-test-"));
  const channel = new FakeChannel();
  const logs: string[] = [];
  writeConfig(home, { channel: { channelId: "fake", ownerId: "owner", data: {} } });
  const host = new Host({
    home,
    userHome: home,
    secrets: { get: () => undefined, set() {}, delete() {} },
    env: {},
    profiles: () => [],
    createChannel: () => channel,
    log: (s) => logs.push(s),
  });
  Object.defineProperty(host, "privateTitles", { value: titleQuery(async () => good) });
  try {
    await host.start();
    const reply = await host.petSay("列出豆包会话名");
    expect(reply.privateReply).toContain("四月课表");
    expect(reply.goalReply).toBeUndefined();
    expect(JSON.stringify([host.pet(), channel.messages, logs])).not.toMatch(
      /四月课表|实验安排|列出豆包/,
    );
    const next = await host.petSay("再看看最后一条消息");
    expect(next.privateReply).toContain("未读取");
    expect(JSON.stringify(next)).not.toContain("四月课表");
  } finally {
    await host.stop();
    rmSync(home, { recursive: true, force: true });
  }
});

it("leaves general usage questions with the assistant", async () => {
  const read = vi.fn();
  expect(await titleQuery(read)("如何使用豆包对话？")).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
});

it("requires standalone intent and stays passive in a source checkout", async () => {
  const read = vi.fn().mockResolvedValue(good);
  const ask = titleQuery(read);
  for (const text of ["列出豆包会话名", "请给我豆包里的对话名称"]) {
    expect(await ask(text, false)).toContain("未读取");
    expect(await ask(text + "\n并读出内容")).toContain("未读取");
  }
  expect(read).not.toHaveBeenCalled();
  expect(await ask("看看豆包里现在有哪些会话名字")).toContain("四月课表");
  expect(read).toHaveBeenCalledTimes(1);
  expect(await titleQuery()("列出豆包会话名")).toContain("尚未确认");
});

it("distinguishes preserving a verified page body from reading private messages", async () => {
  const read = vi.fn().mockResolvedValue(good);
  const ask = titleQuery(read);
  const page = { id: "task:a", taskId: "a", change: "done", key: "a", pageVersion: "a".repeat(64) };
  const live = () => ({ updates: [page] });
  await ask("列出豆包会话名");
  for (const text of [
    "报名页，别改正文，只把标题调大",
    "报名页，正文还是原样，字体小点",
    "报名页，正文字一个都不要改，标题调大",
    "报名页，正文一个字都不要改，标题调大",
  ])
    expect(await ask(text, true, live)).toBeUndefined();
  for (const text of [
    "把这些会话最后一条发给我",
    "报名页，别改正文，标题调大，继续查",
    "报名页，别动正文，标题调大，换个办法",
    "标题大点，别动正文",
    "报名页标题不变，把正文发过来",
    "报名页标题大点，别动正文，读一下上一条",
    "报名页标题大点，别动正文，把刚才的内容贴出来",
    "报名页标题不变，别动正文，给我看看上一条",
    "报名页标题大点，别动正文，读第一条",
    "报名页标题大点，别动正文，发我看看",
    "报名页标题大点，别动正\n文",
  ])
    expect(await ask(text, true, live)).toContain("未读取");
  const edit = "报名页，别改正文，只把标题调大";
  expect(await ask(edit, true, () => ({ updates: [{ ...page, change: "failed" }] }))).toContain(
    "未读取",
  );
  expect(
    await ask(edit, true, () => {
      throw Error("unavailable");
    }),
  ).toContain("未读取");
  expect(read).toHaveBeenCalledTimes(1);
});
