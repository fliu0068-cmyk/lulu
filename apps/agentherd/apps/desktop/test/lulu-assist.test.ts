import { expect, it } from "vitest";
import {
  agentDraft,
  localDate,
  nudge,
  taskBrief,
  utilities,
  utilityFor,
} from "../src/renderer/src/pet/assistant.ts";

it("switches a single explicit delegation without sending", () => {
  expect(agentDraft("codex", agentDraft("pi", "总结"))).toBe("使用 Codex 执行任务：总结");
  expect(agentDraft("dsh", "")).toContain("DeepSeek Harness");
  expect(agentDraft("invalid", "草稿")).toBe("草稿");
});
it("defers all reminders while busy and prioritizes usage", () => {
  const all = { blocked: true, mail: true, limit: true, rest: true };
  expect(nudge(all)).toBeUndefined();
  expect(nudge({ ...all, blocked: false })).toContain("用量");
  expect(nudge({ ...all, blocked: false, limit: false })).toContain("信箱");
  expect(nudge({ ...all, blocked: false, limit: false, mail: false })).toContain("歇");
  expect(localDate(new Date(2026, 11, 16, 0, 1).getTime())).toBe("2026-12-16");
  expect(utilities.map(([id]) => id)).toEqual([
    "downloads",
    "documents",
    "desktop",
    "Calculator",
    "Calendar",
    "Notes",
  ]);
});
it("only opens named utilities and separates old tasks from today's work", () => {
  expect(utilityFor("打开计算器")).toBe("Calculator");
  expect(utilityFor("不要打开计算器")).toBeUndefined();
  expect(utilityFor("/打开 /tmp")).toBeUndefined();
  expect(
    taskBrief(
      ["done", "failed", "queued", "working", "stuck", "needs-owner"].map((stage) => ({
        stage,
        updatedAt: "2026-12-15T12:00:00",
      })),
      "2026-12-16",
    ),
  ).toEqual({ running: 2, attention: 2, finished: 0 });
});

import { contextualCue, followTasks } from "../src/renderer/src/pet/assistant.ts";

it("groups current changes, waits while blocked, expires stale reports and ignores replay", () => {
  const track = followTasks();
  const time = Date.parse("2026-12-16T10:00:00Z");
  const row = (id: string, stage: string) => ({
    id,
    stage,
    updatedAt: new Date(time).toISOString(),
  });
  const started = [row("1", "working"), row("2", "working")];
  const done = [row("1", "done"), row("2", "done")];
  expect(track(done, time, false, 5)).toBeUndefined();
  track(started, time, false, 5);
  expect(track(done, time, true, 5)).toBeUndefined();
  expect(track(done, time + 1000, false, 5)).toEqual({ line: "2 项已完成", joy: true });
  expect(track(done, time + 2000, false, 5)).toBeUndefined();
  const stuck = [row("1", "stuck")];
  expect(track(stuck, time + 3000, false, 5)).toBeUndefined();
  track(started, time + 4000, false, 5);
  expect(track(started, time + 400000, false, 5)).toBeUndefined();
  expect(track(stuck, time + 410000, false, 5)?.joy).toBe(false);
  track(done, time + 420000, true, 5);
  expect(track(done, time + 3700000, false, 5)).toBeUndefined();
  expect(track(stuck, time + 3800000, false, 0)).toBeUndefined();
});
it("maps feedback to gestures without interrupting approvals", () => {
  expect(contextualCue("rest", false)?.gesture).toBe("nightcap");
  expect(contextualCue("joy", false)?.gesture).toBe("rose");
  expect(contextualCue("comfort", false)?.gesture).toBe("panda");
  expect(contextualCue("rest", false, ["nightcap"])).toBeUndefined();
  expect(contextualCue("stuck", true)).toBeUndefined();
});
it("nudges once per unresolved stage and defers during quiet or busy periods", () => {
  const track = followTasks();
  const t = Date.parse("2026-12-16T08:00:00Z");
  const row = (stage: string, id: string) => ({ id, stage, updatedAt: new Date(t).toISOString() });
  const items = [row("working", "x"), row("stuck", "y"), row("needs-owner", "z")];
  const at = (m: number, blocked = false) => track(items, t + m * 60000, blocked, 5)?.line;
  expect(at(14)).toBeUndefined();
  expect(at(15, true)).toBeUndefined();
  expect(at(16)).toContain("等你处理");
  expect(at(17)).toBeUndefined();
  expect(at(21)).toContain("卡住");
  expect(at(59)).toBeUndefined();
  expect(at(60)).toContain("一小时未更新");
  expect(at(120)).toBeUndefined();
  expect(track([], t + 121 * 60000, false, 5)).toBeUndefined();
  expect(track(items, t + 122 * 60000, false, 0)).toBeUndefined();
  expect(at(123)).toContain("等你处理");
});
it("separates a checklist warning from a verified completion and surfaces late review", () => {
  const track = followTasks();
  const now = Date.now();
  const row = { stage: "done", id: "a", updatedAt: new Date(now).toISOString() };
  const flagged = { ...row, checklistMissing: [2] };
  track([row], now, false, 5);
  expect(track([flagged], now + 10, true, 5)).toBeUndefined();
  expect(track([flagged], now + 20, false, 5)).toEqual({
    line: "1 项报告待核对，请查看任务",
    joy: false,
  });
  expect(track([flagged], now + 400000, false, 5)).toBeUndefined();
  expect(taskBrief([flagged], localDate(now))).toEqual({ attention: 1, finished: 0, running: 0 });
});
