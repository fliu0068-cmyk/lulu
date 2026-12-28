import {
  asksForAttachment,
  editionEvidence,
  type MailTrace,
  ownerWords,
  restrictsDelivery,
} from "./mail-policy.ts";

// The store only knows the files it has. The owner must name one complete attachment
// clause, even if a second name has no match in the store.
export function singleAttachment(text: string, title: string) {
  const literal = text.includes(`《${title}》`) ? `《${title}》` : title;
  const at = text.indexOf(literal);
  if (at < 0 || text.lastIndexOf(literal) !== at) return false;
  const before = text.slice(0, at);
  const tail = text.slice(at + literal.length);
  const edition = /^\s*(?:的\s*)?(?:[vV]\s*\d+|第\s*(?:\d+|[一二三四五六七八九十])\s*版)/u.exec(
    tail,
  );
  if (!edition) return false;
  const after = tail.slice(edition[0].length);
  const prefix =
    /(?:附上|附带|附加|随附|另附|附件(?:是|为)?[：:]?|\battach(?:ment)?\b[：:]?)\s*$/iu.exec(
      before,
    );
  const suffix = /^\s*(?:作为|作|当作)附件/u.exec(after);
  if (!!prefix === !!suffix) return false;
  const leading = before.slice(0, prefix?.index);
  if (suffix && !/(?:^|[，,。；;！!])\s*(?:再|并|请)?(?:把|将)?\s*$/u.test(leading)) return false;
  const end = after.slice(suffix?.[0].length ?? 0);
  // A trailing instruction may only finish this one delivery. An extra list,
  // secondary clause or further independent object makes the file set unclear.
  const final = end.trim().replace(/^[，,。；;！!]\s*/u, "");
  if (
    final &&
    !/^(?:(?:写好|写完|存好)?(?:再|就|直接)?(?:发|寄|投递)|\bsend\b)[^，,。；;！!]*[。！!]?$/iu.test(
      final,
    )
  )
    return false;
  const rest = `${leading} ${end}`.replace(/[\w.+-]+@[\w.-]+/gu, " ");
  return !asksForAttachment(rest) && !/[《》、]|[\p{L}\p{N}_-]+\.[\p{L}\p{N}_-]+/iu.test(rest);
}

