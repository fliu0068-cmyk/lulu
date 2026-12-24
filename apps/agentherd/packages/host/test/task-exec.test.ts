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
it.each(["lost", "revoked", "unknown", "failure", "exception"])(
  "does not start a test after %s during installation",
  async (why) => {
    let active = true;
    const controller = new AbortController();
    const plan = await prepare(install, () => active);
    step.mockImplementationOnce(async () => {
      if (why === "lost") active = false;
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
    expect(summary).not.toContain("项目测试通过");
    const next = await prepare(install, () => true);
    expect(await next.execute("machine", new AbortController().signal)).toContain("项目测试通过");
    expect(step.mock.calls.map((call) => call[1].action)).toEqual(["install", "install", "test"]);
  },
);
