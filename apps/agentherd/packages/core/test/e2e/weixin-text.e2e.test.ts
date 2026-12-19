// Real ACP connection and Pi bridge, offline fake Pi with the real extension gate.
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import { expect, it, onTestFinished, vi } from "vitest";
import { Herd } from "../../src/herd.ts";
import { UnknownTokenError } from "../../src/mcp-gateway.ts";
import { type PiTransfer, transferKey } from "../../src/pi-transfer.ts";
import { Store } from "../../src/store.ts";
import { pendingTextKey, releaseKey } from "../../src/weixin-text-state.ts";

const snapshot = (cwd: string, stamp: string) => ({
  cwd,
  model: "test/model",
  updatedAt: stamp,
  endedAt: stamp,
});

function saveFixture(
  store: Store,
  home: string,
  id: string,
  sid: string,
  stamp: string,
  crashed = false,
) {
  const task = {
    id,
    startedAt: stamp,
    updatedAt: stamp,
    agent: "Pi",
    model: "test/model",
    title: "fixture",
    project: "x",
    stage: "done" as const,
    lastReport: "prior",
    automaticDecisions: [],
  };
  store.saveTask({
    task,
    agentSessionId: sid,
    profileId: "pi",
    cwd: home,
    ...(crashed ? {} : { endedAt: stamp }),
    failed: false,
  });
}

