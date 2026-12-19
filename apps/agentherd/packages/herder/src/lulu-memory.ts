import { type MemoryStore, profileField } from "@agentherd/core";

const styleRequest =
  /^(?:以后|今后|往后|我希望以后|记住[，,]?以后|我平时更喜欢|我习惯你|我更喜欢你)[，,]?(?:你)?(?:都)?(?:给我)?(?:汇报工作|回答|回复|说话)(?:时)?(?:都|请|尽量|最好)?(简短|详细|分点|先说结论)(?:一点|点|一些)?$/u;
const feedback =
  /^(?:请|麻烦|能不能)?(?:你)?(?:回复|回答|说话)?(?:再|更)?(简洁|简短|精简|详细|具体|分点|分条|先说结论|先给结论|直奔主题)(?:一些|一点|点|说|回答)?(?:吧|好吗)?[！!。？?]?$/u;
function canonical(value: string) {
  if (["简洁", "精简"].includes(value)) return "简短";
  if (value === "具体") return "详细";
  if (value === "分条") return "分点";
  if (["先给结论", "直奔主题"].includes(value)) return "先说结论";
  return value;
}
function durable(line: string) {
  const direct = styleRequest.exec(line)?.[1];
  if (direct) return direct;
  const match =
    /^(?:我(?:平时)?(?:更喜欢|习惯|偏好)|以后|往后|今后|从现在开始)[，,]?(?:你)?(?:的)?(?:回答|回复|说话|答复)?(?:时)?(?:请|都|尽量|要)?(简洁|精简|具体|分条|先给结论|直奔主题|简短|详细|分点|先说结论)(?:一些|一点|点|的回答|的回复|回答|说)?$/u.exec(
      line,
    );
  return match?.[1] ? canonical(match[1]) : undefined;
}
// A historical phone note can be compared locally without sharing the note.
export function recordedReplyStyle(text: string) {
  const line = text.trim().replace(/[。！!]$/u, "");
  return stylePattern.exec(line)?.[1] ?? durable(line);
}

// Keep only a normalized signal in RAM. A suggestion never edits the owner's profile.
const signals = new WeakMap<MemoryStore, { style: string; at: number }>();
export function styleHint(memory: MemoryStore, text: string, now = Date.now()) {
  const word = feedback.exec(text.trim())?.[1];
  if (!word) return;
  const style = canonical(word);
  const last = signals.get(memory);
  signals.delete(memory);
  const old = memory
    .list({ kinds: ["profile"] })
    .find((r) => profileField(r.abstract) === "回答方式");
  if (old && (!sharedStyle(memory) || sharedStyle(memory) === style)) return;
  if (last?.style === style && now - last.at < 86400000) {
    return "想让两端一直这样回复，可以发送「以后回答" + style + "」。这次没有修改偏好。";
  }
  signals.set(memory, { style, at: now });
}
const styleQuery = /^(?:忘掉(?:我的)?回答方式|我的回答方式是什么|查看回答方式)$/u;
const styleRef = "lulu:reply-style";
const stylePattern = /^回答方式：(简短|详细|分点|先说结论)$/u;

export function sharedStyle(memory: MemoryStore) {
  const row = memory
    .list({ kinds: ["profile"] })
    .find((r) => profileField(r.abstract) === "回答方式");
  return row?.sourceRef === styleRef ? stylePattern.exec(row.abstract)?.[1] : undefined;
}

export function luluPreference(
  memory: MemoryStore,
  text: string,
  phone = false,
  verifyStyle?: () => void,
) {
  if (
    /(?:吗|么|呢|好吗|可以吗)[。！!]?$/u.test(text.trim()) &&
    !text.trim().startsWith("我的回答方式")
  )
    return undefined;
  const line = text.trim().replace(/[。！!]$/u, "");
  const match = durable(line);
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
  signals.delete(memory);
  const meta = { actor: "owner", source: "owner_edit", sourceRef: styleRef } as const;
  if (forget) {
    if (old) memory.write([{ op: "remove", id: old.id }], meta, verifyStyle);
    return "已清空两端的回答偏好。";
  }
  const abstract = "回答方式：" + match;
  if (old?.abstract !== abstract)
    memory.write([{ op: "add", kind: "profile", abstract }], meta, verifyStyle);
  return "已记住，电脑和微信都会按这个方式回答：" + match + "。";
}

