// E2E-LULU-PROJECT-EDITS. The real Store and owner dispatcher with a
// controllable identity probe. The Mac suite exercises the native helper.
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { FakeChannel } from "@agentherd/channel-fake";
import type { Inbound, InboundSink } from "@agentherd/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { FakeClock } from "../../src/clock.ts";
import { Herd } from "../../src/herd.ts";
import type { PrepareGrant } from "../../src/request-grants.ts";

const project = "/work/alpha/Guide";
const edit = (folder = project) => `修改文案「${folder}/docs/title.md」把「old」改为「new」`;
const homes: string[] = [];
const active = new Set<Herd>();
function temporary() {
  const home = mkdtempSync(join(tmpdir(), "owner-project-"));
  homes.push(home);
  return home;
}
afterEach(async () => {
  for (const herd of active) await herd.stop();
  active.clear();
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function gate() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
type Surface = "local" | "channel";
async function boot(home = temporary(), generation = "a", owner = "owner") {
  const channel = new FakeChannel(owner);
  Object.defineProperty(channel, "id", { value: "weixin" });
  const clock = new FakeClock();
  const events = new WeakMap<object, number>();
  let sink!: (input: Inbound, source?: Surface) => ReturnType<InboundSink>;
  const start = channel.start.bind(channel);
  channel.start = async (binding, receive) => {
    sink = receive;
    await start(binding, receive);
  };
  let linked = true;
  const identity = vi.fn(async () => "7:42:12:0");
  const before = vi.fn(async () => {});
  const executed = vi.fn(async () => "已完成一处修改");
  const editResult = vi.fn(async (_signal: AbortSignal) => ({
    changed: true,
    summary: "已写入一处",
  }));
  const run = vi.fn(async (_signal: AbortSignal) => "受限测试正常退出");
  const prepareTest: PrepareGrant = async (text, check) => {
    const script = project + "/guide.test.cjs";
    const paths = [project, script, project];
    if (text !== "运行受限测试「" + script + "」" || !check(paths)) throw Error("Blocked check");
    return {
      title: "受限测试",
      detail: "入口",
      step: "测试",
      modes: ["restricted"],
      task: "restricted",
      roots: paths.map((path, i) => ({ path, recursive: false, file: i === 1, use: "test" })),
      restrictedInputs: {
        names: ["guide.test.cjs"],
        identity: "7:42:12:0",
        fingerprint: "f".repeat(64),
      },
      execute: async (mode, signal) =>
        mode === "restricted" && !signal.aborted && check(paths) ? run(signal) : "拒绝",
    };
  };
  const prepareGrant: PrepareGrant = async (text, check, scope) => {
    const file = text.split("「")[1]?.split("」")[0];
    if (!file || !check([file])) throw Error("Invalid file");
    await before();
    return {
      title: "精确修改文案",
      detail: "一处",
      step: "改文案",
      roots: [{ path: file, use: "文案", file: true, recursive: false }],
      modes: ["step"],
      ...(scope ? { project: scope, edit: editResult } : {}),
      execute: async () => (check([file]) ? executed() : "未执行"),
    };
  };
  prepareGrant.projectIdentity = identity;
  const herd = new Herd({
    home,
    userHome: "/people/owner",
    channel,
    clock,
    binding: { ownerId: owner, channelId: "weixin", data: {} },
    followUpScope: generation.repeat(64),
    bindingCurrent: () => linked,
    ownerSentAt: (input) => events.get(input),
    prepareGrant,
    prepareTest,
    mode: "observe",
    profiles: [],
  });
  await herd.start();
  active.add(herd);
  const now = () => clock.now().getTime();
  const send = async (text: string, source: Surface = "local", at = now()) => {
    const message: Inbound = { kind: "message", text, from: owner };
    events.set(message, at);
    await sink(message, source);
  };
  const cards = () =>
    channel
      .ofKind("item")
      .map((m) => m.view)
      .filter((v) => !v.final);
  const notes = () => channel.ofKind("text").map((m) => m.view.text);
  const answer = async (target: string, source: Surface = "local", action = "grant-project") =>
    sink({ kind: "action", from: owner, target, action }, source);
  const offer = async (root = project, source: Surface = "local") => {
    await send(`授权项目「${root}」`, source);
    const card = cards().at(-1);
    if (!card || !card.options.some((o) => o.action === "grant-project"))
      throw Error("missing project card");
    return card.itemId;
  };
  const allow = async (source: Surface = "local", root = project) => {
    const id = await offer(root, source);
    await answer(id, source);
    const code = notes()
      .at(-1)
      ?.match(/撤销项目授权 ([a-f0-9]{8})/u)?.[1];
    if (!code) throw Error("No active project permission");
    await clock.advance(1);
    return code;
  };
  return {
    home,
    herd,
    channel,
    clock,
    identity,
    before,
    executed,
    editResult,
    run,
    prepareGrant,
    now,
    send,
    cards,
    notes,
    answer,
    offer,
    allow,
    unlink: () => {
      linked = false;
    },
    stop: async () => {
      await herd.stop();
      active.delete(herd);
    },
  };
}

it("persists the one category across restart, never pending decisions or old approvals", async () => {
  const a = await boot();
  await a.send(edit());
  const one = a.cards()[0]?.itemId ?? "";
  await a.answer(one, "local", "grant-step");
  await vi.waitFor(() => expect(a.executed).toHaveBeenCalledOnce());
  await a.send("查看项目授权");
  expect(a.notes().at(-1)).toContain("没有项目授权");
  const code = await a.allow("channel");
  const late = await a.offer("/work/other/Guide");
  await a.stop();
  const b = await boot(a.home);
  await b.answer(late);
  await b.clock.advance(100);
  await b.send(edit(), "channel");
  await vi.waitFor(() => expect(b.executed).toHaveBeenCalledOnce());
  expect(b.cards()).toHaveLength(0);
  await b.send("查看项目授权");
  expect(b.notes().at(-1)).toContain("微信");
  expect(b.notes().at(-1)).toContain(code);
  for (const folder of ["/work/other/Guide", project + "books", "/work/reference"]) {
    await b.send(edit(folder));
    expect(
      b
        .cards()
        .at(-1)
        ?.options.map((o) => o.action),
    ).toEqual(["grant-step", "deny"]);
  }
  await b.send("撤销项目授权 " + code);
  await b.stop();
  const c = await boot(a.home);
  await c.send(edit());
  expect(c.cards()).toHaveLength(1);
  expect(c.executed).not.toHaveBeenCalled();
});

it.each(["local", "channel"] as const)(
  "revoking on %s cancels a prepared edit even after re-grant",
  async (surface) => {
    const f = await boot();
    const other = surface === "local" ? "channel" : "local";
    const code = await f.allow(surface);
    const hold = gate(),
      started = gate();
    f.before.mockImplementationOnce(async () => {
      started.release();
      await hold.promise;
    });
    await f.send(edit(), other);
    await started.promise;
    await f.send("撤销项目授权 " + code, surface);
    const next = await f.allow(other);
    expect(next).not.toBe(code);
    hold.release();
    await vi.waitFor(() => expect(f.notes().at(-1)).toContain("未修改"));
    expect(f.executed).not.toHaveBeenCalled();
    await f.send("撤销项目授权 " + code, surface);
    expect(f.notes().at(-1)).toContain("未找到");
    await f.send(edit(), other);
    await vi.waitFor(() => expect(f.executed).toHaveBeenCalledOnce());
  },
);

it("reports the already-started operation, then requires a new decision", async () => {
  const f = await boot();
  const code = await f.allow();
  const hold = gate(),
    started = gate();
  f.executed.mockImplementationOnce(async () => {
    started.release();
    await hold.promise;
    return "完成一处";
  });
  await f.send(edit(), "channel");
  await started.promise;
  await f.send("撤销项目授权 " + code);
  expect(f.notes().at(-1)).toContain("已开始");
  hold.release();
  await vi.waitFor(() => expect(f.notes().at(-1)).toBe("完成一处"));
  await f.send(edit());
  expect(f.cards()).toHaveLength(1);
  expect(f.executed).toHaveBeenCalledOnce();
});

it.each(["binding", "owner", "installation", "corrupt", "rolled-back database"])(
  "does not reuse a grant after a change to %s",
  async (how) => {
    const a = await boot();
    const code = await a.allow();
    await a.stop();
    const path = join(a.home, "herd.db");
    let home = a.home;
    if (how === "installation") {
      home = temporary();
      cpSync(a.home, home, { recursive: true });
    }
    if (how === "corrupt") {
      const db = new DatabaseSync(path);
      db.exec("UPDATE project_grants SET action='machine'");
      db.close();
    }
    if (how === "rolled-back database") {
      cpSync(path, path + ".old");
      const revoker = await boot(home);
      await revoker.send("撤销项目授权 " + code);
      await revoker.stop();
      cpSync(path + ".old", path);
    }
    const f = await boot(
      home,
      how === "binding" ? "b" : "a",
      how === "owner" ? "another" : "owner",
    );
    await f.send("查看项目授权");
    expect(f.notes().at(-1)).toContain("没有项目授权");
    await f.send(edit());
    expect(f.cards()).toHaveLength(1);
    expect(f.executed).not.toHaveBeenCalled();
  },
);

it("never trusts direct injection, foreign messages, quotes, stale text or attachment context", async () => {
  const f = await boot();
  const old = f.now();
  const id = await f.offer();
  await f.herd.handle({ kind: "action", from: "owner", action: "grant-project", target: id });
  await f.channel.tap(id, "grant-project", "other");
  expect(f.cards()).toHaveLength(1);
  await f.answer(id);
  await f.clock.advance(1);
  await f.channel.say(edit(), "other");
  await f.channel.reply({ channelId: "weixin", id: "external" }, edit());
  await f.herd.handle({
    kind: "message",
    from: "owner",
    text: edit(),
    files: [{ name: "ref.md", data: new Uint8Array() }],
  });
  expect(f.cards()).toHaveLength(0);
  await f.send(edit(), "channel", old);
  await f.channel.say(edit());
  await f.herd.handle({ kind: "message", from: "owner", text: edit() });
  expect(f.cards()).toHaveLength(3);
  expect(f.executed).not.toHaveBeenCalled();
  expect(f.herd.openTasks()).toHaveLength(0);
});

it.each(["rule", "binding", "timeout", "shutdown"])(
  "re-checks %s after awaiting metadata",
  async (how) => {
    const f = await boot();
    await f.allow();
    const hold = gate(),
      started = gate();
    f.before.mockImplementationOnce(async () => {
      started.release();
      await hold.promise;
    });
    await f.send(edit());
    await started.promise;
    if (how === "rule")
      f.herd.addRule({
        id: "deny",
        action: "deny",
        match: { toolKind: "edit" },
        createdBy: "owner",
        createdAt: f.clock.now().toISOString(),
      });
    if (how === "binding") f.unlink();
    if (how === "timeout") await f.clock.advance(300_000);
    if (how === "shutdown") f.herd.stopFileGrants();
    hold.release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.executed).not.toHaveBeenCalled();
  },
);

it("rejects missing identity, root replacement, duplicate decisions and late offers", async () => {
  const f = await boot();
  const first = await f.offer();
  const next = await f.offer();
  await f.answer(first);
  expect(f.notes().at(-1)).toContain("未保存");
  f.identity.mockResolvedValueOnce("7:43:12:0");
  await f.answer(next);
  expect(f.notes().at(-1)).toContain("未保存");
  const old = await f.offer();
  await f.clock.advance(300001);
  await f.answer(old);
  expect(readdirSync(f.home)).not.toContain("project-grants");
  await f.allow();
  f.identity.mockResolvedValue("7:42:13:0");
  await f.send(edit());
  await vi.waitFor(() => expect(f.notes().at(-1)).toContain("未修改"));
  await f.send("查看项目授权");
  expect(f.notes().at(-1)).toContain("暂不可用");
  delete f.prepareGrant.projectIdentity;
  await f.send(edit());
  expect(f.cards()).toHaveLength(1);
  expect(f.executed).not.toHaveBeenCalled();
});

it("allows a fresh explicit decision after restoring a revoked row without its receipt", async () => {
  const f = await boot();
  const code = await f.allow();
  await f.stop();
  const db = join(f.home, "herd.db");
  cpSync(db, db + ".before");
  const revoker = await boot(f.home);
  await revoker.send("撤销项目授权 " + code);
  await revoker.stop();
  cpSync(db + ".before", db);
  const restored = await boot(f.home);
  expect(await restored.allow()).not.toBe(code);
  await restored.send(edit());
  await vi.waitFor(() => expect(restored.executed).toHaveBeenCalledOnce());
});

// E2E-LULU-PROJECT-CHECK. The native supervisor has separate Mac coverage.
const combined = edit() + "并运行已授权测试";
async function remember(f: Awaited<ReturnType<typeof boot>>) {
  await f.send("授权项目「" + project + "」并允许受限测试「guide.test.cjs」");
  const card = f.cards().at(-1);
  if (!card) throw Error("Expected the explicit combined choice");
  await f.answer(card.itemId);
  await f.clock.advance(1);
  expect((await f.herd.projectPermissions())[0]?.testActive).toBe(true);
}

it("refuses to infer a second operation from a success string or a missing response", async () => {
  const f = await boot();
  await remember(f);
  f.editResult.mockResolvedValueOnce({ changed: false, summary: "已修改 1 处" });
  await f.send(combined);
  await vi.waitFor(() => expect(f.notes().at(-1)).toContain("测试未启动"));
  f.editResult.mockRejectedValueOnce(Error("Disconnected after dispatch"));
  await f.send(combined);
  await vi.waitFor(() => expect(f.notes().at(-1)).toContain("文案修改结果未确认"));
  expect(f.run).not.toHaveBeenCalled();
  expect(f.editResult).toHaveBeenCalledTimes(2);
});

it.each(["rule", "timeout", "disconnect", "shutdown"])(
  "checks %s again after the first operation commits",
  async (change) => {
    const f = await boot();
    await remember(f);
    const hold = gate();
    const started = gate();
    f.editResult.mockImplementationOnce(async () => {
      started.release();
      await hold.promise;
      return { changed: true, summary: "已写入一处" };
    });
    await f.send(combined, "channel");
    await started.promise;
    if (change === "rule")
      f.herd.addRule({
        id: "deny",
        action: "deny",
        match: { toolKind: "execute" },
        createdBy: "owner",
        createdAt: f.clock.now().toISOString(),
      });
    if (change === "timeout") await f.clock.advance(300_000);
    if (change === "disconnect") f.unlink();
    if (change === "shutdown") f.herd.stopFileGrants();
    hold.release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.run).not.toHaveBeenCalled();
    if (change === "rule" || change === "timeout")
      expect(f.notes().at(-1)).toContain("已写入一处\n授权已失效，测试未启动");
    else expect(f.notes().join("")).not.toContain("已写入一处");
  },
);

