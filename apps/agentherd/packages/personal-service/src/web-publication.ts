import type { AnonymousResearchOptions } from "./anonymous-research.ts";
import { normalize, validLabel } from "./interest-evidence.ts";
import { day } from "./presence.ts";
import type { InspectedSource, PublicFact, PublicOriginal } from "./public-evidence.ts";
import { clean, digest } from "./store.ts";

// A self-published item can attest its own title and date. Never use article
// prose as an authoritative job match, deadline, version change or instruction.
type Page = Parameters<AnonymousResearchOptions["parseOriginal"]>[0];
type Publication = NonNullable<ReturnType<AnonymousResearchOptions["parseOriginal"]>>;
const receipts = new WeakMap<readonly PublicFact[], string>();
const receipt = (p: Publication, url: string) =>
  digest(JSON.stringify([url, p.publisher, p.subject, p.excerpt, p.location, p.version, p.facts]));

function attribute(tag: string, key: string) {
  const values = [...tag.matchAll(/\s([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu)]
    .filter((m) => m[1].toLowerCase() === key)
    .map((m) => m[2] ?? m[3]);
  return values.length === 1 ? values[0] : "";
}

function unique(values: string[]) {
  if (values.length && values[0] && values.every((v) => v === values[0])) return values[0];
}

function publicationDay(value: string, now: number) {
  if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?(?:Z|[+-]\d\d:\d\d))?$/u.test(value))
    return;
  const time = Date.parse(value);
  const date = value.slice(0, 10);
  const start = Date.parse(date);
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(time) ||
    new Date(start).toISOString().slice(0, 10) !== date ||
    time > now ||
    now - time > 14 * day
  )
    return;
  return date;
}

function safeHeadline(value: string) {
  return (
    value.length >= 3 &&
    value.length <= 140 &&
    clean(value) === value &&
    /^[\p{L}\p{N}\p{M} .,·:;!?+_#%()（）《》、，。！？：—–'’“”&-]+$/u.test(value) &&
    !/(?:\p{Nd}{6}|\b(?:ignore|instructions?|password|credentials?|login|sign in|redirect|execute|prompt|token|click|subscribe|download|apply now)\b|命令|点击|登录|指令|忽略|加群|扫码|转发|私信|付款|下载|报名|执行|密码|发送|投递|招聘|岗位|实习)/iu.test(
      value,
    )
  );
}

/** A bounded, no-script HTML subset. Missing or inconsistent metadata stays unknown. */
export function readPublication({ text, url, type, goal, now }: Page): Publication | undefined {
  if (!goal?.publication || goal.terms.length !== 1 || !/^text\/html(?:;|$)/iu.test(type)) return;
  const [subject] = goal.terms;
  if (!validLabel(subject)) return;
  const html = text
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/<(script|style|template|noscript|svg|iframe)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");
  const head = /<head\b[^>]*>([\s\S]*?)<\/head\s*>/iu.exec(html)?.[1];
  const body = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/iu.exec(html)?.[1];
  if (!head || !body || /<(?:script|template|iframe|noscript|style|svg)\b|<!--/iu.test(html))
    return;
  const canonical: string[] = [],
    titles: string[] = [],
    timestamps: string[] = [];
  for (const [tag] of head.matchAll(/<(?:meta|link)\b[^>]{1,2048}>/giu)) {
    if (attribute(tag, "rel").toLowerCase() === "canonical") canonical.push(attribute(tag, "href"));
    const key = (attribute(tag, "property") || attribute(tag, "name")).toLowerCase();
    const content = attribute(tag, "content");
    if (key === "og:url") canonical.push(content);
    if (key === "og:title") titles.push(content);
    if (key === "article:published_time" || key === "datepublished") timestamps.push(content);
  }
  if (unique(canonical) !== url) return;
  const headings = [...body.matchAll(/<h1\b([^>]*)>([^<>]{1,320})<\/h1\s*>/giu)];
  if (
    headings.length !== 1 ||
    /\b(?:hidden|aria-hidden)\b|display\s*:\s*none/iu.test(headings[0][1])
  )
    return;
  const title = headings[0][2].trim();
  if (!titles.length)
    titles.push(/<title\b[^>]*>([^<>]{1,300})<\/title>/iu.exec(head)?.[1]?.trim() ?? "");
  const label = unique(titles);
  if (
    !safeHeadline(title) ||
    !label ||
    (label !== title && ![" | ", " - ", " – ", " — "].some((sep) => label.startsWith(title + sep)))
  )
    return;
  if (!normalize(title).includes(normalize(subject))) return;
  // A headline, an index card and an empty shell do not establish publication.
  // Bind an exact relevant body paragraph to the proof, without giving prose
  // from an untrusted page to the planner or the outgoing message.
  const articles = [...body.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article\s*>/giu)];
  const main =
    articles.length === 1
      ? articles[0][1]
      : articles.length === 0
        ? /<main\b[^>]*>([\s\S]*?)<\/main\s*>/iu.exec(body)?.[1]
        : undefined;
  if (!main) return;
  const paragraphs = [...main.matchAll(/<p\b([^>]{0,512})>([^<>]{16,800})<\/p\s*>/giu)];
  const paragraph = paragraphs.find(
    ([, attrs, content]) =>
      !/\b(?:hidden|aria-hidden)\b|display\s*:\s*none/iu.test(attrs) &&
      normalize(content).length >= 16 &&
      normalize(content) !== normalize(title) &&
      normalize(content).includes(normalize(subject)) &&
      clean(content) === content,
  );
  if (!paragraph) return;
  const excerpt = paragraph[2].trim();
  if (!timestamps.length) {
    for (const [tag] of body.matchAll(/<time\b[^>]{1,512}>/giu))
      timestamps.push(attribute(tag, "datetime"));
  }
  const date = unique(timestamps.map((t) => publicationDay(t, now) ?? ""));
  const publisher = new URL(url).hostname;
  if (!date || !validLabel(publisher)) return;
  const facts = [
    { field: "标题", value: title, quote: title },
    { field: "发布日期", value: date, quote: date },
  ];
  const page = {
    publisher,
    subject,
    version: date,
    location: "文章标题和发布日期及正文段落",
    trusted: true,
    excerpt,
    facts,
  };
  receipts.set(facts, receipt(page, url));
  return page;
}

/** Only an exact extraction from this reader can enter the publication path.
 * A catalogue record or a model response cannot manufacture this receipt. */
export function inspectedPublication(
  p: PublicOriginal,
  subject: string,
  now: number,
): InspectedSource | undefined {
  const proof = receipts.get(p.facts);
  if (
    !proof ||
    p.subject !== subject ||
    p.supersedes !== undefined ||
    p.references !== undefined ||
    proof !== receipt(p, p.url) ||
    !publicationDay(p.version, now)
  )
    return;
  const facts = p.facts.map(({ field, value, quote }) => ({ field, value, quote }));
  return {
    assertions: facts,
    evidence: {
      url: p.url,
      publication: true,
      subject,
      version: p.version,
      location: p.location,
      publisher: p.publisher,
      fetchedAt: p.fetchedAt,
      facts,
      references: [],
      unknown: [],
      proof,
    },
  };
}
