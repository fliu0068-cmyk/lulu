import type { MemoryStore } from "@agentherd/core";

const scope = "lulu:shared:v1";
const syntax = "用法：/共享 标签 内容、/改共享 标签 内容、/查共享 标签、/撤回共享 标签";
type Channel = "desktop" | "weixin";

export function isSharedCommand(text: string): boolean {
  return /^[/／](?:共享|改共享|查共享|撤回共享)/u.test(text.trimStart());
}

// One trusted host serializes both channels against a separate, per-owner store.
// Only pass authenticated owner text. Never expose this handler as a model tool.
export function sharedNotes(
  memory: MemoryStore,
  channel: Channel,
  seen = new Map<string, string>(),
) {
  return (text: string): string | undefined => {
    const input = text.trim().replace(/^／/u, "/");
    if (!isSharedCommand(input)) return undefined;
    const match = /^\/(共享|改共享|查共享|撤回共享) +([\p{L}\p{N}_-]{1,32})(?: +(.+))?$/u.exec(
      input,
    );
    if (!match) return syntax;
    const [, action, label, raw] = match;
    const value = raw?.trim();
    const writing = action === "共享" || action === "改共享";
    if (writing !== Boolean(value) || (value && value.length > 150)) return syntax;
    const prefix = `${label}：`;
    const rows = memory
      .list({ kinds: ["note"] })
      .filter(
        (row) =>
          row.scope === scope &&
          row.source === "said" &&
          (row.sourceRef === "desktop" || row.sourceRef === "weixin") &&
          row.abstract.startsWith(prefix),
      );
    if (rows.length > 1) return "共享标签冲突，请先在本机核对。";
    const current = rows[0];
    const meta = { actor: "owner", source: "said", sourceRef: channel } as const;
    if (action === "共享") {
      if (current) return "标签已存在，请用 /改共享 更新。";
      const added = memory.write(
        [{ op: "add", kind: "note", scope, abstract: prefix + value }],
        meta,
      );
      seen.set(label, added.ids[0]);
      return `已共享「${label}」。`;
    }
    if (!current) return "未找到这条共享笔记。";
    if (action === "查共享") {
      seen.set(label, current.id);
      return `【${current.sourceRef === "desktop" ? "桌面" : "微信"}】${current.abstract}`;
    }
    if (seen.get(label) !== current.id) return "版本未确认或已变化，请先用 /查共享 核对最新内容。";
    if (action === "撤回共享") {
      memory.write([{ op: "remove", id: current.id }], meta);
      seen.delete(label);
      return `已撤回「${label}」，原聊天和修订记录仍保留。`;
    }
    const updated = memory.write(
      [{ op: "replace", id: current.id, abstract: prefix + value }],
      meta,
    );
    seen.set(label, updated.ids[0]);
    return `已更新「${label}」。`;
  };
}
