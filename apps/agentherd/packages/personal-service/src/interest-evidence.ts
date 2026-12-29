import { toUSVString } from "node:util";
import { clean, digest } from "./store.ts";
import type { Message } from "./types.ts";

export interface JobFilters {
  city: string;
  role: string;
  position: string;
  direct: boolean;
  exclude?: readonly string[];
}
export interface PublicQuestion {
  /** Only the existence of a recent, dated publication. No inferred owner fields. */
  publication?: true;
  subject: string;
  fields: readonly string[];
}
export interface Evidence {
  topic: string;
  /** A stable semantic family. The visible topic can change without changing the subject. */
  family?: string;
  subject: "self" | "third-party" | "hypothetical" | "quotation";
  kind: "watch" | "practice" | "candidate" | "question" | "courtesy" | "unfinished";
  matter: string;
  span: readonly [number, number];
  until?: number;
  /** A proposal may expire earlier without imposing a permanent owner deadline. */
  suggestedUntil?: number;
  due?: number;
  filters?: JobFilters;
  /** Public terms supported by an owner span. Never derive these from a private topic label. */
  question?: PublicQuestion;
  /** Local vetoes. Do not include these in an outbound query. */
  exclusions?: readonly string[];
  reviewed?: boolean;
  reported?: boolean;
  tense?: "past" | "current" | "future";
}
export type Classifier = (
  message: Readonly<Message>,
  signal: AbortSignal,
) => Promise<readonly Evidence[]>;
export type Change =
  | { kind: "pause"; until?: number }
  | { kind: "stop" | "quiet" | "resume" | "forget" | "clarify" }
  | { kind: "exclude"; employer: string }
  | { kind: "exclude"; item: string }
  | { kind: "resolve"; item: string };

export const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");

