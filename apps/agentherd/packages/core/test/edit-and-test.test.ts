import { FakeChannel } from "@agentherd/channel-fake";
import { expect, it, vi } from "vitest";
import { FakeClock } from "../src/clock.ts";
import { editAndTest, prepareSequence } from "../src/edit-and-test.ts";
import { type GrantPlan, type PrepareGrant, RequestGrants } from "../src/request-grants.ts";

const root = "/work/my project";
const file = root + "/docs/intro.md";
const text = "修改文案「" + file + "」把「from」改为「to」，然后安装依赖并测试「" + root + "」";
const identity = "7:42:12:0";

function fixture() {
  let linked = true;
  const clock = new FakeClock();
  const channel = new FakeChannel();
  const grants = new RequestGrants(channel, clock, () => linked, "owner");
  const current = vi.fn(async () => true);
  const edit = vi.fn(async (_signal: AbortSignal) => ({ changed: true, summary: "已写入" }));
  const run = vi.fn(async () => "命令结束");
  const files: PrepareGrant = async (_text, _check, project) => ({
    title: "edit",
    step: "from to",
    detail: "one",
    roots: [{ path: file, file: true, recursive: false, use: "edit" }],
    modes: ["step"],
    ...(project ? { project } : {}),
    edit,
    execute: async () => {
      throw Error("Unstructured edit");
    },
  });
  files.projectIdentity = async () => identity;
  const machine: GrantPlan = {
    title: "machine",
    step: "npm install and npm test",
    detail: "account access",
    roots: [{ path: root, recursive: true, use: "start" }],
    modes: ["machine"],
    task: "machine",
    machineInputs: { root, identity, install: true, current },
    execute: run,
  };
  const request = editAndTest(text);
  if (!request) throw Error("Missing sequence");
  const prepare = () =>
    prepareSequence(
      request,
      files,
      async () => machine,
      () => linked,
      () => linked,
    );
  const offer = async () => {
    await grants.offer(await prepare());
    const card = channel.ofKind("item").at(-1)?.view;
    if (!card) throw Error("Missing combined choice");
    expect(card.risk).toBe("high");
    return card.itemId;
  };
  const answer = (target: string, action: string) =>
    grants.answer({ kind: "action", from: "owner", target, action });
  const reports = () => channel.ofKind("text").map((m) => m.view.text);
  return {
    clock,
    channel,
    grants,
    machine,
    files,
    edit,
    run,
    current,
    prepare,
    offer,
    answer,
    reports,
    detach: () => {
      linked = false;
    },
  };
}

it("recognizes only a full instruction containing one edit and one named project", () => {
  expect(editAndTest(text)).toMatchObject({ file, root, install: true });
  expect(editAndTest(text.replace("安装依赖并测试", "整机运行测试"))?.install).toBe(false);
  for (const input of [
    text + " and publish",
    "approve " + text,
    text + text,
    text.replace("，然后", ""),
    text.replace("安装依赖并测试", "运行受限测试"),
    text.replace("「from」", "「x」「y」"),
  ])
    expect(editAndTest(input)).toBeUndefined();
  expect(() => editAndTest(text.replace(file, root + " 2/intro.md"))).toThrow();
});

it("requires the selected root, machine scope, operation and identity from both helpers", async () => {
  for (const change of ["action", "state", "mode", "root", "identity", "other", "missing"]) {
    const f = fixture();
    const observed = f.machine.machineInputs;
    if (!observed) throw Error("Missing observations");
    if (change === "action") observed.install = false;
    if (change === "state") delete f.machine.machineInputs;
    if (change === "mode") f.machine.modes = ["step", "machine"];
    if (change === "root") observed.root = "/other";
    if (change === "identity") observed.identity = "8:42:13:1";
    if (change === "other") f.machine.task = "restricted";
    if (change === "missing") delete f.files.projectIdentity;
    await expect(f.prepare()).rejects.toThrow();
    expect(f.edit).not.toHaveBeenCalled();
    expect(f.run).not.toHaveBeenCalled();
  }
});

it("cannot attach persistence, a cache revision or a wider set of choices to a sequence", async () => {
  const f = fixture();
  const plan = await f.prepare();
  for (const modes of [
    ["machine"],
    ["machine", "step"],
    ["step", "machine", "project"],
    ["step", "folders"],
    ["step", "machine", "restricted"],
  ] as const)
    await expect(f.grants.offer({ ...plan, modes })).rejects.toThrow();
  await expect(f.grants.offer({ ...plan, revise: async () => plan })).rejects.toThrow();
  await expect(f.grants.offer({ ...plan, project: { root, identity } })).rejects.toThrow();
  await expect(f.grants.offer({ ...plan, roots: f.machine.roots })).rejects.toThrow();
  expect(f.channel.ofKind("item")).toEqual([]);
});

it("cannot consume an edit-only choice a second time as a machine decision", async () => {
  const f = fixture();
  const id = await f.offer();
  await Promise.all([f.answer(id, "grant-step"), f.answer(id, "grant-machine")]);
  expect(f.edit).toHaveBeenCalledOnce();
  expect(f.run).not.toHaveBeenCalled();
  expect(f.current).not.toHaveBeenCalled();
  expect(f.reports()).toEqual(["已写入\n仅允许本步，安装和测试未启动。"]);
  expect(f.clock.pending()).toBe(0);
});

it.each(["timeout", "disconnect", "shutdown", "revoked"])(
  "cancels before editing when a pending snapshot returns after %s",
  async (why) => {
    const f = fixture();
    const id = await f.offer();
    let resume = () => {};
    const hold = new Promise<boolean>((resolve) => {
      resume = () => resolve(true);
    });
    f.current.mockImplementationOnce(() => hold);
    const done = f.answer(id, "grant-machine");
    await vi.waitFor(() => expect(f.current).toHaveBeenCalledOnce());
    if (why === "timeout") await f.clock.advance(300_000);
    if (why === "disconnect") f.detach();
    if (why === "shutdown") f.grants.stop();
    if (why === "revoked") await f.grants.revokeOnly();
    resume();
    await done;
    await f.answer(id, "grant-machine");
    expect(f.edit).not.toHaveBeenCalled();
    expect(f.run).not.toHaveBeenCalled();
    expect(f.clock.pending()).toBe(0);
  },
);

it("an inconclusive write cannot trigger installation, even with a success-looking note", async () => {
  const f = fixture();
  f.edit.mockResolvedValueOnce({ changed: false, summary: "已修改 1 处" });
  await f.answer(await f.offer(), "grant-machine");
  f.edit.mockRejectedValueOnce(Error("Lost after swap"));
  await f.answer(await f.offer(), "grant-machine");
  expect(f.reports()).toEqual([
    "已修改 1 处\n安装和测试未启动。",
    "文案修改结果未确认，请核对文件。安装和测试未启动。",
  ]);
  expect(f.run).not.toHaveBeenCalled();
});

it("keeps the confirmed write in one result when the test helper disconnects", async () => {
  const f = fixture();
  const id = await f.offer();
  f.run.mockRejectedValueOnce(Error("Disconnected"));
  await f.answer(id, "grant-machine");
  await f.answer(id, "grant-machine");
  expect(f.edit).toHaveBeenCalledOnce();
  expect(f.run).toHaveBeenCalledOnce();
  expect(f.reports()).toEqual(["已写入\n项目命令结果未确认，已停止后续步骤，未自动重试。"]);
});
