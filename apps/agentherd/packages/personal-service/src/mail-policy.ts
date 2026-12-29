import type { Action, Outcome, PendingImpact } from "./actions.ts";
import type { ArtifactVersion } from "./artifacts.ts";
import { clean, digest, key } from "./store.ts";
import type { Conversation, Message } from "./types.ts";

export type MailBody =
  | { kind: "document"; artifactId: string; version: number }
  | { kind: "message"; id: string; version: number };
export type Recipient = { name: string } | { address: string };
export type AttachmentRef = Pick<ArtifactVersion, "artifactId" | "version">;
export type AttachmentProof = AttachmentRef &
  Pick<ArtifactVersion, "length" | "digest" | "title" | "kind" | "sourceMessage">;
type Send = { recipient?: Recipient; saveAs?: string; when?: string; attachment?: AttachmentRef };
export type WeeklyRule = {
  weekday: number;
  time: string;
  title: string;
  when: string;
  replace?: string;
};
export type MailFinal = ArtifactVersion & {
  owner: string;
  source: string;
  period: string;
  when: string;
  finalizedAt: number;
};
export interface MailOccurrence {
  period: string;
  zone: string;
  scheduledAt: number;
  when: string;
  step: string;
  target: string;
  state: Action["state"] | "skipped";
  actionId?: string;
  artifactId?: string;
  version?: number;
  digest?: string;
  length?: number;
  receipt?: string | null;
  stopped?: boolean;
}
type Operation =
  | { op: "conversation" }
  | { op: "advice"; answer: string }
  | { op: "compose"; draft: string }
  | { op: "save"; title: string; body: MailBody }
  | ({ op: "send"; body: MailBody } & Send)
  | ({ op: "compose-send"; draft: string } & Send)
  | ({ op: "weekly"; recipient?: Recipient } & WeeklyRule)
  | { op: "supply-recipient"; request: string; recipient: Recipient }
  | { op: "clarify"; request: string; qualifier: string }
  | { op: "resume"; request: string }
  | { op: "stop" | "uncertain" };
export type MailIntent = Operation & { pending?: PendingImpact };
export type MailDecision = MailIntent & {
  source: string;
  text: string;
  evidence?: { instruction: string; order: string[] };
};
export interface MailTrace {
  op: MailIntent["op"];
  instruction: [number, number];
  order: string[];
  recipient?: "directory" | "owner-address";
  recipientRange?: [number, number];
  condition?: [number, number];
  delivery?: [number, number];
  attachmentRange?: [number, number];
  body?: MailBody;
  attachment?: AttachmentProof;
  continuation?: Pick<MailTrace, "op" | "instruction" | "recipientRange"> & { source: string };
}
export type MailTurn = Parameters<Conversation>[0] & {
  pending: readonly string[];
  documents: readonly Pick<ArtifactVersion, "artifactId" | "title" | "version">[];
  documentsOmitted: boolean;
  attachments: readonly Pick<ArtifactVersion, "artifactId" | "title" | "kind" | "version">[];
  attachmentsOmitted: boolean;
  findDocument: (
    title: string,
    version: number,
  ) => Pick<ArtifactVersion, "artifactId" | "title" | "version"> | undefined;
  clarification?: { request: string; qualifiers: readonly string[] };
};
export interface MailContact {
  owner: string;
  id: string;
  name: string;
  qualifier: string;
  address: string;
  verified: boolean;
}
export interface MailAccount {
  owner: string;
  id: string;
  verified: boolean;
  canSendBody: boolean;
  canSendAttachment?: boolean;
}
export interface MailEnvelope {
  id: string;
  account: string;
  to: string;
  body: string;
  attachment?: AttachmentProof & { bytes: Uint8Array };
}
export interface MailOptions {
  timeoutMs?: number;
  classify: (turn: MailTurn) => Promise<MailDecision>;
  // Synchronous, owner-scoped snapshots. No provider call inside the local transaction.
  account: (owner: string) => MailAccount | undefined;
  contacts: (owner: string) => readonly MailContact[];
  weekly?: {
    timeZone: (owner: string) => string;
    finals: (
      owner: string,
      request: Readonly<
        WeeklyRule & { source: string; period: string; scheduledAt: number; zone: string }
      >,
    ) => readonly MailFinal[];
  };
  satisfied?: (owner: string, when: string) => boolean;
  send: (envelope: Readonly<MailEnvelope>, signal: AbortSignal) => Promise<Outcome>;
  lookup?: (key: Readonly<Pick<MailEnvelope, "account" | "id">>) => Promise<Outcome>;
}
export interface MailResult {
  source: string;
  state:
    | Action["state"]
    | "conversation"
    | "advice"
    | "composed"
    | "saved"
    | "needs-recipient"
    | "unavailable"
    | "held"
    | "scheduled"
    | "stopped";
  trace?: MailTrace;
  impact?: PendingImpact;
  saved?: ArtifactVersion;
  actionId?: string;
  receipt?: string | null;
  stopped?: boolean;
}

