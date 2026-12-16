import type { DatabaseSync } from "node:sqlite";
import type { Goal } from "./lulu-goals.ts";

type Calendar = { off: (offset: number) => boolean };
export function progressBrief(db: DatabaseSync, today: string, calendar: Calendar) {
  const rows = db
    .prepare(`SELECT g.*, (SELECT max(day) FROM work WHERE goal=g.id AND day<=?) AS lastDay
 FROM goals g WHERE state='进行中' ORDER BY due,id`)
    .all(today) as unknown as (Goal & { lastDay: string | null })[];
  const spent = Number(
    db.prepare("SELECT COALESCE(sum(minutes),0) AS n FROM work WHERE day=?").get(today)?.n,
  );
  const budget = Number(db.prepare("SELECT budget FROM settings WHERE id=1").get()?.budget);
  const free = calendar.off(0) ? 0 : Math.max(0, budget - spent);
  const days = (day: string) => (Date.parse(day) - Date.parse(today)) / 86400000;
  const overdue = rows.filter((g) => g.due < today);
  const soon = rows.filter((g) => g.due >= today && days(g.due) <= 2);
  // Only count completed workdays since a real progress entry. New goals have no baseline.
  const stalled = rows.filter((g) => {
    if (!g.lastDay) return false;
    let elapsed = 0;
    for (let i = -1; i > days(g.lastDay) && i >= -14; i--)
      if (!calendar.off(i) && ++elapsed >= 3) return true;
    return false;
  });
  const priority = [...new Set([...overdue, ...soon, ...stalled, ...rows])];
  const next = priority.find((g) => g.minutes <= free);
  const counts = [
    overdue.length && overdue.length + " 项逾期",
    soon.length && soon.length + " 项两天内到期",
    stalled.length && stalled.length + " 项连续三个工作日未记录",
  ]
    .filter(Boolean)
    .join("，");
  const summary =
    "进行中 " +
    rows.length +
    " 项，今天已记录 " +
    spent +
    " 分钟。" +
    (counts ? counts + "。" : "");
  const step = calendar.off(0)
    ? "今天休息，进度保持不变。"
    : !rows.length
      ? "目前没有进行中的目标。"
      : next
        ? "下一份约 " + next.minutes + " 分钟。"
        : "今天剩余时间不够完整做一份，可以调整计划。";
  const detail = priority.slice(0, 5).map((g) => {
    const status = [
      g.due < today ? "已逾期" : g.due === today ? "今天截止" : "截止 " + g.due,
      stalled.includes(g) ? "上次记录 " + g.lastDay : "",
    ].filter(Boolean);
    return "#" + g.id + " " + g.title + " · " + g.done + "/" + g.total + " · " + status.join(" · ");
  });
  const action = next
    ? "建议先做 #" + next.id + " 第 " + (next.done + 1) + " 份，约 " + next.minutes + " 分钟。"
    : step;
  return {
    spent,
    free,
    priority,
    resting: calendar.off(0),
    next,
    summary,
    step,
    detail: [
      summary,
      ...detail,
      action,
      ...(overdue.length ? ["逾期目标可用 /目标 改期 编号 版本 新日期 调整。"] : []),
    ].join("\n"),
  };
}

