import type { DatabaseSync } from "node:sqlite";
import { encouragement, feeling, progressBrief, timeWindow, windowPlan } from "./lulu-brief.ts";
import type { Goal } from "./lulu-goals.ts";

export function preference(text: string) {
  const t = text.trim().replace(/[。！!]$/u, "");
  const minutes = timeWindow(t);
  if (minutes) return "空档 " + minutes;
  if (feeling(t)) return "心情 " + t;
  if (/^(?:[/／]简报|今日简报|今天先做什么|有哪些目标快到期了)[？?]?$/u.test(t)) return "简报";
  const daily = /^每天(\d{1,2})[:：](\d\d)(?:给我|发送)?(?:今日|目标)?简报$/u.exec(t);
  if (daily) return "简报 " + daily[1].padStart(2, "0") + ":" + daily[2];
  if (t === "关闭每日简报" || t === "关闭目标简报") return "简报 关闭";
  const alarm = /^每天(\d{1,2})[:：](\d\d)提醒我(?:推进|完成|查看)?目标$/u.exec(t);
  if (alarm) return `提醒 ${alarm[1].padStart(2, "0")}:${alarm[2]}`;
  if (/^(关闭|停止)目标提醒$/u.test(t)) return "提醒 关闭";
  if (t === "查看陪伴设置") return "陪伴";
  if (t === "今天先休息" || t === "今天别提醒我") return "今天休息";
  if (t === "给我打打气" || t === "陪我看看进度") return "打气";
  const name = /^以后叫我([\p{L}\p{N}]{1,12})$/u.exec(t);
  if (name) return `称呼 ${name[1]}`;
  const tone = /^(?:以后)?用(简洁|温柔|鼓励)的语气提醒我$/u.exec(t);
  if (tone) return `语气 ${tone[1]}`;
  return undefined;
}

