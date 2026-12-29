import {
  type AttachmentProof,
  asksForAttachment,
  editionEvidence,
  type MailDirectory,
  type MailTrace,
  matchesRecipient,
  nameEvidence,
  type Recipient,
  recipientWord,
  type WeeklyRule,
} from "./mail-policy.ts";

type Range = [number, number];
export type BodyReference = { title?: string; version?: number };
type FileMention = { title: string; version?: number; range: Range };
type Proposal = {
  trace: MailTrace;
  title?: string;
  when?: string;
  weekly?: WeeklyRule;
  recipient?: Recipient;
  directory: MailDirectory;
  attachment?: AttachmentProof;
  savedTitle?: string;
};

// Read only from the next unconsumed character. No search past an unfamiliar
// clause, even if the model has cited a valid short suffix of the request.
class Source {
  readonly text: string;
  at: number;
  constructor(text: string, at = 0) {
    this.text = text;
    this.at = at;
    this.space();
  }
  get rest() {
    return this.text.slice(this.at);
  }
  private space() {
    this.at += /^\s*/u.exec(this.rest)?.[0].length ?? 0;
  }
  take(token: string | RegExp): Range | undefined {
    let size: number;
    if (typeof token === "string") {
      if (!this.rest.startsWith(token)) return;
      size = token.length;
    } else {
      const match = token.exec(this.rest);
      if (match?.index !== 0) return;
      size = match[0].length;
    }
    if (!size) return;
    const start = this.at;
    this.at += size;
    this.space();
    return [start, start + size];
  }
  // A proposed save or weekly title has no prior catalog identity. Read a
  // complete, self-delimited label first. Free-form prose needs title marks.
  title(title: string) {
    const label =
      /^(?:《([^《》\r\n]{1,256})》|副本|备份|原稿|草稿|定稿|终稿|(?:项目|工作|学习|进度)?(?:报告|周报|月报|日报|年报|简报|总结|计划|记录)|[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)*)/iu.exec(
        this.rest,
      );
    if (label && (label[1] ?? label[0]) === title) return this.take(label[0]);
  }
  separator() {
    this.take(/^[，,；;。]/u);
  }
  done() {
    return /^(?:吧|即可)?[。！!.\s]*$/u.test(this.rest);
  }
}

const edition = /^(?:[vV]\s*\d+|第\s*(?:\d+|[一二三四五六七八九十])\s*版)/u;

// The same positive attachment clause identifies the catalog entry, the exact
// bytes at claim time and the label on a failure receipt. A private copy title
// elsewhere in the turn is never part of this match.
function fileClauses(text: string, copy?: MailTrace) {
  const found: FileMention[] = [];
  for (const boundary of text.matchAll(/^|[，,。；;！!\n]/gu)) {
    const r = new Source(text, boundary.index + boundary[0].length);
    const start = r.at;
    r.take(/^(?:请再|请|再|并|然后|顺便)/u);
    const prefix = r.take(
      /^(?:附上|附带|附加|随附|另附|附件(?:是|为)?[：:]?|\battach(?:ment)?\b[：:]?)/iu,
    );
    if (!prefix) r.take(/^(?:把|将)/u);
    const name = r.take(/^《[^《》\r\n]{1,256}》|^[^《》\s，,。；;！!、]{1,256}/u);
    if (!name) continue;
    const raw = text.slice(...name);
    const title = raw.startsWith("《") ? raw.slice(1, -1) : raw;
    if (!title.trim() || /[\\/\r\n\0]/u.test(title) || title === "." || title === "..") continue;
    r.take("的");
    const version = r.take(edition);
    // Without a verified file, require a marked or self-delimited filename
    // before saving. A version alone cannot make a retraction part of a name.
    if (
      !raw.startsWith("《") &&
      (!version || (copy && copy.attachment?.title !== title)) &&
      !/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)+$/iu.test(raw)
    )
      continue;
    const suffix = r.take(/^(?:作为|作|当作)附件/u);
    if (
      !!prefix === !!suffix ||
      !/^(?:[，,。；;！!.]|$|(?:再|就)?(?:发|寄|投递)|\bsend\b)/iu.test(r.rest)
    )
      continue;
    const n = version && editionEvidence(text.slice(...version))[0];
    if (version && !n) continue;
    found.push({ title, version: n, range: [start, (suffix ?? version ?? name)[1]] });
  }
  return found;
}

