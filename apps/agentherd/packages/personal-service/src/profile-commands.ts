import { ownerSpan, validLabel } from "./interest-evidence.ts";
import type { MemoryDirective } from "./memory-facts.ts";
import { interpretOriginals } from "./original-commands.ts";
import { day } from "./presence.ts";
import type { InterestDirective } from "./proactive.ts";
import type { SourceCatalogue } from "./profile-sources.ts";
import type { Interpretation, Turn } from "./run.ts";
import { clean, digest } from "./store.ts";
import type { Message } from "./types.ts";
import { eligiblePublicContext, publicPhrase } from "./web-sources.ts";

/** Only the private, built-in parser can mark a complete owner control.
 * A model decision, an embedding's object or a quoted message cannot forge this identity. */
const controls = new WeakSet<Interpretation>();
const notices = new WeakMap<Interpretation, string>();
export function profileNotice(decision: Interpretation) {
  return notices.get(decision);
}
export function isProfileControl(decision: Interpretation | undefined) {
  return !!decision && controls.has(decision);
}

function slot(value: string) {
  const parts = value.split("/");
  const [scope, key] = parts.length === 1 ? ["个人", value] : parts;
  if (
    parts.length > 2 ||
    !validLabel(scope) ||
    !validLabel(key) ||
    scope.length > 32 ||
    key.length > 40 ||
    /(?:停止|忘掉|忘记|撤回|取消|不要|先别|然后|改为)/u.test(value)
  )
    return;
  return { scope, key };
}

function memoryControl(input: Message): MemoryDirective | undefined {
  const text = input.text;
  const write =
    /^(?:请)?(?:帮我)?(记住|记下|更正|修改)我的([^是为：:\r\n]+?)(?:是|为|：|:)([^。！？!?\r\n，,；;]+)[。！!]?$/u.exec(
      text,
    );
  const read = /^(?:请)?(忘掉|忘记|撤回)我的(.+?)[。！!]?$/u.exec(text);
  const ask =
    /^(?:你记得)?我的(.+?)是什么[？?]?$/u.exec(text) ??
    /^(?:你)?为什么记得我的(.+?)[？?]?$/u.exec(text);
  const target = slot(write?.[2] ?? read?.[2] ?? ask?.[1] ?? "");
  if (!target) return;
  const value = write?.[3];
  if (
    value &&
    (value.length > 240 ||
      value !== value.trim() ||
      !validLabel(value) ||
      /(?:先别|不要|取消|算了|撤回|忘掉|忘记|停止|不记|别记|别发|记住|改为|然后|[吗么呢吧]$)/u.test(
        value,
      ))
  )
    return;
  const start = value ? text.lastIndexOf(value) : 0;
  const span = [start, value ? start + value.length : text.length] as const;
  if (!ownerSpan(text, span)) return;
  return {
    ...target,
    matter: target.key,
    subject: "self",
    reported: false,
    span,
    op: write
      ? write[1] === "更正" || write[1] === "修改"
        ? "correct"
        : "remember"
      : read
        ? read[1] === "撤回"
          ? "withdraw"
          : "forget"
        : "why",
  };
}

