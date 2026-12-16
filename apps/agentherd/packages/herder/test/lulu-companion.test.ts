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

it("combines due and stalled goals, counts workdays and carries a private daily claim across restarts", () => {
  const dir = mkdtempSync(join(tmpdir(), "lulu-daily-"));
  const file = join(dir, "goals.sqlite");
  let db = openGoals(file);
  try {
    const fri = "2027-01-01",
      thu = "2027-01-07";
    db.run("休息日 周末", fri);
    db.run("新增 2027-01-06 4 15 私人草案", fri);
    db.run("新增 2027-01-09 3 30 私人研究", fri);
    db.run("新增 2027-01-08 2 30 暂停项目", fri);
    db.run("暂停 3 1", fri);
    db.run("记录 1 1 1", fri);
    expect(db.buddy.handle("简报", "2027-01-06")).not.toContain("三个工作日");
    const brief = db.buddy.handle("简报", thu);
    expect(brief).toContain("1 项逾期");
    expect(brief).toContain("1 项两天内到期");
    expect(brief).toContain("1 项连续三个工作日");
    expect(brief).not.toContain("暂停项目");
    expect(brief).toContain("#1 第 2 份");
    expect(db.reminder(thu, "09:00")).toBeUndefined();
    expect(db.buddy.handle("简报 25:10", thu)).toContain("24 小时");
    db.buddy.handle("简报 09:00", thu);
    db.buddy.handle("提醒 09:00", thu);
    expect(db.reminder(thu, "08:59")).toBeUndefined();
    const body = db.reminder(thu, "09:00", () => "已完成 2 项");
    expect(body).toContain("已完成 2 项");
    expect(body).not.toContain("私人");
    db.close();
    db = openGoals(file);
    expect(db.reminder(thu, "09:01")).toBeUndefined();
    db.buddy.handle("今天休息", "2027-01-08");
    expect(db.reminder("2027-01-08", "10:00")).toBeUndefined();
    expect(db.reminder("2027-01-09", "10:00")).toBeUndefined();
    expect(db.reminder("2027-01-11", "10:00")).toContain("逾期");
    db.buddy.handle("简报 关闭", thu);
    db.buddy.handle("提醒 关闭", thu);
    expect(db.reminder("2027-01-12", "10:00")).toBeUndefined();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps standalone feelings local, responds to real progress and does not infer completion", async () => {
  const home = mkdtempSync(join(tmpdir(), "lulu-feel-"));
  const say = (text: string) =>
    goalDialog(home, text, false, async () => {
      throw Error("model");
    });
  try {
    expect(await say("每天9:00给我简报")).toContain("09:00");
    expect(await say("查看陪伴设置")).toContain("目标简报 · 09:00");
    await say("/目标 新增 2099-01-01 4 15 小说");
    await say("/目标 记录 1 1 1");
    expect(await say("我只有15分钟，先做什么")).toContain("建议安排");
    expect(await say("我今天工作了一整天，有点累")).toContain("15 分钟");
    expect(await say("我有点累")).toContain("15 分钟");
    expect(await say("我有点难过")).toContain("我在");
    expect(await say("卡住了")).toContain("第 2 份");
    expect(await say("我终于做完了！")).toContain("庆祝");
    expect(await say("/简报")).toContain("1/4");
    for (const line of ["她说我累了", "我不累", "我好开心吗？", "我累了，帮我写计划"])
      expect(await say(line)).toBeUndefined();
    expect(await say("关闭每日简报")).toContain("关闭");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("fits a short gap to actual time left and leaves the plan untouched", () => {
  const db = openGoals(":memory:");
  const day = "2027-01-04";
  try {
    db.run("计划 40", day);
    db.run("新增 2027-01-06 4 30 长文", day);
    db.run("新增 2027-01-07 4 10 短文", day);
    db.run("记录 2 1 1", day);
    const before = db.rows();
    expect(db.buddy.handle("空档 15", day)).toContain("短文 · 第 2 份");
    expect(db.buddy.handle("空档 60", day)).toContain("可用 30 分钟");
    expect(db.buddy.handle("空档 5", day)).toContain("不计入进度");
    expect(db.rows()).toEqual(before);
    db.buddy.handle("今天休息", day);
    expect(db.buddy.handle("空档 30", day)).toContain("休息");
    expect(db.buddy.handle("心情 写代码卡住了", day)).toContain("先缓一缓");
  } finally {
    db.close();
  }
});