async function setup(plan: Record<string, unknown> = {}, missing = false) {
  const home = mkdtempSync(join(tmpdir(), "wx-text-"));
  const id = randomUUID(),
    sid = "pi-" + randomUUID(),
    stamp = new Date().toISOString(),
    log = join(home, "events");
  const store = Store.open(":memory:");
  const marker = join(home, sid + ".json");
  if (!missing) writeFileSync(marker, JSON.stringify({ turn: 0 }));
  saveFixture(store, home, id, sid, stamp, !!plan.crashed);
  if (plan.crashedWorking) {
    const row = store.task(id);
    if (!row) throw Error("missing test task");
    row.task.stage = "working";
    store.saveTask(row);
  }
  if (plan.priorShutdown) store.setState(releaseKey(id), plan.priorShutdown);
  const pi = (name: string) => fileURLToPath(new URL("../../../pi-acp/" + name, import.meta.url));
  const mcpServer = vi.fn((token: string) => {
    if (!plan.testMcp) throw Error("MCP must not be requested");
    // Register a real per-task token with an inert local discovery process.
    return {
      name: "fixture",
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      env: [{ name: "FIXTURE", value: token }],
    };
  });
  const herd = new Herd({
    home,
    userHome: home,
    store,
    channel: new FakeChannel("owner"),
    mode: "assist",
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mcpServer,
    taskCopies: false,
    agentModels: {
      list: () => [{ ref: "test/model", agents: ["pi"] }],
      launchFor: () => ({ env: {} }),
      ...(plan.fallback
        ? {
            list: () => ["test/model", "test/backup"].map((ref) => ({ ref, agents: ["pi"] })),
            launchFor: (_profile: string, ref: string) => ({
              env:
                ref === "test/backup"
                  ? {
                      FAKE_PI: JSON.stringify({
                        log,
                        reply: "backup",
                        calls: [],
                        startFail: plan.backupFails,
                      }),
                    }
                  : {},
            }),
            next: async () => ({ profileId: "pi", model: "test/backup" }),
          }
        : {}),
    },
    profiles: [
      {
        id: "pi",
        name: "Pi",
        ...(plan.wait && !plan.testMcp ? { mcp: false } : {}),
        command: plan.pauseInit
          ? [
              process.execPath,
              "-e",
              `require("node:fs").writeFileSync(${JSON.stringify(log)}, "starting");setTimeout(()=>process.exit(7),5000);`,
            ]
          : plan.noBridge
            ? [join(home, "missing-bridge")]
            : plan.initFails
              ? [process.execPath, "-e", "process.exit(7)"]
              : [process.execPath, pi("bin/pi-acp.ts"), "--pi", pi("test/fake-pi.ts")],
        env: {
          AGENTHERD_PI_SESSION_DIR: home,
          FAKE_PI: JSON.stringify({
            log,
            reply: "remote",
            calls: [],
            ...plan,
            ...(plan.wait ? { waitForFile: join(home, "finish") } : {}),
          }),
        },
        exporter: null,
      },
    ],
  });
  onTestFinished(async () => {
    await herd.stop();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  await herd.start();
  return {
    herd,
    store,
    id,
    sid,
    stamp,
    marker,
    home,
    mcpServer,
    events: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
  };
}

it("resumes only the closed original session and commits the exact turn without MCP, tools, or normal followups", async () => {
  const { herd, store, id, sid, stamp, mcpServer, events } = await setup();
  expect(herd.canRelayText(id)).toBe(true);
  const text = "  原话\n第二行";
  const first = herd.relayText(id, text, () => true);
  expect(herd.canRelayText(id)).toBe(false);
  expect(await herd.relayText(id, "second", () => true)).toBe("denied");
  expect(await first).toBe("done");
  expect(events().match(/^prompt$/gm)).toHaveLength(1);
  expect(store.transcript(id).map((x) => [x.role, x.text])).toEqual([
    ["prompt", text],
    ["agent", "remote"],
  ]);
  expect(store.task(id)?.task.updatedAt).not.toBe(stamp);
  expect(store.task(id)?.agentSessionId).toBe(sid);
  expect(herd.openTasks()).toHaveLength(0);
  expect(mcpServer).not.toHaveBeenCalled();
  await expect(herd.promptTask(id, "extra", [], "herder")).rejects.toThrow("desktop owner");
  await expect(herd.promptTask(id, "extra", [], "pull-request")).rejects.toThrow("desktop owner");
});

it("rejects a damaged isolated load before submitting phone text", async () => {
  const { herd, id, events } = await setup({ corruptLoad: true });
  expect(await herd.relayText(id, "never sent", () => true)).toBe("denied");
  expect(events()).not.toContain("prompt");
});

it.each([
  { exitOnRelease: 7 },
  { lateToolOnExit: true },
  { exitOutput: '{"type":"tool_execution_start"' },
  { exitOutput: "invalid\n" },
  { exitOutput: "{}\n" },
])("keeps the reservation when isolated Pi replies but fails retirement %o", async (plan) => {
  const { herd, id, store, events } = await setup(plan);
  expect(await herd.relayText(id, "first", () => true)).toBe("unknown");
  expect(store.task(id)?.task.lastReport).toBe("prior");
  expect(store.transcript(id)).toHaveLength(0);
  expect(herd.canRelayText(id)).toBe(false);
  expect(await herd.relayText(id, "retry", () => true)).toBe("denied");
  expect(events().match(/^prompt$/gm)).toHaveLength(1);
});

it("rejects a persistent session alias outside the restored task list before starting Pi", async () => {
  const { herd, store, home, id, sid, events, stamp } = await setup();
  saveFixture(store, home, randomUUID(), sid.toUpperCase(), "old");
  expect(herd.canRelayText(id)).toBe(false);
  expect(await herd.relayText(id, "wrong task", () => true)).toBe("denied");
  await expect(herd.promptTask(id, "resume")).rejects.toThrow("ownership is ambiguous");
  await expect(herd.promptTask(id, "auto", [], "herder")).rejects.toThrow("ownership is ambiguous");
  expect(events()).toBe("");
  expect(() => store.reserveTextTurn(id, sid, snapshot(home, stamp))).toThrow("not settled");
});

it("retains the reservation if another task claims the same session before commit", async () => {
  const { store, home, id, sid, stamp } = await setup();
  const key = store.reserveTextTurn(id, sid, snapshot(home, stamp));
  const other = randomUUID();
  saveFixture(store, home, other, sid, "old");
  expect(() =>
    store.saveTextReply(id, sid, snapshot(home, stamp), "prompt", "reply", "later", key),
  ).toThrow("task changed");
  expect(store.transcript(id)).toEqual([]);
  expect(store.transcript(other)).toEqual([]);
  expect(store.task(id)?.task.lastReport).toBe("prior");
  saveFixture(store, home, other, "pi-" + randomUUID(), "old");
  expect(() => store.reserveTextTurn(id, sid, snapshot(home, stamp))).toThrow("not settled");
});

it.each(["reopen", "version", "directory", "model", "failed", "reserved", "approval", "retired"])(
  "rechecks the persisted task inside the reservation transaction after a concurrent %s change",
  async (change) => {
    const { herd, id, store, events } = await setup();
    let changed = false;
    const valid = () => {
      if (!changed && events().includes("get_state")) {
        changed = true;
        const row = store.task(id);
        if (!row) throw Error("missing task");
        if (change === "approval")
          store.insertItem({
            id: randomUUID(),
            sessionId: id,
            profileId: "pi",
            cwd: row.cwd,
            kind: "permission",
            state: "open",
            createdAt: row.task.updatedAt,
            title: "local",
            body: "test",
            risk: "low",
          });
        if (change === "retired") row.endedAt = "another close";
        if (change === "reopen") delete row.endedAt;
        if (change === "version") row.task.updatedAt = "later";
        if (change === "directory") row.cwd += "/other";
        if (change === "model") row.task.model = "other";
        if (change === "failed") row.failed = true;
        if (change === "reserved") store.setState("one-off:" + id, "another-runner");
        else store.saveTask(row);
      }
      return true;
    };
    expect(await herd.relayText(id, "test", valid)).toBe("denied");
    expect(changed).toBe(true);
    expect(events()).not.toContain("prompt");
    expect(store.auditRows("weixin.text.attempt")).toHaveLength(0);
  },
);

it("keeps the reservation when retirement starts during reply commit", async () => {
  const { store, home, id, sid, stamp } = await setup();
  const expected = snapshot(home, stamp);
  const key = store.reserveTextTurn(id, sid, expected);
  const release = store.beginPiShutdown(id);
  expect(() => store.saveTextReply(id, sid, expected, "input", "reply", "later", key)).toThrow(
    "task changed",
  );
  expect(store.transcript(id)).toEqual([]);
  expect(() => store.reserveTextTurn(id, sid, expected, release)).toThrow("not settled");
});

it.each([0, 7])(
  "fences a closed session during isolated load until exit is verified (exit %i)",
  async (code) => {
    const { herd, store, id, sid, home, stamp, events } = await setup({ exitOnRelease: code });
    let during: unknown;
    const valid = () => {
      if (!events().includes("get_state")) return true;
      during = store.getState(releaseKey(id));
      return false;
    };
    expect(await herd.relayText(id, "withdrawn", valid)).toBe("denied");
    expect(during).toEqual(expect.any(String));
    expect(store.auditRows("weixin.text.attempt")).toEqual([]);
    expect(events()).not.toContain("prompt");
    expect(store.getState(releaseKey(id))).toBe(code === 0 ? undefined : during);
    expect(herd.canRelayText(id)).toBe(code === 0);
    if (code) {
      expect(() => store.reserveTextTurn(id, sid, snapshot(home, stamp))).toThrow("not settled");
      await expect(herd.promptTask(id, "automatic", [], "herder")).rejects.toThrow("desktop owner");
    }
  },
);

it("a verified isolated close cannot clear a replacement shutdown ticket", async () => {
  const { herd, id, store, events } = await setup();
  const replacement = randomUUID();
  const valid = () => {
    if (!events().includes("get_state")) return true;
    store.setState(releaseKey(id), replacement);
    return false;
  };
  expect(await herd.relayText(id, "withdrawn", valid)).toBe("denied");
  expect(store.getState(releaseKey(id))).toBe(replacement);
  expect(herd.canRelayText(id)).toBe(false);
  expect(events()).not.toContain("prompt");
});

it("a second database connection cannot load or reserve a session left mid-load", () => {
  const home = mkdtempSync(join(tmpdir(), "wx-load-"));
  const path = join(home, "test.db");
  const first = Store.open(path);
  const second = Store.open(path);
  try {
    const sid = "pi-" + randomUUID();
    saveFixture(first, home, "a", sid, "initial");
    const expected = snapshot(home, "initial");
    expect(first.beginTextLoad("a", sid, snapshot(home, "wrong"))).toBeUndefined();
    const ticket = first.beginTextLoad("a", sid, expected);
    expect(ticket).toEqual(expect.any(String));
    first.close();
    expect(second.beginTextLoad("a", sid, expected)).toBeUndefined();
    expect(() => second.reserveTextTurn("a", sid, expected)).toThrow("not settled");
    expect(second.getState(releaseKey("a"))).toBe(ticket);
    expect(second.transcript("a")).toEqual([]);
  } finally {
    first.close();
    second.close();
    rmSync(home, { recursive: true, force: true });
  }
});

it("rejects a changed grant after load, before submission", async () => {
  const { herd, id, store, events } = await setup();
  for (const text of [" /command", "！command", "x".repeat(801), "\u0000"])
    expect(await herd.relayText(id, text, () => true)).toBe("denied");
  expect(events()).toBe("");
  expect(await herd.relayText(id, "test", () => !events().includes("get_state"))).toBe("denied");
  expect(events()).toContain("get_state");
  expect(events()).not.toContain("prompt");
  expect(store.transcript(id)).toHaveLength(0);
});

it("never creates a replacement session when the original is absent", async () => {
  const { herd, id, store, marker, events, sid } = await setup({}, true);
  expect(await herd.relayText(id, "test", () => true)).toBe("denied");
  expect(events()).not.toContain("prompt");
  expect(existsSync(marker)).toBe(false);
  expect(store.task(id)?.agentSessionId).toBe(sid);
});

it("a denied tool attempt in assist never enters the approval pipeline or produces a success report", async () => {
  const { herd, id, store, events } = await setup({
    calls: [{ toolName: "read", input: { path: "sample" } }],
  });
  expect(await herd.relayText(id, "test", () => true)).toBe("unknown");
  expect(store.openItems()).toHaveLength(0);
  expect(store.task(id)?.task.lastReport).toBe("prior");
  expect(events().match(/^prompt$/gm)).toHaveLength(1);
});

it("desktop takeover aborts a pending text turn without overlapping the original session", async () => {
  const { herd, id, store, events } = await setup({ steer: "hold" });
  const active = herd.relayText(id, "message", () => true);
  await vi.waitFor(() => expect(events()).toContain("prompt"), { timeout: 4000 });
  await expect(herd.promptTask(id, "take back")).rejects.toThrow("still settling");
  expect(await active).toBe("unknown");
  expect(events().match(/^prompt$/gm)).toHaveLength(1);
  expect(store.transcript(id)).toHaveLength(0);
});

it("withdrawal after submission discards the late reply without changing the task", async () => {
  const { herd, id, store, events, stamp } = await setup();
  expect(await herd.relayText(id, "message", () => !events().includes("prompt"))).toBe("unknown");
  expect(events().match(/^prompt$/gm)).toHaveLength(1);
  expect(store.task(id)?.task.updatedAt).toBe(stamp);
  expect(herd.canRelayText(id)).toBe(false);
  expect(await herd.relayText(id, "retry", () => true)).toBe("denied");
  expect(store.transcript(id)).toHaveLength(0);
  await expect(herd.promptTask(id, "extra", [], "herder")).rejects.toThrow("desktop owner");
});

it("a later desktop resume cannot silently copy a phone exchange to a replacement session", async () => {
  const { herd, id, store, events, marker, sid } = await setup();
  expect(await herd.relayText(id, "message", () => true)).toBe("done");
  rmSync(marker);
  await expect(herd.promptTask(id, "resume")).rejects.toThrow();
  expect(store.task(id)?.agentSessionId).toBe(sid);
  expect(events().match(/^prompt$/gm)).toHaveLength(1);
  expect(existsSync(marker)).toBe(false);
});

async function liveTask(plan: Record<string, unknown> = {}) {
  const fixture = await setup({ wait: true, ...plan });
  const { herd, home, events, store } = fixture;
  const { taskId, turn } = await herd.startTask("pi", home, "desktop", "desktop", "test/model");
  await vi.waitFor(() => expect(events()).toContain("prompt"), { timeout: 4000 });
  const sid = store.task(taskId)?.agentSessionId;
  const finish = async () => {
    writeFileSync(join(home, "finish"), "ready");
    await turn;
  };
  return { ...fixture, id: taskId, sid, finish };
}

it("keeps the original session fenced if the backup Pi dies during preparation", async () => {
  const { herd, store, home, events, mcpServer } = await setup({
    fallback: true,
    testMcp: true,
    error: "first model failed",
    backupFails: true,
  });
  const { taskId, turn } = await herd.startTask("pi", home, "desktop", "desktop", "test/model");
  await expect(turn).rejects.toThrow();
  expect(store.getState(releaseKey(taskId))).toEqual(expect.any(String));
  expect(herd.openTasks()).toEqual([]);
  expect(events().match(/^prompt$/gm)).toHaveLength(1);
  expect(mcpServer).toHaveBeenCalledTimes(2);
  for (const [token] of mcpServer.mock.calls)
    expect(() => herd.mcp(token, { jsonrpc: "2.0", id: 1, method: "ping" })).toThrow(
      UnknownTokenError,
    );
  expect(store.auditRows("task.model-switch-failed")).toHaveLength(1);
  await expect(herd.promptTask(taskId, "auto", [], "herder")).rejects.toThrow("desktop owner");
});

it("only clears a pre-session ticket while the same task still has no session", async () => {
  const { store, id } = await setup();
  const row = store.task(id);
  if (!row) throw Error("missing task");
  const ticket = store.beginPiShutdown(id);
  if (!ticket) throw Error("missing shutdown ticket");
  expect(store.confirmPiShutdown(id, undefined, ticket)).toBe(false);
  delete row.agentSessionId;
  store.saveTask(row);
  expect(store.confirmPiShutdown(id, undefined, ticket)).toBe(false);
  delete row.endedAt;
  store.saveTask(row);
  expect(store.confirmPiShutdown(id, undefined, randomUUID())).toBe(false);
  expect(store.confirmPiShutdown(id, undefined, ticket)).toBe(true);
});

it("blocks a phone load while desktop Pi is still initializing", async () => {
  const { herd, store, id, sid, home, stamp, events } = await setup({ pauseInit: true });
  const pending = herd.promptTask(id, "desktop").catch(() => undefined);
  try {
    await vi.waitFor(() => expect(events()).toContain("starting"), { timeout: 3000 });
    expect(store.getState(releaseKey(id))).toEqual(expect.any(String));
    expect(store.beginTextLoad(id, sid, snapshot(home, stamp))).toBeUndefined();
  } finally {
    await herd.stop();
    await pending;
  }
  expect(store.getState(releaseKey(id))).toEqual(expect.any(String));
  expect(store.auditRows("weixin.text.attempt")).toEqual([]);
});

it("cannot commit a late phone reply over a replacement transfer", async () => {
  const { herd, store, id, events } = await setup();
  const save = store.saveTextReply.bind(store);
  const other = randomUUID();
  vi.spyOn(store, "saveTextReply").mockImplementationOnce((...args) => {
    const record = store.getState<PiTransfer>(transferKey(id));
    store.setState(transferKey(id), { ...record, token: other });
    return save(...args);
  });
  expect(await herd.relayText(id, "uncertain", () => true)).toBe("unknown");
  expect(store.getState<PiTransfer>(transferKey(id))?.token).toBe(other);
  expect(store.getState(pendingTextKey(id))).toEqual(expect.any(String));
  expect(store.task(id)?.task.lastReport).toBe("prior");
  expect(await herd.relayText(id, "retry", () => true)).toBe("denied");
  expect(events().match(/^prompt$/gm)).toHaveLength(1);
});

it.skipIf(process.platform === "win32")(
  "requires the desktop owner to resolve an orphaned submit without replay",
  async () => {
    const { herd, store, id, events } = await setup({ testMcp: true });
    const token = store.claimPiTransfer(id);
    if (!token) throw Error("missing claim");
    store.setState(pendingTextKey(id), "unconfirmed");
    store.setState(transferKey(id), {
      ...store.getState<PiTransfer>(transferKey(id)),
      host: 1234567,
      group: 1234568,
    });
    const probe = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(Error("fixture"), { code: "ESRCH" });
    });
    try {
      store.recoverPiTransfers();
    } finally {
      probe.mockRestore();
    }
    expect(store.getState(transferKey(id))).toBeUndefined();
    expect(store.getState(pendingTextKey(id))).toBe("unconfirmed");
    expect(await herd.relayText(id, "retry", () => true)).toBe("denied");
    await expect(herd.promptTask(id, "auto", [], "herder")).rejects.toThrow("desktop owner");
    expect(events()).toBe("");
    await herd.promptTask(id, "verify on desktop");
    expect(events().match(/^prompt$/gm)).toHaveLength(1);
    expect(store.getState(pendingTextKey(id))).toBeUndefined();
    expect(store.getState(releaseKey(id))).toBeUndefined();
  },
);

