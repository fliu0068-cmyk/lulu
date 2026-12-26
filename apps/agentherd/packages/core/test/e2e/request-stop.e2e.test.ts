// E2E-LULU-REQUEST-STOP. Exercise a real ACP client with a scripted worker and a fake phone.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PermissionRequest } from "@agentherd/acp-client";
import { FakeChannel } from "@agentherd/channel-fake";
import { afterEach, expect, it, vi } from "vitest";
import { approveAppCalls } from "../../src/app-calls.ts";
import { FakeClock } from "../../src/clock.ts";
import { Herd } from "../../src/herd.ts";
import { OwnerRequest } from "../../src/request-lifecycle.ts";
import { onPermission } from "../../src/permission.ts";
import { Store } from "../../src/store.ts";

const bin = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
function ask(n: number, expect: string) {
  return {
    request_permission: {
      toolCall: { id: "call" + n, title: "step " + n, kind: "execute", command: "echo " + n },
      expect,
      on_reject: "continue",
    },
  };
}
const end = [{ message: "worker claims success" }, { end_turn: "end_turn" }];

async function start(allowed = 0) {
  const home = mkdtempSync(join(tmpdir(), "lulu-stop-"));
  const script = join(home, "mock.yaml");
  writeFileSync(
    script,
    JSON.stringify({
      turns: [
        [
          ...Array.from({ length: allowed }, (_, i) => ask(i, "allow")),
          ask(allowed, "deny"),
          ask(100, "deny"),
          ...end,
        ],
        [ask(200, "allow"), ...end],
      ],
    }),
  );
  const channel = new FakeChannel();
  Object.defineProperty(channel, "id", { value: "weixin" });
  const clock = new FakeClock();
  const store = Store.open(":memory:");
  const herd = new Herd({
    home,
    userHome: home,
    channel,
    clock,
    store,
    mode: "assist",
    locale: "zh-CN",
    binding: { channelId: "weixin", ownerId: "owner", data: {} },
    remindMinutes: 1,
    timeoutMinutes: 2,
    profiles: [
      {
        id: "mock",
        name: "Mock",
        command: [process.execPath, bin, "--script", script],
        env: {},
        exporter: null,
      },
    ],
  });
  cleanup.push(async () => {
    await herd.stop();
    rmSync(home, { recursive: true, force: true });
  });
  await herd.start();
  const ctx = herd["ctx"];
  const current = async (taskId: string, title: string) => {
    await vi.waitFor(
      () =>
        expect(
          store
            .openItems()
            .some((r) => r.sessionId === taskId && r.title === title && r.messageRef),
        ).toBe(true),
      { timeout: 3000, interval: 5 },
    );
    const found = store.openItems().find((r) => r.sessionId === taskId && r.title === title);
    if (!found) throw Error("card no longer open");
    return found.id;
  };
  const launch = async (name: string) => {
    const run = await herd.startTask("mock", undefined, name);
    void run.turn.catch(() => {});
    const f = ctx.following.get(run.taskId);
    if (!f?.connection || !f.agentSessionId) throw Error("missing mock connection");
    const sessionId = f.agentSessionId;
    // A worker may ignore cancellation. Its retries must still fail closed.
    const cancel = vi.spyOn(f.connection, "cancel").mockResolvedValue(undefined);
    const retry = (id: string, onAnswer?: (kind: string) => void) => {
      const answers: string[] = [];
      const req: PermissionRequest = {
        sessionId,
        requestId: id,
        toolCallId: id,
        toolCall: { title: id, kind: "execute", command: "echo " + id, paths: [] },
        options: [],
        get answered() {
          return answers.length > 0;
        },
        respond(a) {
          if (answers.length) return false;
          answers.push(a.kind);
          onAnswer?.(a.kind);
          return true;
        },
      };
      void onPermission(ctx, run.taskId, f.profile, f.cwd, req);
      return answers;
    };
    return { ...run, cancel, retry };
  };
  return { herd, store, clock, channel, ctx, current, launch };
}

