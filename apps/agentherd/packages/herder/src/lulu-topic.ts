import type { MemoryStore } from "@agentherd/core";

const templates = new Map([
  ["短剧", "按集提取人物目标、阻力和反转，标注情绪曲线与结尾钩子，引用原文并给出三条修改建议。"],
  ["营销", "区分事实与假设，分析受众、使用场景、卖点证据和风险，给三个开场及验证指标。"],
  ["小游戏", "提炼核心循环、输入反馈、关卡难度、最小原型范围和验收用例。"],
  ["项目开发", "梳理约束、模块依赖、实现步骤、风险、回退方法和可复现的测试。"],
  ["求职", "对照岗位要求逐条核对经历证据，列出缺口、简历改写和面试追问，不虚构数据。"],
]);
const resume =
  /^继续(?:昨天的|上次的|昨天那个|上次那个)?([\p{L}\p{N}_-]{1,24}?)项目(?:[，,](.+))?[。！!]?$/u;
const reuse = /^按上次的([\p{L}\p{N}_-]{0,24})方法[，,]([\s\S]+)$/u;
const preference =
  /^(?:以后|今后)(?:分析|做)(短剧|营销|小游戏|项目开发|求职)(?:时)?[，,]?(?:请|都要|记得|都)([^？?！!。\n]{1,120})[。！!]?$/u;
export function topicUsesModel(text: string) {
  const s = text.trim();
  return resume.test(s) || reuse.test(s) || /^[/／](?:续聊|用流程|用技能|学习流程) +/u.test(s);
}
export function isTopic(text: string) {
  const s = text.trim();
  return (
    /^[/／](?:偏好|查看偏好|删除偏好|话题|续聊|保存流程|用流程|删除流程|删除话题|查看流程|查看话题|流程列表|学习流程|确认流程|撤销流程|恢复流程|技能列表|用技能|查看技能)/u.test(
      s,
    ) ||
    preference.test(s) ||
    resume.test(s) ||
    reuse.test(s)
  );
}
type Complete = (system: string, user: string, signal: AbortSignal) => Promise<string>;
const cut = (s: string, n: number) => Array.from(s).slice(0, n).join("");
const help =
  "双端文字用法：/话题 剧本 第一集结尾失踪；/续聊 剧本 如何铺垫；/话题列表；/技能列表；/保存流程 默认 分析冲突再给建议；/用流程 默认 材料；/学习流程 剧本。续聊、学习和使用流程或技能会发送所选文字给模型。";