it("never writes an old board over a different host's active task or committed reply", async () => {
  const { herd, store, id } = await setup();
  const row = store.task(id);
  if (!row) throw Error("missing fixture");
  const token = store.claimPiTransfer(id);
  if (!token) throw Error("missing claim");
  delete row.endedAt;
  store.saveTask(row, "host", token);
  await herd.board.flush();
  expect(store.task(id)?.endedAt).toBeUndefined();
  row.task.updatedAt = "later";
  row.task.lastReport = "confirmed";
  row.endedAt = "later";
  store.saveTask(row, "host", token);
  store.releasePiTransfer(id, token);
  await herd.board.flush();
  expect(store.task(id)).toEqual(row);
});

it.skipIf(process.platform === "win32")(
  "holds the private Pi group through a desktop turn and retirement",
  async () => {
    const { store, herd, id, sid, finish } = await liveTask();
    const record = store.getState<PiTransfer>(transferKey(id));
    expect(record?.session).toBe(sid);
    expect(record?.host).toBe(process.pid);
    expect(record?.group).toEqual(expect.any(Number));
    expect(store.hostTasks(1, id)).toEqual([]);
    await finish();
    expect(store.getState(transferKey(id))).toEqual(record);
    await herd.endTask(id, "fixture");
    expect(store.getState(transferKey(id))).toBeUndefined();
  },
);