const fields: Record<MailIntent["op"], readonly string[]> = {
  conversation: ["pending"],
  advice: ["answer"],
  compose: ["draft"],
  save: ["title", "body"],
  send: ["body", "recipient", "saveAs", "when", "attachment"],
  "compose-send": ["draft", "recipient", "saveAs", "when", "attachment"],
  weekly: ["recipient", "weekday", "time", "title", "when", "replace"],
  "supply-recipient": ["request", "recipient"],
  clarify: ["request", "qualifier"],
  resume: ["request"],
  stop: [],
  uncertain: [],
};

function only(value: object, names: readonly string[]) {
  if (
    !value ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).some((k) => !names.includes(k))
  )
    throw Error("Unsupported mail fields");
}

export function plain(text: string) {
  if (
    typeof text !== "string" ||
    !text.trim() ||
    Buffer.byteLength(text) > 12_000 ||
    text.includes("\0") ||
    clean(text) !== text ||
    Buffer.from(text).toString() !== text
  )
    throw Error("Invalid plain text");
  return text;
}

// A direct negative can put the letter, its recipient or both before the verb.
// Do not infer a recipient or release work from this narrow, intake-only check.
function defersDeliveryClause(words: string) {
  const denial =
    /^(?:别|不要|不用|不必|不许|不准|不|暂停|停(?:止|下)?|暂缓|取消|禁止|勿|暂不|无需|莫)\s*(?:再|继续|急着)?\s*/u.exec(
      words,
    );
  if (!denial) return false;
  const rest = words.slice(denial[0].length).replace(/^一下\s*/u, "");
  const verb =
    /(?:发(?:送|给|出|过去)?|投(?:递)?|寄(?:出|送|给)?)(?!烧|言|生|现|布|表|展|起|挥|愁|光|票|行|明|育|财|音|放|射|资|影|诉)/u.exec(
      rest,
    );
  if (!verb) return false;
  if (verb.index === 0) return true;
  const object = rest.slice(0, verb.index).trim();
  // A name ending in 发 can be the object of an unrelated call or greeting.
  // Keep a later delivery verb eligible even when the name contains 发.
  if (
    verb[0] === "发" &&
    /^(?:给|向|替|帮|对)/u.test(object) &&
    /^(?:打电话|回电话|打招呼|打分|评分|问好|道歉|回电|留言)[了吧啊嘛呀呢哦啦 ]*$/u.test(
      rest.slice(verb.index + 1).trim(),
    )
  )
    return false;
  return (
    /^(?:把|将|给|向|往|替|帮|对)(?:[\p{L}\p{N}\p{M}._+@·\s-]{0,300})$/u.test(object) ||
    /^(?:(?:这|那|上一|之前的|刚才的)?封(?:邮件|信)?|邮件|信件|原邮件|旧信)(?:再|继续)?$/u.test(
      object,
    )
  );
}

