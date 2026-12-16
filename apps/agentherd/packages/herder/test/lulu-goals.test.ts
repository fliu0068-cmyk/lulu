import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openGoals } from "../src/lulu-goals.ts";

const today = "2026-12-31";
it("prioritizes deadlines, rolls over unfinished tasks, respects today’s work and pause", () => {
  const db = openGoals(":memory:");
  const run = (cmd: string) => db.run(cmd, today);
  try {
    run("新增 2027-01-08 10 20 写作");
    run("新增 2026-12-31 3 20 面试");
    expect(run("计划 40")).toContain("时间不足");
    expect(run("计划 40")).toContain("2026-12-31  #2 面试 第1至2份");
    expect(run("列表")).toContain("0/3");
    run("记录 2 1 1");
    expect(run("计划 40")).toContain("2026-12-31  #2 面试 第2份");
    expect(db.run("计划 40", "2027-01-01")).toContain("已逾期 1 天");
    run("暂停 2 2");
    expect(run("计划 40")).not.toContain("面试");
    expect(() => run("记录 2 3 1")).toThrow();
    run("恢复 2 3");
    run("改期 2 4 2027-01-15");
    expect(run("计划 40")).toContain("2026-12-31  #1 写作");
    expect(() => run("记录 2 5 3")).toThrow();
    expect(run("记录 2 5 2")).toContain("完成");
    expect(run("计划 40")).toContain("暂无可安排");
    expect(() => run("恢复 2 6")).toThrow();
    run("取消 1 1");
    expect(run("计划 40")).toContain("暂无进行中");
  } finally {
    db.close();
  }
});
it("rejects invalid dates, impossible units and duplicate names", () => {
  const db = openGoals(":memory:");
  try {
    for (const cmd of [
      "新增 2027-02-29 1 10 甲",
      "新增 2027-03-01 0 10 甲",
      "计划 -1",
      "新增 2026-12-01 1 10 甲",
    ])
      expect(() => db.run(cmd, today)).toThrow();
    db.run("新增 2027-03-01 1 50 甲", today);
    expect(() => db.run("新增 2027-03-01 2 10 甲", today)).toThrow();
    expect(db.run("计划 30", today)).toContain("时间不足");
  } finally {
    db.close();
  }
});
it("serializes two clients and persists one progress entry", () => {
  const dir = mkdtempSync(join(tmpdir(), "lulu-goals-"));
  const file = join(dir, "goals.sqlite");
  const a = openGoals(file),
    b = openGoals(file);
  try {
    a.run("新增 2027-01-05 10 15 复习", today);
    b.run("记录 1 1 2", today);
    expect(() => a.run("记录 1 1 2", today)).toThrow(/版本/);
    expect(a.run("计划 60", today)).toContain("已记录 30 分钟");
  } finally {
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
it("runs the local CLI twice under an isolated home", () => {
  const home = mkdtempSync(join(tmpdir(), "lulu-cli-"));
  const cli = (input: string) =>
    execFileSync(
      process.execPath,
      [join(import.meta.dirname, "../../../../../scripts/lulu-v2/goals.mjs")],
      { input, encoding: "utf8", env: { HOME: home } },
    );
  try {
    expect(cli("计划 40\n新增 2099-01-01 4 20 读书\n退出\n")).toContain("第1至2份");
    expect(cli("计划\n")).toContain("每天预算 40 分钟");
    expect(cli("记录 1 1 1\n列表\n")).toContain("版本2 读书 · 进行中 · 1/4");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("shares rest days between the forecast and delayed reminder checks", () => {
  const db = openGoals(":memory:");
  try {
    db.run("面试计划 2027-01-08 20 周末", today);
    expect(db.run("计划", today)).toContain("时间不足");
    expect(() => db.run("面试计划 2027-01-10 60 无", today)).toThrow("已存在");
    db.buddy.handle("提醒 08:00", today);
    db.run("记录 1 1 1", today);
    expect(db.run("计划", "2027-01-02")).toContain("2027-01-04  #1 面试 第2份");
    expect(db.reminder("2027-01-02", "12:00")).toBeUndefined();
    expect(db.reminder("2027-01-03", "23:59")).toBeUndefined();
    expect(db.reminder("2027-01-04", "07:59")).toBeUndefined();
    expect(db.reminder("2027-01-04", "13:00")).toBeTruthy();
    expect(db.reminder("2027-01-04", "15:00")).toBeUndefined();
    expect(db.reminder("2027-01-05", "08:00")).toBeTruthy();
  } finally {
    db.close();
  }
});
