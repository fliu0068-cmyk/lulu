import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { Host } from "../src/host.ts";
import { dispatchRecord } from "../src/weixin-dispatch.ts";

it("reserves a single start before side effects, even across restarts or a lost task ID", async () => {
  const home = mkdtempSync(join(tmpdir(), "wx-side-"));
  try {
    const open = () => dispatchRecord(home, "binding", "a".repeat(64));
    const start = vi.fn(async () => {
      throw Error("lost");
    });
    await expect(open().submit(start)).rejects.toThrow("lost");
    expect(open().lookup()).toBeUndefined();
    await expect(open().submit(start)).rejects.toThrow("待核对");
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("checks current binding, model and owner choice and reuses a durable task ID", async () => {
  const userHome = mkdtempSync(join(tmpdir(), "wx-choose-"));
  try {
    const profile = ".lulu-wx-" + "a".repeat(24);
    const home = join(userHome, profile);
    const dir = join(userHome, "Library", "Application Support", "MiniHarness-Lulu-Weixin");
    mkdirSync(home);
    mkdirSync(dir, { recursive: true });
    const session = randomUUID(),
      link = "b".repeat(64);
    writeFileSync(join(dir, "desktop.link"), link);
    writeFileSync(
      join(dir, "shared.link"),
      JSON.stringify({ session, profile, link, owner: "c".repeat(64), bot: "d".repeat(64) }),
    );
    const startTask = vi.fn(async () => ({ taskId: "task-1", turn: Promise.resolve() }));
    const service = {
      id: "deepseek",
      kind: "builtin",
      provider: "deepseek",
      models: ["deepseek-flash"],
    };
    const host = Object.assign(Object.create(Host.prototype), {
      opts: { home, userHome, env: {}, secrets: { get: () => "fixture" } },
      status: () => ({
        channel: { local: true, connected: true, bound: true },
        mode: "assist",
        profiles: ["pi"],
      }),
      settings: () => ({
        services: [service],
        roles: { pi: { serviceId: service.id, model: service.models[0] } },
      }),
      herdProfiles: () => [{ id: "pi" }],
      herd: { startTask },
    }) as Host;
    const route = {
      session,
      profile: "pi",
      model: "deepseek/deepseek-flash",
      requestId: "a".repeat(64),
      ownerRequest: "整理样本",
    };
    expect(host.weixinExecutors(session).executors).toMatchObject([
      { profile: "pi", model: route.model, cost: "unknown", primary: true },
    ]);
    await expect(
      host.weixinDispatch("demo", { ...route, ownerRequest: "请交给 Codex 来执行" }),
    ).rejects.toThrow("指定");
    await expect(host.weixinDispatch("demo", { ...route, model: "other" })).rejects.toThrow("模型");
    expect(startTask).not.toHaveBeenCalled();
    const first = host.weixinDispatch("demo", route);
    await expect(host.weixinDispatch("demo", route)).rejects.toThrow("待核对");
    await expect(first).resolves.toBe("task-1");
    await expect(host.weixinDispatch("demo", route)).resolves.toBe("task-1");
    expect(host.weixinLookup(session, route.requestId)).toBe("task-1");
    writeFileSync(join(dir, "desktop.link"), "z");
    expect(() => host.weixinLookup(session, route.requestId)).toThrow("绑定");
    await expect(host.weixinDispatch("demo", route)).rejects.toThrow("绑定");
    expect(startTask).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(userHome, { recursive: true, force: true });
  }
});

it("reconciles a reservation only when a matching saved task exists after interruption", async () => {
  const home = mkdtempSync(join(tmpdir(), "wx-reconcile-"));
  try {
    const open = () => dispatchRecord(home, "binding", "c".repeat(64));
    const record = open();
    const id = randomUUID(),
      folder = "weixin-task-" + "a".repeat(24);
    await expect(
      record.submit(async () => {
        record.reserve(id, folder);
        throw Error("interrupted before result");
      }),
    ).rejects.toThrow("interrupted");
    expect(open().lookup()).toBeUndefined();
    expect(open().lookup(() => false)).toBeUndefined();
    expect(open().lookup((task, cwd) => task === id && cwd === folder)).toBe(id);
    expect(dispatchRecord(home, "new", "c".repeat(64)).lookup(() => true)).toBeUndefined();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("resolves independent model choices locally, binds preview to the account and records the actual selection", async () => {
  const home = mkdtempSync(join(tmpdir(), "wx-multi-"));
  try {
    const session = randomUUID();
    const audit = vi.fn();
    const startTask = vi.fn(
      async (
        profile: string,
        cwd: string,
        _title: string,
        _prompt: string,
        model: string,
        _images: unknown,
        _allowed: unknown,
        _from: string,
        reserve: (id: string, cwd: string) => void,
      ) => {
        expect(profile).toBe("codex");
        expect(model).toBe("gateway/gpt-6.1-sol");
        reserve("task-2", cwd);
        return { taskId: "task-2", turn: Promise.resolve() };
      },
    );
    let key = "private-key";
    const service = {
      id: "gateway",
      kind: "openai-compatible",
      baseUrl: "https://local.invalid/v1/",
      models: ["gpt-6.1-sol"],
    };
    const settings = {
      services: [
        service,
        { id: "deepseek", kind: "builtin", provider: "deepseek", models: ["deepseek-flash"] },
      ],
      roles: {},
    };
    const modelChecks = new Map();
    const profiles = ["pi", "codex", "claude", "zcode"];
    const checkModel = vi.fn(() => {
      throw Error("network probes are forbidden");
    });
    const host = Object.assign(Object.create(Host.prototype), {
      opts: {
        home,
        env: {},
        secrets: { get: (id: string) => (id === "model:gateway" ? key : undefined) },
      },
      status: () => ({
        profiles,
        channel: { local: true, connected: true, bound: true },
        mode: "assist",
      }),
      herdProfiles: () => profiles.map((id) => ({ id, command: ["fake-" + id], env: {} })),
      weixinBinding: () => "binding",
      settings: () => settings,
      modelChecks,
      checkModel,
      herd: { startTask, store: { audit } },
    }) as Host;
    const choices = host.weixinExecutors(session).executors;
    expect(choices.map((c) => c.profile)).toEqual(["pi", "codex"]);
    expect(JSON.stringify(choices)).not.toMatch(/private-key|local.invalid|fake-codex/);
    const choice = choices.find((c) => c.profile === "codex");
    if (!choice) throw Error();
    const route = {
      session,
      requestId: "b".repeat(64),
      ownerRequest: "用 Codex 整理数据",
      profile: choice.profile,
      model: choice.model,
      revision: choice.revision,
    };
    await expect(host.weixinDispatch("整理数据", route)).rejects.toThrow("确认");
    const approved = { ...route, confirmed: true };
    await expect(
      host.weixinDispatch("整理数据", { ...approved, ownerRequest: "不要用 Codex" }),
    ).rejects.toThrow("变化");
    await expect(
      host.weixinDispatch("整理数据", {
        ...approved,
        ownerRequest: "用 Codex，模型费用不超过 1 元",
      }),
    ).rejects.toThrow("费用");
    await expect(host.weixinDispatch("请用 Pi：整理数据", approved)).rejects.toThrow("不一致");
    key = "other-key";
    await expect(host.weixinDispatch("整理数据", approved)).rejects.toThrow("变化");
    key = "private-key";
    modelChecks.set(route.model, { until: Date.now() + 10000, result: { ok: false } });
    expect(host.weixinExecutors(session).executors).toEqual([]);
    modelChecks.clear();
    expect(startTask).not.toHaveBeenCalled();
    await expect(host.weixinDispatch("整理数据", approved)).resolves.toBe("task-2");
    expect(startTask).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(
      "weixin.executor.selected",
      expect.objectContaining({
        profile: "codex",
        model: route.model,
        reason: "owner-named",
        taskId: "task-2",
      }),
    );
    expect(checkModel).not.toHaveBeenCalled();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
