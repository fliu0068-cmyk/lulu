import { expect, test } from "vitest";
import { day, minute, Presence } from "../src/presence.ts";
import { PersonalStore } from "../src/store.ts";
import { Timeline } from "../src/timeline.ts";

test("one opening per owner-local day across topics, then a 48-hour cooldown for an unanswered topic", () => {
  const start = Date.parse("2026-12-27T15:30:00Z");
  let now = start;
  const store = new PersonalStore({ path: ":memory:", now: () => now });
  try {
    const presence = new Presence(store, "Asia/Shanghai");
    const timeline = new Timeline(store);
    const opening = timeline.publish("alice", "op", "new opening", "opening");
    presence.claim("alice", "jobs", opening.id, opening.seq);
    now += 11 * minute;
    expect(presence.available("alice", "music")).toBe(false);
    expect(presence.available("bob", "jobs")).toBe(true);
    now = start + 31 * minute;
    expect(presence.available("alice", "jobs")).toBe(false);
    expect(presence.available("alice", "music")).toBe(true);
    now = start + 2 * day;
    expect(presence.available("alice", "jobs")).toBe(true);
  } finally {
    store.close();
  }
});

test("typing state belongs to the owner and expires across independently created scheduler handles", () => {
  const start = Date.parse("2026-12-27T15:30:00Z");
  let now = start;
  const store = new PersonalStore({ path: ":memory:", now: () => now });
  try {
    store.ensure("alice");
    const a = new Presence(store, "Asia/Shanghai");
    const b = new Presence(store, "Asia/Shanghai");
    a.typing("alice");
    expect(b.idle("alice")).toBe(false);
    expect(b.idle("bob")).toBe(true);
    now += 30_001;
    expect(b.idle("alice")).toBe(true);
  } finally {
    store.close();
  }
});
