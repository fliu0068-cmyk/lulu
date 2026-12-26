// E2E-LULU-PROJECT-TESTS runs the signed binaries. These cases pin dispatch order.
import { beforeEach, expect, it, vi } from "vitest";
import { inspectTest, runTestStep } from "../src/macos-exec.ts";
import { testPlanner } from "../src/task-exec.ts";

vi.mock("../src/macos-exec.ts", () => ({
  inspectTest: vi.fn(),
  runTestStep: vi.fn(),
}));

const inspect = vi.mocked(inspectTest);
const step = vi.mocked(runTestStep);
const prepare = testPlanner({ launcher: "helper", node: "node", home: "/home" });
const install = "安装依赖并测试「/local/example/project」";
const restricted = "运行受限测试「/local/example/project/a.test.cjs」";
const success = { started: true, code: 0 };
beforeEach(() => {
  inspect.mockReset().mockResolvedValue(["project", "node", "cache", "sandbox", "entry"]);
  step.mockReset().mockResolvedValue(success);
});

it("only dispatches the selected plan, no shell fragments or extra roots", async () => {
  for (const text of [
    install + " && run",
    restricted + "只读「/other/module.cjs」",
    restricted + "缓存「/home/.hidden」",
    "安装依赖并测试「/local/../other」",
  ]) {
    await expect(prepare(text, () => true)).rejects.toThrow();
  }
  expect(inspect).not.toHaveBeenCalled();
  const plan = await prepare(restricted, () => true);
  expect(plan.modes).toEqual(["restricted"]);
  await plan.execute("machine", new AbortController().signal);
  expect(step).not.toHaveBeenCalled();
  await plan.execute("restricted", new AbortController().signal);
  expect(step).toHaveBeenCalledTimes(1);
  expect(step.mock.calls[0]?.[1].action).toBe("restricted");
});
it.each(["lost", "revoked", "unknown", "failure", "exception", "policy-error"])(
  "does not start a test after %s during installation",
  async (why) => {
    let active = true;
    const controller = new AbortController();
    const plan = await prepare(install, () => {
      if (!active && why === "policy-error") throw Error("internal policy");
      return active;
    });
    step.mockImplementationOnce(async () => {
      if (why === "lost" || why === "policy-error") active = false;
      if (why === "revoked") controller.abort();
      if (why === "unknown") return { started: true, code: null };
      if (why === "failure") return { started: true, code: 42 };
      if (why === "exception") throw Error("internal detail");
      return success;
    });
    const summary = await plan.execute("machine", controller.signal);
    expect(step).toHaveBeenCalledTimes(1);
    expect(summary).not.toContain("internal detail");
    expect(summary).toContain(why === "exception" ? "结果未确认" : "测试未启动");
    if (why === "policy-error") {
      expect(summary).toContain("安装正常退出");
      expect(summary).not.toMatch(/安装结果未确认|internal policy/);
    }
    expect(summary).not.toContain("项目测试通过");
    const next = await prepare(install, () => true);
    const completed = await next.execute("machine", new AbortController().signal);
    expect(completed).toContain("项目测试正常退出");
    expect(completed).toContain("未核实脚本中的断言");
    expect(completed).toContain("项目「project」");
    expect(completed).not.toMatch(/通过|local\/example/);
    expect(step.mock.calls.map((call) => call[1].action)).toEqual(["install", "install", "test"]);
  },
);

it("distinguishes a failed install from a missing test result and a failed assertion", async () => {
  const run = async () =>
    (await prepare(install, () => true)).execute("machine", new AbortController().signal);
  step.mockRejectedValueOnce(Error("sensitive install details"));
  expect(await run()).toMatch(/安装结果未确认.*\n测试未启动/);
  step.mockResolvedValueOnce(success).mockRejectedValueOnce(Error("private test details"));
  const missing = await run();
  expect(missing).toMatch(/安装正常退出.*\n项目测试结果未确认/);
  expect(missing).not.toMatch(/通过|未启动|private/);
  step.mockResolvedValueOnce(success).mockResolvedValueOnce({ started: true, code: 3 });
  expect(await run()).toMatch(/安装正常退出.*\n项目测试未通过（退出码 3）/);
});

it("limits a module revision to its own decision and pins the retained files", async () => {
  inspect.mockResolvedValueOnce(["project", "node", "project", "sandbox", "entry"]);
  const first = await prepare(restricted, () => true);
  const other = "/local/separate folder/helper.cjs";
  const select = "只读「" + other + "」缓存「/local/example/project」";
  await expect(first.revise!(select, "cache")).rejects.toThrow();
  inspect.mockResolvedValueOnce(["project", "node", "project", "sandbox", "entry", "mod", "dir"]);
  const revised = await first.revise!(select, "inputs");
  expect(revised.restrictedInputs).toBeUndefined();
  expect(revised.roots.filter((r) => r.file).map((r) => r.path)).toEqual([
    "/local/example/project/a.test.cjs",
    other,
  ]);
  for (const index of [0, 1, 2, 3, 4, 5, 6]) {
    const ids = ["project", "node", "project", "sandbox", "entry", "mod", "dir"];
    ids[index] = "changed";
    inspect.mockResolvedValueOnce(ids);
    await expect(revised.revise!(select, "inputs")).rejects.toThrow();
  }
  expect(step).not.toHaveBeenCalled();
});

it("checks the final external paths against policy and never forwards them to a machine run", async () => {
  const denied = "/local/other/shared.cjs";
  const plan = await prepare(restricted, (paths) => !paths.includes(denied));
  await expect(
    plan.revise!("只读「" + denied + "」缓存「/local/cache」", "inputs"),
  ).rejects.toThrow();
  for (const supplied of [
    "只读「/local/.hidden/shared.cjs」缓存「/local/cache」",
    "只读「/local/other/secret.cjs」缓存「/local/cache」",
    "只读「/local/other/../shared.cjs」缓存「/local/cache」",
    "只读「/local/other/shared.cjs」缓存「/local/cache」然后安装依赖",
    "不读模块缓存「/local/cache」只读「/local/other/shared.cjs」",
  ])
    await expect(plan.revise!(supplied, "inputs")).rejects.toThrow();
  expect(inspect).toHaveBeenCalledOnce();
  expect(step).not.toHaveBeenCalled();
});
