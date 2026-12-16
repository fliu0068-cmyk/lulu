import { expect, it } from "vitest";
import { natural } from "../src/lulu-natural.ts";

it("previews relative dates and requires a one-time profile-specific confirmation", () => {
  const ask = (s: string, h = "a") => natural(h, s, "2026-12-31", () => []);
  expect(ask("我下个月要面试，帮我安排一下")?.reply).toContain("2027-01-31");
  expect(ask("确认目标", "b")?.cmd).toBeUndefined();
  expect(ask("确认目标")?.cmd).toBe("新增 2027-01-31 12 20 面试");
  expect(ask("确认目标")?.cmd).toBeUndefined();
  ask("新增目标 写作，明天，共三份，每份二十分钟");
  expect(ask("确认目标")?.cmd).toBe("新增 2027-01-01 3 20 写作");
  expect(ask("帮我取消订阅")).toBeUndefined();
});
it("uses exact labels, versioned changes and local queries", () => {
  const ask = (s: string) =>
    natural("test", s, "2026-12-01", () => [
      {
        title: "面试",
        id: 2,
        state: "进行中",
        version: 3,
        done: 0,
        due: "2027-01-01",
        minutes: 20,
        total: 12,
      },
    ]);
  for (const [line, cmd] of [
    ["面试今天完成了两份", "记录 2 3 2"],
    ["暂停面试", "暂停 2 3"],
    ["把面试延期到明天", "改期 2 3 2026-12-02"],
  ]) {
    expect(ask(line)?.reply).toContain("草稿");
    expect(ask("确认目标")?.cmd).toBe(cmd);
  }
  expect(ask("复盘面试")?.cmd).toBe("复盘 2");
  expect(ask("查看我的目标")?.cmd).toBe("列表");
});
