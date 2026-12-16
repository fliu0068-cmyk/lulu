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
export { localDate, taskBrief } from "@agentherd/host/api";
export function utilityFor(text: string) {
  return utilities.find(([, label]) => text === "打开" + label || text === "/打开 " + label)?.[0];
}
type TrackedTask = { id: string; stage: string; updatedAt: string };
export function followTasks() {
  let prior = new Map<string, string>();
  const pending = new Map<string, { stage: string; at: number }>();
  let next = 0;
  return (tasks: readonly TrackedTask[], now: number, blocked: boolean, minutes: number) => {
    const current = new Map(tasks.map((t) => [t.id, t.stage]));
    if (!minutes) {
      pending.clear();
      prior = current;
      next = 0;
      return;
    }
    for (const t of tasks) {
      const previous = prior.get(t.id);
      const updated = Date.parse(t.updatedAt);
      if (
        previous &&
        previous !== t.stage &&
        ["done", "failed", "stuck", "needs-owner"].includes(t.stage) &&
        Number.isFinite(updated) &&
        updated <= now + 60000 &&
        now - updated < 3600000
      ) {
        pending.set(t.id, { stage: t.stage, at: updated });
      }
    }
    prior = current;
    for (const [id, event] of pending) {
      if (current.get(id) !== event.stage || now - event.at >= 3600000) pending.delete(id);
    }
    if (blocked || !pending.size || now < next) return;
    const issues = Array.from(pending.values()).filter((e) => e.stage !== "done").length;
    const count = pending.size;
    pending.clear();
    next = now + minutes * 60000;
    return issues
      ? {
          line: (count > issues ? count - issues + " 完成 · " : "") + issues + " 项待查看",
          joy: false,
        }
      : { line: count + " 项已完成", joy: true };
  };
}
export function contextualCue(
  cue: "joy" | "rest" | "comfort" | "stuck",
  blocked: boolean,
  muted: readonly string[] = [],
) {
  if (blocked) return;
  const response = {
    joy: { line: "一起庆祝！", gesture: "rose" },
    rest: { line: "歇一会儿吧", gesture: "nightcap" },
    comfort: { line: "我陪你", gesture: "panda" },
    stuck: { line: "一步一步来", gesture: "tilt" },
  }[cue];
  return muted.includes(response.gesture) ? undefined : response;
}
