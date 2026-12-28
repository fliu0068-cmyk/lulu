import {
  type AttachmentProof,
  asksForAttachment,
  editionEvidence,
  type MailTrace,
  type WeeklyRule,
} from "./mail-policy.ts";

type Range = [number, number];
type FileMention = { title: string; version: number; range: Range };
type Proposal = {
  trace: MailTrace;
  title?: string;
  when?: string;
  weekly?: WeeklyRule;
  recipient?: string;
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
export function attachmentMention(text: string): FileMention | undefined {
  let found: FileMention | undefined;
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
    if (!version) continue;
    const suffix = r.take(/^(?:作为|作|当作)附件/u);
    if (
      !!prefix === !!suffix ||
      !/^(?:[，,。；;！!.]|$|(?:再|就)?(?:发|寄|投递)|\bsend\b)/iu.test(r.rest)
    )
      continue;
    const [n] = editionEvidence(text.slice(...version));
    if (!n || found) return;
    found = { title, version: n, range: [start, (suffix ?? version)[1]] };
  }
  return found;
}

export function attachmentLabel(text: string) {
  const file = attachmentMention(text);
  return file ? `附件《${file.title}》 V${file.version}` : "完整的附件清单和版本";
}

// Only a workflow condition can go to the generic satisfaction callback.
// Check the condition itself so dates in a file title or address stay literal.
function timedCondition(when: string) {
  const value = when.normalize("NFKC");
  const compact = value.replace(/\s+/gu, "");
  return (
    /每|隔天|翌日|次日|周末|(?:今|明|后|次)(?:天|日|晚|早|晨|夜|午)|(?:上|下|这|本)(?:个)?(?:周|月|季度|年|星期|礼拜)|(?:周|星期|礼拜)[一二三四五六日天]|上午|中午|下午|晚上|早上|傍晚|凌晨/u.test(
      compact,
    ) ||
    /[0-9〇零一二三四五六七八九十两半]+(?:个)?(?:小时|年|月|周|日|号|天|点|时|分|秒|刻)|\d[:./-]\d/u.test(
      compact,
    ) ||
    /\b(?:today|tomorrow|tonight|midnight|noon|every|each|next|daily|weekly|monthly|yearly|hourly|weekends?|(?:mon|tues|wednes|thurs|fri|satur|sun)day|minutes?|hours?|days?|weeks?|months?|years?)\b|\d\s*(?:a\.?m|p\.?m)\b/iu.test(
      value,
    )
  );
}

function prerequisite(r: Source, when: string) {
  if (timedCondition(when)) return;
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

function weeklySource(r: Source, rule: WeeklyRule) {
  const revision = r.take(/^(?:改成|改为|调整为)/u);
  if (!!revision !== !!rule.replace) return;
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
  if (p.recipient) r.take(`${p.recipient}写的`);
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
  if (version && editionEvidence(r.text.slice(...version))[0] !== p.trace.body?.version)
    return false;
  r.take(/^(?:作为|作)正文/u);
  return true;
}

function readSave(r: Source, title: string) {
  if (r.take(/^(?:先)?(?:另存|保存|存)一份/u)) return true;
  const start = r.at;
  if (r.take(/^(?:先)?(?:另存|保存|存)(?:为|成)/u) && r.title(title)) return true;
  r.at = start;
  return false;
}

// A private copy can survive a later file or delivery failure. Validate its
// own name before saving. A catalog entry created by this turn is no proof.
export function requestedCopy(text: string, title: string) {
  for (const part of text.matchAll(/《[^《》]*》|(?:另存|保存|存)(?:一份|为|成)/gu)) {
    if (part[0].startsWith("《")) continue;
    return readSave(new Source(text, part.index), title);
  }
  return false;
}

function destination(r: Source, value?: string) {
  const start = r.at;
  if (!r.take(/^(?:给|到|至|\bto\b)/iu)) return;
  r.take(/^(?:这个)?邮箱[：:]/u);
  const target = value && r.take(value);
  if (target) return target;
  r.at = start;
}

// This is a verifier for one model proposal, not an intent detector. Every
// material clause must be accounted for exactly once. Unknown text vetoes
// delivery without discarding the draft or the owner's independent private copy.
export function deliveryEvidence(text: string, p: Proposal) {
  const r = new Source(text);
  const mention = p.attachment && attachmentMention(text);
  if (
    p.attachment &&
    (!mention || mention.title !== p.attachment.title || mention.version !== p.attachment.version)
  )
    return;
  let attachmentRange: Range | undefined;
  let recipientRange: Range | undefined;
  let condition: Range | undefined;
  const takeFile = () => {
    if (!mention || attachmentRange || r.at !== mention.range[0]) return;
    attachmentRange = r.take(text.slice(...mention.range));
    r.separator();
  };
  const takeDestination = () => {
    if (!recipientRange) recipientRange = destination(r, p.recipient);
  };
  r.take(/^(?:请|麻烦你|麻烦|please\b|kindly\b)/iu);
  const englishDay = p.weekly && r.take(/^every [a-z]+\b/iu);
  if (p.weekly) {
    if (p.attachment || p.savedTitle || asksForAttachment(text)) return;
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
      condition = weeklySource(r, p.weekly);
      if (!condition) return;
    }
  } else {
    if (p.when) {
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
    if (p.savedTitle && readSave(r, p.savedTitle)) {
      saved = true;
      r.separator();
    }
    if (p.trace.op === "compose-send") {
      takeDestination();
      // An omitted contact cannot supply an address. Preserve only the ability
      // to ask for the missing person when a salutation precedes the writing request.
      if (!p.recipient) r.take(/^给\p{Script=Han}{1,4}(?:老师|教授|先生|女士)(?=写|起草)/u);
      // A free-form modifier could require an unsupported file or condition.
      if (
        r.take(
          /^(?:写|拟|起草)(?:一封|一份|封|份)?(?:(?:工作|项目|进展|进度|汇报|申请|通知|感谢|邀请|回复)?邮件|信|稿子|说明|正文)/u,
        )
      ) {
        takeDestination();
        r.separator();
      }
    } else if (readReference(r, p) === false) return;
    if (p.savedTitle && !saved) {
      if (!readSave(r, p.savedTitle)) return;
      r.separator();
    }
    takeFile();
    takeDestination();
    r.take(/^(?:写好|写完|存好|起草好)(?:之后|以后|后)?/u);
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
  if (mention && !attachmentRange) {
    r.separator();
    takeFile();
  }
  if (!r.done() || !!attachmentRange !== !!p.attachment) return;
  return { delivery, condition, recipientRange, attachmentRange };
}