// Read polite lead-ins and timing words on either side of the letter.
function restrictionWords(text: string) {
  return text
    .trim()
    .replace(
      /^(?:(?:麻烦你?|请你?|帮我|替我|还是|但(?:是)?|暂时|暂且|现在|先|也|都)\s*){1,8}/u,
      "",
    );
}

const letterPrefix =
  /^(?:(?:(?:之前|刚才|先前|原来)的?)?(?:[那这]一?封|上一封|第[一二三四五六七八九十0-9]+封)(?:电子邮件|邮件|信件|信)?|原邮件|旧信|电子邮件|邮件|信件)/u;

// An address may precede the article, follow it or stand beside a bare
// mail noun. Do not remove a name unless a letter expression follows.
function letterTopic(words: string) {
  const subject = restrictionWords(words).replace(/^(?:把|将)\s*/u, "");
  const addressed =
    /^((?:[那这]一?|上一)封)?(?:发给|寄给|写给|给|致)[\p{L}\p{N}\p{M}._+@·\s-]{1,300}?的(?=(?:[这那]一?封|上一封|电子邮件|邮件|信))/u.exec(
      subject,
    );
  if (addressed) return (addressed[1] ?? "") + subject.slice(addressed[0].length);
  const name = /^\p{Script=Han}{1,3}(?:老师|教授|先生|女士)的?\s*/u.exec(subject);
  const rest = name && subject.slice(name[0].length);
  return rest && letterPrefix.test(rest) ? rest : subject;
}

// A direct restriction can precede or follow a separate private request.
// Do not turn a title, a reported example or a restriction on a specific
// private draft into a command about every previous letter.
export function defersMail(text: string) {
  const direct = ownerWords(text)
    .replace(
      /‘[^‘’]*’|“[^“”]*”|"[^"]*"|'[^']*'|「[^「」]*」|『[^『』]*』|«[^«»]*»|\x60[^\x60]*\x60/gu,
      " ",
    )
    .replace(/^\s*>.*$/gmu, "");
  return direct.split(/[，,。；;！!？?\n]/u).some((clause) => {
    const topic = letterTopic(clause);
    const letter = letterPrefix.exec(topic);
    const words = letter
      ? restrictionWords(topic.slice(letter[0].length).replace(/^的(?:发送|寄送|投递)/u, ""))
      : topic;
    // The full object matters. A subscription concerning a letter is not
    // a restriction on the letter, even if the addressee begins with 发给.
    const stop = /^(?:取消|暂停|停(?:止|下)?|撤销|撤回|暂缓)\s*(?:一下)?\s*/u.exec(words);
    if (stop) {
      const target = letterTopic(
        words
          .slice(stop[0].length)
          .replace(/[吧了啊呀]{1,3}$/u, "")
          .trim()
          .replace(/的(?:发送|寄送|投递)$/u, ""),
      );
      const object = letterPrefix.exec(target);
      if (letter ? !target : object?.[0] === target) return true;
      if (object && /^(?:列表)?订阅/u.test(target.slice(object[0].length))) return false;
    }
    return (
      defersDeliveryClause(words) ||
      /^(?:please\s+)?(?:do not|don['’]t|never|stop|pause|cancel)\s+(?:send(?:ing)?|deliver(?:ing)?|delivery)\b/iu.test(
        words,
      )
    );
  });
}

