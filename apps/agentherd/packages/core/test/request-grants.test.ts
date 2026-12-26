import { FakeChannel } from "@agentherd/channel-fake";
import { expect, it, vi } from "vitest";
import { FakeClock } from "../src/clock.ts";
import { type GrantPlan, RequestGrants } from "../src/request-grants.ts";

function fixture() {
  const channel = new FakeChannel();
  const clock = new FakeClock();
  let linked = true;
  const execute = vi.fn(async () => "完成 2 份，跳过 1 份");
  const plan: GrantPlan = {
    title: "整理报告",
    step: "仅新建归档目录",
    detail: "归档后从来源移走，同名跳过。",
    roots: [
      { path: "/reports/March files", use: "读取并移出", recursive: false },
      { path: "/archive", use: "新建目录并移入", recursive: true },
    ],
    modes: ["step", "folders"],
    execute,
  };
  const grants = new RequestGrants(channel, clock, () => linked, "owner");
  const answer = (target: string, action: string, from = "owner") =>
    grants.answer({ kind: "action", target, action, from });
  return {
    grants,
    channel,
    clock,
    plan,
    execute,
    answer,
    unlink: () => {
      linked = false;
    },
  };
}
it("consumes a complete version exactly once across surfaces", async () => {
  const { grants, channel, plan, execute, answer } = fixture();
  await grants.offer(plan);
  const card = channel.ofKind("item")[0]?.view;
  if (!card) throw Error("missing scope");
  expect(card.body).toContain("/reports/March files");
  expect(card.body).toContain("仅新建归档目录");
  expect(card.body).toContain("不含子目录");
  expect(card.options.map((o) => o.action)).toEqual(["grant-step", "grant-folders", "deny"]);
  for (const action of ["allow", "allow-all", "grant-machine", "grant-project"])
    await answer(card.itemId, action);
  await answer(card.itemId, "grant-folders", "stranger");
  expect(execute).not.toHaveBeenCalled();
  await Promise.all([answer(card.itemId, "grant-folders"), answer(card.itemId, "grant-step")]);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(execute.mock.calls[0]).toMatchObject(["folders", expect.any(AbortSignal)]);
  expect(channel.ofKind("text").map((m) => m.view.text)).toEqual(["完成 2 份，跳过 1 份"]);
});
it.each(["deny", "expire", "rebind", "shutdown"])(
  "rejects late approvals after %s",
  async (how) => {
    const { grants, channel, clock, plan, execute, answer, unlink } = fixture();
    await grants.offer(plan);
    const id = channel.ofKind("item")[0]?.view.itemId ?? "";
    if (how === "deny") await answer(id, "deny");
    if (how === "rebind") unlink();
    if (how === "expire") await clock.advance(5 * 60_000);
    if (how === "shutdown") grants.stop();
    await answer(id, "grant-folders");
    expect(execute).not.toHaveBeenCalled();
    expect(clock.pending()).toBe(0);
  },
);
it("a replacement retires the old card before checking the new scope", async () => {
  const { grants, channel, plan, execute, answer } = fixture();
  const second = vi.fn(async () => "done");
  const replacement = {
    ...plan,
    roots: [{ path: "/New Folder", use: "只读", recursive: false }],
    execute: second,
  };
  await grants.offer({ ...plan, revise: async () => replacement });
  const id = channel.ofKind("item")[0]?.view.itemId ?? "";
  await grants.answer({
    kind: "action",
    from: "owner",
    action: "grant-revise",
    target: id,
    text: "/New Folder",
  });
  await answer(id, "grant-folders");
  expect(execute).not.toHaveBeenCalled();
  expect(second).not.toHaveBeenCalled();
  const card = channel.ofKind("item").at(-1)?.view;
  expect(card?.body).toContain("/New Folder");
  expect(card?.body).not.toContain("/archive");
  await answer(card?.itemId ?? "", "grant-step");
  expect(second).toHaveBeenCalledTimes(1);
});
it("never sends actionable truncated or redacted descriptions", async () => {
  const { grants, channel, plan } = fixture();
  await expect(grants.offer({ ...plan, detail: "x".repeat(3000) })).rejects.toThrow();
  expect(channel.ofKind("item")).toHaveLength(0);
});

it.each(["rebind", "shutdown", "expire", "revoke"])(
  "does not dispatch after %s during an awaited card close",
  async (how) => {
    const { grants, channel, clock, plan, execute, answer, unlink } = fixture();
    await grants.offer(plan);
    const pending = channel.ofKind("item")[0]?.view.itemId ?? "";
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(channel, "update").mockImplementationOnce(() => gate);
    const started = answer(pending, "grant-folders");
    if (how === "rebind") unlink();
    if (how === "shutdown") grants.stop();
    if (how === "expire") await clock.advance(300001);
    if (how === "revoke") expect(await grants.revoke(pending.slice(6, 14))).toBe(true);
    release();
    await started;
    expect(execute).not.toHaveBeenCalled();
    expect(clock.pending()).toBe(0);
  },
);

