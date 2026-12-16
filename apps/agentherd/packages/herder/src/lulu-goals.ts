import { DatabaseSync } from "node:sqlite";
import { companion } from "./lulu-companion.ts";

export type Goal = {
  id: number;
  title: string;
  due: string;
  total: number;
  done: number;
  minutes: number;
  state: string;
  version: number;
};
function day(s: string) {
  const n = Date.parse(s);
  if (
    !/^\d{4}-\d\d-\d\d$/.test(s) ||
    !Number.isFinite(n) ||
    new Date(n).toISOString().slice(0, 10) !== s
  )
    throw Error("日期应为有效的 YYYY-MM-DD");
  return n / 86400000;
}
function count(s: string, max = 100000) {
  if (!/^[1-9]\d*$/.test(s) || Number(s) > max) throw Error(`请输入1到${max}的整数`);
  return Number(s);
}
export const goalHelp = [
  "休息日 周末 / 周日 / 周六 / 无（全局）",
  "新增 截止日期 总份数 每份分钟 目标名称",
  "列表 ｜ 计划 每天可用分钟 ｜ 记录 编号 版本 本次完成份数",
  "暂停 编号 版本 ｜ 恢复 编号 版本 ｜ 取消 编号 版本 ｜ 改期 编号 版本 新日期",
].join("\n");
function show(g: Goal) {
  return `#${g.id} 版本${g.version} ${g.title} · ${g.state} · ${g.done}/${g.total} 份 · 每份 ${g.minutes} 分钟 · 截止 ${g.due}`;
}

// A seven-day projection on fresh rows. No forecast is written back as actual work.
function plan(
  pending: Goal[],
  today: string,
  budget: number,
  spent: number,
  calendar: ReturnType<ReturnType<typeof companion>["calendar"]>,
) {
  if (!pending.length) return "暂无进行中的目标。";
  const start = day(today);
  const lines = [`今天已记录 ${spent} 分钟，每天预算 ${budget} 分钟。`];
  if (calendar.weekly) lines.push("每周休息日：" + calendar.label);
  let cumulative = 0;
  const available = calendar.off(0) ? 0 : Math.max(0, budget - spent);
  for (const g of pending) {
    cumulative += (g.total - g.done) * g.minutes;
    const distance = day(g.due) - start;
    let days = distance - Math.floor(Math.max(distance, 0) / 7) * calendar.weekly;
    for (let i = 1; i <= distance % 7; i++) if (calendar.off(i)) days--;
    if (days < 0) lines.push(`#${g.id} 已逾期 ${-days} 天，请评估改期。`);
    else if (
      distance >= 7 &&
      (cumulative > available + days * budget ||
        g.total - g.done >
          Math.floor(available / g.minutes) + days * Math.floor(budget / g.minutes))
    )
      lines.push(`#${g.id} 截止前时间不足，请增加预算或改期。`);
  }
  for (let offset = 0; offset < 7; offset++) {
    let free = calendar.off(offset) ? 0 : offset === 0 ? available : budget;
    const items = [];
    for (const g of pending) {
      const n = Math.min(g.total - g.done, Math.floor(free / g.minutes));
      if (!n) continue;
      free -= n * g.minutes;
      const range = n === 1 ? `第${g.done + 1}份` : `第${g.done + 1}至${g.done + n}份`;
      items.push(`#${g.id} ${g.title} ${range}（${n * g.minutes}分钟）`);
      g.done += n;
    }
    const date = new Date((start + offset) * 86400000).toISOString().slice(0, 10);
    for (const g of pending) {
      if (g.due === date && g.done < g.total)
        lines.push(
          `#${g.id} 截止前时间不足，预计还有 ${g.total - g.done} 份未完成，请增加预算或改期。`,
        );
    }
    if (items.length || !offset)
      lines.push(
        `${date}  ${calendar.off(offset) ? "休息日" : items.join("，") || "暂无可安排的完整任务"}`,
      );
  }
  for (const g of pending)
    if (g.done < g.total) lines.push(`#${g.id} 七天后预计还剩 ${g.total - g.done} 份。`);
  return lines.join("\n");
}