export async function topic(
  memory: MemoryStore,
  text: string,
  complete: Complete,
  active: () => boolean,
) {
  const unsafe = (s: string) => memory.redact(s) !== s || /\p{Cf}/u.test(s) || s.includes("\0");
  if (text.length > 3000 || unsafe(text)) return "内容过长或包含敏感信息。";
  const input = text
    .trim()
    .replace(/^／/u, "/")
    .replace(
      resume,
      (_, name, body) => "/续聊 " + name + " " + (body || "总结当前进展，提出下一步。"),
    )
    .replace(preference, (_, name, value) => "/偏好 " + name + " " + value)
    .replace(reuse, (_, name, body) => "/用流程 " + (name || "默认") + " " + body);
  const rows = () => memory.list({ kinds: ["note"] }).filter((r) => r.sourceRef === "lulu-topic");
  if (input === "/技能列表")
    return "内置文字技能：" + [...templates.keys()].join("、") + "。发送 /用技能 名称 材料。";
  if (input === "/话题列表" || input === "/流程列表") {
    const prefix = input === "/话题列表" ? "lulu:topic:" : "lulu:flow:";
    return (
      rows()
        .filter((r) => r.scope?.startsWith(prefix))
        .slice(0, 40)
        .map((r) => r.scope?.slice(prefix.length) + " · v" + r.rev)
        .join("\n") || "暂无记录。"
    );
  }
  const match =
    /^\/(偏好|查看偏好|删除偏好|话题|续聊|保存流程|用流程|删除流程|删除话题|查看流程|查看话题|学习流程|确认流程|撤销流程|恢复流程|用技能|查看技能) +([\p{L}\p{N}_-]{1,24})(?: +([\s\S]+))?$/u.exec(
      input,
    );
  if (!match) return help;
  const [, op = "", name = "", raw] = match;
  const body = raw?.trim() ?? "";
  if (["偏好", "话题", "保存流程", "用流程", "用技能", "续聊", "确认流程"].includes(op) !== !!body)
    return help;
  const read = (key: string) => rows().find((r) => r.scope === "lulu:" + key + ":" + name);
  const meta = { actor: "owner", source: "said", sourceRef: "lulu-topic" } as const;
  const write = (key: string, abstract: string, detail = "") => {
    const old = read(key);
    return old
      ? { op: "replace" as const, id: old.id, abstract, body: detail }
      : {
          op: "add" as const,
          kind: "note" as const,
          scope: "lulu:" + key + ":" + name,
          abstract,
          body: detail,
        };
  };
  const flow = read("flow"),
    before = read("topic"),
    draft = read("draft");
  const remove = (r: { id: string }) => ({ op: "remove" as const, id: r.id });
  const pref = read("preference");
  if (op === "偏好") {
    if (body.length > 150 || /[?？]|(?:吗|呢|么)$/u.test(body))
      return "请用明确的陈述句设置偏好，最多150字。";
    memory.write([write("preference", body)], meta);
    return (
      "已记住「" + name + "」偏好，仅用于同名话题、流程和技能。发送 /删除偏好 " + name + " 可清除。"
    );
  }
  if (op === "查看偏好") return pref?.abstract ?? "暂无此偏好。";
  if (op === "删除偏好") {
    if (pref) memory.write([remove(pref)], meta);
    return "已清除该偏好。";
  }
  const saveFlow = (value: string) => {
    memory.write([write("flow", value, flow?.abstract), ...(draft ? [remove(draft)] : [])], meta);
    return "已保存到双端「" + name + "」。";
  };
  if (op === "保存流程" || op === "话题") {
    if (body.length > 150) return "请把文字缩短至150字以内。";
    if (op === "保存流程") return saveFlow(body);
    memory.write([write("topic", body), ...(draft ? [remove(draft)] : [])], meta);
    return "已保存到双端「" + name + "」。";
  }
  if (op === "恢复流程") return flow?.body ? saveFlow(flow.body) : "没有可恢复的上一版。";
  if (op === "确认流程" || op === "撤销流程") {
    if (!draft) return "没有待确认的草稿。";
    if (op === "确认流程")
      return body === draft.id.slice(-8)
        ? saveFlow(draft.abstract)
        : "草稿版本不匹配，请重新学习。";
    memory.write([remove(draft)], meta);
    return "已撤销草稿。";
  }
  const skill = templates.get(name);
  if (op === "查看技能") return skill ?? "请查看 /技能列表。";
  const learning = op === "学习流程";
  const using = op === "用流程" || op === "用技能";
  const current = op.endsWith("流程") && !learning ? flow : before;
  if (op === "用技能" ? !skill : !current) return "没有找到该名称。";
  if (op.startsWith("查看")) return current?.abstract ?? help;
  if (op.startsWith("删除") && current) {
    memory.write([remove(current), ...(draft ? [remove(draft)] : [])], meta);
    return "已删除，历史修订仍保留。";
  }
  const preserve = using && before && !before.body?.startsWith("flow\n");
  const context = before?.body?.replace(/^(flow|topic)\n/u, "") || before?.abstract || "";
  const payload = using
    ? { flow: op === "用技能" ? skill : flow?.abstract, input: body }
    : { topic: before?.abstract, context, input: body };
  const system = learning
    ? "仅从话题提炼可重复使用的分析步骤和输出格式，省略具体人名与数据。只返回不超过120字的纯文字流程。"
    : "仅处理文字，不执行操作。按流程分析材料或根据话题回答。参考同名偏好，本次明确要求优先。只返回 JSON，answer 是完整回答，summary 是不超过100字的累计项目进度、决定和下一步。";
  const result = (
    await complete(
      system,
      JSON.stringify({ ...payload, preference: learning ? undefined : pref?.abstract }),
      AbortSignal.timeout(45000),
    )
  ).trim();
  if (
    !active() ||
    read("topic")?.id !== before?.id ||
    read("flow")?.id !== flow?.id ||
    read("preference")?.id !== pref?.id ||
    read("draft")?.id !== draft?.id
  )
    return "内容或绑定已变化，请重新核对。";
  if (!result || unsafe(result)) return "没有可安全保存的结果。";
  if (learning) {
    if (result.length > 150) return "流程过长，未保存。";
    const saved = memory.write([write("draft", result)], meta);
    return (
      "流程草稿「" +
      name +
      "」：" +
      result +
      "\n发送 /确认流程 " +
      name +
      " " +
      saved.ids[0]?.slice(-8) +
      " 保存，或 /撤销流程 " +
      name +
      " 放弃。"
    );
  }
  let answer = result,
    summary = "";
  try {
    const obj = JSON.parse(result.replace(/^```(?:json)?\s*|\s*```$/gu, ""));
    if (typeof obj?.answer === "string") {
      answer = obj.answer.trim();
      summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
    }
  } catch {
    /* Plain text providers still support bounded history. */
  }
  if (!answer || unsafe(answer) || unsafe(summary)) return "没有可安全保存的结果。";
  if (preserve) return cut(answer, 2800) + "\n已保留同名话题，本次结果未写入。";
  const next = cut((using ? "流程结果：" : "") + cut(body, 32) + " → " + (summary || answer), 150);
  const prior = using ? "" : context;
  const turn = "\n问：" + cut(body, 300) + "\n答：" + cut(answer, 620);
  const history =
    prior.length > 1400 ? cut(prior, 350) + "…" + Array.from(prior).slice(-650).join("") : prior;
  memory.write(
    [
      write("topic", next, (using ? "flow" : "topic") + "\n" + history + turn),
      ...(draft ? [remove(draft)] : []),
    ],
    meta,
  );
  return answer.length <= 2900 ? answer : answer.slice(0, 2850) + "…（回复过长，已截断）";
}