function attention(
  input: Message,
  catalogue: SourceCatalogue,
): InterestDirective | string | undefined {
  const { text } = input;
  const span = [0, text.length] as const;
  if (!ownerSpan(text, span)) return;
  if (catalogue.web) {
    const direct =
      /^(?:请)?(?:帮我)?(?:关注|留意)(?:一下)?([^，,。！？!?\r\n]+?)(?:[，,]持续([1-9]\d{0,2})天)?[。！!]?$/u.exec(
        text,
      );
    if (direct && !direct[1].includes("时排除")) {
      const phrase = direct[1].trim();
      if (/(?:先别|不要|停止|取消|撤回|暂停|别再|不发|别发|算了)/u.test(phrase))
        throw Error("mixed watch");
      const decline = "没有找到可以单独公开查询的明确条件。我没有开始查询，也没有修改原来的关注。";
      if (
        !eligiblePublicContext(phrase) ||
        /(?:[吗么呢吧]|然后|的话|如何|什么意思|怎么样|是什么|是什么时候)$/u.test(phrase)
      )
        return decline;
      const until = input.at + Number(direct[2] ?? 7) * day;
      if (!Number.isSafeInteger(until)) return decline;
      const base = {
        matter: digest(JSON.stringify(["watch", input.id, input.version])),
        kind: "watch" as const,
        subject: "self" as const,
        reported: false,
        span,
        until,
      };
      const job =
        /^([\p{Script=Han}]{2,6}?)\s*(前端开发|后端开发|前端|后端|客户端开发|软件开发|算法|测试开发|产品经理|数据分析|数据开发|运营|设计|研发|开发|[A-Za-z+#][A-Za-z+# ]{0,16})\s*(实习|校招|全职)$/u.exec(
          phrase,
        ) ?? /^([^ ]+) +([^ ]+) +(实习|校招|全职)$/u.exec(phrase);
      if (job) {
        const [, city, role, position] = job;
        if (
          ![city, role.trim(), position].every(publicPhrase) ||
          /(?:只|除|不要|不含|或|以及|和|之外|附近|远程)/u.test(phrase)
        )
          return decline;
        return {
          op: "watch",
          evidence: {
            ...base,
            topic: phrase,
            family: phrase,
            filters: { city, role: role.trim(), position, direct: true },
          },
        };
      }
      const parts = phrase.split("的");
      if (parts.length > 2) return decline;
      const subject = parts[0].trim();
      const question =
        parts.length === 1
          ? catalogue.question(subject)
          : { subject, fields: parts[1].split(/[、和]/u).map((field) => field.trim()) };
      if (!question || !catalogue.allowed(question)) return decline;
      return {
        op: "watch",
        evidence: { ...base, topic: subject, family: subject, question, until },
      };
    }
  }
  const watch =
    /^(?:请)?(?:帮我)?(?:关注|留意)([^，,\r\n]+)[，,]持续([1-9]\d{0,2})天[。！!]?$/u.exec(text);
  if (watch?.[1].includes("的")) {
    const phrase = watch[1];
    // Never settle a mixed withdrawal as an ordinary off-catalogue request.
    if (
      !validLabel(phrase.replaceAll("、", "")) ||
      /(?:先别|不要|停止|取消|撤回|暂停|别再|不发|别发|算了)/u.test(phrase)
    )
      throw Error("mixed watch");
    const candidates = [];
    for (let at = phrase.indexOf("的"); at > 0; at = phrase.indexOf("的", at + 1)) {
      const subject = phrase.slice(0, at),
        suffix = phrase.slice(at + 1);
      const entry = catalogue.question(subject);
      if (!entry) continue;
      const fields = entry.fields.includes(suffix) ? [suffix] : suffix.split(/[、和]/u);
      if (catalogue.allowed({ subject, fields })) candidates.push({ subject, fields });
    }
    const until = input.at + Number(watch[2]) * day;
    if (candidates.length !== 1 || !Number.isSafeInteger(until))
      return "这项关注没有唯一对应的公开查证范围。我没有开始查询，也没有修改原来的关注。";
    const [question] = candidates;
    const topic = question.subject;
    return {
      op: "watch",
      evidence: {
        topic,
        family: topic,
        // Each admitted, explicit instruction may revise a deadline. The same
        // inbound event can never become a fresh instruction on replay.
        matter: digest(JSON.stringify(["watch", input.id, input.version])),
        kind: "watch",
        subject: "self",
        reported: false,
        span,
        question,
        until,
      },
    };
  }
  const exclude = /^(?:请)?关注(.+?)时排除(.+?)[。！!]?$/u.exec(text);
  if (exclude && validLabel(exclude[1]) && validLabel(exclude[2]))
    return {
      op: "change",
      topic: exclude[1],
      span,
      changes: [{ kind: "exclude", item: exclude[2] }],
    };
  const why = /^(?:你)?为什么关注(.+?)[？?]?$/u.exec(text);
  if (why && validLabel(why[1])) return { op: "why", topic: why[1] };
  const change =
    /^(?:请)?(停止关注|暂停关注|恢复关注|今天别提醒我|别再关注|别再查)(.+?)[。！!]?$/u.exec(text);
  const forget = /^(?:请)?忘掉对(.+?)的关注[。！!]?$/u.exec(text);
  const topic = change?.[2] ?? forget?.[1];
  if (!validLabel(topic)) return;
  const kind = forget
    ? "forget"
    : change?.[1] === "恢复关注"
      ? "resume"
      : change?.[1] === "暂停关注"
        ? "pause"
        : change?.[1] === "今天别提醒我"
          ? "quiet"
          : "stop";
  return { op: "change", topic, span, changes: [{ kind }] };
}

export async function profileInterpret(
  turn: Turn,
  memory: boolean,
  catalogue?: SourceCatalogue,
): Promise<Interpretation> {
  const { input } = turn;
  if (
    input.role === "owner" &&
    (input.source === "desktop" || input.source === "weixin") &&
    input.text.length <= 512 &&
    clean(input.text) === input.text &&
    !input.replyTo
  ) {
    const interest = catalogue && attention(input, catalogue);
    if (typeof interest === "string") {
      const result: Interpretation = { pending: "unrelated", noResearch: true };
      controls.add(result);
      notices.set(result, interest);
      return result;
    }
    if (interest) {
      const result: Interpretation = { pending: "unrelated", interests: [interest] };
      controls.add(result);
      return result;
    }
    const directive = memory && memoryControl(input);
    if (directive) {
      const result: Interpretation = {
        pending: "unrelated",
        memory: [directive],
        noResearch: true,
      };
      controls.add(result);
      return result;
    }
    // Only a direct, complete selector can pull one fact into ordinary chat.
    const use = /^(?:请)?(?:根据|按|结合|参考)我的([^，,\r\n]+)[，,]\s*\S/u.exec(input.text);
    const target = memory && use && slot(use[1]);
    if (target) {
      const decision = await interpretOriginals(turn);
      if (decision.pending === "unrelated" && !decision.save && !decision.pickup)
        return {
          ...decision,
          recall: { scope: target.scope, keys: [target.key], limit: 1 },
          noResearch: true,
        };
    }
  }
  return interpretOriginals(turn);
}