// A classifier label alone cannot undo a direct "do not submit" instruction.
// Keep this a separate affirmative sentence, without a new body or recipient.
export function mailContinuation(text: string): { position?: number } | undefined {
  // Reported words may precede a separate direct instruction. Replacing
  // the quote must still leave a complete affirmative continuation.
  const words = text.replace(/‘[^‘’]*’|“[^“”]*”|"[^"]*"|'[^']*'/gu, "\0");
  const direct = words.replace(
    /^(?:\p{L}{1,4}(?:原话是|说|写道))?[：:]?\0[。！!，,\s]+(?:这(?:条|句|段)(?:话)?(?:别|不要|不用)(?:照做|采纳|执行)[，,\s]+)?/u,
    "",
  );
  if (mixed.test(direct)) return;
  const source = direct.trim().replace(/^请/u, "");
  const target =
    /^(?:(?:之前|刚才|先前|原来)?[那这]封(?:邮件)?|第([一二三四五六七八九十0-9]+)封(?:邮件)?|原邮件)[，, ]*/u.exec(
      source,
    );
  const action = source
    .slice(target?.[0].length ?? 0)
    .replace(/^按原(?:来)?(?:的)?(?:条件|计划|要求)/u, "");
  if (!/^(?:继续|照常|照旧|恢复)(?:发(?:送)?|投(?:递)?|寄出)(?:吧)?[。！!]*$/u.test(action)) return;
  const ordinal = target?.[1];
  if (!ordinal) return {};
  if (/^[1-9][0-9]*$/u.test(ordinal)) {
    const position = Number(ordinal);
    if (Number.isSafeInteger(position)) return { position };
    return;
  }
  const digits = "一二三四五六七八九";
  if (ordinal.length === 1 && digits.includes(ordinal))
    return { position: digits.indexOf(ordinal) + 1 };
  const tens = /^([二三四五六七八九]?)十([一二三四五六七八九]?)$/u.exec(ordinal);
  if (!tens) return;
  const high = tens[1] ? digits.indexOf(tens[1]) + 1 : 1;
  const low = tens[2] ? digits.indexOf(tens[2]) + 1 : 0;
  return { position: high * 10 + low };
}

// Preserve offsets while excluding document titles from recipient and condition evidence.
function ownerWords(text: string) {
  return text.replace(/《[^《》]*》/gu, (title) => " ".repeat(title.length));
}

const attachmentMarker = /附上|附带|附加|随附|另附|附件|\battach(?:ments?|ed|ing)?\b/iu;
export function asksForAttachment(text: string) {
  return attachmentMarker.test(ownerWords(text));
}

function range(text: string, exact: string): [number, number] {
  const start = text.indexOf(exact);
  if (start < 0 || !exact.trim()) throw Error("Missing owner evidence");
  return [start, start + exact.length];
}

type RecipientSource = Pick<Message, "owner" | "text"> & {
  recipientRange: [number, number] | undefined;
};

