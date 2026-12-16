import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { appendHostLog, deadline, retryDelay } from "../src/main/recovery.ts";
import { voiceLoop } from "../src/renderer/src/pet/voice-loop.ts";

function harness() {
  let id = "";
  const answer = vi.fn(async (_s: string, _h: string[]) => "回复");
  const draft = vi.fn(),
    pair = vi.fn(),
    display = vi.fn(),
    silence = vi.fn();
  const spoken: (() => void)[] = [];
  const capture = vi.fn(async (value: string | null) => {
    id = value ?? "";
    return true;
  });
  const loop = voiceLoop({
    capture,
    answer,
    draft,
    pair,
    display,
    silence,
    speak: (_, end) => {
      spoken.push(end);
    },
  });
  return {
    loop,
    answer,
    draft,
    pair,
    display,
    silence,
    capture,
    spoken,
    id: () => id,
    finish: (text: string) => loop.event({ kind: "final", text, id }),
  };
}
it("uses only final speech for a draft and never invokes a model without the wake name", async () => {
  const h = harness();
  h.loop.start(false);
  await h.loop.event({ kind: "partial", text: "草", id: h.id() });
  expect(h.draft).not.toHaveBeenCalled();
  await h.finish("/确认操作 123456");
  expect(h.draft).toHaveBeenCalledWith("/确认操作 123456");
  h.loop.start(true);
  await h.finish("帮我整理一下");
  expect(h.answer).not.toHaveBeenCalled();
  expect(h.id()).toBe("");
});
it("interrupts playback, ignores late callbacks, bounds context and stops at six turns", async () => {
  const h = harness();
  h.loop.start(true);
  const first = h.id();
  await h.finish("噜噜，早上好");
  expect(h.answer).toHaveBeenCalledWith("早上好", []);
  h.loop.interrupt();
  const second = h.id();
  expect(second).not.toBe(first);
  h.spoken[0]?.();
  expect(h.id()).toBe(second);
  await h.loop.event({ id: first, kind: "final", text: "噜噜，旧消息" });
  for (let i = 1; i < 6; i++) {
    await h.finish("噜噜，第" + i + "轮");
    h.spoken[i]?.();
  }
  expect(h.id()).toBe("");
  expect(h.answer).toHaveBeenCalledTimes(6);
  expect(h.answer.mock.calls[5]?.[1]).toHaveLength(6);
  expect(h.pair).toHaveBeenCalledTimes(6);
});
it("ignores a late answer on stop and times out without another capture", async () => {
  vi.useFakeTimers();
  try {
    const h = harness();
    h.loop.start(true);
    const request = h.finish("噜噜，你好");
    h.loop.stop();
    await request;
    expect(h.pair).not.toHaveBeenCalled();
    h.loop.start(true);
    vi.advanceTimersByTime(180001);
    expect(h.id()).toBe("");
    expect(h.spoken).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});
it("limits retries, times out a stuck handshake and rotates exactly one log", async () => {
  expect([0, 1, 2, 5, 50].map(retryDelay)).toEqual([1000, 2000, 4000, 30000, 30000]);
  await expect(deadline(new Promise(() => {}), 10)).rejects.toThrow("timed out");
  const home = mkdtempSync(join(tmpdir(), "lulu-log-"));
  try {
    const path = join(home, "host.log");
    for (const s of ["first", "second", "third"])
      expect(appendHostLog(path, Buffer.from(s), 7)).toBe(true);
    expect(readFileSync(path + ".1", "utf8")).toBe("second");
    expect(readFileSync(path, "utf8")).toBe("third");
    expect(appendHostLog(home, Buffer.from("x"))).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
it("replays locally, keeps usage out of chat and clears context on request", async () => {
  const h = harness();
  h.loop.start(true);
  for (const [i, line] of [
    "早上好",
    "再说一遍",
    "今日用量",
    "继续",
    "换个话题",
    "新问题",
  ].entries()) {
    await h.finish("噜噜，" + line);
    h.spoken[i]?.();
  }
  expect(h.answer.mock.calls).toEqual([
    ["早上好", []],
    ["今日用量", []],
    ["继续", ["早上好", "回复"]],
    ["新问题", []],
  ]);
});