it("checks the desktop snapshot even when recovering a prior shutdown", async () => {
  const { herd, store, id, events } = await setup({ testMcp: true });
  const row = store.task(id);
  if (!row) throw Error("missing fixture");
  const prior = store.beginPiShutdown(id);
  row.task.updatedAt = "newer";
  row.task.lastReport = "new owner report";
  store.saveTask(row);
  await expect(herd.promptTask(id, "resume")).rejects.toThrow("changed before reopen");
  expect(store.task(id)).toEqual(row);
  expect(store.getState(releaseKey(id))).toBe(prior);
  expect(events()).toBe("");
});

it.each(["replace", "remove"])(
  "rejects a recovery ticket change before desktop registration (%s)",
  async (change) => {
    const { herd, store, id, events, mcpServer } = await setup({ testMcp: true });
    store.beginPiShutdown(id);
    const other = randomUUID();
    const original = mcpServer.getMockImplementation();
    if (!original) throw Error("missing fixture");
    mcpServer.mockImplementationOnce((...args) => {
      if (change === "replace") store.setState(releaseKey(id), other);
      else store.deleteState(releaseKey(id));
      return original(...args);
    });
    await expect(herd.promptTask(id, "resume")).rejects.toThrow("changed before registration");
    expect(store.getState(releaseKey(id))).toBe(change === "replace" ? other : undefined);
    expect(mcpServer).toHaveBeenCalledOnce();
    const token = mcpServer.mock.calls[0]?.[0];
    if (!token) throw Error("missing test token");
    expect(() => herd.mcp(token, { jsonrpc: "2.0", id: 1, method: "ping" })).toThrow(
      UnknownTokenError,
    );
    expect(events()).not.toContain("prompt");
    expect(store.auditRows("task.reopened")).toEqual([]);
  },
);

it("rejects a stale desktop snapshot without launching Pi or overwriting a newer task", async () => {
  const { herd, store, id, events } = await setup({ pauseInit: true });
  const row = store.task(id);
  if (!row) throw Error("missing fixture");
  row.task.updatedAt = "newer";
  row.task.lastReport = "new owner report";
  store.saveTask(row);
  await expect(herd.promptTask(id, "resume")).rejects.toThrow("changed before reopen");
  expect(store.task(id)).toEqual(row);
  expect(store.getState(releaseKey(id))).toBeUndefined();
  expect(events()).toBe("");
});

it("stops before desktop dispatch if the startup ticket was replaced", async () => {
  const { herd, store, id, events } = await setup({ testMcp: true });
  const original = store.finishDesktopReopen.bind(store);
  const other = randomUUID();
  const spy = vi
    .spyOn(store, "finishDesktopReopen")
    .mockImplementationOnce((taskId, session, ticket) => {
      store.setState(releaseKey(taskId), other);
      original(taskId, session, ticket);
    });
  try {
    await expect(herd.promptTask(id, "desktop")).rejects.toThrow("registration not confirmed");
    expect(store.getState(releaseKey(id))).toBe(other);
    expect(events()).not.toContain("prompt");
    expect(herd.openTasks()).toEqual([]);
    expect(herd.canRelayText(id)).toBe(false);
  } finally {
    spy.mockRestore();
  }
});

it.each(["phone", "desktop"])(
  "a second desktop cannot consume an in-flight %s load ticket",
  async (path) => {
    const { herd, store, home, id, events } = await setup({ pauseInit: true });
    const other = new Herd({
      home,
      userHome: home,
      store,
      channel: new FakeChannel("owner"),
      mode: "assist",
      binding: { channelId: "fake", ownerId: "owner", data: {} },
      agentModels: {
        list: () => [{ ref: "test/model", agents: ["pi"] }],
        launchFor: () => ({ env: {} }),
      },
      profiles: [
        {
          id: "pi",
          name: "Pi",
          command: [process.execPath, "-e", "process.exit(7)"],
          env: {},
          exporter: null,
        },
      ],
    });
    await other.start();
    const controller = new AbortController();
    const pending =
      path === "phone"
        ? herd.relayText(id, "phone", () => true, controller.signal)
        : herd.promptTask(id, "desktop").catch(() => undefined);
    try {
      await vi.waitFor(() => expect(events()).toContain("starting"), { timeout: 3000 });
      if (process.platform !== "win32")
        expect(store.getState<PiTransfer>(transferKey(id))?.group).toEqual(expect.any(Number));
      const ticket = store.getState(releaseKey(id));
      expect(ticket).toEqual(expect.any(String));
      await expect(other.promptTask(id, "competing desktop")).rejects.toThrow(
        "Pi session transfer in progress",
      );
      expect(store.getState(releaseKey(id))).toBe(ticket);
      expect(store.auditRows("task.reopen-failed")).toEqual([]);
    } finally {
      controller.abort();
      await herd.stop();
      await pending;
      await other.stop();
    }
  },
);

