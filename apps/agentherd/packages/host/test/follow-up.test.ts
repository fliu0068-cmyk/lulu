import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeChannel } from "@agentherd/channel-fake";
import { type Herd, Store } from "@agentherd/core";
import { expect, it, vi } from "vitest";
import { writeConfig } from "../src/config.ts";
import { Host } from "../src/host.ts";

it("binds before startup replay, fences failed instances and manages read-only subscriptions", async () => {
  const home = mkdtempSync(join(tmpdir(), "lulu-follow-"));
  const store = Store.open(join(home, "herd.db"));
  const key = "follow:pending";
  const now = new Date().toISOString();
  store.addOutbox({
    id: key,
    view: { kind: "text", text: "a page" },
    attempts: 0,
    nextAt: now,
    createdAt: now,
  });
  store.setState("lulu.follow.v1:scope", {
    turns: { "task:a": "v1" },
    updates: {
      "task:a": {
        id: "task:a",
        taskId: "a",
        key,
        at: Date.now(),
        turn: "v1",
        status: "pending",
        change: "done",
        summary: "complete",
      },
    },
  });
  store.setState("lulu.watches.v1:scope", [
    {
      id: "pr:org/app#1",
      url: "https://github.com/org/app/pull/1",
      repo: "org/app",
      number: 1,
      paused: false,
      createdAt: now,
      activeAt: now,
      generation: "v1",
      state: "OPEN",
      seen: [],
      failed: "",
    },
  ]);
  store.close();
  writeConfig(home, { channel: { channelId: "local", ownerId: "owner", data: {} } });
  const instances: NonNullable<Herd["followUps"]>[] = [];
  const attempts: string[] = [];
  const host = new Host({
    home,
    userHome: home,
    env: {},
    profiles: () => [],
    secrets: { get: () => undefined, set: () => {}, delete: () => {} },
    createChannel: () => new FakeChannel(),
    createWeixin: () => {
      const c: FakeChannel & {
        progress: () => void;
        followUpScope: string;
        followUps?: NonNullable<Herd["followUps"]>;
      } = Object.assign(new FakeChannel(), { progress: () => {}, followUpScope: "scope" });
      Object.defineProperty(c, "id", { value: "weixin" });
      const start = c.start.bind(c),
        send = c.send.bind(c);
      vi.spyOn(c, "start").mockImplementation(async (...args) => {
        if (!c.followUps) throw Error("unbound instance");
        instances.push(c.followUps);
        if (instances.length === 1) throw Error("simulated startup failure");
        await start(...args);
      });
      vi.spyOn(c, "send").mockImplementation(async (view, options) => {
        if (options?.key === key) {
          const attempt = c.followUps?.claim(key);
          if (attempt) attempts.push(attempt);
        }
        return send(view, options);
      });
      return c;
    },
  });
  try {
    await host.start();
    expect(instances).toHaveLength(1);
    await host.reconnect();
    expect(instances).toHaveLength(2);
    expect(instances[0]?.claim(key)).toBeUndefined();
    expect(attempts).toHaveLength(1);
    const id = host.watches()[0]!.id;
    expect(id).toBe("readonly:pr:org/app#1");
    expect(host.setWatchPaused(id, true)[0]?.paused).toBe(true);
    expect(host.removeWatch(id)).toEqual([]);
    await host.reconnect();
    expect(host.watches()).toEqual([]);
    expect(instances.at(-1)?.current()[0]?.status).toBe("unknown");
    expect(attempts).toHaveLength(1);
  } finally {
    await host.stop();
    rmSync(home, { recursive: true, force: true });
  }
});
