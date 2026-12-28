import type { AnonymousResearchOptions } from "./anonymous-research.ts";
import { normalize, type PublicQuestion, validLabel, validQuestion } from "./interest-evidence.ts";
import { publicLink } from "./public-evidence.ts";
import type { ResearchView } from "./public-research.ts";
import { clean } from "./store.ts";
import { publicWeb } from "./web-sources.ts";

export function exact(value: unknown, names: string): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).sort().join(",") === names
  );
}
const metadata = ["主题", "版本", "位置", "编号", "更正版本"];

/** A local catalogue describes public questions and publishing authorities.
 * It is not a list of interests and does not start a watch. */
export function sourceCatalogue(config: unknown) {
  if (config && typeof config === "object" && !Array.isArray(config) && "mode" in config)
    return publicWeb(config as Record<string, unknown>);
  if (
    !exact(config, "publishers,questions,searchUrl") ||
    !publicLink(config.searchUrl) ||
    !Array.isArray(config.publishers) ||
    !config.publishers.length ||
    config.publishers.length > 64 ||
    !Array.isArray(config.questions) ||
    !config.questions.length ||
    config.questions.length > 128
  )
    throw Error("invalid public catalogue");
  const searchUrl = config.searchUrl;
  const publishers = new Map<string, string>();
  for (const item of config.publishers) {
    if (
      !exact(item, "name,origin") ||
      !validLabel(item.name) ||
      typeof item.origin !== "string" ||
      !publicLink(`${item.origin}/notice`) ||
      new URL(item.origin).origin !== item.origin ||
      publishers.has(item.origin)
    )
      throw Error("invalid publisher");
    publishers.set(item.origin, item.name);
  }
  const questions = new Map<string, PublicQuestion>();
  for (const item of config.questions) {
    if (
      !exact(item, "fields,subject") ||
      !validLabel(item.subject) ||
      !Array.isArray(item.fields) ||
      !item.fields.every(validLabel) ||
      item.fields.some((f) => metadata.includes(f)) ||
      questions.has(normalize(item.subject))
    )
      throw Error("invalid public question");
    const q = { subject: item.subject, fields: Object.freeze([...item.fields]) };
    if (!validQuestion(q)) throw Error("invalid public question");
    questions.set(normalize(q.subject), Object.freeze(q));
  }
  function question(subject: string) {
    const entry = questions.get(normalize(subject));
    return entry?.subject === subject ? entry : undefined;
  }
  function allowed(q: PublicQuestion) {
    const entry = question(q.subject);
    return (
      !!entry &&
      !q.publication &&
      validQuestion(q) &&
      q.fields.every((k) => entry.fields.includes(k))
    );
  }
  function goal(g: ResearchView["goal"]) {
    return (
      !g.publication && g.terms.length === 1 && allowed({ subject: g.terms[0], fields: g.fields })
    );
  }
  function approved(url: unknown): url is string {
    return publicLink(url) && publishers.has(new URL(url).origin);
  }
  const parseSearch: AnonymousResearchOptions["parseSearch"] = (text) => {
    const data: unknown = JSON.parse(text);
    if (!exact(data, "results") || !Array.isArray(data.results)) return [];
    const rows: { url: string }[] = [];
    for (const hit of data.results.slice(0, 20)) {
      if (hit && typeof hit === "object" && approved(hit.url)) rows.push({ url: hit.url });
    }
    return rows;
  };
  // Plain-text bulletins are read from the publisher itself. Never let an
  // index snippet, a model, or an embedded publisher name attest an original.
  const parseOriginal: AnonymousResearchOptions["parseOriginal"] = ({ url, text, type }) => {
    if (!approved(url) || !/^text\/plain(?:;|$)/iu.test(type) || clean(text) !== text) return;
    const excerpt = text.trim();
    if (!excerpt || excerpt.length > 1000) return;
    const rows = new Map<string, { field: string; value: string; quote: string }>();
    for (const line of excerpt.split(/\r?\n/u)) {
      const quote = line.trim();
      if (!quote) continue;
      const parts = /^([^:：]+)[:：](.+)$/u.exec(quote);
      if (!parts) return;
      const field = parts[1].trim(),
        value = parts[2].trim();
      if (!validLabel(field) || !validLabel(value) || rows.has(field)) return;
      rows.set(field, { field, value, quote });
    }
    const subject = rows.get("主题")?.value,
      version = rows.get("版本")?.value,
      location = rows.get("位置")?.value;
    if (!subject || !version || !location) return;
    const entry = question(subject);
    const publisher = publishers.get(new URL(url).origin);
    if (!entry || !publisher) return;
    const facts = [];
    for (const [field, row] of rows) {
      if (metadata.includes(field)) continue;
      if (!entry.fields.includes(field)) return;
      facts.push(row);
    }
    const reference = rows.get("编号")?.value;
    const supersedes = rows.get("更正版本")?.value;
    return {
      publisher,
      subject,
      version,
      location,
      excerpt,
      facts,
      trusted: true,
      references: reference ? [reference] : [],
      supersedes,
    };
  };
  return {
    web: false as const,
    recent: undefined,
    searchUrl,
    question,
    allowed,
    goal,
    approved,
    parseSearch,
    parseOriginal,
  };
}
export type SourceCatalogue = ReturnType<typeof sourceCatalogue>;
