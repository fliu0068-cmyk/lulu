import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "@agentherd/core";
import { expect, it } from "vitest";
import { sharedNotes } from "../src/lulu-shared.ts";

it("shares only explicitly published labels across restarts and both channels", () => {
  const dir = mkdtempSync(join(tmpdir(), "lulu-shared-"));
  const open = () => Store.open(join(dir, "shared.sqlite"));
  let db = open();
  try {
    const desktopSeen = new Map<string, string>();
    const phoneSeen = new Map<string, string>();
    const desktop = (text: string) => sharedNotes(db.memory, "desktop", desktopSeen)(text);
    const phone = (text: string) => sharedNotes(db.memory, "weixin", phoneSeen)(text);
    for (const sourceRef of ["desktop", "weixin"]) {
      db.memory.write([{ op: "add", kind: "note", abstract: "代号：私有内容" }], {
        actor: "owner",
        source: "said",
        sourceRef,
      });
    }
    expect(phone("/查共享 代号")).toContain("未找到");
    expect(desktop("/改共享 代号 覆盖")).toContain("未找到");
    expect(phone("/撤回共享 代号")).toContain("未找到");
    expect(desktop("/共享 代号 青松")).toContain("已共享");
    expect(phone("/共享 代号 红杉")).toContain("已存在");
    expect(phone("/查共享 代号")).toBe("【桌面】代号：青松");
    expect(phone("/改共享 代号 白桦")).toContain("已更新");
    expect(phone("/共享 文件 复习 清单.md")).toContain("已共享");
    db.close();
    db = open();
    expect(desktop("/查共享 代号")).toBe("【微信】代号：白桦");
    expect(desktop("/查共享 文件")).toBe("【微信】文件：复习 清单.md");
    expect(desktop("/撤回共享 代号")).toContain("已撤回");
    db.close();
    db = open();
    expect(phone("/查共享 代号")).toContain("未找到");
    expect(desktop("/查共享 代号")).toContain("未找到");
    expect(db.memory.list().filter((r) => r.abstract.includes("私有内容"))).toHaveLength(2);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("ignores ordinary text and rejects malformed commands without writing", () => {
  const db = Store.open(":memory:");
  try {
    const handle = sharedNotes(db.memory, "weixin");
    expect(handle("请解释 /共享 代号 青松")).toBeUndefined();
    for (const bad of [
      "/共享",
      "/共享 名称",
      "/共享 名称 值\n/共享 第二条 值",
      "/查共享 名称 内容",
      `/共享 标签 ${"长".repeat(151)}`,
    ]) {
      expect(handle(bad)).toContain("用法");
    }
    expect(db.memory.list()).toHaveLength(0);
  } finally {
    db.close();
  }
});

it("withdraws a shared fact from active search while retaining revisions and the original local chat", () => {
  const dir = mkdtempSync(join(tmpdir(), "lulu-recall-scope-"));
  const open = () => Store.open(join(dir, "shared.sqlite"));
  const chat = Store.open(join(dir, "desktop.sqlite"));
  let db = open();
  try {
    const desktop = sharedNotes(db.memory, "desktop");
    const phone = sharedNotes(db.memory, "weixin");
    chat.addHerderTurn("owner", "练习代号 SilverPine");
    expect(phone("/查共享 代号")).toContain("未找到");
    expect(desktop("/共享 代号 SilverPine")).toContain("已共享");
    const [first] = db.memory.search("SilverPine");
    expect(first).toMatchObject({ sourceRef: "desktop", scope: "lulu:shared:v1" });
    expect(phone("/查共享 代号")).toContain("SilverPine");
    expect(phone("/改共享 代号 GoldenBirch")).toContain("已更新");
    expect(db.memory.search("SilverPine")).toHaveLength(0);
    expect(desktop("/撤回共享 代号")).toContain("已变化");
    expect(desktop("/查共享 代号")).toContain("GoldenBirch");
    const [updated] = db.memory.search("GoldenBirch");
    expect(updated?.sourceRef).toBe("weixin");
    expect(desktop("/撤回共享 代号")).toContain("已撤回");
    db.close();
    db = open();
    expect(db.memory.search("SilverPine")).toHaveLength(0);
    expect(db.memory.search("GoldenBirch")).toHaveLength(0);
    expect(sharedNotes(db.memory, "weixin")("/查共享 代号")).toContain("未找到");
    expect(
      db.memory
        .revisions({ memoryId: updated.id })
        .some((r) => r.before?.abstract.includes("GoldenBirch")),
    ).toBe(true);
    expect(chat.searchHerderTurns("SilverPine")).toHaveLength(1);
    expect(db.searchHerderTurns("SilverPine")).toHaveLength(0);
  } finally {
    db.close();
    chat.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