export function companion(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS companion(
 id INTEGER PRIMARY KEY CHECK(id=1),name TEXT DEFAULT '',tone TEXT DEFAULT '温柔',
 alarm TEXT DEFAULT '',rest TEXT DEFAULT '',last TEXT DEFAULT '');
 CREATE TABLE IF NOT EXISTS weekly_rest(id INTEGER PRIMARY KEY CHECK(id=1),label TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS lulu_daily(id INTEGER PRIMARY KEY CHECK(id=1),clock TEXT DEFAULT '',last TEXT DEFAULT '');
 INSERT OR IGNORE INTO lulu_daily(id) VALUES(1);
 INSERT OR IGNORE INTO companion(id) VALUES(1);`);
  function daily() {
    return db.prepare("SELECT clock,last FROM lulu_daily WHERE id=1").get() as {
      clock: string;
      last: string;
    };
  }
  function settings() {
    return db.prepare("SELECT * FROM companion WHERE id=1").get() as unknown as Record<
      string,
      string
    >;
  }
  function calendar(today: string) {
    const label = String(
      db.prepare("SELECT label FROM weekly_rest WHERE id=1").get()?.label ?? "无",
    );
    const days = label === "周末" ? "六日" : label.slice(1);
    const skipToday = settings().rest === today;
    const start = new Date(today).getUTCDay();
    return {
      label,
      weekly: days.length,
      off: (offset: number) =>
        (offset === 0 && skipToday) ||
        days.includes("日一二三四五六"[(((start + offset) % 7) + 7) % 7]),
    };
  }
  function feedback(g: Goal | undefined, today: string, notification = false) {
    const { name, tone } = settings();
    const who = name ? `${name}，` : "";
    if (calendar(today).off(0)) return `${who}今天休息，改天再看看。`;
    if (!g) return `${who}目前没有进行中的目标。`;
    const complete = g.done === g.total;
    const summary = notification ? "" : `「${g.title}」${g.done}/${g.total} 份。`;
    if (complete)
      return (
        who +
        summary +
        (tone === "简洁" ? "已完成。" : "最后一份也完成了！可以先歇歇，想复盘时再叫我。")
      );
    const step = `下一份约 ${g.minutes} 分钟。`;
    if (tone === "简洁") return who + summary + step;
    if (tone === "鼓励")
      return who + summary + (g.done ? "已经有进展了！" : "从第一份开始吧！") + step;
    return `${who + summary + (g.due < today ? "时间可以重新安排。" : "不用一次做完。") + step}累了就先休息。`;
  }
  function handle(input: string, today: string) {
    const slot = /^空档 ([1-9]\d{0,3})$/u.exec(input);
    if (slot && Number(slot[1]) <= 1440)
      return windowPlan(progressBrief(db, today, calendar(today)), Number(slot[1]));
    if (input === "简报") return progressBrief(db, today, calendar(today)).detail;
    if (input.startsWith("简报 ")) {
      const clock = input.slice(3).trim();
      if (clock !== "关闭" && !/^([01]\d|2[0-3]):[0-5]\d$/u.test(clock))
        return "请用 24 小时制，例如 /目标 简报 09:00";
      db.prepare("UPDATE lulu_daily SET clock=? WHERE id=1").run(clock === "关闭" ? "" : clock);
      return clock === "关闭"
        ? "目标简报已关闭。"
        : "已设置每天 " + clock + " 在电脑提醒。休息日和免打扰期间不推送。";
    }
    if (input.startsWith("心情 ")) {
      const { name, tone } = settings();
      return encouragement(
        feeling(input.slice(3)),
        tone,
        name,
        progressBrief(db, today, calendar(today)),
      );
    }
    const m = /^(称呼|语气|提醒)\s+(.+)$/u.exec(input);
    if (m) {
      const [, key, value] = m;
      if (key === "称呼") {
        if (!/^[\p{L}\p{N}]{1,12}$/u.test(value)) return "称呼限 1 至 12 个汉字、字母或数字。";
        db.prepare("UPDATE companion SET name=?").run(value === "清除" ? "" : value);
      } else if (key === "语气") {
        if (!["温柔", "简洁", "鼓励"].includes(value)) return "语气可选温柔、简洁或鼓励。";
        db.prepare("UPDATE companion SET tone=?").run(value);
      } else {
        if (value !== "关闭" && !/^([01]\d|2[0-3]):[0-5]\d$/u.test(value))
          return "请用 24 小时制，例如 /目标 提醒 19:30";
        db.prepare("UPDATE companion SET alarm=?").run(value === "关闭" ? "" : value);
      }
    } else if (input === "今天休息") {
      db.prepare("UPDATE companion SET rest=?").run(today);
      return "今天不再提醒，目标进度保持不变。";
    } else if (input === "打气") {
      const g = db
        .prepare("SELECT * FROM goals WHERE state='进行中' ORDER BY due,id LIMIT 1")
        .get() as unknown as Goal | undefined;
      return feedback(g, today);
    } else if (input !== "陪伴") return;
    const s = settings();
    return `称呼 · ${s.name || "未设置"}\n语气 · ${s.tone}\n目标简报 · ${daily().clock || "关闭"}\n目标提醒 · ${s.alarm || "关闭"}${calendar(today).off(0) ? "（今天休息）" : ""}${s.alarm ? "\n需保持桌宠运行并允许通知。免打扰时段不提醒。" : ""}`;
  }
  function claim(today: string, time: string, tasks?: () => string) {
    const s = settings();
    const cal = calendar(today);
    if (cal.off(0)) return;
    const schedule = daily();
    if (schedule.clock && time >= schedule.clock && schedule.last < today) {
      const b = progressBrief(db, today, cal);
      if (
        db.prepare("UPDATE lulu_daily SET last=? WHERE id=1 AND last<?").run(today, today).changes
      ) {
        if (s.alarm && time >= s.alarm && s.last < today)
          db.prepare("UPDATE companion SET last=? WHERE id=1").run(today);
        return [b.summary + b.step, tasks?.()].filter(Boolean).join("\n");
      }
    }
    if (!s.alarm || s.last >= today || time < s.alarm) return;
    const g = db
      .prepare(`SELECT * FROM goals WHERE state='进行中'
 AND minutes<=(SELECT budget FROM settings WHERE id=1)-COALESCE((SELECT sum(minutes) FROM work WHERE day=?),0)
 ORDER BY due,id LIMIT 1`)
      .get(today) as unknown as Goal | undefined;
    if (!g) return;
    const body = feedback(g, today, true);
    if (db.prepare("UPDATE companion SET last=? WHERE id=1 AND last<?").run(today, today).changes)
      return body;
  }
  return { handle, claim, feedback, calendar };
}