it("revokes only the named pending grant and never revives it", async () => {
  const { grants, channel, plan, execute, answer, clock } = fixture();
  await grants.offer(plan);
  await grants.offer(plan);
  const [first, other] = channel.ofKind("item").map((m) => m.view.itemId);
  if (!first || !other) throw Error("missing scope");
  const code = first.slice(6, 14).toUpperCase();
  expect(channel.ofKind("item")[0]?.view.body).toContain("撤销授权 " + code.toLowerCase());
  expect(await grants.revoke(code.slice(1))).toBe(false);
  expect(await grants.revoke(code)).toBe(true);
  expect(await grants.revoke(code)).toBe(false);
  await answer(first, "grant-folders");
  expect(execute).not.toHaveBeenCalled();
  await answer(other, "grant-step");
  expect(execute).toHaveBeenCalledExactlyOnceWith("step", expect.any(AbortSignal));
  expect(clock.pending()).toBe(0);
});

it.each(["revoke", "timeout", "shutdown"])("stops later work on %s after dispatch", async (how) => {
  const { grants, channel, plan, answer, clock } = fixture();
  let start = (_signal: AbortSignal) => {};
  const started = new Promise<AbortSignal>((resolve) => {
    start = resolve;
  });
  await grants.offer({
    ...plan,
    execute: async (_mode, signal) => {
      start(signal);
      return new Promise<string>((resolve) => {
        signal.addEventListener("abort", () => resolve("已停止，剩余文件未处理。"), { once: true });
      });
    },
  });
  const id = channel.ofKind("item")[0]?.view.itemId ?? "";
  const running = answer(id, "grant-folders");
  const signal = await started;
  expect(signal.aborted).toBe(false);
  if (how === "timeout") await clock.advance(300000);
  if (how === "shutdown") grants.stop();
  if (how === "revoke") expect(await grants.revoke(id.slice(6, 14))).toBe(true);
  expect(signal.aborted).toBe(true);
  expect(await grants.revoke(id.slice(6, 14))).toBe(false);
  await running;
  expect(clock.pending()).toBe(0);
});

it("does not offer an out-of-scope mode even if a planner supplies one", async () => {
  const { grants, plan, channel } = fixture();
  await expect(grants.offer({ ...plan, modes: ["machine" as never] })).rejects.toThrow();
  expect(channel.ofKind("item")).toHaveLength(0);
});

it("never mixes a test with a generic approval or a remembered choice", async () => {
  const { grants, plan, channel, answer, execute } = fixture();
  const task: GrantPlan = { ...plan, task: "machine", modes: ["machine"] };
  for (const modes of [["step"], ["restricted"], ["machine", "folders"]] as const)
    await expect(grants.offer({ ...task, modes })).rejects.toThrow();
  await expect(grants.offer({ ...task, revise: async () => plan })).rejects.toThrow();
  await grants.offer(task);
  const card = channel.ofKind("item").at(-1)?.view;
  if (!card) throw Error("missing test decision");
  expect(card.risk).toBe("high");
  expect(card.options.map((o) => o.action)).toEqual(["grant-machine", "deny"]);
  for (const action of ["allow", "grant-folders", "grant-project", "grant-restricted"])
    await answer(card.itemId, action);
  await answer(card.itemId, "grant-machine", "someone else");
  expect(execute).not.toHaveBeenCalled();
  await Promise.all([answer(card.itemId, "grant-machine"), answer(card.itemId, "grant-machine")]);
  expect(execute).toHaveBeenCalledExactlyOnceWith("machine", expect.any(AbortSignal));
  expect(channel.ofKind("text")).toHaveLength(1);
});

it("a test decision cannot survive expiry, a new process or a different link", async () => {
  for (const end of ["time", "restart", "binding"]) {
    const { grants, plan, channel, clock, answer, execute, unlink } = fixture();
    await grants.offer({ ...plan, task: "restricted", modes: ["restricted"] });
    const id = channel.ofKind("item")[0]?.view.itemId ?? "";
    if (end === "time") await clock.advance(300000);
    if (end === "binding") unlink();
    if (end === "restart") grants.stop();
    await answer(id, "grant-restricted");
    expect(execute).not.toHaveBeenCalled();
    expect(clock.pending()).toBe(0);
  }
});

it("a comparison cannot smuggle a second durable root or grant another operation", async () => {
  const { grants, plan, execute, channel } = fixture();
  const root = { path: "/project", use: "project", recursive: true };
  const pair = { target: "/project/title.md", reference: "/design/reference.txt" };
  const compare: GrantPlan = {
    ...plan,
    roots: [root],
    modes: ["step", "project"],
    comparison: pair,
  };
  for (const change of [
    { modes: ["project"] },
    { modes: ["step", "project", "machine"] },
    { modes: ["step", "folders"] },
    { revise: async () => plan },
    { edit: async () => ({ changed: true, summary: "" }) },
    { roots: [root, { ...root, path: "/design" }] },
    { comparison: { ...pair, reference: "/project/other.md" } },
    { comparison: { ...pair, reference: "/outside/../project/title.md" } },
    { comparison: { ...pair, target: "/project-copy/title.md" } },
  ] satisfies Partial<GrantPlan>[]) {
    await expect(grants.offer({ ...compare, ...change })).rejects.toThrow();
  }
  expect(execute).not.toHaveBeenCalled();
  expect(channel.ofKind("item")).toEqual([]);
});