// Only echo bounded labels present in the owner's own instruction, never an
// unrelated store entry or a guessed replacement edition.
export function attachmentLabel(text: string) {
  const title =
    /《([^《》\r\n]{1,256})》/u.exec(text)?.[1] ??
    /(?:^|[\s，,：:])([\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+)(?=[\s，,。]|$)/u.exec(text)?.[1];
  const versions = editionEvidence(ownerWords(text));
  return `附件${title ? `《${title}》` : ""}${versions.length === 1 ? ` V${versions[0]}` : ""}`;
}

// These checks only veto a proposed delivery. They cannot choose an operation,
// a recipient or a condition. Test the full turn for omitted prerequisites,
// even if the interpreter cited only a shorter concluding instruction.
function completeCondition(words: string, when: string | undefined, weekly: boolean) {
  // One-shot mail has no clock. A future time or cadence cannot be treated
  // as immediate delivery, even if a classifier omitted the schedule.
  if (
    !weekly &&
    /(?:每(?:周|天|日|月)|今天|今晚|明天|后天|下周|下个月|[0-9一二三四五六七八九十两]+点|\d{1,2}[:：]\d{2}|\b(?:tomorrow|every|next week)\b)/iu.test(
      words,
    )
  )
    return false;
  const clauses = words
    .replace(/(?:写好|写完|存好|保存好|起草完)(?:之|以)?后|然后/gu, " ")
    .split(/[，,。；;！!\n]/u);
  const conditions: string[] = [];
  for (const raw of clauses) {
    const clause = raw.trim().replace(/^(?:但(?:是)?|不过|并且)\s*/u, "");
    const prefix = /^(?:仅在|只有在|如果|若是|若|等到|等|待到|待|当|在)\s*/u.exec(clause);
    const content = clause.slice(prefix?.[0].length ?? 0);
    const until = /(?:之后|以后|后|之时|时才|时再)/u.exec(content);
    if (prefix || until) {
      const condition = content
        .slice(0, until?.index)
        .replace(/时(?:把|将|给|再|才).*$/u, "")
        .trim();
      const rest = until
        ? content.slice(until.index + until[0].length)
        : content.slice(condition.length);
      if (
        !condition ||
        /(?:之后|以后|后|如果|仅在|只有在)|^\s*(?:并|且|还|等|待|需|必须)/u.test(rest)
      )
        return false;
      conditions.push(condition);
    } else if (/\b(?:if|when|once|after|unless|until|provided that)\b/iu.test(clause)) {
      const match = /^(?:only\s+)?(?:if|when|once|after|provided that)\s+(.+)$/iu.exec(clause);
      if (!match) return false;
      conditions.push(match[1].trim());
    } else if (/(?:如果|仅在|只有在|前提是|才(?:能|可|允许)?(?:发|寄|投递))/u.test(clause)) {
      return false;
    }
  }
  if (weekly) {
    if (!when || conditions.length) return false;
    const requirement = /(?:本周|当周)([^，,。；;]+?)的\s+(?:作为正文)?(?:发|寄|投递)/u.exec(words);
    return requirement ? requirement[1].trim() === when : words.includes(when);
  }
  return conditions.length === 0
    ? when === undefined
    : conditions.length === 1 && conditions[0] === when;
}

// Accept a direct clause, an object introduced by the owner or a transition
// from the preceding requested step. Mentioning a verb inside a report is not
// a directive. Keep this check independent of any particular contact or file.
function directivePrefix(before: string, verb: string, when: string | undefined) {
  let clause =
    before
      .split(/[，,。；;！!\n]/u)
      .at(-1)
      ?.trim() ?? "";
  if (/^[a-z]/iu.test(verb))
    return (
      /^(?:(?:please|kindly|then|now)\s*)*$/iu.test(clause) || /\b(?:and|then)$/iu.test(clause)
    );
  if (when && clause.includes(when))
    clause = clause
      .slice(clause.indexOf(when) + when.length)
      .replace(/^(?:之后|以后|后|时)\s*/u, "");
  return (
    !clause ||
    /^(?:请|麻烦|帮我|替我|直接|现在|立即|马上|尽快|就把|就将|把|将|按|给|再附|附上|写好|写完|存好)/u.test(
      clause,
    ) ||
    /(?:再|就|写好|写完|存好|正文|直接|照常|继续|[vV]\s*\d+|第\s*[0-9一二三四五六七八九十]+\s*版)$/u.test(
      clause,
    )
  );
}

export function deliveryRange(
  words: string,
  trace: MailTrace,
  when: string | undefined,
  weekly: boolean,
  recipient?: string,
): [number, number] | undefined {
  if (
    restrictsDelivery(words) ||
    /[？?]|尚未|没(?:有)?决定|考虑|打算|准备(?:发|寄|投)|是否|合适|适合|要不要|该不该|能否|可否|能不能|如何|怎么|抄送|密送|\b(?:not|never|stop|cancel|should|could|would|cc|bcc)\b/iu.test(
      words,
    ) ||
    !completeCondition(words, when, weekly)
  )
    return;
  const matches = Array.from(
    words.matchAll(
      /(?:发送|发出去|发过去|发出|发|寄出|寄送|寄|投递)(?=\s*(?:给|到|至|正文|邮件|吧|[，,。；;！!]|$))|\b(?:send|deliver)\b/giu,
    ),
  );
  if (matches.length !== 1) return;
  const start = matches[0].index;
  const end = start + matches[0][0].length;
  if (start < trace.instruction[0] || end > trace.instruction[1]) return;
  const verb = matches[0][0];
  if (!directivePrefix(words.slice(0, start), verb, weekly ? undefined : when)) return;
  const following = words.slice(end).trimStart();
  if (
    /^(?:正文|邮件)/u.test(following) &&
    !/^(?:正文|邮件)(?:吧)?(?:[，,。；;！!\s]|$)/u.test(following)
  )
    return;
  const directed = /^(?:给|到|至)/u.test(following);
  // A bare final character can be part of a noun. Require an independent
  // directive or an explicit completion connector for this short form.
  if (
    verb === "发" &&
    !directed &&
    !/^(?:正文|邮件)/u.test(following) &&
    !/(?:^|[，,。；;！!\s]|请|就|再|直接|现在|马上|立即|尽快|写好|写完|照常|继续)$/u.test(
      words.slice(0, start),
    )
  )
    return;
  if (directed && recipient && words.includes(recipient)) {
    const target = following.slice(1).trimStart();
    const at = target.indexOf(recipient);
    if (at < 0 || !/^(?:这个邮箱[：:]?|邮箱[：:]?)?\s*$/u.test(target.slice(0, at))) return;
    const tail = target.slice(at + recipient.length);
    if (!/^\s*(?:吧|即可)?(?:[，,。；;！!.]|$)/u.test(tail)) return;
  }
  return [start, end];
}

// Names that identify an author or a person who must sign are not destinations.
// Search the whole masked string to keep the actual UTF-16 offsets when a name repeats.
export function recipientRange(
  words: string,
  literal: string,
  trace: MailTrace,
): [number, number] | undefined {
  if (!literal.trim()) return;
  const condition = trace.condition;
  let start = words.indexOf(literal);
  while (start >= 0) {
    const end = start + literal.length;
    if (
      (!condition || end <= condition[0] || start >= condition[1]) &&
      /(?:给|发到|寄至|发送至|收件人(?:是|为)?[：:]?|(?:这个)?邮箱[：:]|\b(?:to|send))\s*$/iu.test(
        words.slice(0, start),
      ) &&
      /^(?:[\s，,。；;！!.、）)]|写|起草|发|寄|投递|准备|拟|草拟|吧|即可|$)/u.test(words.slice(end))
    )
      return [start, end];
    start = words.indexOf(literal, end);
  }
}
