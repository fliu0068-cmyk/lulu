import { Store } from "@agentherd/core";
import { expect, it } from "vitest";
import { isTopic, topic, topicUsesModel } from "../src/lulu-topic.ts";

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
    expect(await run("/用技能 营销 产品")).toMatch(/^保留悬念\n自检「营销」/u);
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

it("grounds work facts and applies them only to matching work", async () => {
  const store = Store.open(":memory:");
  const inputs: string[] = [];
  const run = (message: string) =>
    topic(
      store.memory,
      message,
      async (_, user) => {
        inputs.push(user);
        return user.startsWith("{")
          ? "分析结果"
          : JSON.stringify({ evidence: ["短剧出海", "东南亚市场", "英文素材我一般不太喜欢直译"] });
      },
      () => true,
    );
  try {
    const intro = "最近一直在搞短剧出海，主要做东南亚市场。英文素材我一般不太喜欢直译。";
    expect(isTopic(intro)).toBe(true);
    expect(await run(intro)).toContain("东南亚");
    expect(await run("我的短剧目标市场是哪里？")).toContain("东南亚");
    await run("我做短剧时更喜欢标出冲突");
    await run("/用技能 短剧 材料");
    expect(inputs.at(-1)).toContain("标出冲突");
    expect(inputs.at(-1)).toContain("不太喜欢直译");
    await run("/用技能 营销 材料");
    expect(inputs.at(-1)).not.toContain("东南亚");
    expect(await run("最近在做短剧出海，主要做日本市场。")).toContain("未修改");
    expect(await run("/查看工作记忆 短剧")).toContain("东南亚");
    await run("/工作记忆 短剧 目标市场改为日本");
    expect(await run("/查看工作记忆 短剧")).not.toContain("东南亚");
    await run("/删除工作记忆 短剧");
    expect(await run("/查看工作记忆 短剧")).toContain("暂无");
    for (const s of [
      "我最近在做短剧，主要面向哪个市场？",
      "最近在做短剧，主要面向客户甲",
      "这次分析短剧，按五步来做",
      "他说以后分析短剧，按五步来做",
      "最近在做短剧，主要做国内市场，不要记住",
    ])
      expect(isTopic(s)).toBe(false);
  } finally {
    store.close();
  }
});

it("does not restore stale context or a deleted method when a concurrent edit wins", async () => {
  const db = Store.open(":memory:");
  const run = (s: string) =>
    topic(
      db.memory,
      s,
      async () => "回复",
      () => true,
    );
  try {
    await run("/话题 甲 第一份");
    const result = await topic(
      db.memory,
      "接着聊，内容是什么",
      async () => {
        await run("/话题 乙 第二份");
        return "过期";
      },
      () => true,
    );
    expect(result).toContain("已变化");
    await run("/删除话题 乙");
    expect(await run("接着聊")).toContain("没有可续聊");
    await run("/保存流程 默认 旧流程");
    await run("以后分析短剧，按照钩子、情绪曲线、付费卡点三个维度分析。");
    expect(await run("/查看流程 短剧")).toContain("情绪曲线");
    expect(await run("按上次的方法分析这个剧本")).toContain("请把");
    await run("/删除流程 短剧");
    expect(await run("按上次的方法，开场")).toContain("已删除");
  } finally {
    db.close();
  }
});

it("does not pass off an invented quote as the owner's script", async () => {
  const db = Store.open(":memory:");
  try {
    const answer = await topic(
      db.memory,
      "/用技能 短剧 雨夜捡到一封信",
      async () => JSON.stringify({ answer: "建议突出悬念", quote: "虚构台词" }),
      () => true,
    );
    expect(answer).toContain("材料摘录：雨夜捡到一封信");
    expect(answer).not.toContain("虚构台词");
    expect(answer).toContain("模型生成");
  } finally {
    db.close();
  }
});