it("holds the closed task before the isolated bridge answers initialize", async () => {
  const { herd, store, id, sid, home, stamp, events } = await setup({ pauseInit: true });
  const controller = new AbortController();
  const pending = herd.relayText(id, "never submit", () => true, controller.signal);
  try {
    await vi.waitFor(() => expect(events()).toContain("starting"), { timeout: 3000 });
    expect(store.getState(releaseKey(id))).toEqual(expect.any(String));
    expect(store.beginTextLoad(id, sid, snapshot(home, stamp))).toBeUndefined();
  } finally {
    controller.abort();
    await pending;
  }
  expect(store.getState(releaseKey(id))).toEqual(expect.any(String));
  expect(store.auditRows("weixin.text.attempt")).toEqual([]);
});

it("never launches the bridge when the pre-launch ticket cannot be persisted", async () => {
  const { herd, store, id, events } = await setup({ pauseInit: true });
  const fail = vi.spyOn(store, "beginTextLoad").mockImplementationOnce(() => {
    throw Error("disk busy");
  });
  try {
    expect(await herd.relayText(id, "test", () => true)).toBe("denied");
    expect(fail).toHaveBeenCalledOnce();
    expect(store.getState(releaseKey(id))).toBeUndefined();
    expect(events()).toBe("");
    expect(herd.canRelayText(id)).toBe(true);
  } finally {
    fail.mockRestore();
  }
});

it("clears only its own ticket if access is withdrawn before spawn", async () => {
  const { herd, store, id, events } = await setup({ pauseInit: true });
  const valid = () => store.getState(releaseKey(id)) === undefined;
  expect(await herd.relayText(id, "never submit", valid)).toBe("denied");
  expect(events()).toBe("");
  expect(store.getState(releaseKey(id))).toBeUndefined();
  expect(herd.canRelayText(id)).toBe(true);
});

it("releases its own load ticket if the bridge could not spawn", async () => {
  const { herd, store, id } = await setup({ noBridge: true });
  expect(await herd.relayText(id, "test", () => true)).toBe("denied");
  expect(store.getState(releaseKey(id))).toBeUndefined();
  expect(herd.canRelayText(id)).toBe(true);
});

it.each(["isolated", "desktop"])(
  "preserves the original task after %s initialization loses Pi",
  async (path) => {
    const { herd, store, id, sid, mcpServer } = await setup({ initFails: true });
    if (path === "isolated") expect(await herd.relayText(id, "test", () => true)).toBe("denied");
    else await expect(herd.promptTask(id, "test")).rejects.toThrow();
    expect(store.getState(releaseKey(id))).toEqual(expect.any(String));
    expect(store.task(id)?.agentSessionId).toBe(sid);
    expect(herd.canRelayText(id)).toBe(false);
    expect(mcpServer).not.toHaveBeenCalled();
    expect(store.auditRows("weixin.text.attempt")).toEqual([]);
    await expect(herd.promptTask(id, "auto", [], "herder")).rejects.toThrow("desktop owner");
  },
);

it("blocks another launch when the Pi bridge exits before ACP initialization", async () => {
  const { herd, store, home, mcpServer } = await setup({ fallback: true, initFails: true });
  await expect(herd.startTask("pi", home, "desktop", "desktop", "test/model")).rejects.toThrow();
  const taskId = herd.tasks().find((t) => t.title === "desktop")?.id;
  if (!taskId) throw Error("missing task");
  expect(store.getState(releaseKey(taskId))).toEqual(expect.any(String));
  expect(store.auditRows("task.model-switch-failed")).toEqual([]);
  expect(mcpServer).not.toHaveBeenCalled();
  await expect(herd.promptTask(taskId, "auto", [], "herder")).rejects.toThrow("desktop owner");
});

it("does not dispatch to a backup when the first Pi dies during startup", async () => {
  const { herd, store, home, events, mcpServer } = await setup({
    fallback: true,
    testMcp: true,
    startFail: true,
  });
  const start = herd.startTask("pi", home, "desktop", "desktop", "test/model");
  await expect(start.then(({ turn }) => turn)).rejects.toThrow();
  const taskId = herd.tasks().find((t) => t.title === "desktop")?.id;
  if (!taskId) throw Error("missing startup task");
  expect(store.getState(releaseKey(taskId))).toEqual(expect.any(String));
  expect(herd.openTasks()).toEqual([]);
  expect(events()).not.toContain("prompt");
  expect(mcpServer).toHaveBeenCalledTimes(1);
  expect(store.auditRows("task.model-switched")).toEqual([]);
  await expect(herd.promptTask(taskId, "auto", [], "herder")).rejects.toThrow("desktop owner");
});

it.each([0, 7])(
  "requires verified Pi retirement before switching models (exit %i)",
  async (code) => {
    const { herd, store, home, events } = await setup({
      fallback: true,
      testMcp: true,
      error: "first model unavailable",
      exitOnRelease: code,
    });
    const { taskId, turn } = await herd.startTask("pi", home, "desktop", "desktop", "test/model");
    if (code) {
      await expect(turn).rejects.toThrow();
      expect(store.getState(releaseKey(taskId))).toEqual(expect.any(String));
      expect(store.auditRows("task.model-switched")).toEqual([]);
      expect(events().match(/^prompt$/gm)).toHaveLength(1);
      await expect(herd.promptTask(taskId, "auto", [], "herder")).rejects.toThrow("desktop owner");
    } else {
      expect((await turn).stopReason).toBe("end_turn");
      expect(store.getState(releaseKey(taskId))).toBeUndefined();
      expect(store.auditRows("task.model-switched")).toHaveLength(1);
      expect(events().match(/^prompt$/gm)).toHaveLength(2);
    }
  },
);

it("does not switch after a verified exit if another shutdown ticket took ownership", async () => {
  const { herd, store, home, events } = await setup({
    fallback: true,
    wait: true,
    error: "model failed",
  });
  writeFileSync(join(home, "finish"), "ready");
  const confirm = store.confirmPiShutdown.bind(store);
  const replacement = randomUUID();
  const spy = vi.spyOn(store, "confirmPiShutdown").mockImplementationOnce((id, session, ticket) => {
    store.setState(releaseKey(id), replacement);
    return confirm(id, session, ticket);
  });
  try {
    const { taskId, turn } = await herd.startTask("pi", home, "desktop", "desktop", "test/model");
    await expect(turn).rejects.toThrow();
    expect(store.getState(releaseKey(taskId))).toBe(replacement);
    expect(events()).toContain("desktop-exit");
    expect(events().match(/^prompt$/gm)).toHaveLength(1);
    expect(store.auditRows("task.model-switched")).toEqual([]);
  } finally {
    spy.mockRestore();
  }
});