// A one-off time window never changes a goal, its budget or its reminder schedule.
export function timeWindow(text: string) {
  const s = text.trim().replace(/[。！!？?]+$/u, "");
  const match =
    /^(?:我)?(?:现在|今天)?(?:只有|有|还有|还剩|只剩|能抽出)(半小时|一小时|[1-9]\d{0,3}分钟)(?:空闲|时间)?[，, ]?(?:能做什么|先做什么|怎么安排|帮我安排一下|想做点事)?$/u.exec(
      s,
    );
  if (!match) return;
  const n =
    match[1] === "半小时" ? 30 : match[1] === "一小时" ? 60 : Number.parseInt(match[1] ?? "", 10);
  return n <= 1440 ? n : undefined;
}
export function windowPlan(brief: ReturnType<typeof progressBrief>, minutes: number) {
  if (brief.resting || !brief.priority.length) return brief.step;
  if (!brief.free) return "今天的计划用时已满，先休息吧。";
  const cap = Math.min(minutes, brief.free);
  let left = cap;
  const steps: string[] = [];
  for (const g of brief.priority) {
    if (g.minutes > left) continue;
    steps.push(
      "#" + g.id + " " + g.title + " · 第 " + (g.done + 1) + " 份，" + g.minutes + " 分钟",
    );
    left -= g.minutes;
    if (steps.length === 3) break;
  }
  if (!steps.length)
    return (
      "可用 " +
      cap +
      " 分钟，不够完成一整份。可以先为 #" +
      brief.priority[0]?.id +
      " 列一个小提纲，不计入进度。"
    );
  return [
    "可用 " + cap + " 分钟，建议安排 " + (cap - left) + " 分钟：",
    ...steps,
    "仅供参考，未修改目标或记录进度。",
  ].join("\n");
}
const signals = [
  ["rest", /^(?:我|我今天|今天)?(?:有点累|好累|太累了|累了|累坏了|好困|想歇一会儿|想休息一下)$/u],
  [
    "stuck",
    /^(?:我|我今天|今天)?(?:有点烦|好烦|卡住了|做不下去了|不知道从哪开始|有点焦虑|压力好大)$/u,
  ],
  [
    "comfort",
    /^(?:我|我今天|今天)?(?:有点难过|好难过|心情不好|不开心|想要抱抱|想静一静|有点沮丧|抱抱我)$/u,
  ],
  [
    "joy",
    /^(?:我|我今天|今天)?(?:好开心|太开心了|终于做完了|终于完成了|成功了|搞定了|想庆祝一下)$/u,
  ],
] as const;
export function feeling(text: string) {
  const s = text.trim().replace(/[。！!～~]+$/u, "");
  if (
    /^(?:我)?(?:今天|现在)?(?:工作|写稿|改稿|加班|开会)(?:了)?(?:一整天|一下午|一上午|好久|半天)[，, ]?(?:真的|有点|太|好)?累(?:了|死了)?$/u.test(
      s,
    )
  )
    return "rest";
  if (
    /^(?:我)?(?:今天|现在)?(?:写稿|写剧本|做项目|做方案|写代码)(?:又|一直)?(?:卡住了|没思路|没有头绪|不知道从哪开始)$/u.test(
      s,
    )
  )
    return "stuck";
  if (/^(?:我)?(?:今天|刚刚)?终于(?:交稿了|写完了|上线了|通过了|做完了|搞定了)$/u.test(s))
    return "joy";
  return signals.find(([, pattern]) => pattern.test(s))?.[0];
}
export function encouragement(
  state: ReturnType<typeof feeling>,
  tone: string,
  name: string,
  brief: ReturnType<typeof progressBrief>,
) {
  const who = name ? name + "，" : "";
  const credit = brief.spent ? "今天已经投入了 " + brief.spent + " 分钟。" : "";
  switch (state) {
    case "rest":
      return (
        who +
        credit +
        (tone === "简洁" ? "歇一会儿吧。" : "先放下手里的事，伸个懒腰吧。等你想继续时再叫我。")
      );
    case "comfort":
      return (
        who +
        (tone === "简洁" ? "我在，慢慢来。" : "我在这儿。你想说的话，我听着。想安静一会儿也可以。")
      );
    case "stuck":
      if (brief.resting || (!brief.free && brief.spent))
        return who + "今天先缓一缓，想聊的时候我在。";
      return (
        who +
        (brief.next
          ? "先把 #" +
            brief.next.id +
            " 第 " +
            (brief.next.done + 1) +
            " 份拆成一个小动作，写下第一句就好。"
          : "先说说最卡的那一步吧，我们一起理一理。")
      );
    case "joy":
      return (
        who +
        (tone === "简洁"
          ? "做得好！"
          : tone === "鼓励"
            ? "太棒了！给自己鼓个掌吧！"
            : "一起庆祝一下！这一刻值得好好享受。")
      );
  }
}