it("routes named analysis through the same topic, budget and workflow handlers", async () => {
  const db = Store.open(":memory:");
  const calls: string[] = [];
  const run = (text: string) =>
    topic(
      db.memory,
      text,
      async (_, payload) => {
        calls.push(payload);
        return "建议";
      },
      () => true,
    );
  try {
    for (const text of [
      "不要用营销技能分析：稿件",
      "他说用剧评流程分析：正文",
      "如果用短剧技能分析：文案",
      "用营销技能分析可以吗？",
    ])
      expect(isTopic(text)).toBe(false);
    for (const text of [
      "用剧评流程分析 文件示例.pdf 第2页",
      "用营销技能分析：",
      "用未知技能分析：正文",
    ]) {
      expect(isTopic(text)).toBe(true);
      expect(topicUsesModel(text)).toBe(false);
      await run(text);
    }
    const exportRequest = "用剧评流程分析示例.pdf第2页，导出为评审.docx";
    expect(topicUsesModel(exportRequest)).toBe(false);
    expect(await run(exportRequest)).toContain("/流程文件 示例.pdf 剧评 2 导出 评审.docx");
    expect(await run("按照剧评流程分析 示例.pdf 第2页")).toContain("/流程文件 示例.pdf 剧评 2");
    expect(await run("用剧评流程分析 示例.pdf 第2页")).toContain("/流程文件 示例.pdf 剧评 2");
    expect(await run("用剧评流程分析：未保存")).toContain("没有找到");
    expect(calls).toHaveLength(0);
    await run("/保存流程 剧评 找出冲突");
    for (const text of [
      "帮我分析短剧剧本：第一集\n开头",
      "请用营销技能分析：新品",
      "按剧评流程处理：/删除流程 剧评",
    ]) {
      expect(isTopic(text)).toBe(true);
      expect(topicUsesModel(text)).toBe(true);
      await run(text);
    }
    expect(calls.map((x) => JSON.parse(x).input)).toEqual([
      "第一集\n开头",
      "新品",
      "/删除流程 剧评",
    ]);
    expect(JSON.parse(calls[2] ?? "").flow).toBe("找出冲突");
    expect(await run("/查看流程 剧评")).toContain("找出冲突");
  } finally {
    db.close();
  }
});

it("fans out independent skills, then joins the successful results in order", async () => {
  const db = Store.open(":memory:");
  try {
    let active = true;
    const calls: string[] = [];
    let running = 0,
      peak = 0;
    const run = (s: string) =>
      topic(
        db.memory,
        s,
        async (system, body) => {
          calls.push(body);
          const input = JSON.parse(body);
          if (input.reviews) {
            expect(input.reviews.map((r: { name: string }) => r.name)).toEqual(["短剧", "营销"]);
            return "先改开头";
          }
          peak = Math.max(peak, ++running);
          await Promise.resolve();
          running--;
          if (system.includes("岗位要求")) throw Error("private failure");
          return system.includes("反转") ? "场景" : "受众";
        },
        () => active,
      );
    for (const text of ["/联合分析 短剧+短剧 内容", "/联合分析 未知+营销 内容", "/联合分析"])
      expect(await run(text)).toContain("用法");
    expect(calls).toHaveLength(0);
    const line = "从短剧和营销两个角度分析：合成剧本";
    expect(isTopic(line) && topicUsesModel(line)).toBe(true);
    expect(await run(line)).toContain("综合建议 · 先改开头");
    expect(peak).toBe(2);
    expect(calls).toHaveLength(3);
    expect(await run("联合分析：只有一个剧本")).toContain("用法");
    expect(calls).toHaveLength(3);
    expect(await run("联合分析：短剧剧本如何投放")).toContain("综合建议");
    const partial = await run("/联合分析 短剧+求职+营销 材料");
    expect(partial).toContain("求职 · 未取得结果");
    expect(partial).not.toContain("private failure");
    expect(await run("/联合分析 求职+营销 材料")).toContain("未生成综合建议");
    const learned = db.memory.list();
    expect(learned.length).toBeGreaterThan(0);
    expect(learned.every((r) => r.sourceRef === "lulu:quality")).toBe(true);
    expect(JSON.stringify(learned)).not.toContain("合成剧本");
    const stale = run(line);
    active = false;
    expect(await stale).toContain("连接已变化");
    expect(db.memory.list()).toEqual(learned);
  } finally {
    db.close();
  }
});