export function openGoals(path: string) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout=3000;
 CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY CHECK(id=1), budget INTEGER NOT NULL);
 INSERT OR IGNORE INTO settings VALUES(1,60);
 CREATE TABLE IF NOT EXISTS goals(
 id INTEGER PRIMARY KEY,title TEXT NOT NULL,due TEXT NOT NULL,total INTEGER NOT NULL,
 done INTEGER NOT NULL DEFAULT 0,minutes INTEGER NOT NULL,state TEXT NOT NULL DEFAULT '进行中',
 version INTEGER NOT NULL DEFAULT 1,CHECK(done BETWEEN 0 AND total));
 CREATE UNIQUE INDEX IF NOT EXISTS open_title ON goals(title) WHERE state IN ('进行中','暂停');
 CREATE TABLE IF NOT EXISTS goal_advice(goal INTEGER,kind TEXT,version INTEGER,day TEXT,content TEXT,
 PRIMARY KEY(goal,kind,version,day));
 CREATE UNIQUE INDEX IF NOT EXISTS goal_phase_once ON goal_advice(goal) WHERE kind='拆解';
 CREATE TRIGGER IF NOT EXISTS refresh_review AFTER INSERT ON goal_advice WHEN NEW.kind='拆解'
 BEGIN DELETE FROM goal_advice WHERE goal=NEW.goal AND kind='复盘' AND version=NEW.version AND day=NEW.day; END;
 CREATE TABLE IF NOT EXISTS work(goal INTEGER,version INTEGER,day TEXT,minutes INTEGER,PRIMARY KEY(goal,version));`);
  } catch (e) {
    db.close();
    throw e;
  }
  const buddy = companion(db);
  function get(id: number | bigint) {
    return db.prepare("SELECT * FROM goals WHERE id=?").get(id) as unknown as Goal;
  }
  function apply(input: string, today: string): string {
    const schedule = /^面试计划 (\d{4}-\d\d-\d\d) (\d+) (周末|周[一二三四五六日]|无)$/.exec(input);
    if (schedule) {
      const [, due, budget, label] = schedule;
      if (count(budget, 1440) < 20) throw Error("每份练习需要至少20分钟");
      const result = apply("新增 " + due + " 12 20 面试", today);
      apply("休息日 " + label, today);
      db.prepare("UPDATE settings SET budget=? WHERE id=1").run(Number(budget));
      return result;
    }
    if (/^休息日 (周末|周[一二三四五六日]|无)$/.test(input)) {
      const label = input.slice(4);
      db.prepare("INSERT OR REPLACE INTO weekly_rest VALUES(1,?)").run(label);
      return "所有目标每周休息日：" + label;
    }
    const [op, ...args] = input.trim().split(/\s+/u);
    if (op === "列表" || op === "计划") {
      if (op === "计划" && args.length > 1) return goalHelp;
      if (op === "计划" && args.length)
        db.prepare("UPDATE settings SET budget=? WHERE id=1").run(count(args[0], 1440));
      const rows = db.prepare("SELECT * FROM goals ORDER BY due,id").all() as unknown as Goal[];
      if (op === "列表") return rows.map(show).join("\n") || "暂无目标。";
      const spent = Number(
        db.prepare("SELECT sum(minutes) AS spent FROM work WHERE day=?").get(today)?.spent ?? 0,
      );
      return plan(
        rows.filter((g) => g.state === "进行中"),
        today,
        Number(db.prepare("SELECT budget FROM settings WHERE id=1").get()?.budget),
        spent,
        buddy.calendar(today),
      );
    }
    if (op === "新增" && args.length >= 4) {
      const [due, total, minutes, ...rest] = args;
      const title = rest.join(" ");
      if (day(due) < day(today) || !title || title.length > 100)
        throw Error("请检查截止日和目标名称");
      if (db.prepare("SELECT 1 FROM goals WHERE title=? AND state IN ('进行中','暂停')").get(title))
        throw Error("目标已存在");
      return show(
        get(
          db
            .prepare("INSERT INTO goals(title,due,total,minutes) VALUES(?,?,?,?)")
            .run(title, due, count(total), count(minutes, 1440)).lastInsertRowid,
        ),
      );
    }
    if (
      !["记录", "改期", "暂停", "恢复", "取消"].includes(op) ||
      args.length !== (["改期", "记录"].includes(op) ? 3 : 2)
    )
      return goalHelp;
    const g = get(count(args[0], Number.MAX_SAFE_INTEGER));
    if (!g || g.version !== count(args[1], Number.MAX_SAFE_INTEGER))
      throw Error("目标不存在或版本已变化，请重新查看列表");
    if (g.state === "完成" || g.state === "取消") throw Error("目标已结束");
    if (op === "记录") {
      const n = count(args[2]);
      if (g.state !== "进行中" || g.done + n > g.total) throw Error("目标暂停或进度超出剩余份数");
      g.done += n;
      if (g.done === g.total) g.state = "完成";
      db.prepare("INSERT INTO work VALUES(?,?,?,?)").run(g.id, g.version, today, n * g.minutes);
    } else if (op === "改期") {
      if (day(args[2]) < day(today)) throw Error("新日期不能早于今天");
      g.due = args[2];
    } else if (op === "取消") g.state = "取消";
    else if (op === "暂停" && g.state === "进行中") g.state = "暂停";
    else if (op === "恢复" && g.state === "暂停") g.state = "进行中";
    else throw Error("目标状态不允许该操作");
    db.prepare("UPDATE goals SET state=?,done=?,due=?,version=version+1 WHERE id=?").run(
      g.state,
      g.done,
      g.due,
      g.id,
    );
    g.version++;
    return show(g);
  }
  return {
    close: () => db.close(),
    buddy,
    afterProgress: (id: number, today: string) => buddy.feedback(get(id), today),
    reminder(today: string, time: string, tasks?: () => string) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = buddy.claim(today, time, tasks);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    rows: () => db.prepare("SELECT * FROM goals").all() as unknown as Goal[],
    snapshot(id: number, today: string) {
      const goal = get(id);
      if (!goal || goal.state === "取消") throw Error("目标不存在或已取消");
      const work = db
        .prepare(
          "SELECT day,sum(minutes) AS minutes FROM work WHERE goal=? AND day BETWEEN date(?, '-6 days') AND ? GROUP BY day ORDER BY day",
        )
        .all(id, today, today);
      const phases = db
        .prepare("SELECT content FROM goal_advice WHERE goal=? AND kind='拆解' LIMIT 1")
        .get(id)?.content;
      const review = db
        .prepare(
          "SELECT content FROM goal_advice WHERE goal=? AND kind='复盘' AND version=? AND day=?",
        )
        .get(id, goal.version, today)?.content;
      return {
        goal,
        work,
        phases: typeof phases === "string" ? phases : undefined,
        review: typeof review === "string" ? review : undefined,
      };
    },
    saveAdvice(id: number, version: number, kind: string, today: string, content: string) {
      return (
        db
          .prepare(
            "INSERT OR IGNORE INTO goal_advice SELECT id,?,version,?,? FROM goals WHERE id=? AND version=?",
          )
          .run(kind, today, content, id, version).changes === 1
      );
    },
    run(input: string, today: string) {
      day(today);
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = apply(input, today);
        db.exec("COMMIT");
        return result;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}
