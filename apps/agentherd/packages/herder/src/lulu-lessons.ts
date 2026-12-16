import type { MemoryStore } from "@agentherd/core";
import { checks, clearChecks } from "./lulu-quality.ts";

const usage =
  "发送 /复盘 剧评 下次先列原文证据。确认后双端同名分析会参考，最多保留三条。可用 /查看经验 剧评 或 /删除经验 剧评。";
export function lessonRequest(line: string) {
  const s = line.trim();
  const natural = /^(?:上次的|这次的)([\p{L}\p{N}_-]{1,24})[，,](下次[^？?\n]+)$/u.exec(s);
  if (natural) return { action: "复盘", name: natural[1] ?? "", text: natural[2] ?? "" };
  const m =
    /^[/／](复盘|查看经验|确认经验|取消经验|删除经验)(?: +([\p{L}\p{N}_-]{1,24})(?: +([\s\S]+))?)?$/u.exec(
      s,
    );
  if (!m) return;
  return { action: m[1] || "复盘", name: m[2] ?? "", text: m[3]?.trim() ?? "" };
}
const sourceRef = "lulu:feedback";
function items(memory: MemoryStore, name: string) {
  return memory
    .list({ kinds: ["experience"] })
    .filter((r) => r.sourceRef === sourceRef && r.scope === "lulu:lesson:" + name);
}
export function lessons(memory: MemoryStore, name: string) {
  return items(memory, name).map((r) => r.abstract);
}
export function manageLesson(
  memory: MemoryStore,
  request: NonNullable<ReturnType<typeof lessonRequest>>,
) {
  const { action, name, text } = request;
  if (!name) return usage;
  const rows = items(memory, name);
  const scope = "lulu:proposal:" + name;
  const draft = memory
    .list({ kinds: ["note"] })
    .find((r) => r.sourceRef === sourceRef && r.scope === scope);
  const meta = { actor: "owner", source: "owner_edit", sourceRef } as const;
  const discard = draft ? [{ op: "remove" as const, id: draft.id }] : [];
  if (action === "复盘") {
    if (!text || text.length > 120 || /[\r\n？?]/u.test(text)) return usage;
    if (rows.some((r) => r.abstract === text)) return "已记住这条经验。";
    const oldest = rows.at(-1);
    const proposal = memory
      .write([...discard, { op: "add", kind: "note", scope, abstract: text }], meta)
      .ids.at(-1);
    if (!proposal) throw Error("missing draft");
    return (
      "双端经验草稿「" +
      name +
      "」：" +
      text +
      (rows.length >= 3 ? "\n将移除最早一条：" + oldest?.abstract : "") +
      "\n仅供同名分析参考，确认后会随材料发给模型。发送 /确认经验 " +
      name +
      " " +
      proposal.slice(-8) +
      " 或 /取消经验 " +
      name
    );
  }
  if (action === "确认经验") {
    if (!draft || draft.id.slice(-8) !== text) return "没有匹配的经验草稿，请重新核对。";
    memory.write(
      [
        ...discard,
        ...rows.slice(2).map((r) => ({ op: "remove" as const, id: r.id })),
        { op: "add", kind: "experience", scope: "lulu:lesson:" + name, abstract: draft.abstract },
      ],
      meta,
    );
    return "已保存双端经验「" + name + "」。";
  }
  if (text) return usage;
  if (action === "查看经验")
    return [
      "「" + name + "」经验",
      ...rows.map((r) => "· " + r.abstract),
      ...checks(memory, name).map((line) => "自动自检 · " + line),
      ...(draft
        ? ["待确认：" + draft.abstract + "\n/确认经验 " + name + " " + draft.id.slice(-8)]
        : []),
    ].join("\n");
  if (action === "删除经验") {
    const ops = [
      ...clearChecks(memory, name),
      ...discard,
      ...rows.map((r) => ({ op: "remove" as const, id: r.id })),
    ];
    if (ops.length) memory.write(ops, meta);
    return "已清除同名经验与草稿，历史修订仍保留。";
  }
  if (draft) memory.write(discard, meta);
  return "已取消经验草稿。";
}