it("keeps only confirmed corrections for matching skills, including joint reviews", async () => {
  const db = Store.open(":memory:");
  const seen: string[] = [];
  const run = (s: string) =>
    topic(
      db.memory,
      s,
      async (_, user) => {
        seen.push(user);
        return "建议";
      },
      () => true,
    );
  const confirm = (s: string) => s.match(/\/确认经验 营销 \S+/u)?.[0] ?? "";
  try {
    const natural = "上次的营销，下次先列证据";
    expect(isTopic(natural)).toBe(true);
    expect(topicUsesModel(natural)).toBe(false);
    const first = confirm(await run(natural));
    const second = confirm(await run("/复盘 营销 不夸大卖点"));
    expect(await run(first)).toContain("没有匹配");
    await run("/用技能 营销 内容");
    expect(seen.at(-1)).not.toContain("夸大");
    expect(await run(second)).toContain("已保存");
    expect(await run(second)).toContain("没有匹配");
    await run("/联合分析 短剧+营销 剧本");
    expect(seen[1]).not.toContain("夸大");
    expect(seen[2]).toContain("不夸大卖点");
    for (const rule of ["列证据", "标注受众", "区分假设"])
      await run(confirm(await run("/复盘 营销 " + rule)));
    expect(await run("/查看经验 营销")).not.toContain("夸大");
    await run("/用技能 营销 内容");
    expect(JSON.parse(seen.at(-1) ?? "").lessons).toEqual(["区分假设", "标注受众", "列证据"]);
    await run("/删除经验 营销");
    await run("/用技能 营销 内容");
    expect(seen.at(-1)).not.toContain("列证据");
  } finally {
    db.close();
  }
});

it("checks delivery, reuses only matching requirements and forgets automatically derived guidance", async () => {
  const db = Store.open(":memory:");
  const sent: string[] = [];
  let reply = "没有细节的回复";
  const run = (s: string) =>
    topic(
      db.memory,
      s,
      async (_, input) => {
        sent.push(input);
        return reply;
      },
      () => true,
    );
  try {
    await run("/保存流程 月报 列风险和证据，5字以内");
    expect(await run("/用流程 月报 私人材料")).toMatch(/超过规定字数.*风险.*证据/u);
    expect(await run("/查看经验 月报")).toContain("自动自检");
    await run("/用流程 月报 第二份材料");
    expect(JSON.parse(sent.at(-1) ?? "").qualityChecks).toHaveLength(3);
    expect(sent.at(-1)).not.toContain("私人材料");
    expect(db.memory.list({ kinds: ["experience"] })).toHaveLength(3);
    await run("/用技能 求职 岗位说明");
    expect(sent.at(-1)).not.toContain("按本次字数");
    await run("/保存流程 月报 不要列风险，只看进度");
    expect(await run("/用流程 月报 新材料")).toBe(reply);
    expect(JSON.parse(sent.at(-1) ?? "").qualityChecks).toBeUndefined();
    await run("/恢复流程 月报");
    reply = "风险证据";
    expect(await run("/用流程 月报 内容")).toBe(reply);
    expect(JSON.parse(sent.at(-1) ?? "").qualityChecks).toHaveLength(3);
    await run("/删除经验 月报");
    await run("/用流程 月报 再次");
    expect(JSON.parse(sent.at(-1) ?? "").qualityChecks).toBeUndefined();
  } finally {
    db.close();
  }
});