it("expires the entire edit and test together while the runner is active", async () => {
  const f = await boot();
  await remember(f);
  const started = gate();
  f.run.mockImplementationOnce(async (signal) => {
    started.release();
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    return String(signal.reason);
  });
  await f.send(combined, "channel");
  await started.promise;
  await f.clock.advance(299_999);
  expect(f.run.mock.calls[0]?.[0].aborted).toBe(false);
  await f.clock.advance(1);
  await vi.waitFor(() => expect(f.notes().at(-1)).toBe("已写入一处\nexpired"));
  expect(f.run).toHaveBeenCalledOnce();
  expect(f.editResult).toHaveBeenCalledOnce();
});

it("cannot substitute a text-only decision for a saved script or change its fingerprint in SQLite", async () => {
  const f = await boot();
  await remember(f);
  await f.stop();
  const db = new DatabaseSync(join(f.home, "herd.db"));
  try {
    db.prepare("UPDATE project_grants SET action=replace(action, ?, ?)").run(
      "f".repeat(64),
      "e".repeat(64),
    );
  } finally {
    db.close();
  }
  const g = await boot(f.home);
  expect(await g.herd.projectPermissions()).toEqual([]);
  await g.send(combined);
  expect(g.editResult).not.toHaveBeenCalled();
  expect(g.run).not.toHaveBeenCalled();
  expect(g.cards()).toEqual([]);
  await g.allow();
  await g.send(combined);
  expect(g.notes().at(-1)).toContain("只允许修改文案");
  expect(g.run).not.toHaveBeenCalled();
});

