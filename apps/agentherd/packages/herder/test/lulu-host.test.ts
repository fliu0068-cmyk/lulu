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
