// Keep the personal service's literal quotation and Markdown boundaries.
// Source: apps/agentherd/packages/personal-service/src/interest-evidence.ts
// in this repository at 8c0d021. No dependency on the old runtime.
import { toUSVString } from "node:util";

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
