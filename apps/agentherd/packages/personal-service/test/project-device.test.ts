import { once } from "node:events";
import { expect, test, vi } from "vitest";
import { PersonalService } from "../src/run.ts";
import { digest } from "../src/store.ts";

test("an explicit project command with no extension is unavailable and never reaches the model", async () => {
  const seen: string[] = [];
  const service = new PersonalService({
    path: ":memory:",
    conversation: async ({ input }) => {
      seen.push(input.text);
      return "chat";
    },
  });
  try {
    service.inbox.desktop("owner", "request", "/project demo run preview");
    service.schedule("owner");
    await service.idle("owner");
    expect(seen).toEqual([]);
    expect(service.timeline.recent("owner", 100).at(-1)?.text).toContain("未连接");
    service.inbox.desktop("owner", "follow", "Let's talk about the demo project");
    service.schedule("owner");
    await service.idle("owner");
    expect(seen).toEqual(["Let's talk about the demo project"]);
  } finally {
    service.close();
  }
});

test.each([
  "running",
  "unknown",
  "absent",
  "mismatched",
  "corrupt",
  "cancelled",
  "rejected",
  "done",
])("only a verified terminal status releases the original run watch (%s)", async (state) => {
  let execution: AbortSignal | undefined;
  const service = new PersonalService({
    path: ":memory:",
    project: {
      owner: "owner",
      project: "demo",
      device: "desk",
      async exchange(frame, signal) {
        if (frame.op === "hello") return { ...frame, online: true, session: "test-installation" };
        if (frame.op === "run") {
          execution = signal;
          return { ...frame, state: "running" };
        }
        if (state === "mismatched") return { ...frame, request: "another", state: "cancelled" };
        if (state === "corrupt" || state === "done")
          return {
            ...frame,
            state: "done",
            output: "patch",
            sha256: state === "corrupt" ? "wrong" : digest("patch"),
          };
        return { ...frame, state };
      },
    },
  });
  try {
    const { token } = service.devices.pair(service.devices.invite("owner"));
    const original = service.devices.send(token, {
      requestId: "one",
      text: "/project demo run preview",
    });
    await service.idle("owner");
    service.devices.send(token, {
      requestId: "two",
      text: "/project demo status",
      replyTo: original?.id,
    });
    await service.idle("owner");
    expect(execution?.aborted).toBe(false);
    service.devices.stop(token, "stop");
    await service.idle("owner");
    expect(execution?.aborted).toBe(!["cancelled", "rejected", "done"].includes(state));
    expect(service.devices.list(token)).toHaveLength(state === "done" ? 1 : 0);
  } finally {
    service.close();
  }
});

test("an uncertain reply releases the listener at the original deadline without polling", async () => {
  let now = 500;
  let expired: Promise<unknown> | undefined;
  const ops: string[] = [];
  const service = new PersonalService({
    path: ":memory:",
    now: () => now,
    project: {
      owner: "owner",
      project: "demo",
      device: "desk",
      async exchange(frame, signal) {
        ops.push(frame.op);
        if (frame.op === "hello") {
          now += 300_000 - 10;
          return { ...frame, online: true, session: "test-installation" };
        }
        expired = once(signal, "abort");
        throw Error("lost after dispatch");
      },
    },
  });
  const subscribe = service.store.subscribe.bind(service.store);
  const removed = vi.fn();
  const watch = vi.spyOn(service.store, "subscribe").mockImplementation((callback) => {
    const unsubscribe = subscribe(callback);
    return () => {
      unsubscribe();
      removed();
    };
  });
  try {
    const { token } = service.devices.pair(service.devices.invite("owner"));
    service.devices.send(token, { requestId: "start", text: "/project demo run preview" });
    await service.idle("owner");
    expect(watch).toHaveBeenCalledTimes(1);
    expect(removed).not.toHaveBeenCalled();
    expect(expired).toBeDefined();
    await expired;
    expect(removed).toHaveBeenCalledTimes(1);
    expect(ops).toEqual(["hello", "run"]);
  } finally {
    watch.mockRestore();
    service.close();
  }
});