it("waits for a running desktop turn, retires its Pi and then restores that exact session in isolation", async () => {
  const { herd, store, id, sid, finish, events } = await liveTask();
  const waiting = herd.textHandoff(id);
  expect(waiting?.waiting).toBe(true);
  expect(await herd.relayText(id, "early", () => true)).toBe("denied");
  await finish();
  expect(herd.textHandoff(id)).toMatchObject({ epoch: waiting?.epoch, waiting: false });
  expect(herd.canRelayText(id)).toBe(true);
  expect(await herd.relayText(id, "only this", () => true)).toBe("done");
  expect(events()).toMatch(/desktop-exit\nget_state\nprompt/);
  expect(store.task(id)?.agentSessionId).toBe(sid);
  expect(store.transcript(id).map((x) => x.text)).not.toContain("early");
  expect(
    store
      .transcript(id)
      .slice(-2)
      .map((x) => x.text),
  ).toEqual(["only this", "remote"]);
  expect(herd.openTasks()).toHaveLength(0);
});

it.skipIf(process.platform === "win32")(
  "denies handoff if the desktop Pi group survives without open pipes",
  async () => {
    const { herd, id, finish, events, store } = await liveTask({ lingeringChild: "desktop" });
    await finish();
    const before = store.transcript(id);
    expect(await herd.relayText(id, "blocked", () => true)).toBe("denied");
    expect(store.transcript(id)).toEqual(before);
    expect(events().match(/^prompt$/gm)).toHaveLength(1);
    expect(herd.canRelayText(id)).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "does not commit a reply while an isolated group member survives",
  async () => {
    const { herd, id, store, events } = await setup({ lingeringChild: "isolated" });
    expect(await herd.relayText(id, "first", () => true)).toBe("unknown");
    expect(store.task(id)?.task.lastReport).toBe("prior");
    expect(store.transcript(id)).toEqual([]);
    expect(await herd.relayText(id, "retry", () => true)).toBe("denied");
    expect(events().match(/^prompt$/gm)).toHaveLength(1);
  },
);

it.each([0, 7])(
  "holds a shutdown marker until normal desktop close is verified (exit %i)",
  async (code) => {
    const { herd, id, finish, store } = await liveTask({ exitOnRelease: code });
    await finish();
    const closing = herd.endTask(id, "fixture shutdown");
    expect(store.getState(releaseKey(id))).toEqual(expect.any(String));
    expect(store.beginPiShutdown(id)).toBeUndefined();
    await closing;
    expect(herd.canRelayText(id)).toBe(code === 0);
    if (code)
      await expect(herd.promptTask(id, "auto", [], "herder")).rejects.toThrow("desktop owner");
  },
);

it("closes Pi and revokes MCP even if the shutdown marker cannot be written", async () => {
  const { herd, id, finish, store, events, mcpServer, sid } = await liveTask({ testMcp: true });
  await finish();
  const token = mcpServer.mock.calls[0]?.[0] ?? "";
  const fail = vi.spyOn(store, "beginPiShutdown").mockImplementation(() => {
    throw Error("synthetic busy disk");
  });
  try {
    await herd.endTask(id, "fixture shutdown");
    expect(events()).toContain("desktop-exit");
    expect(herd.openTasks()).toHaveLength(0);
    expect(() => herd.mcp(token, { jsonrpc: "2.0", id: 1, method: "ping" })).toThrow(
      UnknownTokenError,
    );
    expect(store.task(id)?.endedAt).toBeUndefined();
    expect(herd.canRelayText(id)).toBe(false);
    await expect(herd.promptTask(id, "automatic", [], "herder")).rejects.toThrow("desktop owner");
    await expect(herd.promptTask(id, "owner retry")).rejects.toThrow("shutdown");
    expect(events().match(/^prompt$/gm)).toHaveLength(1);
  } finally {
    fail.mockRestore();
  }
  await herd.promptTask(id, "verify after disk recovery");
  expect(store.task(id)?.agentSessionId).toBe(sid);
  expect(herd.canRelayText(id)).toBe(true);
});

it("blocks desktop handoff when the final Pi record is truncated", async () => {
  const { herd, id, finish, events } = await liveTask({
    exitOutput: '{"type":"extension_ui_request"',
  });
  await finish();
  expect(await herd.relayText(id, "blocked", () => true)).toBe("denied");
  expect(herd.canRelayText(id)).toBe(false);
  expect(events().split("desktop-exit").at(-1)?.trim()).toBe("");
});

it("refuses to take over after an unclean Pi exit and keeps the failed release fenced", async () => {
  const { herd, id, finish, events } = await liveTask({ exitOnRelease: 7 });
  await finish();
  expect(herd.canRelayText(id)).toBe(true);
  expect(await herd.relayText(id, "blocked", () => true)).toBe("denied");
  expect(herd.canRelayText(id)).toBe(false);
  expect(events().split("desktop-exit").at(-1)?.trim()).toBe("");
  await expect(herd.promptTask(id, "auto", [], "herder")).rejects.toThrow("desktop owner");
});

it("a desktop steer retires a pending handoff even if the same turn absorbs it", async () => {
  const { herd, id, finish } = await liveTask({ steer: "read" });
  const waiting = herd.textHandoff(id);
  expect(waiting?.waiting).toBe(true);
  const next = herd.promptTask(id, "keep control");
  expect(waiting?.signal.aborted).toBe(true);
  await finish();
  await next;
  expect(herd.textHandoff(id)?.epoch).not.toBe(waiting?.epoch);
});

it("a native desktop relay invalidates a phone handoff even when immediately detached", async () => {
  const { herd, id, finish } = await liveTask();
  const waiting = herd.textHandoff(id);
  await herd.handle({ kind: "action", target: id, action: "relay", from: "owner" });
  expect(herd.relay()?.taskId).toBe(id);
  expect(herd.textHandoff(id)).toBeUndefined();
  await herd.handle({ kind: "action", target: id, action: "end-relay", from: "owner" });
  await finish();
  expect(herd.textHandoff(id)?.epoch).not.toBe(waiting?.epoch);
});

it("cannot bypass a failed fingerprint check by asking for a fresh grant", async () => {
  const { herd, id, home, sid, finish, events, store } = await liveTask();
  await finish();
  let changed = false;
  const result = await herd.relayText(id, "never sent", () => {
    if (!changed && events().includes("desktop-exit")) {
      writeFileSync(join(home, sid + ".json"), JSON.stringify({ turn: 0, changed: true }));
      changed = true;
    }
    return true;
  });
  expect(changed).toBe(true);
  expect(result).toBe("denied");
  expect(events()).toContain("desktop-exit\nget_state");
  expect(store.task(id)?.agentSessionId).toBe(sid);
  expect(herd.canRelayText(id)).toBe(false);
  expect(await herd.relayText(id, "second", () => true)).toBe("denied");
  await expect(herd.promptTask(id, "auto", [], "herder")).rejects.toThrow("desktop owner");
  expect(events().match(/^prompt$/gm)).toHaveLength(1);
});

it("does not retire desktop Pi if the grant callback aborts before returning true", async () => {
  const { herd, id, finish, events, store } = await liveTask();
  await finish();
  const controller = new AbortController();
  const valid = () => {
    controller.abort();
    return true;
  };
  expect(await herd.relayText(id, "withdrawn", valid, controller.signal)).toBe("denied");
  expect(events()).not.toContain("desktop-exit");
  expect(store.getState(releaseKey(id))).toBeUndefined();
  expect(herd.openTasks().map((t) => t.id)).toContain(id);
});

it.each(["loaded", "reserved", "reply"])("honors synchronous cancellation at %s", async (phase) => {
  const { herd, id, store, events } = await setup();
  const controller = new AbortController();
  const valid = () => {
    if (
      (phase === "loaded" && events().includes("get_state")) ||
      (phase === "reserved" && store.auditRows("weixin.text.attempt").length) ||
      (phase === "reply" && events().includes("prompt"))
    )
      controller.abort();
    return true;
  };
  const result = await herd.relayText(id, "withdrawn", valid, controller.signal);
  expect(controller.signal.aborted).toBe(true);
  expect(result).toBe(phase === "reply" ? "unknown" : "denied");
  expect(events().match(/^prompt$/gm) ?? []).toHaveLength(phase === "reply" ? 1 : 0);
  expect(store.auditRows("weixin.text.attempt")).toHaveLength(phase === "loaded" ? 0 : 1);
  expect(store.transcript(id)).toEqual([]);
  if (phase !== "loaded") expect(herd.canRelayText(id)).toBe(false);
});

it("cancellation during retirement sends no text and leaves the original desktop history", async () => {
  const { herd, id, finish, events, store, sid } = await liveTask();
  await finish();
  const before = store.transcript(id);
  const result = await herd.relayText(id, "withdrawn", () => !events().includes("desktop-exit"));
  expect(result).toBe("denied");
  expect(events()).toContain("desktop-exit");
  expect(events().split("desktop-exit").at(-1)?.trim()).toBe("");
  expect(store.transcript(id)).toEqual(before);
  expect(herd.canRelayText(id)).toBe(false);
  expect(store.task(id)?.agentSessionId).toBe(sid);
});

it("a desktop input wins the race before retirement starts, leaving the active connection intact", async () => {
  const { herd, id, finish, events } = await liveTask();
  await finish();
  const turn = herd.relayText(id, "not sent", () => true);
  await expect(herd.promptTask(id, "desktop")).rejects.toThrow("still settling");
  expect(await turn).toBe("denied");
  expect(herd.openTasks().map((t) => t.id)).toContain(id);
  expect(events()).not.toContain("desktop-exit");
});

it("revokes the desktop MCP token at handoff and only issues a fresh one on explicit desktop return", async () => {
  const { herd, id, sid, finish, mcpServer, store } = await liveTask({ testMcp: true });
  const token = mcpServer.mock.calls[0]?.[0] ?? "";
  const ping = { jsonrpc: "2.0" as const, id: 1, method: "ping" };
  expect((await herd.mcp(token, ping))?.result).toEqual({});
  await finish();
  const turn = herd.relayText(id, "text only", () => true);
  await Promise.resolve();
  expect(() => herd.mcp(token, ping)).toThrow(UnknownTokenError);
  expect(await turn).toBe("done");
  expect(mcpServer).toHaveBeenCalledTimes(1);
  await herd.promptTask(id, "return to desktop");
  expect(store.task(id)?.agentSessionId).toBe(sid);
  expect(mcpServer).toHaveBeenCalledTimes(2);
  const fresh = mcpServer.mock.calls[1]?.[0] ?? "";
  expect(fresh).not.toBe(token);
  expect((await herd.mcp(fresh, ping))?.result).toEqual({});
  expect(() => herd.mcp(token, ping)).toThrow(UnknownTokenError);
});

it.each([false, true])(
  "restores an interrupted working Pi without losing a prior shutdown ticket (%s)",
  async (prior) => {
    const priorShutdown = prior ? randomUUID() : undefined;
    const { herd, id, events, store } = await setup({
      crashed: true,
      crashedWorking: true,
      priorShutdown,
    });
    expect(store.getState(releaseKey(id))).toEqual(priorShutdown ?? expect.any(String));
    await expect(herd.promptTask(id, "automatic", [], "herder")).rejects.toThrow("desktop owner");
    expect(events()).toBe("");
  },
);

it.each(["registry", "transcript"])(
  "retires the loaded Pi and revokes MCP when reopen fails at %s",
  async (point) => {
    const { herd, id, store, events, mcpServer, sid, home } = await setup({
      testMcp: true,
      wait: true,
    });
    writeFileSync(join(home, "finish"), "ready");
    const fail = () => {
      throw Error("synthetic reopen failure");
    };
    const spy =
      point === "registry"
        ? vi.spyOn(herd.registry, "add").mockImplementationOnce(fail)
        : vi.spyOn(store, "addTranscript").mockImplementationOnce(fail);
    try {
      await expect(herd.promptTask(id, "never run")).rejects.toThrow("synthetic reopen failure");
    } finally {
      spy.mockRestore();
    }
    expect(herd.openTasks()).toEqual([]);
    expect(events()).toContain("desktop-exit");
    expect(events()).not.toContain("prompt");
    expect(store.task(id)?.agentSessionId).toBe(sid);
    expect(store.task(id)?.endedAt).toBeDefined();
    const token = mcpServer.mock.calls[0]?.[0];
    if (!token) throw Error("missing test token");
    expect(() => herd.mcp(token, { jsonrpc: "2.0", id: 1, method: "ping" })).toThrow(
      UnknownTokenError,
    );
    await herd.promptTask(id, "retry");
    expect(events().match(/^prompt$/gm)).toHaveLength(1);
    expect(mcpServer.mock.calls[1]?.[0]).not.toBe(token);
  },
);

it("retains the shutdown fence when reopen registration and Pi exit both fail", async () => {
  const { herd, store, id, events, mcpServer } = await setup({
    testMcp: true,
    wait: true,
    exitOnRelease: 7,
  });
  const spy = vi.spyOn(herd.registry, "add").mockImplementationOnce(() => {
    throw Error("registration failed");
  });
  try {
    await expect(herd.promptTask(id, "never run")).rejects.toThrow("registration failed");
  } finally {
    spy.mockRestore();
  }
  expect(events()).toContain("desktop-exit");
  expect(store.getState(releaseKey(id))).toEqual(expect.any(String));
  expect(herd.openTasks()).toEqual([]);
  expect(await herd.relayText(id, "blocked", () => true)).toBe("denied");
  await expect(herd.promptTask(id, "automatic", [], "herder")).rejects.toThrow("desktop owner");
  expect(mcpServer).toHaveBeenCalledTimes(1);
  expect(events()).not.toContain("prompt");
});

it("does not treat a settled report after a desktop crash as proof of Pi retirement", async () => {
  const { herd, id, events, store } = await setup({ crashed: true });
  expect(store.task(id)?.endedAt).toBeDefined();
  expect(herd.canRelayText(id)).toBe(false);
  await expect(herd.promptTask(id, "automatic", [], "herder")).rejects.toThrow("desktop owner");
  expect(events()).toBe("");
});

it("requires an explicit desktop return after a lost phone reply, but permits verified consecutive phone turns", async () => {
  const { herd, id, store, sid, events } = await setup({ testMcp: true });
  expect(await herd.relayText(id, "first", () => true)).toBe("done");
  expect(await herd.relayText(id, "next", () => true)).toBe("done");
  expect(
    await herd.relayText(id, "unconfirmed", () => (events().match(/^prompt$/gm)?.length ?? 0) < 3),
  ).toBe("unknown");
  expect(herd.canRelayText(id)).toBe(false);
  await herd.promptTask(id, "verify on desktop");
  expect(store.task(id)?.agentSessionId).toBe(sid);
  expect(herd.canRelayText(id)).toBe(true);
});

it("a desktop turn started before a shutdown cannot clear the new shutdown marker", async () => {
  const { store, herd, id, finish } = await liveTask();
  const ticket = store.beginPiShutdown(id);
  expect(ticket).toEqual(expect.any(String));
  await expect(finish()).rejects.toThrow("desktop return not confirmed");
  expect(store.getState(releaseKey(id))).toBe(ticket);
  expect(store.auditRows("weixin.text.desktop-return")).toEqual([]);
  expect(herd.canRelayText(id)).toBe(false);
});

it.each(["retirement", "pending"])(
  "does not clear a newer %s marker while committing a desktop return",
  async (phase) => {
    const { herd, store, id, events } = await setup({ testMcp: true });
    expect(await herd.relayText(id, "first", () => !events().includes("prompt"))).toBe("unknown");
    const original = store.finishDesktopReturn.bind(store);
    const changedKey = phase === "retirement" ? releaseKey(id) : pendingTextKey(id);
    const replacement = randomUUID();
    const spy = vi.spyOn(store, "finishDesktopReturn").mockImplementationOnce((...args) => {
      store.setState(changedKey, replacement);
      original(...args);
    });
    try {
      await expect(herd.promptTask(id, "verify")).rejects.toThrow("desktop return not confirmed");
      expect(store.getState(changedKey)).toBe(replacement);
      expect(store.auditRows("weixin.text.desktop-return")).toEqual([]);
      expect(herd.canRelayText(id)).toBe(false);
      await expect(herd.promptTask(id, "auto", [], "herder")).rejects.toThrow("desktop owner");
    } finally {
      spy.mockRestore();
    }
  },
);

it("keeps an uncertain phone turn fenced when the desktop reply cannot be saved", async () => {
  const { herd, store, id, events } = await setup({ testMcp: true });
  expect(await herd.relayText(id, "unconfirmed", () => !events().includes("prompt"))).toBe(
    "unknown",
  );
  const save = store.saveTask.bind(store);
  const spy = vi.spyOn(store, "saveTask").mockImplementation((row) => {
    if (row.task.id === id && row.task.stage === "done" && !row.endedAt)
      throw Error("synthetic report write failure");
    save(row);
  });
  try {
    await expect(herd.promptTask(id, "verify on desktop")).rejects.toThrow(
      "desktop return not confirmed",
    );
  } finally {
    spy.mockRestore();
  }
  expect(herd.canRelayText(id)).toBe(false);
  await expect(herd.promptTask(id, "automatic", [], "herder")).rejects.toThrow("desktop owner");
  expect(events().match(/^prompt$/gm)).toHaveLength(2);
});

it("retains an uncertain reservation across rollback and database restart", () => {
  const home = mkdtempSync(join(tmpdir(), "wx-reservation-"));
  const path = join(home, "test.db");
  let store = Store.open(path);
  try {
    const sid = "pi-" + randomUUID();
    saveFixture(store, home, "a", sid, "original");
    saveFixture(store, home, "b", "other", "original");
    const release = store.beginPiShutdown("a");
    expect(release).toEqual(expect.any(String));
    store.confirmPiShutdown("a", sid, randomUUID());
    store.confirmPiShutdown("a", "other", release ?? "");
    expect(store.getState(releaseKey("a"))).toBe(release);
    store.close();
    store = Store.open(path);
    expect(() => store.reserveTextTurn("a", sid, snapshot(home, "original"))).toThrow(
      "not settled",
    );
    expect(() => store.reserveTextTurn("a", sid, snapshot(home, "original"), randomUUID())).toThrow(
      "not settled",
    );
    expect(() => store.reserveTextTurn("b", "other", snapshot(home, "original"), release)).toThrow(
      "not settled",
    );
    const key = store.reserveTextTurn("a", sid, snapshot(home, "original"), release);
    expect(store.getState(releaseKey("a"))).toBeUndefined();
    expect(() =>
      store.saveTextReply("a", sid, snapshot(home, "stale"), "text", "result", "later", key),
    ).toThrow("task changed");
    store.close();
    store = Store.open(path);
    expect(() => store.reserveTextTurn("a", sid, snapshot(home, "original"))).toThrow(
      "not settled",
    );
    expect(() =>
      store.saveTextReply("a", sid, snapshot(home, "stale"), "text", "result", "later", "other"),
    ).toThrow("stale");
    expect(store.transcript("a")).toEqual([]);
    const guard = store.desktopReturnGuard("a");
    expect(() => store.finishDesktopReturn("a", sid, "original", "prior", guard)).toThrow(
      "not confirmed",
    );
    saveFixture(store, home, "a", sid, "owner", true);
    expect(() => store.finishDesktopReturn("a", sid, "stale", "prior", guard)).toThrow(
      "not confirmed",
    );
    expect(() => store.finishDesktopReturn("a", "other", "owner", "prior", guard)).toThrow(
      "not confirmed",
    );
    expect(() => store.reserveTextTurn("a", sid, snapshot(home, "original"))).toThrow(
      "not settled",
    );
    expect(() => store.finishDesktopReturn("a", sid, "owner", "different", guard)).toThrow(
      "not confirmed",
    );
    store.finishDesktopReturn("a", sid, "owner", "prior", guard);
    expect(() => store.reserveTextTurn("a", sid, snapshot(home, "owner"))).toThrow("not settled");
    saveFixture(store, home, "a", sid, "owner");
    expect(store.reserveTextTurn("a", sid, snapshot(home, "owner"))).not.toBe(key);
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});