// E2E-LULU-PROJECT-REFERENCE. Only the existing action may survive a comparison.
const referenceRequest =
  "授权项目「" +
  project +
  "」并允许受限测试「guide.test.cjs」并核对文案「" +
  project +
  "/docs/title.md」与参考稿「/work/Design drafts/title.txt」";
it.each(["step", "project", "deny"])(
  "keeps the one-time reference separate on %s",
  async (mode) => {
    const f = await boot();
    const read = vi.fn(async () => "different" as const);
    f.prepareGrant.compareText = async () => read;
    await f.send(referenceRequest, "channel");
    const card = f.cards().at(-1)!;
    expect(card.body).toContain("guide.test.cjs");
    expect(card.body).toContain("仅本次只读");
    expect(read).not.toHaveBeenCalled();
    await f.answer(card.itemId, "local", mode === "deny" ? "deny" : "grant-" + mode);
    await f.answer(card.itemId, "channel");
    if (mode !== "deny") await vi.waitFor(() => expect(f.notes().at(-1)).toContain("两份文案不同"));
    expect(read).toHaveBeenCalledTimes(mode === "deny" ? 0 : 1);
    expect(f.run).not.toHaveBeenCalled();
    expect(f.executed).not.toHaveBeenCalled();
    const saved = await f.herd.projectPermissions();
    if (mode === "project") {
      expect(saved).toMatchObject([{ root: project, test: ["guide.test.cjs"], testActive: true }]);
      expect(JSON.stringify(saved)).not.toContain("Design drafts");
      expect(f.notes().at(-1)).toContain("两份文案不同");
    } else expect(saved).toEqual([]);
  },
);

