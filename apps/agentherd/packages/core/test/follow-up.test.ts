import { FakeChannel } from "@agentherd/channel-fake";
import type { ReportView } from "@agentherd/protocol";
import { expect, it, vi } from "vitest";
import { FakeClock } from "../src/clock.ts";
import { FollowUps } from "../src/follow-up.ts";
import { Outbox } from "../src/outbox.ts";
import { Store } from "../src/store.ts";

function fixture() {
  const db = Store.open(":memory:");
  const clock = new FakeClock();
  const channel = new FakeChannel("owner");
  const box = new Outbox(channel, db, clock);
  const open = (binding = "paired") => new FollowUps(db, box, clock, binding);
  const follow = open();
  const report = (id: string, turn: string, state = "done") =>
    follow.publish(
      { id: "task:" + id, turn, change: state, summary: "报名网页已完成", taskId: id },
      { kind: "text", text: "hello.html" },
    );
  return { db, channel, box, follow, report, open };
}

it("desktop acceptance leaves exactly one separate pending change, even after restart", async () => {
  const { db, channel, box, follow, report, open } = fixture();
  const turn = follow.begin("a");
  await report("a", turn);
  await report("a", turn);
  expect(box.pending()).toBe(0);
  expect(channel.messages).toHaveLength(1);
  expect(open().pending()).toHaveLength(1);
  expect(open("other").pending()).toHaveLength(0);
  db.close();
});
it("keeps same-named pages separate, rejects stale turns and coalesces transitions", async () => {
  const { db, channel, follow, report } = fixture();
  const a = follow.begin("a");
  await report("a", a, "blocked");
  await report("a", a, "blocked");
  await report("b", follow.begin("b"));
  await report("a", a, "done");
  const b = follow.begin("a");
  await report("a", a);
  await report("a", b);
  expect(channel.messages).toHaveLength(4);
  expect(follow.pending()).toHaveLength(2);
  db.close();
});
it("rolls back the association and queue together", async () => {
  const { db, box, follow, report } = fixture();
  const turn = follow.begin("a");
  const fail = vi.spyOn(db, "addOutbox").mockImplementationOnce(() => {
    throw Error("disk");
  });
  await expect(report("a", turn)).rejects.toThrow("disk");
  expect(box.pending()).toBe(0);
  expect(follow.pending()).toHaveLength(0);
  fail.mockRestore();
  await report("a", turn);
  expect(follow.pending()).toHaveLength(1);
  db.close();
});

it("claims once, fences old bindings and treats a crash as unknown", async () => {
  const { db, follow, report, open } = fixture();
  await report("a", follow.begin("a"));
  const key = follow.pending()[0]!.key;
  expect(open("other").claim(key)).toBeUndefined();
  const attempt = follow.claim(key)!;
  expect(attempt).toBeTruthy();
  expect(follow.claim(key)).toBeUndefined();
  const restarted = open();
  expect(restarted.current()[0]?.status).toBe("unknown");
  expect(restarted.claim(key)).toBeUndefined();
  restarted.settle(key, attempt, "accepted");
  expect(restarted.current()[0]?.status).toBe("accepted");
  await report("a", restarted.begin("a"));
  restarted.settle(key, attempt, "accepted");
  expect(restarted.pending()).toHaveLength(1);
  db.close();
});
it("does not recover a row the shared channel has not accepted", async () => {
  const { db, channel, follow, report, box } = fixture();
  vi.spyOn(channel, "send").mockRejectedValueOnce(Error("offline"));
  await report("a", follow.begin("a"));
  expect(box.pending()).toBe(1);
  expect(follow.pending()).toHaveLength(0);
  db.close();
});

it("reports a recurring blocker after progress but fences late events after cancellation", async () => {
  const { db, follow, report, channel } = fixture();
  const turn = follow.begin("a");
  await report("a", turn, "blocked");
  follow.resolve("task:a");
  await report("a", turn, "blocked");
  expect(channel.messages).toHaveLength(2);
  follow.cancel("a");
  await report("a", turn);
  expect(channel.messages).toHaveLength(2);
  expect(follow.current()).toHaveLength(0);
  db.close();
});

