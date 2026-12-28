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

// Preserve offsets while excluding document titles from recipient and condition evidence.
export function ownerWords(text: string, ...titles: (string | undefined)[]) {
  let words = text.replace(/《[^《》]*》/gu, (title) => " ".repeat(title.length));
  for (const title of titles) {
    if (title && !text.includes(`《${title}》`))
      words = words.replaceAll(title, " ".repeat(title.length));
  }
  return words;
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
  if (d.op === "supply-recipient" && d.recipient) {
    const value = "name" in d.recipient ? d.recipient.name : d.recipient.address;
    if (ownerWords(text).includes(value)) result.recipientRange = range(ownerWords(text), value);
  }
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
export function restrictsDelivery(text: string) {
  const words = ownerWords(text).replace(/‘[^‘’]*’|“[^“”]*”|"[^"]*"|'[^']*'/gu, " ");
  return /(?:别|不要|不用|不必|停止|暂缓|暂不|不|取消|暂停|无需|禁止)\s*(?:再|继续)?(?:发|寄|投)|撤回|反悔|算了|\b(?:do not|don’t|never|stop|cancel)\s+(?:send|deliver)/iu.test(
    words,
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
    // A reported remark cannot resume a suspended operation. Admit a separate
    // direct clause only after a balanced quotation, never a quoted suffix.
    const tail =
      input.text
        .replace(/‘[^‘’]*’|“[^“”]*”|"[^"]*"|'[^']*'/gu, "\0")
        .split("\0")
        .at(-1) ?? "";
    if (
      mixed.test(tail) ||
      !/[\p{L}\p{N}]/u.test(tail) ||
      mixed.test(input.text.replace(/‘[^‘’]*’|“[^“”]*”|"[^"]*"|'[^']*'/gu, ""))
    )
      throw Error("Unclear continuation");
    return;
  }
  if (d.op === "save") plain(key(d.title));
  if (mixed.test(input.text)) throw Error("Mixed quoted and direct request");
  if (d.op === "supply-recipient") {
    key(d.request);
    checkRecipient(d.recipient);
    const literal = "name" in d.recipient ? d.recipient.name : d.recipient.address;
    const reply = ownerWords(input.text);
    const start = reply.indexOf(literal);
    if (
      start < 0 ||
      !/^\s*(?:(?:请)?(?:是|给|发给|寄给|用|收件人(?:是|为)?|邮箱(?:是|为)?|to)[：:]?)?\s*$/iu.test(
        reply.slice(0, start),
      ) ||
      !/^\s*(?:吧|即可)?[。！!.\s]*$/u.test(reply.slice(start + literal.length))
    )
      throw Error("Expected a direct recipient reply");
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
    if (!input.text.includes(key(d.qualifier))) throw Error("Missing owner clarification");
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
      editionEvidence(input.text).some((v) => v !== b.version)
    )
      throw Error("Wrong original edition");
    if (!Number.isSafeInteger(b.version) || b.version < 1) throw Error("Invalid version");
  }
}

function address(value: string) {
  const pattern =
    /^[a-z0-9_+-]+(?:[.][a-z0-9_+-]+)*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:[.][a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/iu;
  return typeof value === "string" && value.length <= 254 && pattern.test(value);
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
  options: MailOptions,
  input: Message,
  recipient?: Recipient,
  prior?: { choices: Choice[]; qualifier: string },
): Selection {
  const missing = { choices: [] };
  const words = ownerWords(input.text);
  if (!recipient) return missing;
  if ("address" in recipient) {
    const value = recipient.address;
    // Compare the full token, including any local-part prefix or domain suffix.
    const at = words.indexOf(value);
    if (!address(value) || at < 0 || words.split("@").length !== 2) return missing;
    const before = input.text.slice(0, at);
    const after = input.text.slice(at + value.length);
    // Neither a path segment nor a query parameter is an owner-supplied address.
    if (
      (before && !/[\s，。；：、（(]$/u.test(before)) ||
      (after && !/^(?:[\s，。；、！）),;!]|\.(?:\s|$))/u.test(after))
    )
      return missing;
    return { target: { to: value } };
  }
  if (!words.includes(key(recipient.name))) return missing;
  let matches: MailContact[];
  try {
    matches = options
      .contacts(input.owner)
      .filter((c) => c.owner === input.owner && c.name === recipient.name);
  } catch {
    return { unavailable: true };
  }
  if (!matches.length || matches.some((c) => c.verified !== true || !address(c.address)))
    return missing;
  if (prior) {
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
