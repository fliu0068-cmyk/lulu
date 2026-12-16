import type { MemoryStore } from "@agentherd/core";

// Only these constants can become automatic lessons. Never persist arbitrary
// model instructions, source passages or guessed personal preferences here.
const rules = {
  quote: ["未找到可核对的模型引文，已用原文开头替代", "摘录必须是材料中连续的原文，不超过80字。"],
  length: ["回答超过规定字数", "按本次字数限制压缩，交付前核对长度。"],
  audience: ["未识别到受众说明", "分析营销时明确写出目标受众，推测标为假设。"],
  risk: ["未识别到风险说明", "列出风险及验证方法，资料不足时明确说明。"],
  evidence: ["未识别到证据说明", "单列证据或标明证据不足，不补写事实。"],
  hook: ["未识别到悬念或钩子", "检查钩子与悬念，缺失时明确指出。"],
} as const;
type Code = keyof typeof rules;
const sourceRef = "lulu:quality";
function rows(memory: MemoryStore, name: string) {
  return memory
    .list({ kinds: ["experience"] })
    .filter((r) => r.sourceRef === sourceRef && r.scope === "lulu:quality:" + name);
}
export function checks(memory: MemoryStore, name: string) {
  return rows(memory, name).flatMap((r) =>
    Object.values(rules).some(([, hint]) => hint === r.abstract) ? [r.abstract] : [],
  );
}
export function clearChecks(memory: MemoryStore, name: string) {
  return rows(memory, name).map((r) => ({ op: "remove" as const, id: r.id }));
}
export function inspect(
  name: string,
  method: string,
  answer: string,
  invalidQuote = false,
  max?: number,
) {
  const gaps: Code[] = [];
  if (invalidQuote) gaps.push("quote");
  const cap = max ?? Number(/(?:^|[^\d])([1-9]\d{0,3})字以内/u.exec(method)?.[1]);
  if (cap && Array.from(answer).length > cap) gaps.push("length");
  const wants = (word: string) =>
    method.includes(word) &&
    !new RegExp("(?:不要|无需|不写|不列|略去|不需要).{0,5}" + word, "u").test(method);
  if (name === "营销" && wants("受众") && !/受众|用户|人群|客群|消费者|观众/u.test(answer))
    gaps.push("audience");
  if (wants("风险") && !/风险|隐患|不确定|局限|注意事项/u.test(answer)) gaps.push("risk");
  if (wants("证据") && !/证据|原文|依据|引文|出处|佐证|待验证/u.test(answer)) gaps.push("evidence");
  if (wants("钩子") && !/钩子|悬念|吸引|伏笔|反转/u.test(answer)) gaps.push("hook");
  return gaps;
}
export function recordChecks(memory: MemoryStore, name: string, gaps: Code[]) {
  if (!gaps.length) return "";
  const prior = checks(memory, name);
  const ops = gaps
    .filter((code) => !prior.includes(rules[code][1]))
    .map((code) => ({
      op: "add" as const,
      kind: "experience" as const,
      scope: "lulu:quality:" + name,
      abstract: rules[code][1],
    }));
  let status = "下次同名分析会复查。";
  if (ops.length)
    try {
      memory.write(ops, { actor: "review", source: "review", sourceRef });
    } catch {
      status = "新增检查提示未保存。";
    }
  return "\n自检「" + name + "」：" + gaps.map((code) => rules[code][0]).join("；") + "。" + status;
}

export function relevant(hints: string[], name: string, method: string, joint = false) {
  const required = inspect(name, method, "", !joint && name === "短剧");
  if (joint || /[1-9]\d{0,3}字以内/u.test(method)) required.push("length");
  return hints.filter((hint) => required.some((code) => rules[code][1] === hint));
}