it.each(["revoke", "timeout", "other offer", "lost binding", "read error"])(
  "does not remember a project when the comparison ends with %s",
  async (change) => {
    const f = await boot();
    const started = gate(),
      hold = gate();
    f.prepareGrant.compareText = async () => async () => {
      started.release();
      await hold.promise;
      if (change === "read error") throw Error("not confirmed");
      return "same";
    };
    await f.send(referenceRequest);
    const id = f.cards().at(-1)!.itemId;
    // Weixin consumes each inbound packet serially. Returning from the
    // decision must let the very next packet revoke a pending read.
    await f.answer(id, "channel");
    await started.promise;
    if (change === "revoke") await f.send("撤销授权 " + id.slice(6, 14));
    if (change === "timeout") await f.clock.advance(300_000);
    if (change === "other offer") await f.offer();
    if (change === "lost binding") f.unlink();
    hold.release();
    if (change !== "lost binding") {
      await vi.waitFor(() => expect(f.notes().some((s) => s.includes("未完成核对"))).toBe(true));
      expect(await f.herd.projectPermissions()).toEqual([]);
    }
    expect(f.notes().some((s) => s.includes("已授权项目"))).toBe(false);
    expect(f.run).not.toHaveBeenCalled();
  },
);

it("requires a new step for every later read and invalidates it on revoke and regrant", async () => {
  const f = await boot();
  const read = vi.fn(async () => "same" as const);
  f.prepareGrant.compareText = async () => read;
  const code = await f.allow();
  const command = referenceRequest.slice(referenceRequest.indexOf("核对文案"));
  await f.send(command, "channel", f.now() - 1000);
  expect(f.cards()).toEqual([]);
  await f.send(command, "channel");
  const pending = f.cards().at(-1)!;
  expect(pending.options.map((o) => o.action)).toEqual(["grant-step", "deny"]);
  expect(f.herd.revokeProjectPermission(code)).toBe(true);
  await f.allow();
  await f.answer(pending.itemId, "local", "grant-step");
  expect(read).not.toHaveBeenCalled();
  await f.send(command);
  const next = f.cards().at(-1)!;
  await f.answer(next.itemId, "channel", "grant-step");
  await f.answer(next.itemId, "local", "grant-step");
  expect(read).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(f.notes().at(-1)).toContain("两份文案一致"));
  await f.send(command);
  expect(f.cards()).toHaveLength(1);
  expect(read).toHaveBeenCalledOnce();
});

it("requires the paired decision surface for both choices on a reference card", async () => {
  const f = await boot();
  const read = vi.fn(async () => "same" as const);
  f.prepareGrant.compareText = async () => read;
  await f.send(referenceRequest);
  const target = f.cards().at(-1)!.itemId;
  for (const action of ["grant-project", "grant-step"])
    await f.herd.handle({ kind: "action", from: "owner", target, action });
  expect(f.cards()).toHaveLength(1);
  expect(read).not.toHaveBeenCalled();
  await f.answer(target, "local", "grant-step");
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  expect(await f.herd.projectPermissions()).toEqual([]);
});
