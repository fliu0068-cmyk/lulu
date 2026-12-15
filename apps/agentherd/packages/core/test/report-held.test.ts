// Whether a turn's last `herd_report` counts as its last tool call (docs/spec/04-herder.md
// "Background work"). The report reaches AgentHerd on mcp.sock in one hop while ACP carries the
// call in two, so the two counters drift apart; this pins the rule that decides the hold.

import { describe, expect, it } from "vitest";
import type { Following } from "../src/herd-context.ts";
import { reportHeld } from "../src/task-runner.ts";

function following(over: Record<string, unknown> = {}): Following {
  return {
    task: { id: "t1" },
    report: { state: "progress", summary: "build running" },
    turn: { text: "", toolCalls: 4 },
    ...over,
  } as unknown as Following;
}

describe("reportHeld", () => {
  it("holds when the ACP stream puts the report last", () => {
    expect(reportHeld(following({ turn: { text: "", toolCalls: 4, reportedAt: 4 } }))).toBe(true);
  });

  it("lets the report out when a call came after it", () => {
    expect(reportHeld(following({ turn: { text: "", toolCalls: 5, reportedAt: 4 } }))).toBe(false);
  });

  it("holds even when the report arrived before the calls before it were reported", () => {
    // The report is the 4th call; ACP has only caught up with the first when it arrives.
    const f = following({ reportAt: 1, turn: { text: "", toolCalls: 4, reportedAt: 4 } });
    expect(reportHeld(f)).toBe(true);
  });

  it("falls back to the counters when ACP never named the report", () => {
    expect(reportHeld(following({ reportAt: 4 }))).toBe(true);
    expect(reportHeld(following({ reportAt: 3 }))).toBe(false);
  });

  it("never holds a turn without a report", () => {
    expect(reportHeld(following({ report: undefined }))).toBe(false);
  });
});