it("stops after 16 allows and a timeout, including immediate, +2820ms and next-deadline retries", async () => {
  const { store, clock, channel, current, launch } = await start(16);
  const a = await launch("archive");
  for (let i = 0; i < 16; i++) await channel.tap(await current(a.taskId, "step " + i), "allow");
  const id = await current(a.taskId, "step 16");
  await clock.advance(120000);
  expect(a.retry("same-tick")).toEqual(["deny"]);
  await clock.advance(2820);
  expect(a.retry("other-command")).toEqual(["deny"]);
  await clock.advance(120000);
  expect(a.retry("next-deadline")).toEqual(["deny"]);
  await a.turn;
  await channel.tap(id, "allow");
  expect(store.auditRows("item.sent")).toHaveLength(17);
  expect(store.auditRows("item.reminded")).toHaveLength(1);
  expect(store.openItems()).toHaveLength(0);
  expect(store.decisionsFor(id)).toMatchObject([{ action: "deny", reason: "no answer in time" }]);
  expect(store.auditRows("request.closed")).toHaveLength(1);
  expect(a.cancel).toHaveBeenCalledTimes(1);
  expect(channel.ofKind("report").map((m) => m.view.body)).toEqual([
    expect.stringContaining("超时"),
  ]);
});

it.each(["deny", "skip"])(
  "on %s drops queued ACP and app work, preserving another task and a fresh owner turn",
  async (action) => {
    const { herd, store, clock, channel, ctx, current, launch } = await start();
    const a = await launch("first");
    const id = await current(a.taskId, "step 0");
    let reentered: string[] | undefined;
    const queued = a.retry("queued", () => {
      reentered = a.retry("reentrant");
    });
    const app = approveAppCalls(ctx, a.taskId, [
      { title: "send", slug: "MAIL_SEND", toolkit: "mail", arguments: {} },
    ]);
    const b = await launch("second");
    const other = await current(b.taskId, "step 0");
    await channel.tap(id, action);
    expect(queued).toEqual(["deny"]);
    expect(reentered).toEqual(["deny"]);
    expect(await app).toBe(false);
    expect(
      await approveAppCalls(ctx, a.taskId, [
        { title: "send", slug: "MAIL_SEND", toolkit: "mail", arguments: {} },
      ]),
    ).toBe(false);
    await a.turn;
    expect(store.openItems().map((i) => i.id)).toEqual([other]);
    await channel.tap(other, "deny");
    await b.turn;
    await clock.advance(10000);
    const next = herd.promptTask(a.taskId, "new owner turn");
    const fresh = await current(a.taskId, "step 200");
    await channel.tap(id, "allow");
    await clock.advance(110001);
    expect(store.openItems().map((i) => i.id)).toEqual([fresh]);
    await channel.tap(fresh, "allow");
    await next;
    expect(store.decisionsFor(fresh)).toMatchObject([{ action: "allow" }]);
    expect(store.auditRows("item.sent")).toHaveLength(3);
    expect(store.auditRows("request.closed")).toHaveLength(3);
  },
);

it.each(["cancel", "binding"])("invalidates the open item and a late allow on %s", async (why) => {
  const { herd, store, clock, channel, ctx, current, launch } = await start();
  const a = await launch("owner");
  const id = await current(a.taskId, "step 0");
  if (why === "cancel") await herd.cancelTurn(a.taskId);
  else {
    ctx.opts.followUpScope = "new-binding";
    await channel.tap(id, "allow");
  }
  await channel.tap(id, "allow");
  await a.turn;
  await clock.advance(180000);
  expect(store.decisionsFor(id)).toEqual([]);
  expect(store.getItem(id)?.state).toBe("expired");
  expect(store.auditRows("request.closed").map((r) => r.data.reason)).toEqual([why]);
  expect(store.auditRows("item.reminded")).toHaveLength(0);
  expect(store.auditRows("item.sent")).toHaveLength(1);
});

it.each(["rule", "delivery"])(
  "closes a paired request before a %s failure can be retried",
  async (why) => {
    const { herd, channel, store, launch } = await start();
    if (why === "rule") {
      herd.addRule({
        id: "r1",
        action: "deny",
        match: { command: "echo 0" },
        createdAt: "2026-11-04T00:00:00Z",
        createdBy: "owner",
      });
    } else {
      const original = channel.send.bind(channel);
      vi.spyOn(channel, "send").mockImplementation(async (view, opts) => {
        if (view.kind === "item") throw Error("unavailable");
        return original(view, opts);
      });
    }
    const a = await launch("archive");
    await a.turn;
    expect(a.retry("after-stop")).toEqual(["deny"]);
    expect(store.auditRows("request.closed").map((r) => r.data.reason)).toEqual([why]);
    expect(store.openItems()).toHaveLength(0);
    expect(channel.ofKind("item")).toHaveLength(0);
    expect(channel.ofKind("report")).toHaveLength(1);
    expect(channel.ofKind("report")[0]?.view.body).not.toContain("worker claims success");
  },
);