it("an unavailable PR cannot starve an unrelated pending page", async () => {
  const { db, follow, report } = fixture();
  await follow.publish(
    { id: "pr:org/app#1", turn: "a", change: "failed", summary: "failure" },
    { kind: "text", text: "failure" },
  );
  await report("page", follow.begin("page"));
  follow.refreshPr = async () => {
    throw Error("offline");
  };
  const recovered: string[] = [];
  await follow.recover((u) => recovered.push(u.id));
  expect(recovered).toEqual(["task:page"]);
  expect(follow.pending()).toHaveLength(2);
  db.close();
});

function completion(taskId: string): ReportView {
  return {
    kind: "report",
    taskId,
    result: "done",
    title: "Page",
    body: "private report body",
    automaticDecisions: [],
    summarized: false,
  };
}

it("keeps one opaque version only for the matching pending completion", async () => {
  const { db, follow, open } = fixture();
  const turn = follow.begin("a");
  const version = "d".repeat(64);
  const lookup = vi.fn(() => version);
  follow.pageVersionFor = lookup;
  const change = { id: "task:a", turn, taskId: "a", change: "done", summary: "Page ready" };
  await follow.publish(change, completion("a"));
  await follow.publish(change, completion("a"));
  expect(lookup).toHaveBeenCalledExactlyOnceWith("a");
  const entry = follow.pending()[0];
  if (!entry) throw Error("missing completion");
  expect(entry.pageVersion).toBe(version);
  expect(JSON.stringify(entry)).not.toContain("private report body");
  const attempt = follow.claim(entry.key);
  if (!attempt) throw Error("missing delivery attempt");
  follow.settle(entry.key, attempt, "pending");
  expect(follow.pending()[0]?.pageVersion).toBe(version);
  expect(open("another-owner").pending()).toEqual([]);
  expect(follow.claim(entry.key)).toBeTruthy();
  const recovered = open();
  expect(recovered.current()[0]?.status).toBe("unknown");
  expect(recovered.current()[0]?.pageVersion).toBeUndefined();
  db.close();
});

it("page lookup failures never suppress a task result or persist unexpected values", async () => {
  const { db, channel, follow } = fixture();
  const lookup = vi
    .fn((_id: string): string | undefined => undefined)
    .mockImplementationOnce(() => {
      throw Error("unavailable");
    })
    .mockReturnValueOnce("/private/path/hello.html");
  follow.pageVersionFor = lookup;
  for (const id of ["a", "b", "c"]) {
    await follow.publish(
      {
        id: `task:${id}`,
        turn: follow.begin(id),
        taskId: id,
        change: "done",
        summary: "Page ready",
      },
      completion(id === "c" ? "unrelated" : id),
    );
  }
  expect(lookup.mock.calls).toEqual([["a"], ["b"]]);
  expect(channel.messages).toHaveLength(3);
  expect(follow.pending()).toHaveLength(3);
  expect(follow.pending().every((u) => u.pageVersion === undefined)).toBe(true);
  expect(JSON.stringify(follow.pending())).not.toContain("/private/path");
  db.close();
});

it("keeps settled page evidence local to the live binding and matching version", async () => {
  const { db, follow, open } = fixture();
  const turn = follow.begin("a");
  let version = "a".repeat(64);
  follow.pageVersionFor = () => version;
  await follow.publish(
    { id: "task:a", turn, taskId: "a", change: "done", summary: "Ready" },
    completion("a"),
  );
  const key = follow.current()[0]?.key;
  if (!key) throw Error("Missing report");
  expect(follow.pageEvidence("wrong")).toEqual([]);
  expect(follow.pageEvidence(key)[0]?.pageVersion).toBe(version);
  const attempt = follow.claim(key);
  if (!attempt) throw Error("Missing attempt");
  expect(follow.pageEvidence()).toEqual([]);
  follow.settle(key, attempt, "accepted");
  expect(follow.current()[0]?.pageVersion).toBeUndefined();
  expect(follow.pageEvidence(key)[0]?.pageVersion).toBe(version);
  for (const other of [open(), open("other-owner")]) {
    other.pageVersionFor = () => version;
    expect(other.pageEvidence(key)).toEqual([]);
  }
  version = "b".repeat(64);
  expect(follow.pageEvidence(key)).toEqual([]);
  version = "a".repeat(64);
  follow.begin("a");
  expect(follow.pageEvidence(key)).toEqual([]);
  follow.stop();
  expect(follow.pageEvidence()).toEqual([]);
  db.close();
});