const projectRef = "lulu:current-project";
const project =
  /^我(?:最近|现在)在做(短剧|动画|软件|桌宠|设计|视频|写作|剪辑|营销)项目(?:[，,](?:目前|已经)?(?:在|到)?(策划|写剧本|开发|拍摄|剪辑|测试|上线|已完成)(?:阶段)?)?$/u;
const overview = /^(?:查看跨端记忆|两端记住了什么|[/／]跨端记忆)$/u;
const storedProject =
  /^(短剧|动画|软件|桌宠|设计|视频|写作|剪辑|营销)项目(?:，(策划|写剧本|开发|拍摄|剪辑|测试|上线|已完成))?$/u;
const ask =
  /^(?:我(?:最近|现在)在(?:忙|做)什么(?:项目)?|(?:当前|这个)?项目(?:到哪了|进度如何|进展怎么样))$/u;
const progress =
  /^(?:这个|当前)?项目(?:现在|已经)?(?:在|到|进入)(策划|写剧本|开发|拍摄|剪辑|测试|上线)(?:阶段)?了?$/u;
const clear = /^忘掉(?:我的)?(?:当前|最近)项目$/u;
const normalize = (text: string) => text.trim().replace(/[。！!？?]$/u, "");
const splitStyle = (line: string) => line.split(/[，,](?=以后)/u);

export function isLuluMemoryRequest(text: string) {
  const line = normalize(text);
  if (overview.test(line) || line === "核对回答方式") return true;
  if (/[？?]$/u.test(text.trim())) return ask.test(line) || line === "我的回答方式是什么";
  const [first, second, ...extra] = splitStyle(line);
  if (!first || extra.length) return false;
  if (second !== undefined) return project.test(first) && !!durable(second);
  return (
    project.test(line) ||
    progress.test(line) ||
    ask.test(line) ||
    clear.test(line) ||
    !!durable(line) ||
    styleQuery.test(line)
  );
}

export function luluMemory(memory: MemoryStore, text: string, phone = false) {
  const line = normalize(text);
  if (!isLuluMemoryRequest(text)) return phone ? undefined : luluPreference(memory, text);
  if (line === "核对回答方式") {
    const row = memory
      .list({ kinds: ["profile"] })
      .find((r) => profileField(r.abstract) === "回答方式");
    if (!row) return "跨端回答方式未设置。";
    const style = sharedStyle(memory);
    if (!style) return "电脑端有独立设置，未共享内容。";
    return "跨端回答方式：" + style + "，更新于 " + row.updatedAt;
  }
  const [first, second] = splitStyle(line);
  const found = project.exec(first ?? "");
  const update = progress.exec(line);
  if (!overview.test(line) && !found && !update && !ask.test(line) && !clear.test(line))
    return luluPreference(memory, line, phone);
  const old = memory.list({ kinds: ["project"] }).find((r) => r.sourceRef === projectRef);
  const meta = { actor: "owner", source: "owner_edit", sourceRef: projectRef } as const;
  const saved = old?.source === "owner_edit" ? storedProject.exec(old.abstract) : null;
  if (overview.test(line))
    return [
      "跨端近况（本人陈述）",
      "当前项目：" + (saved?.[0] ?? "未设置"),
      "回答方式：" + (sharedStyle(memory) ?? "未设置"),
      "单独共享的笔记可用 /共享列表 查看。",
    ].join("\n");
  if (old && !saved && !clear.test(line)) return "项目记录格式已变化，请在电脑记忆页核对。";
  if (ask.test(line)) return old ? "你最近在做" + old.abstract + "。" : "还没有记录跨端项目近况。";
  if (clear.test(line)) {
    if (old) memory.write([{ op: "remove", id: old.id }], meta);
    return "已清空两端的项目近况。";
  }
  if (update && !old) return "还没有记录当前项目，请先告诉我项目类型。";
  const title = found ? found[1] + "项目" : old?.abstract.split("，")[0];
  const phase = update?.[1] ?? found?.[2] ?? (saved?.[1] === found?.[1] ? saved?.[2] : undefined);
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
