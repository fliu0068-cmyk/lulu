import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { goalDialog, goalReminder } from "../src/lulu-dialog.ts";
import { openGoals } from "../src/lulu-goals.ts";

it("only reminds once per local day after opt-in and keeps private titles off the lock screen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lulu-companion-"));
  const say = (text: string) =>
    goalDialog(dir, text, false, async () => {
      throw Error("unexpected model");
    });
  const tick = (day: number, hour: number) => goalReminder(dir, new Date(2098, 0, day, hour, 30));
  try {
    await say("/目标 新增 2099-01-01 5 15 私人项目");
    expect(tick(1, 20)).toBeUndefined();
    await say("以后叫我小林");
    await say("用简洁的语气提醒我");
    expect(await say("每天25:90提醒我目标")).toContain("24 小时");
    await say("每天19:30提醒我目标");
    expect(tick(1, 18)).toBeUndefined();
    expect(tick(1, 19)).toBe("小林，下一份约 15 分钟。");
    expect(tick(1, 20)).toBeUndefined();
    expect(tick(2, 19)).toContain("小林");
    await say("关闭目标提醒");
    expect(tick(3, 19)).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
it("skips rest days, exhausted budgets, paused and finished goals", () => {
  const db = openGoals(":memory:");
  const d = "2027-01-01";
  try {
    db.run("新增 2027-02-01 2 30 写作", d);
    db.buddy.handle("提醒 10:00", d);
    db.buddy.handle("今天休息", d);
    expect(db.reminder(d, "12:00")).toBeUndefined();
    db.run("计划 30", d);
    db.run("记录 1 1 1", "2027-01-02");
    expect(db.reminder("2027-01-02", "12:00")).toBeUndefined();
    db.run("暂停 1 2", "2027-01-03");
    expect(db.reminder("2027-01-03", "12:00")).toBeUndefined();
    db.run("恢复 1 3", "2027-01-03");
    expect(db.reminder("2027-01-03", "12:00")).toContain("30 分钟");
    db.run("记录 1 4 1", "2027-01-03");
    expect(db.reminder("2027-01-04", "12:00")).toBeUndefined();
  } finally {
    db.close();
  }
});