// Scope only the catalog lookup. The unmodified owner turn still has to
// pass readReference and the complete save or delivery sequence at claim.
export function bodyLookupText(text: string) {
  if (!text.includes("《")) return text;
  const files = fileClauses(text);
  return text.replace(/《[^《》\r\n]{1,256}》/gu, (label: string, start: number) => {
    const file = files.some(({ range }) => start >= range[0] && start + label.length <= range[1]);
    const copy = /(?:另存|保存|存)(?:为|成)\s*$/u.test(text.slice(0, start));
    return file || copy ? " ".repeat(label.length) : label;
  });
}

export function attachmentMention(text: string) {
  const files = fileClauses(text);
  const file = files.length === 1 ? files[0] : undefined;
  if (file?.version) return { ...file, version: file.version };
}

export function attachmentLabel(text: string) {
  const file = attachmentMention(text);
  return file ? `附件《${file.title}》 V${file.version}` : "完整的附件清单和版本";
}

// A positive snapshot is meaningful only for a supported workflow predicate.
// Verify every conjunct. Neither a model echo nor a final with the same label
// can turn arbitrary words into a fact about this workflow.
const final = /^(?:已定稿|finalized)$/iu;
const approval = /^(?:(?:项目状态|审核|审批|评审)?(?:已)?通过|approved)$/iu;
const signoff = /^(?:每位导师|导师|负责人|\p{Script=Han}(?:老师|教授))(?:已)?(?:签字|同意)$/u;

export function workflowCondition(when: string, weekly = false) {
  const facts = when.split(/\s*(?:并且|且|并)\s*|\s+and\s+/iu);
  return (
    (!weekly || facts.some((fact) => final.test(fact))) &&
    facts.every((fact) => final.test(fact) || approval.test(fact) || signoff.test(fact))
  );
}

function prerequisite(r: Source, when: string) {
  if (!workflowCondition(when)) return;
  const opener = r.take(
    /^(?:仅在|只有在|如果|若是|若|等到|等|待到|待|当|在|(?:only\s+)?(?:if|after|when|once)\b)/iu,
  );
  const condition = r.take(when);
  if (!condition) return;
  const closing = r.take(/^(?:之后|以后|后|之时|时)/u);
  if (!closing && !(opener && /^[，,；;]/u.test(r.rest))) return;
  r.separator();
  r.take(/^(?:再|才|就)/u);
  return condition;
}

const revisionVerb = /^(?:改成|改为|调整为)/u;
const polite = /^(?:请|麻烦你|麻烦|please\b|kindly\b)/iu;

export function revisesWeekly(text: string) {
  const r = new Source(text);
  r.take(polite);
  return !!r.take(revisionVerb);
}

function weeklySource(r: Source, rule: WeeklyRule, instruction: Range) {
  const revision = r.take(revisionVerb);
  if (!!revision !== !!rule.replace || (revision && revision[0] < instruction[0])) return;
  const weekday = "一二三四五六日"[rule.weekday - 1];
  if (!r.take(`每周${weekday}`) || !r.take(rule.time)) return;
  r.separator();
  r.take(/^(?:把|将)/u);
  if (!r.take(/^(?:本周|当周)/u)) return;
  const condition = r.take(rule.when);
  if (!condition || !r.take("的") || !r.title(rule.title)) return;
  r.take("作为正文");
  return condition;
}

