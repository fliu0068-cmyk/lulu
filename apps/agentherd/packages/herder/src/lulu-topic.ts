import type { MemoryStore } from "@agentherd/core";

export function isTopic(text: string) {
  return /^(?:[/／](?:话题|续聊|保存流程|用流程|删除流程|删除话题|查看流程|查看话题)|按上次的方法[，,])/u.test(
    text.trimStart(),
  );
}
type Complete = (system: string, user: string, signal: AbortSignal) => Promise<string>;
export async function topic(
  memory: MemoryStore,
  text: string,
  complete: Complete,
  active: () => boolean,
) {
  const input = text
    .trim()
    .replace(/^／/u, "/")
    .replace(/^按上次的方法[，,]/u, "/用流程 默认 ");
  const match =
    /^\/(话题|续聊|保存流程|用流程|删除流程|删除话题|查看流程|查看话题) +([\p{L}\p{N}_-]{1,24})(?: +([\s\S]+))?$/u.exec(
      input,
    );
  const help =
    "双端文字用法：/话题 剧本 第一集结尾失踪；/续聊 剧本 如何铺垫；/保存流程 默认 分析冲突再给建议；/用流程 默认 剧本内容。查看或删除用 /查看流程、/删除流程、/查看话题、/删除话题 加名称。续聊和用流程会发送所选内容给模型，并保存最近结果到同名话题。";
  if (!match) return help;
  const [, op = "", name = "", raw] = match;
  const body = raw?.trim() ?? "";
  if ((op.startsWith("查看") || op.startsWith("删除")) !== !body) return help;
  const unsafe = (s: string) => memory.redact(s) !== s || /\p{Cf}/u.test(s) || s.includes("\0");
  if (input.length > 3000 || unsafe(input)) return "内容过长或包含敏感信息。";
  const read = (kind: string) =>
    memory
      .list({ kinds: ["note"] })
      .find((r) => r.scope === "lulu:" + kind + ":" + name && r.sourceRef === "lulu-topic");
  const kind = op.endsWith("流程") ? "flow" : "topic";
  const current = read(kind);
  const meta = { actor: "owner", source: "said", sourceRef: "lulu-topic" } as const;
  const save = (key: string, abstract: string) => {
    const old = read(key);
    memory.write(
      [
        old
          ? { op: "replace", id: old.id, abstract }
          : { op: "add", kind: "note", scope: "lulu:" + key + ":" + name, abstract },
      ],
      meta,
    );
  };
  if (op === "话题" || op === "保存流程") {
    if (body.length > 150) return "请把文字缩短至150字以内。";
    save(kind, body);
    return "已保存到双端「" + name + "」。";
  }
  if (!current) return "没有找到该名称。";
  if (op.startsWith("查看")) return current.abstract;
  if (op.startsWith("删除")) {
    memory.write([{ op: "remove", id: current.id }], meta);
    return "已删除，历史修订仍保留。";
  }
  const before = read("topic");
  if (kind === "flow" && before && !before.abstract.startsWith("流程结果："))
    return "已有同名话题，请先删除或换一个流程名称。";
  const answer = (
    await complete(
      "仅处理文字，不执行操作。根据提供的话题回答问题，或按流程分析材料。",
      JSON.stringify({ [kind]: current.abstract, input: body }),
      AbortSignal.timeout(45000),
    )
  ).trim();
  if (!active() || read(kind)?.id !== current.id || read("topic")?.id !== before?.id)
    return "内容或绑定已变化，请重新核对。";
  if (!answer || unsafe(answer)) return "没有可安全保存的结果。";
  save(
    "topic",
    Array.from((kind === "flow" ? "流程结果：" : "") + body.slice(0, 32) + " → " + answer)
      .slice(0, 150)
      .join(""),
  );
  return answer.slice(0, 2900);
}
