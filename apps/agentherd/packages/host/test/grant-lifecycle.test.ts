import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeChannel } from "@agentherd/channel-fake";
import type { Herd } from "@agentherd/core";
import { afterEach, expect, it, vi } from "vitest";
import { writeConfig } from "../src/config.ts";
import { Host } from "../src/host.ts";
import { runHost } from "../src/run.ts";
import * as files from "../src/scoped-files.ts";

function gate() {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, promise };
}

async function fixture(paired = true) {
  const home = mkdtempSync(join(tmpdir(), "lulu-grant-lifetime-"));
  writeConfig(home, { channel: { channelId: "local", ownerId: "owner", data: {} } });
  const first = gate(),
    next = gate(),
    done = gate();
  const moves: number[] = [];
  const prepare = vi.spyOn(files, "prepareFileGrant").mockImplementation(async () => ({
    title: "整理报告",
    step: "只统计",
    detail: "只移动当前目录中的报告",
    roots: [{ path: "/example", use: "移动", recursive: false }],
    modes: ["folders"],
    execute: async (_mode, signal) => {
      moves.push(1);
      first.open();
      await next.promise;
      if (!signal.aborted) moves.push(2);
      done.open();
      return "归档结束。";
    },
  }));
  const host = new Host({
    home,
    userHome: home,
    env: {},
    profiles: () => [],
    secrets: { get: () => undefined, set: () => {}, delete: () => {} },
    createChannel: () => new FakeChannel(),
    ...(paired
      ? {
          createWeixin: () => {
            const channel = Object.assign(new FakeChannel(), {
              progress: () => {},
              live: () => true,
              followUpScope: "test",
            });
            Object.defineProperty(channel, "id", { value: "weixin" });
            return channel;
          },
        }
      : {}),
  });
  await host.start();
  const state = host as unknown as {
    herd: Herd;
    memoryWorker: { stop: () => Promise<void> };
  };
  const request = async () => {
    const card = (await host.petSay("按月归档「/example」到「/result」")).pending.at(-1);
    if (!card) throw Error("missing file card");
    return card.target;
  };
  function spendBudget() {
    writeConfig(home, {
      channel: { channelId: "local", ownerId: "owner", data: {} },
      luluDailyUSD: 0.05,
    });
    state.herd.store.herder.meter("background", { tokens: 20, cost: 0.05, failed: false });
  }
  return {
    host,
    state,
    request,
    first,
    next,
    done,
    moves,
    prepare,
    spendBudget,
    async close() {
      next.open();
      await host.stop();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("retires file grants before waiting for the local API socket to drain", async () => {
  const home = mkdtempSync(join(tmpdir(), "grant-socket-"));
  writeConfig(home, { channel: { channelId: "local", ownerId: "owner", data: {} } });
  const original = process.env.PATH;
  const service = await runHost({ home, log: () => {} });
  const hold = gate();
  const state = service.host as unknown as { herd: { owner: { stopGrants(): void } } };
  const cancelled = vi.spyOn(state.herd.owner, "stopGrants");
  const close = service.server.close.bind(service.server);
  vi.spyOn(service.server, "close").mockImplementationOnce(async () => {
    await hold.promise;
    await close();
  });
  const stopping = service.stop();
  try {
    expect(cancelled).toHaveBeenCalled();
  } finally {
    hold.open();
    await stopping;
    process.env.PATH = original;
    rmSync(home, { recursive: true, force: true });
  }
});

it("a paired pet can stop an active request even when the daily budget is spent", async () => {
  const f = await fixture();
  try {
    const id = await f.request();
    f.spendBudget();
    await f.host.petPress(id, "grant-folders");
    await f.first.promise;
    expect((await f.host.petSay("普通聊天")).goalReply).toContain("预算");
    expect((await f.host.petSay("按月归档「/other」到「/result」")).goalReply).toContain("预算");
    expect(f.prepare).toHaveBeenCalledTimes(1);
    await f.host.petSay("撤销授权 123");
    const cancel = "撤销授权 " + id.slice(6, 14);
    const response = await f.host.petSay(cancel);
    f.next.open();
    await f.done.promise;
    expect(f.moves).toEqual([1]);
    expect(response.goalReply).toBeUndefined();
  } finally {
    await f.close();
  }
});

it.each(["。", ".", "！", "!"])(
  "lets a paired pet revoke the only pending request with %s after the budget is spent",
  async (mark) => {
    const f = await fixture();
    try {
      const id = await f.request();
      f.spendBudget();
      for (const suffix of [mark + mark, mark + "稍等", "？"]) {
        const view = await f.host.petSay("撤销授权" + suffix);
        expect(view.goalReply).toContain("预算");
        expect(view.pending.map((p) => p.target)).toEqual([id]);
      }
      const view = await f.host.petSay("撤销授权" + mark);
      expect(view.goalReply).toBeUndefined();
      expect(view.pending).toEqual([]);
      await expect(f.host.petPress(id, "grant-folders")).rejects.toThrow();
      expect(f.moves).toEqual([]);
    } finally {
      await f.close();
    }
  },
);

it("a local-only profile gets no budget override", async () => {
  const f = await fixture(false);
  try {
    f.spendBudget();
    expect((await f.host.petSay("撤销授权 12345678")).goalReply).toContain("预算");
    expect((await f.host.petSay("撤销授权。")).goalReply).toContain("预算");
    expect(f.prepare).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it.each(["stop", "reconnect"] as const)(
  "stops the grant before %s waits on a worker",
  async (how) => {
    const f = await fixture();
    const worker = gate(),
      entered = gate();
    let closing: Promise<unknown> | undefined;
    try {
      const id = await f.request();
      const pending = await f.request();
      await f.host.petPress(id, "grant-folders");
      await f.first.promise;
      f.state.memoryWorker = {
        stop: async () => {
          entered.open();
          await worker.promise;
        },
      };
      closing = f.host[how]();
      await entered.promise;
      f.next.open();
      await f.done.promise;
      expect(f.moves).toEqual([1]);
      await f.host.petPress(pending, "grant-folders").catch(() => {});
      expect(f.moves).toEqual([1]);
    } finally {
      worker.open();
      await closing;
      await f.close();
    }
  },
);
