import { expect, it } from "vitest";
import { FakeClock } from "../src/clock.ts";

it("retires firing timers before callbacks and preserves ties, cancellations and reentry", async () => {
  const clock = new FakeClock();
  const items: string[] = [];
  clock.after(2, () => items.push("later"));
  clock.after(1, () => {
    items.push("first");
    expect(clock.pending()).toBe(3);
    cancelled.cancel();
    clock.after(0, () => items.push("new"));
  });
  const cancelled = clock.after(1, () => items.push("cancelled"));
  clock.after(1, () => items.push("last"));
  await clock.advance(1);
  expect(items).toEqual(["first", "last", "new"]);
  expect(clock.pending()).toBe(1);
  await clock.advance(1);
  expect(items.at(-1)).toBe("later");
  expect(clock.pending()).toBe(0);
});