// A reference is a confirmed title, a version, or a direct reference to
// the pinned draft. Opaque prose between an object and a verb is not a reference.
function readReference(r: Source, p: Proposal) {
  const saved = r.at;
  const introduced = r.take(/^(?:就把|就将|把|将|按|用)/u);
  if (!introduced && !p.title) return;
  r.take(/^(?:已保存的|已存的|已存)/u);
  const author = recipientWord(r.rest);
  if (
    author &&
    author.kind !== "address" &&
    r.rest.startsWith(`${author.literal}写的`) &&
    (author.kind === "salutation" || Array.isArray(nameEvidence(p.directory, r.rest, author)))
  )
    r.take(`${author.literal}写的`);
  // A catalog title also has independent identity and edition evidence.
  const title =
    p.title &&
    (r.title(p.title) ??
      (/^[\p{L}\p{N}_. -]+$/u.test(p.title) &&
        edition.test(r.rest.slice(p.title.length).trimStart()) &&
        r.take(p.title)));
  const direct =
    !title && r.take(/^(?:(?:这|那)(?:一)?版|这份旧稿|这份稿子|刚才那版|当前版本|原稿|稿子|正文)/u);
  const version = r.take(edition);
  // A bare opaque title at the start of a sentence could itself be a condition.
  if (title && !introduced && !version && !r.text.slice(...title).startsWith("《")) return false;
  if (!title && !direct && !version) {
    r.at = saved;
    return;
  }
  const number = version && editionEvidence(r.text.slice(...version))[0];
  if (version && number !== p.trace.body?.version) return false;
  r.take(/^(?:作为|作)正文/u);
  return { title: title ? p.title : undefined, version: number };
}

function readSave(r: Source, p: Proposal) {
  const { savedTitle: title, trace } = p;
  if (!title || r.at < trace.instruction[0]) return false;
  const start = r.at;
  const standalone = trace.op === "save";
  const defaultCopy = /^(?:副本|Copy)$/u.test(title);
  if (defaultCopy && r.take(/^(?:先)?(?:另存|保存|存)一份/u)) return true;
  if (standalone && defaultCopy && r.take(/^(?:先)?(?:另存|保存|存)这版/u)) return true;
  if (r.take(/^(?:先)?(?:另存|保存|存)(?:为|成)/u)) {
    if (r.title(title)) return true;
    // A standalone legacy label can have two Latin words at the very end.
    if (standalone && /^[a-z][a-z0-9_-]* [a-z][a-z0-9_-]*$/iu.test(title) && r.take(title))
      return true;
  }
  r.at = start;
  return false;
}

// Verify the whole instruction before writing a copy. A file mention proves
// only the wording here. Delivery still requires the independently read bytes.
export function requestedCopy(text: string, p: Proposal) {
  if (p.weekly) return;
  if (p.trace.op !== "save") return sequence(text, p, fileClauses(text, p.trace));

  const r = new Source(text);
  r.take(/^(?:请|麻烦你|麻烦)/u);
  r.take(/^(?:之前|刚才|先前)?[那这]封(?:邮件)?先别发[，,]/u);
  r.take(/^(?:帮我|替我|代我)/u);
  const reference = r.take(/^(?:把|将)这份(?=(?:先)?(?:另存|保存|存))/u)
    ? undefined
    : readReference(r, p);
  if (reference !== false && readSave(r, p) && r.done()) return { reference };
}

function destination(r: Source, p: Proposal, salutation = false) {
  const start = r.at;
  if (!r.take(/^(?:给|到|至|to(?=\s|[：:])[：:]?)/iu)) return;
  const mailbox = r.take(/^(?:这个)?邮箱[：:]/u);
  const word = recipientWord(r.rest);
  if (word && (!mailbox || word.kind === "address")) {
    const status = nameEvidence(p.directory, r.rest, word);
    // A complete literal can still ground an independent private copy during
    // an outage. Only a readable directory can admit a named delivery.
    if (
      p.recipient &&
      matchesRecipient(word, p.recipient) &&
      status !== "ambiguous" &&
      (word.kind !== "name" || Array.isArray(status) || status === "unavailable")
    )
      return r.take(word.literal);
    // A missing proposal may leave an unknown salutation before a writing
    // request. It never binds a target or bypasses an existing directory choice.
    if (
      !p.recipient &&
      salutation &&
      word.kind === "salutation" &&
      /^(?:写|起草)/u.test(r.rest.slice(word.literal.length)) &&
      status === "missing"
    ) {
      r.take(word.literal);
      return;
    }
  }
  r.at = start;
}

// This is a verifier for one model proposal, not an intent detector. Every
// material clause must be accounted for exactly once. Unknown text vetoes
// delivery without discarding the draft or the owner's independent private copy.
export function deliveryEvidence(text: string, p: Proposal) {
  const mention = p.attachment && attachmentMention(text);
  if (
    p.attachment &&
    (!mention || mention.title !== p.attachment.title || mention.version !== p.attachment.version)
  )
    return;
  return sequence(text, p, mention ? [mention] : []);
}

