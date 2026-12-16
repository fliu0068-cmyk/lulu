import { type MemoryStore, profileField } from "@agentherd/core";

const styleRequest =
  /^(?:以后|今后|往后|我希望以后|记住[，,]?以后|我平时更喜欢|我习惯你|我更喜欢你)[，,]?(?:你)?(?:都)?(?:给我)?(?:汇报工作|回答|回复|说话)(?:时)?(?:都|请|尽量|最好)?(简短|详细|分点|先说结论)(?:一点|点|一些)?$/u;
const styleQuery = /^(?:忘掉(?:我的)?回答方式|我的回答方式是什么|查看回答方式)$/u;
const styleRef = "lulu:reply-style";
const stylePattern = /^回答方式：(简短|详细|分点|先说结论)$/u;

export function sharedStyle(memory: MemoryStore) {
  const row = memory
    .list({ kinds: ["profile"] })
    .find((r) => profileField(r.abstract) === "回答方式");
  return row?.sourceRef === styleRef ? stylePattern.exec(row.abstract)?.[1] : undefined;
}

export function luluPreference(memory: MemoryStore, text: string, phone = false) {
  if (
    /(?:吗|么|呢|好吗|可以吗)[。！!]?$/u.test(text.trim()) &&
    !text.trim().startsWith("我的回答方式")
  )
    return undefined;
  const line = text.trim().replace(/[。！!]$/u, "");
  const match = styleRequest.exec(line);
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

const projectRef = "lulu:current-project";
const project =
  /^我(?:最近|现在)在做(短剧|动画|软件|桌宠|设计|视频|写作|剪辑|营销)项目(?:[，,](?:目前|已经)?(?:在|到)?(策划|写剧本|开发|拍摄|剪辑|测试|上线|已完成)(?:阶段)?)?$/u;
const ask =
  /^(?:我(?:最近|现在)在(?:忙|做)什么(?:项目)?|(?:当前|这个)?项目(?:到哪了|进度如何|进展怎么样))$/u;
const progress =
  /^(?:这个|当前)?项目(?:现在|已经)?(?:在|到|进入)(策划|写剧本|开发|拍摄|剪辑|测试|上线)(?:阶段)?了?$/u;
const clear = /^忘掉(?:我的)?(?:当前|最近)项目$/u;
const normalize = (text: string) => text.trim().replace(/[。！!？?]$/u, "");
const splitStyle = (line: string) => line.split(/[，,](?=以后)/u);

export function isLuluMemoryRequest(text: string) {
  const line = normalize(text);
  if (/[？?]$/u.test(text.trim())) return ask.test(line) || line === "我的回答方式是什么";
  const [first, second, ...extra] = splitStyle(line);
  if (!first || extra.length) return false;
  if (second !== undefined) return project.test(first) && styleRequest.test(second);
  return (
    project.test(line) ||
    progress.test(line) ||
    ask.test(line) ||
    clear.test(line) ||
    styleRequest.test(line) ||
    styleQuery.test(line)
  );
}

export function luluMemory(memory: MemoryStore, text: string, phone = false) {
  const line = normalize(text);
  if (!isLuluMemoryRequest(text)) return phone ? undefined : luluPreference(memory, text);
  const [first, second] = splitStyle(line);
  const found = project.exec(first ?? "");
  const update = progress.exec(line);
  if (!found && !update && !ask.test(line) && !clear.test(line))
    return luluPreference(memory, line, phone);
  const old = memory.list({ kinds: ["project"] }).find((r) => r.sourceRef === projectRef);
  const meta = { actor: "owner", source: "owner_edit", sourceRef: projectRef } as const;
  if (ask.test(line)) return old ? "你最近在做" + old.abstract + "。" : "还没有记录跨端项目近况。";
  if (clear.test(line)) {
    if (old) memory.write([{ op: "remove", id: old.id }], meta);
    return "已清空两端的项目近况。";
  }
  if (update && !old) return "还没有记录当前项目，请先告诉我项目类型。";
  const title = found ? found[1] + "项目" : old?.abstract.split("，")[0];
  const phase = update?.[1] ?? found?.[2];
  const abstract = title + (phase ? "，" + phase : "");
  if (old?.abstract !== abstract) {
    const data = { abstract, examples: ["我最近在忙什么", "我在做什么项目"] };
    memory.write(
      [old ? { op: "replace", id: old.id, ...data } : { op: "add", kind: "project", ...data }],
      meta,
    );
  }
  return "两端已记住：" + abstract + "。" + (second ? luluPreference(memory, second, phone) : "");
}
