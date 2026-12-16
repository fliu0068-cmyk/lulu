import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openLuluHost } from "../src/lulu-host.ts";

it("isolates owner and bot, invalidates old callbacks and locks out other hosts", () => {
  const root = mkdtempSync(join(tmpdir(), "lulu-owner-"));
  let host = openLuluHost(root);
  try {
    expect(() => openLuluHost(root)).toThrow(/locked/);
    const a = host.bind("../a", "bot");
    expect(a.weixin("b", "bot", "/共享 标签 假")).toBeUndefined();
    expect(a.weixin("../a", "other", "/共享 标签 假")).toBeUndefined();
    expect(a.desktop("/共享 标签 甲")).toContain("已共享");
    const b = host.bind("b", "bot");
    expect(a.desktop("/查共享 标签")).toBeUndefined();
    expect(a.weixin("../a", "bot", "/查共享 标签")).toBeUndefined();
    expect(b.desktop("/查共享 标签")).toContain("未找到");
    expect(b.weixin("b", "bot", "/共享 标签 乙")).toContain("已共享");
    expect(host.bind("../a", "other").desktop("/查共享 标签")).toContain("未找到");
    host.close();
    host = openLuluHost(root);
    expect(host.bind("../a", "bot").desktop("/查共享 标签")).toContain("甲");
    expect(host.bind("b", "bot").desktop("/查共享 标签")).toContain("乙");
    expect(() => host.bind("", "bot")).toThrow();
  } finally {
    host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("allows only one winner for competing edits and rejects stale deletion after recreation", async () => {
  const root = mkdtempSync(join(tmpdir(), "lulu-race-"));
  const host = openLuluHost(root);
  try {
    const { desktop, weixin } = host.bind("a", "b");
    const phone = (text: string) => weixin("a", "b", text);
    desktop("/共享 代号 甲");
    expect(phone("/改共享 代号 乙")).toContain("核对");
    phone("/查共享 代号");
    const results = await Promise.all(
      [desktop, phone].map((send, i) => Promise.resolve().then(() => send(`/改共享 代号 新${i}`))),
    );
    expect(results.filter((x) => x?.includes("已更新"))).toHaveLength(1);
    expect(phone("/撤回共享 代号")).toContain("核对");
    expect(phone("/查共享 代号")).toContain("新0");
    desktop("/撤回共享 代号");
    desktop("/共享 代号 重建");
    expect(phone("/改共享 代号 旧")).toContain("核对");
    expect(phone("/查共享 代号")).toContain("重建");
    host.unbind();
    expect(desktop("/查共享 代号")).toBeUndefined();
  } finally {
    host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("reuses a workflow, resumes after restart and rejects stale results", async () => {
  const root = mkdtempSync(join(tmpdir(), "lulu-topic-"));
  let host = openLuluHost(root);
  try {
    let access = host.bind("me", "bot");
    const run = (s: string) =>
      access.topic(
        s,
        async (_, user) => (JSON.parse(user).flow ? "冲突" : "铺垫"),
        () => true,
      );
    expect(await run("/保存流程 默认 找冲突")).toContain("已保存");
    expect(await run("按上次的方法，第一集")).toBe("冲突");
    expect(await run("/用流程 默认 第二集")).toBe("冲突");
    host.close();
    host = openLuluHost(root);
    access = host.bind("me", "bot");
    expect(await run("/查看话题 默认")).toContain("第二集");
    expect(await run("/续聊 默认 细说")).toBe("铺垫");
    const pending = run("/续聊 默认 继续");
    await run("/删除话题 默认");
    expect(await pending).toContain("变化");
    access = host.bind("other", "bot");
    expect(await run("/查看流程 默认")).toContain("没有找到");
  } finally {
    host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("resumes only this binding's chosen topic and latest named workflow after restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "lulu-focus-"));
  let host = openLuluHost(root);
  const calls: string[] = [];
  const complete = async (_: string, input: string) => {
    calls.push(input);
    return "结果";
  };
  try {
    let access = host.bind("alice", "bot");
    await access.topic("/话题 方案 " + "甲".repeat(250) + "第二份是蓝色", complete, () => true);
    await access.topic("/保存流程 剧本 先写冲突后给建议", complete, () => true);
    host.close();
    host = openLuluHost(root);
    access = host.bind("alice", "bot");
    await access.topic("刚才那三个，你觉得第二个怎么样？", complete, () => true);
    expect(calls[0]).toContain("第二份是蓝色");
    await access.topic("按上次的方法，剧本正文", complete, () => true);
    expect(calls[1]).toContain("先写冲突");
    expect(calls[1]).not.toContain("蓝色");
    access = host.bind("other", "bot");
    expect(await access.topic("接着聊", complete, () => true)).toContain("没有可续聊");
    expect(calls).toHaveLength(2);
  } finally {
    host.close();
    rmSync(root, { recursive: true, force: true });
  }
});