export function validLabel(s: unknown): s is string {
  return (
    typeof s === "string" &&
    s.length > 0 &&
    s.length <= 80 &&
    s.trim() === s &&
    clean(s) === s &&
    /^[\p{L}\p{N} .+#_-]+$/u.test(s)
  );
}
export function sensitiveNumber(text: string) {
  return /\p{Nd}{5}/u.test(normalize(text).replace(/[._+#-]/gu, ""));
}

export function validPublicTerms(terms: readonly string[]) {
  if (
    !terms.every(
      (s) => validLabel(s) && s.length <= 32 && !/\.{2}|[.][a-z]{2,}\b/iu.test(normalize(s)),
    )
  )
    return false;
  // Check the whole projection as well as numeric fragments separated by field names.
  return (
    !sensitiveNumber(terms.join(" ")) &&
    !sensitiveNumber(terms.filter((s) => !/\p{L}/u.test(s)).join(" "))
  );
}

export function validQuestion(q: PublicQuestion) {
  return (
    !!q &&
    Array.isArray(q.fields) &&
    (q.publication === true
      ? q.fields.length === 0
      : q.publication === undefined && q.fields.length > 0) &&
    q.fields.length <= 8 &&
    validPublicTerms([q.subject, ...q.fields]) &&
    new Set(q.fields.map(normalize)).size === q.fields.length
  );
}
export function validFilters(f: JobFilters) {
  return (
    !!f &&
    validPublicTerms([f.city, f.role, f.position]) &&
    typeof f.direct === "boolean" &&
    (f.exclude === undefined ||
      (Array.isArray(f.exclude) && f.exclude.length <= 100 && f.exclude.every(validLabel)))
  );
}
export function familyOf(e: Evidence) {
  const f = e.filters;
  // Exclusions and duration are editable constraints, never a fresh topic identity.
  return digest(
    JSON.stringify(
      f
        ? ["jobs", ...[f.city, f.role, f.position].map(normalize)]
        : ["topic", normalize(e.family ?? e.topic)],
    ),
  );
}
export function semanticQuestion(e: Evidence) {
  if (e.question)
    return digest(
      JSON.stringify([
        "question",
        normalize(e.question.subject),
        ...e.question.fields.map(normalize).sort(),
      ]),
    );
}
export function semanticJobFamily(e: Evidence) {
  if (e.filters && e.family)
    return digest(
      JSON.stringify([
        "job-family",
        ...[e.filters.city, e.family, e.filters.position].map(normalize),
      ]),
    );
  return undefined;
}
// Interpret spans in the stored UTF-16 text. An interpreter's "self" label cannot
// turn a quotation, a quoted line or a code sample into the owner's instruction.
const quotes = new Map(
  Object.entries({
    "“": "”",
    "‘": "’",
    "「": "」",
    "『": "』",
    "«": "»",
    "‹": "›",
    '"': '"',
    "'": "'",
    "＂": "＂",
    "＇": "＇",
  }),
);
function escapedDoubleQuote(text: string, at: number) {
  let first = at;
  while (text.charAt(first - 1) === "\\") first--;
  return (at - first) % 2 === 1;
}

export function ownerSpan(text: string, span: unknown): span is readonly [number, number] {
  if (!Array.isArray(span) || span.length !== 2) return false;
  const [start, end] = span;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start ||
    end > text.length
  )
    return false;
  const selected = text.slice(start, end);
  if (!selected.trim() || toUSVString(selected) !== selected) return false;
  const stack: { close: string; from: number }[] = [];
  const overlaps = (from: number, to: number) => start < to && end > from;
  // Tilde fences use Markdown line boundaries (start of input, CR or LF).
  const tokens = /(?<![^\r\n]) {0,3}(~{3,})[ \t]*|^[ \t]*>[^\r\n]*|`+|[“”‘’「」『』«»‹›"'＂＇]/gmu;
  for (const match of text.matchAll(tokens)) {
    const token = match[0];
    const at = match.index;
    const open = stack.at(-1);
    const tildes = match[1];
    if (open?.close.startsWith("~")) {
      // A closing fence needs at least the opening width and an otherwise empty line.
      if (tildes && tildes.length >= open.close.length) {
        const after = text.charAt(at + token.length);
        if (after === "" || after === "\r" || after === "\n") {
          if (overlaps(open.from, at + token.length)) return false;
          stack.pop();
        }
      }
      continue;
    }
    if (open?.close.startsWith("`") && token !== open.close) continue;
    if (tildes) {
      if (!open) stack.push({ close: tildes, from: at });
      continue;
    }
    if (token.includes(">")) {
      if (overlaps(at, at + token.length)) return false;
      continue;
    }
    if (
      (token === "'" || token === "’") &&
      /[a-z]/iu.test(text.charAt(at - 1)) &&
      /[a-z]/iu.test(text.charAt(at + 1))
    )
      continue;
    if (open && token === open.close) {
      if (token === '"' && escapedDoubleQuote(text, at)) continue;
      if (overlaps(open.from, at + token.length)) return false;
      stack.pop();
    } else {
      const close = token.startsWith("`") ? token : quotes.get(token);
      if (!close) return false;
      stack.push({ close, from: at });
    }
  }
  return stack.length === 0;
}

export function validEvidence(m: Message, e: Evidence) {
  if (
    e?.subject !== "self" ||
    (e.reported !== undefined && e.reported !== false) ||
    (e.tense !== undefined && e.tense !== "current" && e.tense !== "future") ||
    !["watch", "candidate", "practice", "unfinished"].includes(e.kind) ||
    !validLabel(e.topic) ||
    (e.family !== undefined && !validLabel(e.family)) ||
    !validLabel(e.matter) ||
    (e.filters !== undefined && !validFilters(e.filters)) ||
    !ownerSpan(m.text, e.span)
  )
    return false;
  const [start, end] = e.span;
  const stated = normalize(m.text.slice(start, end));
  if (
    e.filters &&
    ![e.filters.city, e.filters.role, e.filters.position].every((term) =>
      stated.includes(normalize(term)),
    )
  )
    return false;
  if (e.question !== undefined) {
    const q = e.question;
    if (
      (e.kind !== "watch" && !(e.kind === "practice" && e.reviewed === true)) ||
      e.filters !== undefined ||
      !validQuestion(q) ||
      ![q.subject, ...q.fields].every((s) => stated.includes(normalize(s)))
    )
      return false;
  }
  if (
    e.exclusions !== undefined &&
    (!Array.isArray(e.exclusions) ||
      e.exclusions.length > 32 ||
      !e.exclusions.every((value) => validLabel(value) && stated.includes(normalize(value))))
  )
    return false;
  if (e.until !== undefined && (!Number.isSafeInteger(e.until) || e.until <= m.at)) return false;
  if (
    e.suggestedUntil !== undefined &&
    (!Number.isSafeInteger(e.suggestedUntil) ||
      e.suggestedUntil <= m.at ||
      !["candidate", "practice"].includes(e.kind))
  )
    return false;
  if (e.kind === "watch" && e.until === undefined) return false;
  if (
    e.kind === "unfinished" &&
    (e.filters ||
      !stated.includes(normalize(e.topic)) ||
      e.due === undefined ||
      !Number.isSafeInteger(e.due) ||
      e.due <= m.at ||
      (e.until !== undefined && e.until <= e.due))
  )
    return false;
  return e.kind !== "practice" || e.reviewed === true;
}
