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
