import { type MemoryStore, profileField } from "@agentherd/core";

const styleRef = "lulu:reply-style";
const stylePattern = /^回答方式：(简短|详细|分点|先说结论)$/u;

export function sharedStyle(memory: MemoryStore) {
  const row = memory
    .list({ kinds: ["profile"] })
    .find((r) => profileField(r.abstract) === "回答方式");
  return row?.sourceRef === styleRef ? stylePattern.exec(row.abstract)?.[1] : undefined;
}

export function luluPreference(memory: MemoryStore, text: string, phone = false) {
  const line = text.trim().replace(/[。！!]$/u, "");
  const match =
    /^(?:以后|今后|我希望以后|记住[，,]?以后)(?:给我)?(?:汇报工作|回答|回复|说话)(?:时)?(?:请|尽量)?(简短|详细|分点|先说结论)(?:一点|点|一些)?$/u.exec(
      line,
    );
  const forget = /^忘掉(?:我的)?回答方式$/u.test(line);
  if (!forget && !match) {
    if (line === "我的回答方式是什么" || line === "查看回答方式")
      return sharedStyle(memory) ?? "暂时没有跨端回答偏好。";
    if (!phone) {
      const identity = /^(?:以后叫我|记住我的称呼是)([\p{Script=Han}a-zA-Z]{1,10})$/u.exec(line);
      const role = /^记住我的身份是([\p{Script=Han}a-zA-Z]{1,16})$/u.exec(line);
      const clear = /^忘掉我的(称呼|身份)$/u.exec(line);
      if (identity || role || clear) {
        const field = clear?.[1] ?? (identity ? "称呼" : "身份");
        const value = identity?.[1] ?? role?.[1];
        const old = memory
          .list({ kinds: ["profile"] })
          .find((r) => profileField(r.abstract) === field);
        if (value) {
          const abstract = field + "：" + value;
          if (memory.redact(abstract) !== abstract) return "这条信息没有保存。";
          if (old?.abstract !== abstract)
            memory.write([{ op: "add", kind: "profile", abstract }], {
              actor: "owner",
              source: "owner_edit",
            });
        } else if (old)
          memory.write([{ op: "remove", id: old.id }], { actor: "owner", source: "owner_edit" });
        return value ? "已更新电脑画像中的" + field + "。" : "已清空电脑画像中的" + field + "。";
      }
    }
    return undefined;
  }
  const old = memory
    .list({ kinds: ["profile"] })
    .find((r) => profileField(r.abstract) === "回答方式");
  if (old && !sharedStyle(memory)) return "已有单独设置的回答方式，请在电脑记忆页修改。";
  const meta = { actor: "owner", source: "owner_edit", sourceRef: styleRef } as const;
  if (forget) {
    if (old) memory.write([{ op: "remove", id: old.id }], meta);
    return "已清空两端的回答偏好。";
  }
  const abstract = "回答方式：" + match?.[1];
  if (old?.abstract !== abstract) memory.write([{ op: "add", kind: "profile", abstract }], meta);
  return "已记住，电脑和微信都会按这个方式回答：" + match?.[1] + "。";
}
