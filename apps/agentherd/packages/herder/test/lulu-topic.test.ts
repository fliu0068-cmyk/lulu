import { Store } from "@agentherd/core";
import { expect, it } from "vitest";
import { isTopic, topic } from "../src/lulu-topic.ts";

it("keeps scoped context and learns a reviewed, reversible workflow", async () => {
  const db = Store.open(":memory:");
  const calls: string[] = [];
  const run = (s: string) =>
    topic(
      db.memory,
      s,
      async (system, user) => {
        calls.push(user);
        return system.includes("提炼")
          ? "定位冲突再列建议"
          : JSON.stringify({ answer: "保留悬念", summary: "已定结尾，待改开头" });
      },
      () => true,
    );
  try {
    await run("/话题 短剧 第一集失踪");
    await run("/话题 其他 隔离材料");
    expect(isTopic("继续昨天那个短剧项目")).toBe(true);
    expect(await run("继续昨天那个短剧项目")).toBe("保留悬念");
    expect(await run("/查看话题 短剧")).toContain("已定结尾");
    await run("/续聊 短剧 接着说");
    expect(calls[1]).toContain("第一集失踪");
    expect(calls[1]).toContain("保留悬念");
    expect(calls.join("")).not.toContain("隔离材料");
    expect(await run("/话题列表")).toContain("短剧");
    const draft = await run("/学习流程 短剧");
    expect(await run("/流程列表")).toContain("暂无");
    expect(await run("/确认流程 短剧 stale")).toContain("不匹配");
    const command = draft.match(/\/确认流程 短剧 \S+/u)?.[0] ?? "";
    expect(await run(command)).toContain("已保存");
    expect(await run(command)).toContain("没有待确认");
    await run("/保存流程 短剧 新版");
    expect(await run("/恢复流程 短剧")).toContain("已保存");
    expect(await run("/查看流程 短剧")).toBe("定位冲突再列建议");
    expect(await run("按上次的短剧方法，新的剧本")).toContain("已保留");
    expect(calls.at(-1)).not.toContain("失踪");
    expect(await run("/查看话题 短剧")).toContain("已定结尾");
    expect(await run("/技能列表")).toContain("营销");
    expect(await run("/用技能 营销 产品")).toBe("保留悬念");
    expect(calls.at(-1)).toContain("卖点证据");
    expect(await run("/删除话题 短剧")).toContain("已删除");
    expect(await run("继续短剧项目")).toContain("没有找到");
  } finally {
    db.close();
  }
});

it("only retrieves preferences for the selected name and clears them", async () => {
  const db = Store.open(":memory:");
  const seen: string[] = [];
  const run = (s: string) =>
    topic(
      db.memory,
      s,
      async (_, user) => {
        seen.push(user);
        return "完成";
      },
      () => true,
    );
  try {
    expect(isTopic("这次分析短剧时，请标注转折")).toBe(false);
    expect(isTopic("以后分析短剧时，请标注转折")).toBe(true);
    expect(await run("以后分析短剧时，请标注转折")).toContain("已记住");
    expect(await run("/查看偏好 短剧")).toBe("标注转折");
    await run("/用技能 营销 材料");
    await run("/用技能 短剧 材料");
    await run("/删除偏好 短剧");
    await run("/用技能 短剧 材料");
    expect(seen[0]).not.toContain("标注转折");
    expect(seen[1]).toContain("标注转折");
    expect(seen[2]).not.toContain("标注转折");
  } finally {
    db.close();
  }
});
