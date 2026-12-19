import { expect, it } from "vitest";
import { standalone } from "../src/shadow-reply.ts";
import { type Context, mentions, remember } from "../src/shadow-state.ts";

it("requires operation agreement for explicit confirmations", () => {
  expect(standalone("确认发送", "send")).toBe(true);
  expect(standalone("确认发送", "approve")).toBe(false);
  expect(standalone("确认发送到群", "send")).toBe(false);
});
it("preserves order beyond the raw history window and remaps aliases", () => {
  const ctx: Context = { history: [] };
  remember(ctx, {
    text: "first",
    actions: [
      { op: "query", id: "b" },
      { op: "query", id: "a" },
    ],
  });
  remember(ctx, { text: "pause", actions: [{ op: "stop", id: "b" }] });
  for (let i = 0; i < 14; i++) remember(ctx, { text: "more", actions: [{ op: "query", id: "c" }] });
  const m = mentions(ctx, (id) => id.toUpperCase());
  expect(m.first).toEqual(["B", "A", "C"]);
  expect(m.lastGroup).toEqual(["B", "A"]);
  expect(m.queries.slice(0, 3)).toEqual(["B", "A", "C"]);
  expect(m.stops).toEqual(["B"]);
});