it("does not dispatch a second agent for a token already bound to a task", async () => {
  const { herd, channel, ctx, current, launch } = await start();
  const first = await launch("owner");
  const id = await current(first.taskId, "step 0");
  const request = ctx.following.get(first.taskId)?.request;
  expect(request?.active).toBe(true);
  await expect(
    herd.startTask(
      "mock",
      undefined,
      "duplicate",
      "duplicate",
      undefined,
      [],
      [],
      "herder",
      undefined,
      request,
    ),
  ).rejects.toThrow("no longer current");
  expect(herd.tasks()).toHaveLength(1);
  await channel.tap(id, "deny");
  await first.turn;
});

// E2E-LULU-ADMISSION. An owner may still be looking at the first permission card.
it("rejects Herder admission while stopping or waiting for desktop recovery", async () => {
  const { herd, ctx, launch, current } = await start();
  const run = await launch("one page");
  await current(run.taskId, "step 0");
  const host = herd["herderHost"]();
  const f = ctx.following.get(run.taskId)!;
  f.piShutdownUnrecorded = true;
  await expect(Promise.resolve(host.promptTask(run.taskId, "later"))).rejects.toThrow(
    /desktop owner/,
  );
  delete f.piShutdownUnrecorded;
  herd["runner"].stopDispatch();
  await expect(Promise.resolve(host.promptTask(run.taskId, "later"))).rejects.toThrow(/stopping/);
  expect(f.queue).toHaveLength(0);
});

it("acknowledges the specific queued turn without waiting for approval or completion", async () => {
  const { herd, ctx, launch, current } = await start();
  const run = await launch("one page");
  await current(run.taskId, "step 0");
  const host = herd["herderHost"]();
  const request = new OwnerRequest(ctx, "weixin");
  const receipt = await host.promptTask(run.taskId, "later", [], false, request);
  expect(receipt).toEqual({ taskId: run.taskId, status: "accepted" });
  expect(ctx.following.get(run.taskId)?.queue.map((q) => q.text)).toEqual(["later"]);
  await expect(host.promptTask(run.taskId, "duplicate", [], false, request)).rejects.toThrow(
    /current/,
  );
  expect(ctx.following.get(run.taskId)?.queue).toHaveLength(1);
  await herd.endTask(run.taskId, "cancelled by owner");
  expect(request.reason).toBe("cancel");
});

it("does not acknowledge a failed reopen even if the request has bound to a task", async () => {
  const { herd, ctx, launch, current } = await start();
  const run = await launch("one page");
  await current(run.taskId, "step 0");
  const f = ctx.following.get(run.taskId)!;
  let fail!: (error: Error) => void;
  f.reopening = new Promise<void>((_, reject) => {
    fail = reject;
  });
  const request = new OwnerRequest(ctx, "weixin");
  let settled = false;
  const pending = Promise.resolve(
    herd["herderHost"]().promptTask(run.taskId, "again", [], false, request),
  ).finally(() => {
    settled = true;
  });
  await Promise.resolve();
  const premature = settled;
  fail(Error("reopen failed"));
  await expect(pending).rejects.toThrow(/reopen failed/);
  expect(premature).toBe(false);
  expect(f.queue).toHaveLength(0);
  expect(request.reason).toBe("failed");
  delete f.reopening;
});

it("a late reopen cannot admit a timed out prompt or one for a changed pairing", async () => {
  const { herd, ctx, launch, current, clock } = await start();
  const run = await launch("one page");
  await current(run.taskId, "step 0");
  const f = ctx.following.get(run.taskId)!;
  const host = herd["herderHost"]();
  for (const reason of ["timeout", "binding"] as const) {
    const request = new OwnerRequest(ctx, "weixin");
    let resume!: () => void;
    f.reopening = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const pending = host.promptTask(run.taskId, "again", [], false, request);
    const rejected = expect(pending).rejects.toThrow(
      reason === "timeout" ? /timed out/ : /current/,
    );
    if (reason === "timeout") await clock.advance(10_000);
    else ctx.opts.binding.ownerId = "another";
    resume();
    await rejected;
    await Promise.resolve();
    expect(f.queue).toHaveLength(0);
    expect(request.reason).toBe(reason === "timeout" ? "failed" : "binding");
    delete f.reopening;
  }
});

it("a normal first turn records admission before the owner responds", async () => {
  const { herd, current, store } = await start();
  const id = await herd["herderHost"]().startTask("mock", undefined, "new page", "create the page");
  await current(id, "step 0");
  expect(store.auditRows("task.admitted")).toHaveLength(1);
  expect(store.openItems()).toHaveLength(1);
});
