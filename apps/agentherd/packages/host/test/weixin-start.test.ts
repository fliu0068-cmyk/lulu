import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { Host } from "../src/host.ts";

it("only starts Pi in a private local workspace with the configured model and native approvals", async () => {
  const home = mkdtempSync(join(tmpdir(), "wx-host-"));
  const startTask = vi.fn(async () => ({ taskId: "test", turn: new Promise(() => {}) }));
  const status = {
    channel: { local: true, bound: true, connected: true },
    mode: "observe",
    profiles: ["pi"],
  };
  const service = {
    id: "deepseek",
    kind: "builtin",
    provider: "deepseek",
    models: ["deepseek-flash"],
  };
  let key: string | undefined;
  const ctx = {
    opts: { home, env: {}, secrets: { get: () => key } },
    status: () => status,
    herd: { startTask },
    settings: () => ({
      services: [service],
      roles: { pi: { serviceId: service.id, model: service.models[0] } },
    }),
  };
  const run = (text = "写一份计划") =>
    Host.prototype.weixinStart.call(ctx as unknown as Host, text);
  try {
    await expect(run()).rejects.toThrow(/Pi/);
    key = "test-only";
    for (const field of ["local", "bound", "connected"] as const) {
      status.channel[field] = false;
      await expect(run()).rejects.toThrow(/本地/);
      status.channel[field] = true;
    }
    status.mode = "assist";
    await expect(run()).rejects.toThrow(/观察/);
    status.mode = "observe";
    await expect(run("  ")).rejects.toThrow();
    await expect(run("a".repeat(3001))).rejects.toThrow();
    const dir = join(home, "weixin-workspace");
    if (process.platform !== "win32") {
      symlinkSync(home, dir);
      await expect(run()).rejects.toThrow(/私有/);
      rmSync(dir);
    }
    expect(startTask).not.toHaveBeenCalled();
    await expect(run()).resolves.toBe("test");
    if (process.platform !== "win32") expect(statSync(dir).mode & 0o077).toBe(0);
    expect(startTask).toHaveBeenCalledWith(
      "pi",
      dir,
      "写一份计划",
      "写一份计划",
      "deepseek/deepseek-flash",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("labels only unambiguous Pi operations without exporting raw inputs", () => {
  const rows = [
    { kind: "edit", paths: ["note"] },
    { kind: "read", paths: ["note"] },
    { kind: "execute", paths: [], command: "note" },
    { kind: "edit", paths: ["note", "other"] },
    { kind: "edit", paths: ["note"], command: "note" },
    { kind: "read", paths: ["different"] },
  ].map((call) => ({
    profileId: "pi",
    body: "note",
    toolCall: { ...call, rawInput: { content: "private-fixture" } },
  }));
  const ctx = { herd: { tasks: () => [], store: { openItems: () => rows } } };
  const view = Host.prototype.tasks.call(ctx as unknown as Host);
  expect(view.items.map((row) => row.operation)).toEqual([
    "file-edit",
    "file-read",
    "command",
    undefined,
    undefined,
    undefined,
  ]);
  expect(JSON.stringify(view)).not.toContain("private-fixture");
});

it("resumes only the unchanged original Pi session in the bound observation workspace", async () => {
  const home = mkdtempSync(join(tmpdir(), "wx-follow-"));
  const cwd = join(home, "weixin-workspace");
  const saved = {
    task: { updatedAt: "v1", stage: "done" },
    agentSessionId: "original",
    profileId: "pi",
    cwd,
  };
  const status = {
    mode: "observe",
    profiles: ["pi"],
    channel: { local: true, bound: true, connected: true },
  };
  const items: { sessionId: string }[] = [];
  const queueOwnerFollowUp = vi.fn(async (_id: string, _prompt: string) => {});
  const ctx = {
    opts: { home },
    status: () => status,
    herd: {
      store: { task: (id: string) => (id === "wx" ? saved : undefined), openItems: () => items },
      queueOwnerFollowUp,
    },
  };
  const run = (id = "wx", version = "v1", text = "继续") =>
    Host.prototype.weixinContinue.call(ctx as unknown as Host, id, version, text);
  try {
    expect(await run()).toBe("unavailable");
    mkdirSync(cwd, { mode: 0o700 });
    expect(await run("other")).toBe("changed");
    expect(await run("wx", "stale")).toBe("changed");
    expect(await run("wx", "v1", "  ")).toBe("changed");
    status.mode = "assist";
    expect(await run()).toBe("changed");
    status.mode = "observe";
    saved.profileId = "other";
    expect(await run()).toBe("changed");
    saved.profileId = "pi";
    saved.cwd = home;
    expect(await run()).toBe("changed");
    saved.cwd = cwd;
    items.push({ sessionId: "wx" });
    expect(await run()).toBe("changed");
    items.pop();
    saved.agentSessionId = "";
    expect(await run()).toBe("unavailable");
    saved.agentSessionId = "original";
    expect(queueOwnerFollowUp).not.toHaveBeenCalled();
    queueOwnerFollowUp.mockRejectedValueOnce(Error("cannot load original session"));
    expect(await run()).toBe("unavailable");
    expect(await run()).toBe("queued");
    expect(queueOwnerFollowUp).toHaveBeenLastCalledWith("wx", "继续");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
