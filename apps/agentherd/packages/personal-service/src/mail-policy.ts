import type { Action, Outcome, PendingImpact } from "./actions.ts";
import type { ArtifactVersion } from "./artifacts.ts";
import { clean, digest, key } from "./store.ts";
import type { Conversation, Message } from "./types.ts";

export type MailBody =
  | { kind: "document"; artifactId: string; version: number }
  | { kind: "message"; id: string; version: number };
export type Recipient = { name: string } | { address: string };
type Send = { recipient?: Recipient; saveAs?: string; when?: string };
type Operation =
  | { op: "conversation" }
  | { op: "advice"; answer: string }
  | { op: "compose"; draft: string }
  | { op: "save"; title: string; body: MailBody }
  | ({ op: "send"; body: MailBody } & Send)
  | ({ op: "compose-send"; draft: string } & Send)
  | { op: "clarify"; request: string; qualifier: string }
  | { op: "resume"; request: string }
  | { op: "stop" | "uncertain" };
export type MailIntent = Operation & { pending?: PendingImpact };
export type MailDecision = MailIntent & { source: string; text: string };
export type MailTurn = Parameters<Conversation>[0] & {
  pending: readonly string[];
  documents: readonly Pick<ArtifactVersion, "artifactId" | "title" | "version">[];
  documentsOmitted: boolean;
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
}
export interface MailEnvelope {
  id: string;
  account: string;
  to: string;
  body: string;
}
export interface MailOptions {
  timeoutMs?: number;
  classify: (turn: MailTurn) => Promise<MailDecision>;
  // Synchronous, owner-scoped snapshots. No provider call inside the local transaction.
  account: (owner: string) => MailAccount | undefined;
  contacts: (owner: string) => readonly MailContact[];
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
    | "stopped";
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
  send: ["body", "recipient", "saveAs", "when"],
  "compose-send": ["draft", "recipient", "saveAs", "when"],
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

// The direct prefix restricts earlier mail even when the rest asks for a private draft.
export function defersMail(text: string) {
  return /^\s*(?:请)?先别投(?:[，,。！!\s]|$)/u.test(text);
}

// A classifier label alone cannot undo a direct "do not submit" instruction.
// Keep this a separate affirmative sentence, without a new body or recipient.
export function mailContinuation(text: string): { position?: number } | undefined {
  const source = text.trim().replace(/^请/u, "");
  const target =
    /^(?:(?:之前|刚才|先前|原来)?[那这]封(?:邮件)?|第([一二三四五六七八九十0-9]+)封(?:邮件)?|原邮件)[，, ]*/u.exec(
      source,
    );
  const action = source
    .slice(target?.[0].length ?? 0)
    .replace(/^按原(?:来)?(?:的)?(?:条件|计划|要求)/u, "");
  if (!/^(?:继续|照常|照旧|恢复)(?:发(?:送)?|投(?:递)?)(?:吧)?[。！!]*$/u.test(action)) return;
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
  only(d, ["source", "text", "op", "pending", ...fields[d.op]]);
  if (d.pending !== undefined && d.pending !== "unrelated" && d.pending !== "uncertain") {
    only(d.pending, ["stop"]);
    key(d.pending.stop);
    if (d.op === "resume" || d.op === "stop") throw Error("Conflicting continuation");
  }
  if (d.op === "conversation") return;
  if (d.op === "stop" || d.op === "uncertain" || d.op === "advice" || d.op === "compose") return;
  if (d.op !== "save" && defersMail(input.text)) throw Error("Mail submission deferred");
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
  if (d.op === "clarify") {
    if (!input.text.includes(key(d.qualifier))) throw Error("Missing owner clarification");
    return;
  }
  if (d.op === "send" || d.op === "compose-send") {
    if (d.recipient) {
      if ("address" in d.recipient) only(d.recipient, ["address"]);
      else only(d.recipient, ["name"]);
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
    if (!Number.isSafeInteger(b.version) || b.version < 1) throw Error("Invalid version");
  }
}

function address(value: string) {
  const pattern =
    /^[a-z0-9_+-]+(?:[.][a-z0-9_+-]+)*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:[.][a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/iu;
  return typeof value === "string" && value.length <= 254 && pattern.test(value);
}

export function verified(options: MailOptions, owner: string) {
  try {
    const account = options.account(owner);
    if (account?.owner === owner && account.verified === true && account.canSendBody === true)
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
  if (!recipient) return missing;
  if ("address" in recipient) {
    const value = recipient.address;
    // Compare the full token, including any local-part prefix or domain suffix.
    const at = input.text.indexOf(value);
    if (!address(value) || at < 0 || input.text.split("@").length !== 2) return missing;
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
  if (!input.text.includes(key(recipient.name))) return missing;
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
