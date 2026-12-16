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
type TrackedTask = { id: string; stage: string; updatedAt: string; checklistMissing?: number[] };
function progress(t: TrackedTask) {
  return t.stage === "done" && t.checklistMissing?.length ? "review" : t.stage;
}
// No titles in bubbles. A task may contain private material.
export function stalledAdvice(tasks: readonly TrackedTask[], now: number) {
  const delayed = tasks.filter(
    (t) =>
      ["stuck", "needs-owner", "working", "queued"].includes(t.stage) &&
      now - Date.parse(t.updatedAt) >=
        (t.stage === "working" || t.stage === "queued" ? 60 : 15) * 60000,
  );
  const waiting = delayed.filter((t) => t.stage === "needs-owner");
  const stuck = delayed.filter((t) => t.stage === "stuck");
  if (waiting.length) return { tasks: waiting, line: waiting.length + " 项等你处理，先看待办" };
  if (stuck.length) return { tasks: stuck, line: stuck.length + " 项卡住，先核对进度" };
  const review = tasks.filter(
    (t) => progress(t) === "review" && now - Date.parse(t.updatedAt) < 3600000,
  );
  if (review.length) return { tasks: review, line: review.length + " 项报告待核对，请查看任务" };
  if (delayed.length)
    return { tasks: delayed, line: delayed.length + " 项一小时未更新，请查看任务" };
}
export function followTasks() {
  const reminded = new Map<string, string>();

  let prior = new Map<string, string>();
  const pending = new Map<string, { stage: string; at: number }>();
  let next = 0;
  return (tasks: readonly TrackedTask[], now: number, blocked: boolean, minutes: number) => {
    const current = new Map(tasks.map((t) => [t.id, progress(t)]));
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
        previous !== progress(t) &&
        ["done", "failed", "stuck", "needs-owner"].includes(t.stage) &&
        Number.isFinite(updated) &&
        updated <= now + 60000 &&
        now - updated < 3600000
      ) {
        pending.set(t.id, { stage: progress(t), at: updated });
      }
    }
    prior = current;
    for (const [id, event] of pending) {
      if (current.get(id) !== event.stage || now - event.at >= 3600000) pending.delete(id);
    }
    for (const [id, stage] of reminded) if (current.get(id) !== stage) reminded.delete(id);
    if (blocked || now < next) return;
    if (!pending.size) {
      const advice = stalledAdvice(
        tasks.filter((t) => !reminded.has(t.id)),
        now,
      );
      if (!advice) return;
      for (const t of advice.tasks) reminded.set(t.id, progress(t));
      next = now + minutes * 60000;
      return { line: advice.line, joy: false };
    }
    const issues = Array.from(pending.values()).filter((e) => e.stage !== "done").length;
    const count = pending.size;
    let reviews = 0;
    for (const [id, event] of pending)
      if (event.stage === "review") {
        reviews++;
        reminded.set(id, "review");
      }
    pending.clear();
    next = now + minutes * 60000;
    if (reviews === count) return { line: reviews + " 项报告待核对，请查看任务", joy: false };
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