function sequence(text: string, p: Proposal, files: FileMention[]) {
  const r = new Source(text);
  let reference: BodyReference | undefined;
  let attachmentRange: Range | undefined;
  let recipientRange: Range | undefined;
  let condition: Range | undefined;
  let nextFile = 0;
  const takeFiles = () => {
    while (r.at === files[nextFile]?.range[0]) {
      attachmentRange = r.take(text.slice(...files[nextFile++].range));
      r.separator();
    }
  };
  const takeDestination = (salutation = false) => {
    if (!recipientRange) recipientRange = destination(r, p, salutation);
  };
  r.take(polite);
  const englishDay = p.weekly && r.take(/^every [a-z]+\b/iu);
  if (p.weekly) {
    if (
      p.attachment ||
      p.savedTitle ||
      asksForAttachment(text) ||
      !workflowCondition(p.weekly.when, true)
    )
      return;
    if (englishDay) {
      const days = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
      if (
        p.weekly.replace ||
        text.slice(...englishDay).toLowerCase() !== `every ${days[p.weekly.weekday - 1]}` ||
        !r.take(p.weekly.time)
      )
        return;
      r.separator();
    } else {
      condition = weeklySource(r, p.weekly, p.trace.instruction);
      if (!condition) return;
    }
  } else {
    if (p.when && !p.savedTitle) {
      condition = prerequisite(r, p.when);
      if (!condition) return;
    }
    if (
      p.trace.op === "compose-send" &&
      r.take(/^(?:照|按)(?:这|那)?[一二三四五六七八九十0-9]+条/u)
    )
      r.separator();
    r.take(/^(?:请)?(?:帮我|替我|代我)/u);
    r.take(/^(?:现在|直接|马上|立即|尽快)/u);
    let saved = false;
    let writing = false;
    if (p.trace.op !== "compose-send" && readSave(r, p)) {
      saved = true;
      r.separator();
    }
    if (p.trace.op === "compose-send") {
      takeDestination(true);
      // A free-form modifier could require an unsupported file or condition.
      if (
        r.take(
          /^(?:写|拟|起草)(?:一封|一份|封|份)?(?:(?:工作|项目|进展|进度|汇报|申请|通知|感谢|邀请|回复)?邮件|信|稿子|说明|正文)/u,
        )
      ) {
        writing = true;
        takeDestination();
        r.separator();
      } else if (p.savedTitle) return;
    } else {
      const resolved = readReference(r, p);
      if (resolved === false) return;
      reference = resolved;
    }
    if (p.savedTitle && !saved) {
      if (!readSave(r, p)) return;
      r.separator();
    }
    // A private copy may precede a gate on delivery. A gate before the
    // copy cannot authorize an immediate write.
    if (p.when && p.savedTitle) {
      condition = prerequisite(r, p.when);
      if (!condition) return;
    }
    takeFiles();
    takeDestination();
    const completion = r.take(/^(?:写好|写完|起草好)(?:之后|以后|后)?/u);
    if (!completion) r.take(/^存好(?:之后|以后|后)?/u);
    // A direct send must keep the specified body. A new composition needs
    // its own writing clause. Recheck both directions at every claim.
    if ((p.trace.op === "compose-send") !== (writing || !!completion)) return;
    r.take(/^(?:就|再|然后|直接|立即|马上)/u);
  }
  const delivery = r.take(
    /^(?:发送|发出去|发过去|发出|发|寄出|寄送|寄|投递|\bsend\b|\bdeliver\b)/iu,
  );
  if (!delivery || delivery[0] < p.trace.instruction[0] || delivery[1] > p.trace.instruction[1])
    return;
  if (englishDay && p.weekly) {
    r.take(/^the\b/iu);
    condition = r.take(p.weekly.when);
    if (!condition || !r.title(p.weekly.title)) return;
  } else r.take(/^(?:正文|邮件|this\b|it\b|the draft\b)/iu);
  takeDestination();
  if (nextFile < files.length) {
    r.separator();
    takeFiles();
  }
  if (!r.done() || nextFile !== files.length) return;
  return { delivery, condition, recipientRange, attachmentRange, reference };
}