const addressPrefix =
  /^[a-z0-9_+-]+(?:[.][a-z0-9_+-]+)*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:[.][a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+/iu;

type RecipientWord = { literal: string; kind: "address" | "salutation" | "name" };
const salutationPrefix = /^(?:\p{Script=Han}(?:老师|教授|先生|女士)|导师|负责人)/u;

// A bare name ends at a separator, the end of the turn or a writing frame.
// Never split a delivery or save verb off its end. In particular, the last
// character of a person's name cannot establish a positive instruction.
export function recipientWord(text: string): RecipientWord | undefined {
  const mailbox = addressPrefix.exec(text)?.[0];
  if (mailbox) return mailbox.length <= 254 ? { kind: "address", literal: mailbox } : undefined;
  const salutation = salutationPrefix.exec(text)?.[0];
  if (salutation) return { kind: "salutation", literal: salutation };
  // This is a lexical boundary only. Check for competing instructions
  // separately, even when the complete spelling occurs in the directory.
  const name =
    /^\p{Script=Han}{1,3}?(?=$|[\s，,。；;！!.]|写|拟|起草|(?:吧|即可)[。！!.\s]*$)/u.exec(
      text,
    )?.[0] ?? /^[a-z][a-z-]{0,63}(?=$|[\s，,。；;！!.]|\p{Script=Han})/iu.exec(text)?.[0];
  if (name) return { kind: "name", literal: name };
}

// Take one owner-scoped snapshot per admission. Both the source boundary and
// the selected address must refer to that snapshot. Reopen it at the next claim.
export function mailDirectory(options: MailOptions, owner: string) {
  let snapshot: MailContact[] | null | undefined;
  return {
    get entries() {
      if (snapshot === undefined) {
        try {
          snapshot = options
            .contacts(owner)
            .filter((c) => c?.owner === owner)
            .map((c) => ({ ...c }));
        } catch {
          snapshot = null;
        }
      }
      return snapshot;
    },
    get unavailable() {
      return snapshot === null;
    },
  };
}

export type MailDirectory = ReturnType<typeof mailDirectory>;

// An exact lookup cannot prove where the owner's words end. Reject a longer
// label across a proposed boundary. A shorter contact followed by a whole
// phrase is ambiguous too, even if the combined text is also in the directory.
// One final character can complete a short name, never supply a second action.
type NameEvidence = "literal" | "ambiguous" | "missing" | "unavailable" | MailContact[];

export function nameEvidence(
  directory: MailDirectory,
  text: string,
  word: RecipientWord,
): NameEvidence {
  if (word.kind === "address") return "literal";
  const { literal } = word;
  if (word.kind === "name" && conflictingLabel(literal)) return "ambiguous";
  const contacts = directory.entries;
  if (!contacts) return "unavailable";
  const matches: MailContact[] = [];
  for (const c of contacts) {
    // A blank or unrelated label cannot invalidate a different mandate.
    // Use a damaged label only to veto an overlap, never to select a target.
    if (typeof c.name !== "string") continue;
    const visible = c.name.replace(/[\r\n\0]/gu, "").trim();
    if (!visible || !text.startsWith(visible)) continue;
    if (visible !== c.name) return "unavailable";
    if (
      c.name.length > literal.length ||
      (word.kind === "name" && Array.from(literal.slice(c.name.length)).length > 1)
    )
      return "ambiguous";
    if (c.name === literal) matches.push(c);
  }
  if (!matches.length) return "missing";
  // Only genuine absence permits a replacement. Validate the entire set
  // before constructing a choice or a target inside the draft transaction.
  const ids = new Set<string>();
  const qualifiers = new Set<string>();
  try {
    for (const c of matches) {
      if (
        c.verified !== true ||
        !address(c.address) ||
        ids.has(key(c.id)) ||
        qualifiers.has(key(c.qualifier))
      )
        return "unavailable";
      ids.add(c.id);
      qualifiers.add(c.qualifier);
    }
  } catch {
    return "unavailable";
  }
  return matches;
}

export function matchesRecipient(word: RecipientWord, recipient: Recipient) {
  return "address" in recipient
    ? word.kind === "address" && word.literal === recipient.address
    : word.kind !== "address" && word.literal === recipient.name;
}

// Reply parsing, trace and contact selection all use the same complete token.
// Do not relax token boundaries in arbitrary prose, links or a second address.
export function recipientReply(input: Message, recipient: Recipient): RecipientSource {
  const { owner, text } = input;
  const start =
    /^\s*(?:(?:请)?(?:是|给|发给|寄给|用|收件人(?:是|为)?|邮箱(?:是|为)?|to(?=\s|[：:]))[：:]?)?\s*/iu.exec(
      text,
    )?.[0].length ?? 0;
  const word = recipientWord(text.slice(start));
  if (!word || !matchesRecipient(word, recipient)) throw Error("Missing direct recipient");
  const end = start + word.literal.length;
  if (!/^\s*(?:吧|即可)?[。！!.\s]*$/u.test(text.slice(end)))
    throw Error("Expected a direct recipient reply");
  return { owner, text, recipientRange: [start, end] };
}

// The adapter proposes a sequence. Rebuild the supported sequence locally before any step.
export function trace(input: Message, d: MailDecision): MailTrace {
  const order =
    d.op === "send" || d.op === "compose-send"
      ? [
          ...(d.op === "compose-send" ? ["compose"] : []),
          ...(d.saveAs !== undefined ? ["save"] : []),
          ...(d.attachment !== undefined ? ["attach"] : []),
          "send",
        ]
      : [d.op];
  const { text } = input;
  const instruction = d.evidence?.instruction ?? text;
  if (d.evidence !== undefined) {
    only(d.evidence, ["instruction", "order"]);
    if (
      !Array.isArray(d.evidence.order) ||
      JSON.stringify(d.evidence.order) !== JSON.stringify(order) ||
      typeof instruction !== "string" ||
      (order.includes("send") && !/[\p{L}\p{N}]/u.test(instruction)) ||
      !text.endsWith(instruction) ||
      text.indexOf(instruction) !== text.length - instruction.length
    )
      throw Error("Unbound mail sequence");
  }
  const result: MailTrace = { op: d.op, instruction: range(text, instruction), order };
  if (d.op === "supply-recipient" && d.recipient)
    result.recipientRange = recipientReply(input, d.recipient).recipientRange;
  if ("when" in d && d.when !== undefined) result.condition = range(ownerWords(text), d.when);
  return result;
}

// Evidence checks can only narrow a proposal, never promote a question to an action.
export function editionEvidence(text: string) {
  return Array.from(
    text.matchAll(/(?:\b[Vv]\s*([0-9]+)(?![0-9])|第\s*([0-9]+|[一二三四五六七八九十])\s*版)/gu),
    (match) => {
      const raw = match[1] ?? match[2];
      return Number(raw) || "一二三四五六七八九十".indexOf(raw) + 1;
    },
  );
}

function checkRecipient(r: Recipient) {
  if ("address" in r) {
    only(r, ["address"]);
    key(r.address);
  } else {
    only(r, ["name"]);
    key(r.name);
  }
}

// A restriction applies even when the remainder supplies a name or a condition.
// Quoted words cannot override a separate, direct continuation.
const denial =
  /(?:别|不要|不用|不必|不许|不行|不可|不准|停止|暂缓|暂不|不|取消|暂停|无需|禁止|勿|莫)/u;
const deniedDelivery = new RegExp(denial.source + String.raw`\s*(?:再|继续)?(?:发|寄|投)`, "u");

export function restrictsDelivery(text: string) {
  const words = ownerWords(text).replace(/‘[^‘’]*’|“[^“”]*”|"[^"]*"|'[^']*'/gu, " ");
  return (
    deniedDelivery.test(words) ||
    /撤回|反悔|算了|\b(?:do not|don’t|never|stop|cancel)\s+(?:send|deliver)/iu.test(words)
  );
}

// A directory entry proves spelling, never that the text has no other role.
// Check the entire label and embedded clauses before consuming any of it.
// These checks only veto a proposal. They never create a schedule or a send.
const delay =
  /(?:等|待|暂|缓|稍|慢点|(?:推|延|迟)(?:迟|后|期|至|到|些|点)|改[天日期]|晚[些点上]|回头|到时|[以之日]后|有空|再[说议]|过会|下[次回]|确认|批准|审核|签字|同意|通过|定稿)/u;
const calendar =
  /(?:[今明昨前后翌隔每本上下当次][天日早晚晨夜周月年季]|[周月年][初中底末]|(?:周|星期|礼拜)[一二三四五六日天末]|[一二三四五六七八九十两半几]+[点时分秒刻天日周月年号]|早上|上午|中午|下午|傍晚|晚上|凌晨|明儿|元旦|春节|国庆|中秋|端午|节后|假期|周末)/u;
const enclosure =
  /(?:附|随信|随件|[带加配补传寄送贴含要][上图表照文件档包稿页]|图片|照片|文件|原件|原图|副本|抄送|密送)/u;
const operation =
  /(?:投递|发送|发出|寄出|发给|保存|另存|继续|照常|稍停|停下|停止|撤销|取消|作废|[重改别再先转另群][发寄]|^[发寄停缓慢]$)/u;
const englishClause =
  /\b(?:no|not|never|stop|pause|hold|wait|cancel|later|delay|postpone|tomorrow|today|tonight|yesterday|next|weekly|daily|monday|tuesday|wednesday|thursday|friday|saturday|sunday|send|deliver|save|attach|enclose|include|cc|bcc|approved|finalized)\b/iu;

export function conflictingLabel(label: string) {
  if (salutationPrefix.exec(label)?.[0] === label) return false;
  return (
    restrictsDelivery(label) ||
    asksForAttachment(label) ||
    denial.test(label) ||
    delay.test(label) ||
    calendar.test(label) ||
    enclosure.test(label) ||
    operation.test(label) ||
    englishClause.test(label)
  );
}

// Inline quotation has no independent provenance. Never use it to start a new operation.
// A separate replyTo is supplied as evidence, never concatenated with input.text.
const mixed = /[“”‘’"'「」『』«»`]|(?:^|\n)\s*>|https?:\/\//iu;
export function checkDecision(input: Message, d: MailDecision) {
  if (
    !d ||
    typeof d.op !== "string" ||
    !Object.hasOwn(fields, d.op) ||
    d.source !== input.id ||
    d.text !== input.text
  )
    throw Error("Incomplete owner interpretation");
  only(d, ["source", "text", "op", "pending", "evidence", ...fields[d.op]]);
  trace(input, d);
  if (d.pending !== undefined && d.pending !== "unrelated" && d.pending !== "uncertain") {
    only(d.pending, ["stop"]);
    key(d.pending.stop);
    if (d.op === "resume" || d.op === "stop") throw Error("Conflicting continuation");
  }
  if (d.op === "conversation") return;
  if (d.op === "stop" || d.op === "uncertain" || d.op === "advice" || d.op === "compose") return;
  if (d.op !== "save" && d.op !== "compose-send" && defersMail(input.text))
    throw Error("Mail submission deferred");
  if (d.op !== "save" && /[?？]\s*$/u.test(input.text))
    throw Error("Question cannot authorize delivery");
  if (
    d.op !== "save" &&
    /(?:(?:别发|不要发|暂缓发送|取消发送|撤回|停止发送|先不发|不用发|不发了|do not send|don’t send|cancel)[^，,。.!！?？]*)[。.!！\s]*$/iu.test(
      input.text,
    )
  )
    throw Error("Unresolved ending");
  if (
    (d.op === "resume" || d.op === "supply-recipient" || d.op === "clarify") &&
    restrictsDelivery(input.text)
  )
    throw Error("A withdrawal cannot complete a delivery");
  if (d.op === "resume") {
    key(d.request);
    if (!mailContinuation(input.text)) throw Error("Unclear continuation");
    return;
  }
  if (d.op === "save") plain(key(d.title));
  if (mixed.test(input.text)) throw Error("Mixed quoted and direct request");
  if (d.op === "supply-recipient") {
    key(d.request);
    checkRecipient(d.recipient);
    return;
  }
  if (d.op === "weekly") {
    const { weekday, time, title, when, recipient, replace } = d;
    const words = ownerWords(input.text);
    if (
      /[《》]/u.test(input.text) &&
      (!input.text.includes(`《${title}》`) || input.text.split("《").length !== 2)
    )
      throw Error("Ambiguous weekly title");
    if (
      !Number.isInteger(weekday) ||
      weekday < 1 ||
      weekday > 7 ||
      typeof time !== "string" ||
      !/^([01][0-9]|2[0-3]):[0-5][0-9]$/u.test(time) ||
      !input.text.includes(key(title)) ||
      !words.includes(key(when)) ||
      !words.includes(time)
    )
      throw Error("Unbound weekly condition");
    const day = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"][
      weekday - 1
    ];
    if (
      !words.includes(`每周${"一二三四五六日"[weekday - 1]}`) &&
      !words.toLowerCase().includes(`every ${day.toLowerCase()}`)
    )
      throw Error("No explicit weekly mandate");
    if (recipient) checkRecipient(recipient);
    if (replace !== undefined) key(replace);
    return;
  }
  if (d.op === "clarify") {
    const span = range(input.text, key(d.qualifier));
    if (
      !/^\s*(?:就)?(?:是)?(?:教|负责)?\s*$/u.test(input.text.slice(0, span[0])) ||
      !/^\s*(?:的)?(?:那位|那个|这位)?[。！!.\s]*$/u.test(input.text.slice(span[1]))
    )
      throw Error("Missing direct owner clarification");
    return;
  }
  if (d.op === "send" || d.op === "compose-send") {
    if (d.recipient) {
      checkRecipient(d.recipient);
      const literal = "name" in d.recipient ? d.recipient.name : d.recipient.address;
      if (!/[\p{L}\p{N}]/u.test(input.text.replace(literal, "")))
        throw Error("A name cannot grant delivery");
    }
    if (d.attachment !== undefined) {
      only(d.attachment, ["artifactId", "version"]);
      key(d.attachment.artifactId);
      if (!Number.isSafeInteger(d.attachment.version) || d.attachment.version < 1)
        throw Error("Invalid attachment");
    }
    if (d.when !== undefined && !input.text.includes(key(d.when))) throw Error("Unbound condition");
    if (d.saveAs !== undefined) plain(key(d.saveAs));
  }
  if ("body" in d) {
    const b = d.body;
    if (b.kind === "message") only(b, ["kind", "id", "version"]);
    else if (b.kind === "document") only(b, ["kind", "artifactId", "version"]);
    else throw Error("Unsupported body");
    key(b.kind === "message" ? b.id : b.artifactId);
    if (
      d.op === "send" &&
      !d.attachment &&
      !asksForAttachment(input.text) &&
      editionEvidence(ownerWords(input.text)).some((v) => v !== b.version)
    )
      throw Error("Wrong original edition");
    if (!Number.isSafeInteger(b.version) || b.version < 1) throw Error("Invalid version");
  }
}

function address(value: string) {
  return (
    typeof value === "string" && value.length <= 254 && addressPrefix.exec(value)?.[0] === value
  );
}

export function verified(options: MailOptions, owner: string, attachment = false) {
  try {
    const account = options.account(owner);
    if (
      account?.owner === owner &&
      account.verified === true &&
      account.canSendBody === true &&
      (!attachment || account.canSendAttachment === true)
    )
      return key(account.id);
  } catch {
    // An unavailable account cannot undo a valid private save.
    return undefined;
  }
}

export type Target = { to: string; contact?: string };
export interface Choice {
  id: string;
  qualifier: string;
  fingerprint: string;
}
export type Selection = { target: Target } | { choices: Choice[] } | { unavailable: true };

function choice(contact: MailContact): Choice {
  return {
    id: key(contact.id),
    qualifier: key(contact.qualifier),
    fingerprint: digest(
      JSON.stringify([contact.id, contact.name, contact.qualifier, contact.address]),
    ),
  };
}

export function select(
  directory: MailDirectory,
  input: RecipientSource,
  recipient?: Recipient,
  prior?: { choices: Choice[]; qualifier: string },
): Selection {
  const missing = { choices: [] };
  if (!recipient || !input.recipientRange) return missing;
  const token = input.text.slice(...input.recipientRange);
  if ("address" in recipient) {
    if (!address(recipient.address) || token !== recipient.address) return missing;
    return { target: { to: recipient.address } };
  }
  if (token !== key(recipient.name)) return missing;
  const rest = input.text.slice(input.recipientRange[0]);
  const word = recipientWord(rest);
  if (!word || !matchesRecipient(word, recipient)) return { unavailable: true };
  const matches = nameEvidence(directory, rest, word);
  if (matches === "missing") return missing;
  if (!Array.isArray(matches)) return { unavailable: true };
  if (prior) {
    if (conflictingLabel(prior.qualifier)) return { unavailable: true };
    const selected = prior.choices.filter((c) => c.qualifier === prior.qualifier);
    const current = matches.filter((c) => c.qualifier === prior.qualifier);
    if (
      selected.length !== 1 ||
      current.length !== 1 ||
      choice(current[0]).fingerprint !== selected[0].fingerprint
    )
      return missing;
    return { target: { to: current[0].address, contact: key(current[0].id) } };
  }
  if (matches.length > 1) return { choices: matches.map(choice) };
  return { target: { to: matches[0].address, contact: key(matches[0].id) } };
}
