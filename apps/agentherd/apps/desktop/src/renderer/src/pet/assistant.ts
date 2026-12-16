export const utilities = [
  ["downloads", "下载"],
  ["documents", "文稿"],
  ["desktop", "桌面"],
  ["Calculator", "计算器"],
  ["Calendar", "日历"],
  ["Notes", "备忘录"],
] as const;
export function agentDraft(id: string, draft: string) {
  const name = ({ pi: "Pi", codex: "Codex", dsh: "DeepSeek Harness" } as Record<string, string>)[
    id
  ];
  return name
    ? "使用 " +
        name +
        " 执行任务：" +
        draft.replace(/^使用 (Pi|Codex|DeepSeek Harness) 执行任务：/u, "")
    : draft;
}
export function nudge(opts: { blocked: boolean; mail: boolean; limit: boolean; rest: boolean }) {
  if (opts.blocked) return;
  if (opts.limit) return "今日用量到线啦";
  if (opts.mail) return "信箱有新消息";
  if (opts.rest) return "歇一会儿吧";
  return;
}
export function localDate(at: number) {
  const d = new Date(at);
  return new Date(at - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

export function utilityFor(text: string) {
  return utilities.find(([, label]) => text === "打开" + label || text === "/打开 " + label)?.[0];
}
export function taskBrief(tasks: readonly { stage: string; updatedAt: string }[], day: string) {
  const finished = tasks.filter(
    (t) =>
      t.stage === "done" &&
      Number.isFinite(Date.parse(t.updatedAt)) &&
      localDate(Date.parse(t.updatedAt)) === day,
  ).length;
  const running = tasks.filter((t) => ["working", "queued"].includes(t.stage)).length;
  const attention = tasks.filter(
    (t) =>
      ["needs-owner", "failed", "stuck"].includes(t.stage) &&
      (t.stage !== "failed" ||
        (Number.isFinite(Date.parse(t.updatedAt)) && localDate(Date.parse(t.updatedAt)) === day)),
  ).length;
  return { finished, running, attention };
}
