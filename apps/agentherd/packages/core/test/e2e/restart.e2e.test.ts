// Restarts (docs/spec/03-agents.md "Restarts"): what a stop or a crash cut off is ended on the
// next start and the owner hears about it. Asking to continue is ADR 0040 (persist.e2e).

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import type { AgentProfile, RelayView, Stage, TextView } from "@agentherd/protocol";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { FakeClock } from "../../src/clock.ts";
import { Herd, INTERRUPTED_STATE, RELAY_KEY } from "../../src/herd.ts";
import { type PiTransfer, transferKey } from "../../src/pi-transfer.ts";
import { Registry } from "../../src/registry.ts";
import { Store } from "../../src/store.ts";
import { CORE_TEXTS } from "../../src/texts.ts";
import { pendingTextKey, releaseKey } from "../../src/weixin-text-state.ts";

const T = CORE_TEXTS["zh-CN"];
const BIN = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "agentherd-restart-"));
let herds: Herd[] = [];

afterEach(async () => {
  await Promise.all(herds.map((h) => h.stop()));
  herds = [];
});

function profile(script: string): AgentProfile {
  const file = join(dir, `${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(file, script);
  return {
    id: "mock",
    name: "Mock",
    command: [process.execPath, BIN, "--script", file],
    env: {},
    exporter: null,
  };
}

function herdOn(
  store: Store,
  {
    script = "turns: []\n",
    closeStaleTasks,
    herder = true,
    zcode = false,
    clock,
  }: Partial<{
    script: string;
    closeStaleTasks: boolean;
    herder: boolean;
    zcode: boolean;
    clock: FakeClock;
  }> = {},
) {
  const channel = new FakeChannel("owner");
  const herd = new Herd({
    home: dir,
    userHome: "/Users/me",
    channel,
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "assist",
    profiles: [zcode ? { ...profile(script), id: "zcode", name: "ZCode" } : profile(script)],
    store,
    boardDebounceMs: 10,
    ...(clock ? { clock } : {}),
    ...(herder
      ? {
          herder: () => ({
            ownerMessage: () => {},
            ownerAnswer: () => {},
            event: () => {},
            stop: async () => {},
          }),
        }
      : {}),
    ...(closeStaleTasks === undefined ? {} : { closeStaleTasks }),
  });
  herds.push(herd);
  return { channel, herd };
}

const texts = (c: FakeChannel) => c.ofKind("text").map((m) => (m.view as TextView).text);

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const AT = "2026-11-06T01:00:00.000Z";

/** What a crash leaves behind: sessions and tasks still running, a relay. */
function crashedStore(zcode = false): Store {
  const store = Store.open(":memory:");
  const running = (id: string, title: string, stage: Stage, at: string) => {
    const profileId = zcode && id === "busy-1" ? "zcode" : "mock";
    store.upsertSession({
      id,
      profileId,
      cwd: dir,
      state: stage === "done" ? "idle" : "working",
      createdAt: at,
      updatedAt: at,
    });
    store.saveTask({
      task: {
        id,
        title,
        project: "proj",
        agent: profileId === "zcode" ? "ZCode" : "Mock",
        stage,
        lastReport: "",
        startedAt: at,
        updatedAt: at,
        automaticDecisions: [],
      },
      cwd: dir,
      profileId,
      failed: false,
    });
  };
  running("busy-1", "Fix the build", "working", AT);
  running("busy-2", "Write docs", "needs-owner", "2026-11-06T01:01:00.000Z");
  running("idle-1", "Write notes", "done", "2026-11-06T01:02:00.000Z");
  store.setState(RELAY_KEY, { taskId: "busy-1", startedAt: AT });
  return store;
}

const unended = (store: Store) =>
  store
    .recentSessions(50)
    .filter((s) => s.state !== "ended")
    .map((s) => s.id)
    .sort();

describe("E2E-RESTART", () => {
  it("ends the sessions and the relay an earlier run left open", async () => {
    const store = crashedStore();
    const { channel, herd } = herdOn(store);
    await herd.start();

    expect(unended(store)).toEqual([]);
    expect(store.getState(RELAY_KEY)).toBeUndefined();
    expect(channel.ofKind("relay").map((m) => m.view as RelayView)).toEqual([
      { kind: "relay", taskId: "busy-1", taskLabel: "Fix the build", active: false },
    ]);
    expect(herd.openTasks()).toEqual([]);
    expect(store.task("busy-1")?.endedAt).toBeDefined();
    // With a Herder the owner is asked whether to continue them (ADR 0040), not told twice.
    expect(channel.ofKind("ask")).toHaveLength(1);
    expect(texts(channel)).toEqual([]);
  });

  it("offers direct owner continuation for a cut-off ZCode task, not a generic resume button", async () => {
    const store = crashedStore(true);
    const { channel, herd } = herdOn(store, {
      zcode: true,
      script: 'agent_version: "0.95.1"\nset_mode: confirm\nturns:\n  - - message: continued\n',
    });
    await herd.start();
    const notice = channel
      .ofKind("text")
      .find((m) => m.view.text === T.interruptedZCode("Fix the build"));
    if (notice === undefined) throw new Error("no ZCode continuation notice");
    expect(channel.ofKind("ask")[0]?.view.text).not.toContain("Fix the build");
    expect(herd.openTasks()).toEqual([]);
    await channel.reply(notice.ref, "Continue the build");
    await expect
      .poll(() =>
        store.transcript("busy-1").some((e) => e.role === "agent" && e.text === "continued"),
      )
      .toBe(true);
  });

  it("without a Herder, tells the owner which tasks were cut off", async () => {
    const { channel, herd } = herdOn(crashedStore(), { herder: false });
    await herd.start();
    expect(texts(channel)).toEqual([T.interruptedTasks(["Fix the build", "Write docs"])]);
    expect(channel.ofKind("ask")).toEqual([]);
  });

  it("says nothing when no task was left running", async () => {
    const { channel, herd } = herdOn(Store.open(":memory:"));
    await herd.start();
    expect(texts(channel)).toEqual([]);
    expect(channel.ofKind("ask")).toEqual([]);
  });

  it("leaves running tasks alone when asked to (a one-off run beside a host)", async () => {
    const store = crashedStore();
    store.setState(INTERRUPTED_STATE, ["busy-1"]);
    const { channel, herd } = herdOn(store, { closeStaleTasks: false });
    await herd.start();
    expect(texts(channel)).toEqual([]);
    expect(channel.ofKind("ask")).toEqual([]);
    expect(store.task("busy-1")?.endedAt).toBeUndefined();
    expect(unended(store)).toEqual(["busy-1", "busy-2", "idle-1"]);
    expect(store.getState(INTERRUPTED_STATE)).toEqual(["busy-1"]);
  });

  it("keeps one-off board writes and relay commands local while the host updates a task", async () => {
    const root = mkdtempSync(join(tmpdir(), "one-off-db-"));
    const path = join(root, "herd.db");
    const host = Store.open(path);
    const cli = Store.open(path);
    onTestFinished(() => {
      cli.close();
      host.close();
      rmSync(root, { recursive: true, force: true });
    });
    const template = crashedStore();
    const active = template.task("busy-1");
    if (!active) throw Error("missing fixture");
    template.close();
    host.saveTask(active);
    const prior = {
      ...active,
      endedAt: AT,
      task: { ...active.task, id: "ended", stage: "done" as const },
    };
    host.saveTask(prior);
    const relay = { taskId: active.task.id, startedAt: AT };
    host.setState(RELAY_KEY, relay);
    const { herd, channel } = herdOn(cli, {
      closeStaleTasks: false,
      herder: false,
      script: "turns:\n  - - echo_prompt: true\n",
    });
    await herd.start();
    const updated = {
      ...prior,
      task: {
        ...prior.task,
        updatedAt: "2026-12-19T00:00:00.000Z",
        lastReport: "verified phone reply",
      },
    };
    host.saveTask(updated);
    const { taskId, turn } = await herd.startTask("mock", root, "local");
    await turn;
    expect(host.task(active.task.id)).toEqual(active);
    expect(host.task("ended")).toEqual(updated);
    expect(host.getState(RELAY_KEY)).toEqual(relay);
    await expect(herd.promptTask(active.task.id, "misrouted")).rejects.toThrow("unknown task");
    await channel.tap(taskId, "relay");
    expect(herd.relay()?.taskId).toBe(taskId);
    expect(host.getState(RELAY_KEY)).toEqual(relay);
    await channel.tap(taskId, "end-relay");
    expect(herd.relay()).toBeUndefined();
    await herd.endTask(taskId, "done");
    expect(host.task(taskId)?.endedAt).toBeDefined();
    expect(host.getState(RELAY_KEY)).toEqual(relay);
    expect(host.task(active.task.id)).toEqual(active);
    expect(host.task("ended")).toEqual(updated);
  });

  it("a stale runner cannot release another runner's records or its own unfinished task", () => {
    const store = crashedStore();
    const seed = store.task("busy-1");
    if (!seed) throw Error("missing fixture");
    store.reserveOneOff("local", "owner-a");
    store.reserveOneOff("foreign", "owner-b");
    expect(() => store.reserveOneOff("local", "owner-b")).toThrow("already registered");
    const local = { ...seed, task: { ...seed.task, id: "local" } };
    expect(() => store.saveTask(local, "host")).toThrow("ownership changed");
    expect(() => store.saveTask(local, { oneOff: "owner-b" })).toThrow("ownership changed");
    store.saveTask(local, { oneOff: "owner-a" });
    store.saveTask(
      { ...seed, task: { ...seed.task, id: "foreign" }, endedAt: AT },
      { oneOff: "owner-b" },
    );
    store.releaseOneOff("owner-a");
    expect(store.hostTasks(1, "local")).toEqual([]);
    expect(store.hostTasks(1, "foreign")).toEqual([]);
    store.saveTask({ ...local, endedAt: AT }, { oneOff: "owner-a" });
    store.releaseOneOff("owner-a");
    expect(store.hostTasks(1, "local")).toHaveLength(1);
    expect(store.hostTasks(1, "foreign")).toEqual([]);
    store.close();
  });

  it("ignores a late CLI session exit after the host takes ownership", () => {
    const store = crashedStore();
    const seed = store.task("busy-1");
    if (!seed) throw Error("missing fixture");
    const id = "returned";
    const cli = new Registry(store, new FakeClock(), "runner");
    const host = new Registry(store, new FakeClock());
    store.reserveOneOff(id, "runner");
    cli.add(id, "mock", dir);
    cli.set(id, "working");
    expect(() => host.add(id, "pi", dir)).toThrow("ownership changed");
    expect(host.get(id)).toBeUndefined();
    store.actions.start({ taskId: id, kind: "app", title: "cli action", at: AT });
    expect(store.markExitedActions(id, AT)).toBe(0);
    expect(store.markExitedActions(id, AT, "runner")).toBe(1);
    store.saveTask({ ...seed, task: { ...seed.task, id }, endedAt: AT }, { oneOff: "runner" });
    store.releaseOneOff("runner");
    host.add(id, "pi", dir);
    host.set(id, "working");
    const changed = vi.fn();
    cli.onChange(changed);
    store.actions.start({ taskId: id, kind: "app", title: "host action", at: AT });
    cli.set(id, "ended");
    expect(store.markExitedActions(id, AT, "runner")).toBe(0);
    expect(store.actions.forTask(id).at(-1)?.state).toBe("started");
    expect(store.markExitedActions(id, AT)).toBe(1);
    expect(store.getSession(id)).toEqual(host.get(id));
    expect(changed).not.toHaveBeenCalled();
    expect(() => cli.add(id, "mock", dir)).toThrow("ownership changed");
    expect(store.getSession(id)).toEqual(host.get(id));
    store.close();
  });

  it("rechecks a Pi acquired by another host after selecting the board", () => {
    const store = crashedStore();
    onTestFinished(() => store.close());
    const row = store.task("busy-1");
    if (!row) throw Error("missing fixture");
    const id = row.task.id;
    store.saveTask({ ...row, profileId: "pi", agentSessionId: "pi-active" }, "host");
    const original = store.hostTasks.bind(store);
    vi.spyOn(store, "hostTasks").mockImplementationOnce((limit) => {
      const rows = original(limit);
      expect(store.claimPiTransfer(id)).toBeTruthy();
      return rows;
    });
    const { herd } = herdOn(store);
    expect(herd.tasks().map((t) => t.id)).not.toContain(id);
    expect(store.task(id)?.endedAt).toBeUndefined();
    expect(store.getSession(id)?.state).toBe("working");
    expect(store.getState(INTERRUPTED_STATE)).toEqual(["busy-2"]);
  });

  it("defers recovery of an open Pi and its outside action until the transfer releases", async () => {
    const root = mkdtempSync(join(tmpdir(), "restart-live-pi-"));
    const path = join(root, "shared.db");
    const host = Store.open(path);
    const owner = Store.open(path);
    onTestFinished(() => {
      owner.close();
      host.close();
      rmSync(root, { recursive: true, force: true });
    });
    const seed = crashedStore();
    const row = seed.task("busy-1");
    const session = seed.getSession("busy-1");
    seed.close();
    if (!row || !session) throw Error("missing fixture");
    const id = row.task.id;
    owner.upsertSession({ ...session, profileId: "pi" });
    owner.saveTask({ ...row, profileId: "pi", agentSessionId: "pi-active" }, "host");
    const before = owner.task(id);
    owner.actions.start({ taskId: id, kind: "app", title: "active step", at: AT });
    owner.queueInterrupted([id]);
    const token = owner.claimPiTransfer(id);
    if (!token) throw Error("missing transfer");
    expect(host.hostTasks(1, id)).toEqual([]);
    expect(host.oldHostPi([], 5)).toEqual([]);
    const pending = herdOn(host);
    await pending.herd.start();
    expect(pending.herd.tasks()).toEqual([]);
    expect(host.task(id)).toEqual(before);
    expect(host.getSession(id)?.state).toBe("working");
    expect(host.actions.forTask(id)[0]?.state).toBe("started");
    expect(host.getState(INTERRUPTED_STATE)).toEqual([id]);
    expect(pending.channel.ofKind("ask")).toHaveLength(0);

    owner.releasePiTransfer(id, token);
    const next = herdOn(host);
    await next.herd.start();
    expect(host.task(id)?.endedAt).toBeDefined();
    expect(host.getSession(id)?.state).toBe("ended");
    expect(host.actions.forTask(id)[0]?.state).toBe("unsure");
    expect(host.getState(INTERRUPTED_STATE)).toEqual([]);
    expect(next.channel.ofKind("ask")).toHaveLength(1);
  });

  it("retains a closed Pi for explicit retry without settling its in-flight action", () => {
    const store = crashedStore();
    onTestFinished(() => store.close());
    const row = store.task("busy-1");
    if (!row) throw Error("missing fixture");
    const id = row.task.id;
    store.saveTask({ ...row, profileId: "pi", agentSessionId: "pi-closed", endedAt: AT }, "host");
    store.actions.start({ taskId: id, kind: "app", title: "active step", at: AT });
    const token = store.claimPiTransfer(id);
    if (!token) throw Error("missing transfer");
    const { herd } = herdOn(store);
    expect(herd.tasks().map((t) => t.id)).toContain(id);
    expect(store.actions.forTask(id)[0]?.state).toBe("started");
    store.releasePiTransfer(id, token);
    expect(store.recoverHostActions(AT)).toBe(1);
  });

  it("a restarting host leaves a running one-off task and its outside action alone", async () => {
    const root = mkdtempSync(join(tmpdir(), "restart-live-cli-"));
    const path = join(root, "shared.db");
    const host = Store.open(path);
    const cli = Store.open(path);
    onTestFinished(() => {
      cli.close();
      host.close();
      rmSync(root, { recursive: true, force: true });
    });
    const standalone = herdOn(cli, {
      closeStaleTasks: false,
      script: "turns:\n  - - sleep: 60000\n",
    });
    await standalone.herd.start();
    const { taskId, turn } = await standalone.herd.startTask("mock", root, "private CLI job");
    const stopped = turn.catch(() => undefined);
    await until(() => host.task(taskId)?.task.stage === "working");
    const before = host.task(taskId);
    expect(before).toBeDefined();
    cli.actions.start({ taskId, kind: "app", title: "local action", at: AT });
    cli.queueInterrupted([taskId]);
    const pending = herdOn(host);
    await pending.herd.start();
    expect(pending.herd.tasks().map((t) => t.id)).not.toContain(taskId);
    expect(host.task(taskId)).toEqual(before);
    expect(host.getSession(taskId)?.state).not.toBe("ended");
    expect(host.actions.forTask(taskId)[0]?.state).toBe("started");
    expect(host.getState(INTERRUPTED_STATE)).toEqual([taskId]);
    expect(pending.channel.ofKind("ask")).toHaveLength(0);
    await standalone.herd.stop();
    await stopped;
    const ended = host.task(taskId);
    if (!ended?.endedAt) throw Error("missing completed CLI task");
    const revised = { ...ended, task: { ...ended.task, lastReport: "new host report" } };
    host.saveTask(revised, "host");
    // Simulate a delayed board flush after ownership returned to the host.
    await standalone.herd.board.flush();
    expect(host.task(taskId)).toEqual(revised);
    const next = herdOn(host);
    await next.herd.start();
    expect(next.channel.ofKind("ask")[0]?.view.text).toContain("private CLI job");
    expect(host.actions.forTask(taskId)[0]?.state).toBe("unsure");
    expect(host.getState(INTERRUPTED_STATE)).toEqual([]);
  });

  it("merges a one-off interruption and preserves it through a concurrent host startup", async () => {
    const root = mkdtempSync(join(tmpdir(), "restart-queue-"));
    const path = join(root, "shared.db");
    const host = Store.open(path);
    const cli = Store.open(path);
    onTestFinished(() => {
      cli.close();
      host.close();
      rmSync(root, { recursive: true, force: true });
    });
    const seed = crashedStore();
    const task = seed.task("busy-1");
    seed.close();
    if (!task) throw Error("missing task");
    host.saveTask({ ...task, endedAt: AT });
    host.setState(INTERRUPTED_STATE, ["busy-1"]);
    const pending = herdOn(host);
    const standalone = herdOn(cli, {
      closeStaleTasks: false,
      script: "turns:\n  - - sleep: 60000\n",
    });
    await standalone.herd.start();
    const { taskId, turn } = await standalone.herd.startTask("mock", root, "cli job");
    const stopped = turn.catch(() => undefined);
    await until(() => standalone.herd.openTasks()[0]?.stage === "working");
    const queue = vi.spyOn(cli, "queueInterrupted").mockImplementationOnce(() => {
      throw Error("simulated busy database");
    });
    await standalone.herd.stop();
    expect(queue).toHaveBeenCalledTimes(2);
    queue.mockRestore();
    expect(host.task(taskId)?.endedAt).toBeDefined();
    await stopped;
    expect(host.getState(INTERRUPTED_STATE)).toEqual(["busy-1", taskId]);
    await pending.herd.start();
    expect(pending.channel.ofKind("ask")).toHaveLength(1);
    expect(cli.getState(INTERRUPTED_STATE)).toEqual([taskId]);
    const next = herdOn(host);
    await next.herd.start();
    expect(next.channel.ofKind("ask")[0]?.view.text).toContain("cli job");
    expect(host.getState(INTERRUPTED_STATE)).toEqual([]);
    expect(next.herd.openTasks()).toEqual([]);
  });

  it("keeps interrupted tasks beyond the first five for another restart", async () => {
    const store = crashedStore();
    const task = store.task("busy-1");
    if (!task) throw Error("missing task");
    const ids = Array.from({ length: 6 }, (_, i) => "extra-" + i);
    for (const id of ids)
      store.saveTask({ ...task, endedAt: AT, task: { ...task.task, id, title: id } });
    store.setState(INTERRUPTED_STATE, ids);
    const first = herdOn(store);
    await first.herd.start();
    expect(store.getState(INTERRUPTED_STATE)).toEqual(["extra-5", "busy-1", "busy-2"]);
    const next = herdOn(store);
    await next.herd.start();
    expect(next.channel.ofKind("ask")[0]?.view.text).toContain("extra-5");
    expect(store.getState(INTERRUPTED_STATE)).toEqual([]);
  });

  it("a delayed CLI write cannot erase the host Pi recovery marker", () => {
    const store = crashedStore();
    const base = store.task("busy-1");
    if (!base) throw Error("missing fixture");
    const id = "transferred";
    const stale = {
      ...base,
      task: { ...base.task, id },
      profileId: "pi",
      agentSessionId: "prev",
      endedAt: AT,
    };
    store.reserveOneOff(id, "cli");
    store.saveTask(stale, { oneOff: "cli" });
    store.releaseOneOff("cli");
    const current = {
      ...base,
      task: { ...base.task, id },
      profileId: "pi",
      agentSessionId: "next",
    };
    store.saveTask(current, "host");
    expect(() => store.saveTask(stale, { oneOff: "cli" })).toThrow("ownership changed");
    expect(store.task(id)).toEqual(current);
    expect(store.oldHostPi([], 5)).toEqual([current]);
    store.close();
  });

  it("rolls back a changed Pi session if its recovery marker cannot be written", () => {
    const store = crashedStore();
    const template = store.task("busy-1");
    if (!template) throw Error("missing task");
    const original = { ...template, profileId: "pi", agentSessionId: "original" };
    store.saveTask(original, "host");
    const fail = vi.spyOn(store, "setState").mockImplementationOnce(() => {
      throw Error("marker unavailable");
    });
    expect(() => store.saveTask({ ...original, agentSessionId: "replacement" }, "host")).toThrow(
      "marker unavailable",
    );
    fail.mockRestore();
    expect(store.oldHostPi([], 5)).toEqual([original]);
    store.saveTask({ ...original, endedAt: AT }, "host");
    expect(store.oldHostPi([], 5)).toEqual([]);
    store.close();
  });

  it("finds unqueued host Pi crashes outside the board without claiming foreign sessions", async () => {
    const store = Store.open(":memory:");
    const seed = crashedStore();
    const template = seed.task("busy-1");
    seed.close();
    if (!template) throw Error("missing task");
    const pi = (id: string) => ({
      ...template,
      profileId: "pi",
      agentSessionId: "session-" + id,
      task: { ...template.task, id, title: id, agent: "Pi" },
    });
    const ids = Array.from({ length: 6 }, (_, i) => "old-pi-" + i);
    for (const id of ids) store.saveTask(pi(id), "host");
    store.saveTask(pi("legacy"));
    store.reserveOneOff("cli", "other");
    store.saveTask(pi("cli"), { oneOff: "other" });
    store.saveTask(pi("replaced"), "host");
    store.saveTask({ ...pi("replaced"), agentSessionId: "different" });
    for (let i = 0; i < 50; i++)
      store.saveTask({
        ...template,
        endedAt: AT,
        task: { ...template.task, id: "recent-" + i, updatedAt: "2026-12-18T00:00:00.000Z" },
      });
    const first = herdOn(store);
    await first.herd.start();
    expect(first.herd.tasks()).toHaveLength(55);
    expect(first.herd.openTasks()).toEqual([]);
    const recovered = ids.filter((id) => store.task(id)?.endedAt);
    expect(recovered).toHaveLength(5);
    for (const id of recovered) {
      expect(store.getState("weixin.release." + id)).toBeDefined();
      expect(first.channel.ofKind("ask")[0]?.view.text).toContain(id);
    }
    const second = herdOn(store);
    await second.herd.start();
    const last = ids.find((id) => !recovered.includes(id));
    expect(second.channel.ofKind("ask")[0]?.view.text).toContain(last);
    expect(second.herd.openTasks()).toEqual([]);
    for (const id of ["legacy", "cli", "replaced"]) {
      expect(store.task(id)?.endedAt).toBeUndefined();
      expect(store.getState("weixin.release." + id)).toBeUndefined();
    }
  });

  it("restores queued tasks beyond the latest 50 without adopting unrelated history", async () => {
    const store = Store.open(":memory:");
    const seed = crashedStore();
    const task = seed.task("busy-1");
    seed.close();
    if (!task) throw Error("missing task");
    const save = (id: string, stamp: string) =>
      store.saveTask({
        ...task,
        endedAt: stamp,
        task: { ...task.task, id, title: id, updatedAt: stamp, stage: "failed" },
      });
    const ids = Array.from({ length: 6 }, (_, i) => "interrupted-" + i);
    for (const id of [...ids, "unrelated"]) save(id, AT);
    for (let i = 0; i < 50; i++) save("recent-" + i, "2026-12-18T00:00:00.000Z");
    store.queueInterrupted(["missing", ...ids]);
    const first = herdOn(store);
    await first.herd.start();
    const restored = first.herd.tasks().map((t) => t.id);
    expect(restored.filter((id) => id.startsWith("recent-"))).toHaveLength(50);
    expect(restored).not.toContain("unrelated");
    expect(restored).not.toContain(ids[5]);
    expect(store.auditRows("tasks.resume-asked").at(-1)?.data).toMatchObject({
      taskIds: ids.slice(0, 5),
    });
    expect(store.getState(INTERRUPTED_STATE)).toEqual(["missing", ids[5]]);
    expect(first.herd.openTasks()).toEqual([]);
    const second = herdOn(store);
    await second.herd.start();
    expect(second.channel.ofKind("ask")[0]?.view.text).toContain("interrupted-5");
    expect(second.herd.openTasks()).toEqual([]);
    expect(store.getState(INTERRUPTED_STATE)).toEqual(["missing"]);
  });

  it("rolls back the entire restart batch when a notice cannot be staged", async () => {
    const store = crashedStore(true);
    const first = herdOn(store, { zcode: true, herder: false });
    const add = store.addOutbox.bind(store);
    const fail = vi
      .spyOn(store, "addOutbox")
      .mockImplementationOnce(add)
      .mockImplementationOnce(() => {
        throw Error("synthetic staging failure");
      });
    await expect(first.herd.start()).rejects.toThrow("synthetic staging failure");
    fail.mockRestore();
    expect(store.getState(INTERRUPTED_STATE)).toEqual(["busy-1", "busy-2"]);
    expect(store.outbox()).toEqual([]);
    expect(texts(first.channel)).toEqual([]);
    const next = herdOn(store, { zcode: true, herder: false });
    await next.herd.start();
    expect(texts(next.channel)).toEqual([
      T.interruptedZCode("Fix the build"),
      T.interruptedTasks(["Write docs"]),
    ]);
    expect(store.getState(INTERRUPTED_STATE)).toEqual([]);
  });

  it("falls back to one plain notice if the interactive send fails", async () => {
    const store = crashedStore();
    const first = herdOn(store);
    const send = first.channel.send.bind(first.channel);
    first.channel.send = async (view, opts) => {
      if (view.kind === "ask") throw Error("no receipt");
      return send(view, opts);
    };
    await first.herd.start();
    expect(texts(first.channel)).toEqual([T.interruptedTasks(["Fix the build", "Write docs"])]);
    expect(first.channel.ofKind("ask")).toEqual([]);
    expect(store.outbox()).toEqual([]);
    expect(first.herd.openTasks()).toEqual([]);
    const next = herdOn(store);
    await next.herd.start();
    expect(texts(next.channel)).toEqual([]);
    expect(next.channel.ofKind("ask")).toEqual([]);
  });

  it("recovers an interrupted question as a notice without replaying its buttons", async () => {
    const store = crashedStore();
    const first = herdOn(store);
    const send = first.channel.send.bind(first.channel);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    first.channel.send = async (view, opts) => {
      if (view.kind !== "ask") return send(view, opts);
      await blocked;
      throw Error("lost acknowledgement");
    };
    const starting = first.herd.start();
    try {
      await until(() => store.getState<string[]>(INTERRUPTED_STATE)?.length === 0);
      const next = herdOn(store);
      await next.herd.start();
      await until(() => texts(next.channel).length === 1);
      expect(texts(next.channel)).toEqual([T.interruptedTasks(["Fix the build", "Write docs"])]);
      expect(next.channel.ofKind("ask")).toHaveLength(0);
      expect(next.herd.openTasks()).toEqual([]);
    } finally {
      release();
      await starting;
    }
    expect(texts(first.channel)).toEqual([]);
    const final = herdOn(store);
    await final.herd.start();
    expect(texts(final.channel)).toEqual([]);
    expect(final.channel.ofKind("ask")).toHaveLength(0);
  });

  it("stopping with a task still working tells the owner first", async () => {
    const store = Store.open(":memory:");
    const first = herdOn(store, { script: "turns:\n  - - sleep: 60000\n" });
    await first.herd.start();
    await first.channel.say(`/run mock ${dir} Long job`);
    await until(() => first.herd.openTasks()[0]?.stage === "working");
    // Feishu takes a while to answer.
    const send = first.channel.send.bind(first.channel);
    first.channel.send = async (view) => {
      await new Promise((r) => setTimeout(r, 200));
      return send(view);
    };

    await first.herd.stop();
    expect(texts(first.channel)).toContain(T.stoppingTasks(["Long job"]));
    expect(unended(store)).toEqual([]);
    // The cut-off turn's report went out before the stop finished, so the next start has
    // nothing left to send again.
    expect(first.channel.ofKind("report")).toHaveLength(1);
    expect(store.outbox()).toEqual([]);
    const second = herdOn(store);
    await second.herd.start();
    await new Promise((r) => setTimeout(r, 100));
    expect(second.channel.ofKind("report")).toEqual([]);
  });
});

/** What the agent was sent in each turn: the mock agent says its prompt back. */
const sent = (store: Store, taskId: string) =>
  store
    .transcript(taskId)
    .filter((e) => e.role === "agent")
    .map((e) => e.text);

describe("E2E-CUT-OFF (ADR 0062)", () => {
  it("a task a restart cut off looks at how things are before it goes on, once", async () => {
    const store = crashedStore();
    const echo = "turns:\n  - - echo_prompt: true\n  - - echo_prompt: true\n";
    const { herd } = herdOn(store, { script: echo });
    await herd.start();

    await herd.promptTask("busy-1", "接着做");
    const [first] = sent(store, "busy-1");
    expect(first).toContain(`${T.cutOffCheck}\n\n接着做`);

    // Only the first turn after the stop: the next one is ordinary work.
    await herd.promptTask("busy-1", "再跑一遍测试");
    expect(sent(store, "busy-1")[1]).toContain("再跑一遍测试");
    expect(sent(store, "busy-1")[1]).not.toContain(T.cutOffCheck);

    // A task that had finished before the stop has nothing half done.
    await herd.promptTask("idle-1", "再加一节");
    expect(sent(store, "idle-1")[0]).toContain("再加一节");
    expect(sent(store, "idle-1")[0]).not.toContain(T.cutOffCheck);
  });
});

function orphanFixture(closed = false) {
  const store = Store.open(":memory:");
  onTestFinished(() => store.close());
  const seed = crashedStore();
  const id = "busy-1";
  const row = seed.task(id);
  const session = seed.getSession(id);
  seed.close();
  if (!row || !session) throw Error("missing fixture");
  store.upsertSession({ ...session, profileId: "pi", state: closed ? "ended" : "working" });
  store.saveTask(
    { ...row, profileId: "pi", agentSessionId: "pi-existing", ...(closed ? { endedAt: AT } : {}) },
    "host",
  );
  store.actions.start({ taskId: id, kind: "app", title: "unconfirmed send", at: AT });
  store.setState(pendingTextKey(id), "unresolved");
  if (closed) store.queueInterrupted([id]);
  store.claimPiTransfer(id);
  store.setState(transferKey(id), {
    ...store.getState<PiTransfer>(transferKey(id)),
    host: 1234567,
    group: 1234568,
  });
  let alive = true;
  const probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if ((pid !== 1234567 && pid !== -1234568) || signal !== 0) throw Error("unexpected probe");
    if (pid === -1234568 && alive) return true;
    throw Object.assign(Error("fixture"), { code: "ESRCH" });
  });
  onTestFinished(() => probe.mockRestore());
  return {
    store,
    id,
    clock: new FakeClock(),
    exit: () => {
      alive = false;
    },
  };
}

it.skipIf(process.platform === "win32").each([true, false])(
  "rescans a delayed Pi exit once, preserving pending text and owner questions (closed %s)",
  async (closed) => {
    const { store, id, clock, exit } = orphanFixture(closed);
    const first = herdOn(store, { clock });
    const second = herdOn(store, { clock });
    await first.herd.start();
    await second.herd.start();
    await clock.advance(30000);
    expect(store.actions.forTask(id)[0]?.state).toBe("started");
    expect(store.auditRows("pi.transfer.recovered")).toHaveLength(0);
    expect(first.channel.ofKind("ask")).toHaveLength(0);
    expect(texts(first.channel)).toEqual([]);
    exit();
    await clock.advance(10000);
    expect(store.getState(transferKey(id))).toBeUndefined();
    expect(store.getState(releaseKey(id))).toEqual(expect.any(String));
    expect(store.getState(pendingTextKey(id))).toBe("unresolved");
    expect(store.task(id)?.endedAt).toBeDefined();
    expect(store.getSession(id)?.state).toBe("ended");
    expect(store.actions.forTask(id)[0]?.state).toBe("unsure");
    expect(first.herd.tasks().map((t) => t.id)).toContain(id);
    expect(first.herd.openTasks()).toEqual([]);
    await clock.advance(30000);
    expect(store.auditRows("pi.transfer.recovered")).toHaveLength(1);
    expect(first.channel.ofKind("ask")).toHaveLength(0);
    expect(
      [...texts(first.channel), ...texts(second.channel)].filter((t) =>
        t.includes("Fix the build"),
      ),
    ).toHaveLength(1);
    expect(store.getState(INTERRUPTED_STATE)).toEqual([]);
  },
);

it.skipIf(process.platform === "win32")(
  "retries a busy recovery and a rolled back notice without restarting Pi",
  async () => {
    const { store, id, clock, exit } = orphanFixture();
    const { herd, channel } = herdOn(store, { clock });
    await herd.start();
    exit();
    vi.spyOn(store.actions, "unsureStarted").mockImplementationOnce(() => {
      throw Error("busy");
    });
    await clock.advance(10000);
    expect(store.getState(transferKey(id))).toBeDefined();
    vi.spyOn(store, "addOutbox").mockImplementationOnce(() => {
      throw Error("busy");
    });
    await clock.advance(10000);
    expect(store.getState(INTERRUPTED_STATE)).toEqual([id]);
    expect(store.actions.untold(id, "owner")).toHaveLength(1);
    expect(texts(channel)).toHaveLength(0);
    await clock.advance(20000);
    expect(texts(channel)).toHaveLength(1);
    expect(texts(channel)[0]).toContain("unconfirmed send");
    expect(store.auditRows("pi.transfer.recovered")).toHaveLength(1);
    expect(store.auditRows("task.ended")).toHaveLength(1);
  },
);

it.skipIf(process.platform === "win32")(
  "stopped hosts and one-off runners never rescan",
  async () => {
    const { store, id, clock, exit } = orphanFixture();
    const { herd } = herdOn(store, { clock });
    await herd.start();
    const cli = herdOn(store, { clock, closeStaleTasks: false });
    await cli.herd.start();
    await herd.stop();
    exit();
    await clock.advance(60000);
    expect(store.getState(transferKey(id))).toBeDefined();
    expect(store.task(id)?.endedAt).toBeUndefined();
  },
);

it.skipIf(process.platform === "win32").each(["board", "release"])(
  "withholds the recovery notice across a failed %s write",
  async (failure) => {
    const { store, id, clock, exit } = orphanFixture();
    const { herd, channel } = herdOn(store, { clock });
    await herd.start();
    exit();
    if (failure === "board")
      vi.spyOn(store, "saveTask").mockImplementationOnce(() => {
        throw Error("board busy");
      });
    else {
      const remove = store.deleteState.bind(store);
      let calls = 0;
      vi.spyOn(store, "deleteState").mockImplementation((key) => {
        if (key === transferKey(id) && ++calls === 2) throw Error("release busy");
        remove(key);
      });
    }
    await clock.advance(10000);
    expect(texts(channel)).toHaveLength(0);
    expect(store.getState(INTERRUPTED_STATE)).toEqual([id]);
    await clock.advance(30000);
    expect(store.getState(transferKey(id))).toBeUndefined();
    expect(store.task(id)?.endedAt).toBeDefined();
    expect(texts(channel)).toHaveLength(1);
    expect(store.auditRows("task.ended")).toHaveLength(1);
    expect(store.getState(pendingTextKey(id))).toBe("unresolved");
  },
);

it.skipIf(process.platform === "win32").each(["untold", "told"] as const)(
  "keeps the late notice queued when action evidence fails at %s",
  async (step) => {
    const { store, id, clock, exit } = orphanFixture();
    const { herd, channel } = herdOn(store, { clock });
    await herd.start();
    exit();
    vi.spyOn(store.actions, step).mockImplementationOnce(() => {
      throw Error("action evidence unavailable");
    });
    await clock.advance(10000);
    expect(texts(channel)).toEqual([]);
    expect(store.getState(INTERRUPTED_STATE)).toEqual([id]);
    expect(store.actions.untold(id, "owner")).toHaveLength(1);
    await clock.advance(20000);
    expect(texts(channel)).toHaveLength(1);
    expect(texts(channel)[0]).toContain("unconfirmed send");
    expect(store.getState(INTERRUPTED_STATE)).toEqual([]);
    expect(store.getState(pendingTextKey(id))).toBe("unresolved");
    expect(herd.openTasks()).toEqual([]);
  },
);
