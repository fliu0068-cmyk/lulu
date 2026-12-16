import type { Goal } from "./lulu-goals.ts";

const drafts = new Map<string, { cmd: string; until: number; day: string }>();
type Intent = { cmd?: string; reply?: string };
function num(s: string) {
  if (/^\d+$/.test(s)) return Number(s);
  const parts = s.replaceAll("两", "二").split("十");
  const digit = (c: string) => "零一二三四五六七八九".indexOf(c);
  return parts.length === 1
    ? digit(s.replace("两", "二"))
    : parts.length === 2
      ? (parts[0] ? digit(parts[0]) : 1) * 10 + digit(parts[1])
      : 0;
}
function deadline(s: string, today: string) {
  const d = new Date(today);
  if (s === "明天" || s === "后天") d.setUTCDate(d.getUTCDate() + (s === "明天" ? 1 : 2));
  else if (/^(本月|这个月|下个月|下月)底?$/.test(s))
    d.setUTCMonth(d.getUTCMonth() + (s.startsWith("下") ? 2 : 1), 0);
  else if (/^\d{4}-\d\d-\d\d$/.test(s)) return s;
  else if (s !== "今天") return "";
  return d.toISOString().slice(0, 10);
}

// No model call for routing. Only a confirmed proposal can mutate goal state.
export function natural(
  home: string,
  raw: string,
  today: string,
  rows: () => Goal[],
): Intent | undefined {
  const text = raw
    .trim()
    .replace(/[。！!？?]+$/u, "")
    .replace(/^(?:请)?(?:帮我|给我)/u, "");
  if (text === "确认目标" || text === "放弃草稿") {
    const draft = drafts.get(home);
    drafts.delete(home);
    if (text === "放弃草稿") return { reply: "已清除目标草稿。" };
    if (!draft || draft.until < Date.now() || draft.day !== today)
      return { reply: "没有有效的目标草稿，请重新描述。" };
    return { cmd: draft.cmd };
  }
  const draft = (cmd: string, description: string) => {
    drafts.set(home, { cmd, until: Date.now() + 300000, day: today });
    return {
      reply: `目标草稿 · ${description}\n尚未写入。5 分钟内回复「确认目标」或「放弃草稿」。`,
    };
  };
  if (/^(?:查看|看看|列出)?(?:我的)?(?:所有)?目标(?:列表|有哪些|有什么)?$/.test(text))
    return { cmd: "列表" };
  if (
    /^(今天做什么|今天的计划|今天有什么计划|查看计划|看看我的计划|今天有什么安排|本周计划)$/.test(
      text,
    )
  )
    return { cmd: "计划" };
  if (/^我?下个月要?面试[，, ]+每天可用[一1]小时$/.test(text)) {
    drafts.delete(home);
    return {
      reply: `请确认截止日、每天可用时间和休息日。例如「面试，截止${deadline("下个月底", today)}，每天60分钟，周末休息」。也可写周日休息或无休息日。`,
    };
  }
  const interview =
    /^面试[，, ]+截止 *(\d{4}-\d\d-\d\d)[，, ]+每天 *(\d+) *分钟[，, ]+(周末|周[一二三四五六日]|无)休息日?$/.exec(
      text,
    );
  if (interview) {
    const [, due, budget, label] = interview;
    return draft(
      `面试计划 ${due} ${budget} ${label}`,
      `面试截止 ${due}，12 份练习，每份 20 分钟。所有目标共享每天 ${budget} 分钟，休息日：${label}。`,
    );
  }
  const budget = /^每天(?:能用|有|安排|可用)([一二两三四五六七八九十\d]+)分钟$/.exec(text);
  if (budget) return draft(`计划 ${num(budget[1])}`, `每天可用 ${num(budget[1])} 分钟`);
  const create =
    /^(?:我)?(今天|明天|后天|本月底?|这个月底?|下个月底?|下月底?|\d{4}-\d\d-\d\d)(?:之前|前)?(?:要|想|打算)?(?:完成|准备)?(.{1,70}?)[，, ]+(?:请)?(?:帮我)?(?:安排一下|做个计划|制定计划|规划一下|安排计划)$/.exec(
      text,
    );
  const explicit =
    /^(?:新增|添加|新建|设定)(?:一个)?目标[：: ]*(.+?)[，, ]+(?:截止到?)?(\d{4}-\d\d-\d\d|明天|后天|下个月底|本月底)[，, ]+(?:共)?([一二两三四五六七八九十\d]+)份[，, ]+每份([一二两三四五六七八九十\d]+)分钟$/.exec(
      text,
    );
  if (create || explicit) {
    const due = deadline(explicit?.[2] ?? create?.[1] ?? "", today);
    const title = (explicit?.[1] ?? create?.[2] ?? "").trim();
    const total = explicit
      ? num(explicit[3])
      : Math.min(12, 1 + (Date.parse(due) - Date.parse(today)) / 86400000);
    const minutes = explicit ? num(explicit[4]) : 20;
    if (!title || !Number.isInteger(total) || total < 1 || minutes < 1 || due < today)
      return { reply: "请核对截止日期、份数和分钟数。" };
    return draft(
      `新增 ${due} ${total} ${minutes} ${title}`,
      `${title}，截止 ${due}，共 ${total} 份，每份 ${minutes} 分钟。`,
    );
  }
  const change = /^(暂停|恢复|取消|拆解|复盘|查看阶段)(?:目标)?[：: ]*(.+)$/.exec(text);
  const work = /^(.+?)(?:今天)?(?:又)?完成了?([一二两三四五六七八九十\d]+)份$/.exec(text);
  const move =
    /^(?:把)?(.+?)(?:改期到|延期到|改到)(明天|后天|下个月底|本月底|\d{4}-\d\d-\d\d)$/.exec(text);
  if (!change && !work && !move) return;
  const ref = (change?.[2] ?? work?.[1] ?? move?.[1] ?? "").replace(/^目标/, "").trim();
  const matches = rows().filter(
    (g) =>
      g.state !== "取消" &&
      (g.state !== "完成" || change?.[1] === "复盘" || change?.[1] === "查看阶段") &&
      (g.title === ref || `#${g.id}` === ref || String(g.id) === ref),
  );
  if (matches.length !== 1) {
    if (!text.includes("目标") && !work && !move && !matches.length) return;
    return { reply: "请指定唯一目标名称或 #编号，可先说「查看我的目标」。" };
  }
  const g = matches[0];
  const op = change?.[1] ?? (work ? "记录" : "改期");
  if (["拆解", "复盘", "查看阶段"].includes(op))
    return { cmd: `${op.replace("查看", "")} ${g.id}` };
  const extra = work ? String(num(work[2])) : move ? deadline(move[2], today) : "";
  return draft(
    `${op} ${g.id} ${g.version} ${extra}`.trim(),
    `${op}「${g.title}」${extra}${work ? " 份" : ""}${op === "取消" ? "，取消后无法恢复" : ""}`,
  );
}
