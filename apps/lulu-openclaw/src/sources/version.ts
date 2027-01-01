// Deterministic source body normalization and version comparison (W07).
//
// Only the normalized *substantive* body participates in a version: titles,
// navigation, footers, sidebars, shares and other boilerplate are removed
// before hashing. The final paragraphs remain part of the fingerprint so a
// tail-only substantive edit is a new fact. Truncated responses must never be
// normalized or compared as if they were the complete article.
import { createHash } from "node:crypto";
import type {
  QuoteSpan, RawSourceArticle, RawSourceClaim, SourceClaim, SourceLineage, SourceRecord, SourceRole,
} from "./types.ts";

export const SOURCE_PARSER_VERSION = "lulu-source-parser-v1";

export class SourceContentError extends Error {
  readonly reason: string;

  constructor(reason: string, message?: string) {
    super(message ?? reason);
    this.name = "SourceContentError";
    this.reason = reason;
  }
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ",
  ndash: "\u2013", mdash: "\u2014", hellip: "\u2026",
  lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201c", rdquo: "\u201d",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/gu, (whole, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/** Collapse formatting only; case and punctuation stay for exact quotes. */
export function normalizeWhitespace(text: string): string {
  return text
    .replace(/\r\n?/gu, "\n")
    .replace(/\u00a0/gu, " ")
    .replace(/[\u200b\u200c\u200d\ufeff]/gu, "")
    .replace(/[^\S\n]+/gu, " ")
    .replace(/ *\n */gu, "\n")
    .replace(/\n{2,}/gu, "\n")
    .trim()
    .normalize("NFC");
}

export function plainText(raw: string): string {
  return normalizeWhitespace(decodeEntities(raw.replace(/<[^>]*>/gu, " ")))
    .replace(/\n/gu, " ")
    .trim();
}

const BOILERPLATE_ATTR = /\b(?:role|class|id|data-boilerplate)\s*=\s*["'][^"']*(?:navigation|banner|contentinfo|complementary|navbar|breadcrumb|sidebar|site-header|site-footer|footer|menu|share|social|advert|advertisement|cookie|related)[^"']*["']/iu;
const BLOCK_TAGS = "p|li|blockquote";
const PROTECTED_TAGS = /^(?:article|main|body|html|p|li|blockquote)$/iu;

function stripBoilerplate(html: string): string {
  let doc = html
    .replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(/<(script|style|template|noscript|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, " ");
  // Whole navigation/header/footer/aside regions never participate.
  doc = doc.replace(/<(nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, " ");
  // Attribute-marked boilerplate (sidebars, share bars, related links, ads).
  doc = doc.replace(/<([a-z][a-z0-9-]*)\b([^>]*)>([\s\S]*?)<\/\1\s*>/giu, (whole, tag: string, attrs: string) => {
    if (!PROTECTED_TAGS.test(tag) && BOILERPLATE_ATTR.test(attrs)) return " ";
    return whole;
  });
  return doc;
}

function mainContent(doc: string): string {
  const article = /<article\b[^>]*>([\s\S]*?)<\/article\s*>/iu.exec(doc)?.[1];
  if (article !== undefined) return article;
  const main = /<main\b[^>]*>([\s\S]*?)<\/main\s*>/iu.exec(doc)?.[1];
  if (main !== undefined) return main;
  const body = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/iu.exec(doc)?.[1];
  return body ?? doc;
}

/** Deterministic HTML-to-substantive-paragraph conversion for fixtures. */
export function extractSubstantiveParagraphs(html: string): string[] {
  const doc = stripBoilerplate(html.replace(/^\ufeff/u, ""));
  const content = mainContent(doc);
  const paragraphs: string[] = [];
  for (const match of content.matchAll(new RegExp(`<(${BLOCK_TAGS})\\b[^>]*>([\\s\\S]*?)<\\/\\1\\s*>`, "giu"))) {
    const text = plainText(match[2] ?? "");
    if (text) paragraphs.push(text);
  }
  if (paragraphs.length > 0) return paragraphs;
  // Fallback for plain text or layout blocks without <p>/<li>/<blockquote>.
  const fallback = content
    .replace(/<br\b[^>]*>/giu, "\n")
    .replace(/<\/(?:div|section|article|main|h[1-6]|tr|td|th|pre)\s*>/giu, "\n")
    .replace(/<[^>]*>/gu, " ");
  return normalizeWhitespace(decodeEntities(fallback))
    .split("\n").map((line) => line.replace(/\s+/gu, " ").trim()).filter(Boolean);
}

export function normalizeSourceText(raw: Pick<RawSourceArticle, "html" | "text" | "paragraphs" | "bytes">): string {
  let html: string | undefined = raw.html;
  if (raw.bytes !== undefined) {
    try {
      html = new TextDecoder("utf-8", { fatal: true }).decode(raw.bytes);
    } catch {
      throw new SourceContentError("encoding_invalid", "source body is not valid UTF-8");
    }
  }
  let paragraphs: string[];
  if (html !== undefined) {
    paragraphs = extractSubstantiveParagraphs(html);
  } else if (raw.paragraphs !== undefined && raw.paragraphs.length > 0) {
    paragraphs = raw.paragraphs.map(plainText).filter(Boolean);
  } else if (raw.text !== undefined) {
    paragraphs = raw.text.split(/\n+/u).map(plainText).filter(Boolean);
  } else {
    paragraphs = [];
  }
  const normalizedText = paragraphs.join("\n").normalize("NFC");
  if (!normalizedText) throw new SourceContentError("no_substantive_content", "source has no substantive body");
  return normalizedText;
}

export function fingerprintText(normalizedText: string): string {
  return createHash("sha256").update(normalizedText, "utf8").digest("hex");
}

export function sourceVersion(parserVersion: string, contentFingerprint: string): string {
  return `${parserVersion}:${contentFingerprint}`;
}

export interface QuoteLocation {
  readonly start: number;
  readonly end: number;
  readonly ambiguous: boolean;
}

/** Locate a quote exactly; multiple occurrences are ambiguous, not guessed. */
export function locateQuote(normalizedText: string, rawQuote: string): QuoteLocation | null {
  const quote = normalizeWhitespace(rawQuote).replace(/\n/gu, " ");
  if (!quote) return null;
  const first = normalizedText.indexOf(quote);
  if (first < 0) return null;
  const second = normalizedText.indexOf(quote, first + 1);
  return { start: first, end: first + quote.length, ambiguous: second >= 0 };
}

export interface NormalizeOptions {
  readonly fetchedAt: number;
  readonly parserVersion?: string;
  readonly sourceType?: RawSourceArticle["sourceType"];
}

/**
 * Build the uniform C08 record. Throws `SourceContentError` for invalid
 * encoding, missing substantive content or a quote that cannot be located
 * uniquely in the exact version.
 */
export function normalizeSourceArticle(raw: RawSourceArticle, options: NormalizeOptions): SourceRecord {
  const normalizedText = normalizeSourceText(raw);
  const parserVersion = options.parserVersion ?? raw.parserVersion ?? SOURCE_PARSER_VERSION;
  const contentFingerprint = fingerprintText(normalizedText);
  const version = sourceVersion(parserVersion, contentFingerprint);

  const quotes: QuoteSpan[] = [];
  const claims: SourceClaim[] = [];
  for (const claim of raw.claims ?? []) {
    const location = locateQuote(normalizedText, claim.quote);
    if (!location || location.ambiguous) {
      throw new SourceContentError("quote_unlocatable", `claim ${claim.id} quote is missing or ambiguous`);
    }
    const quoteIndex = quotes.length;
    quotes.push({
      text: normalizedText.slice(location.start, location.end),
      start: location.start,
      end: location.end,
      claimId: claim.id,
      kind: "claim",
    });
    claims.push({ id: claim.id, text: plainText(claim.text), quoteIndex });
  }

  const firstParagraph = normalizedText.split("\n")[0] ?? normalizedText;
  const excerpt = firstParagraph.length <= 280 ? firstParagraph : firstParagraph.slice(0, 280).trimEnd();
  if (quotes.length === 0) {
    quotes.push({ text: excerpt, start: 0, end: excerpt.length, kind: "excerpt" });
  }

  const sourceId = (raw.sourceId ?? "").trim();
  const origin = new URL(raw.canonicalUrl).origin;
  const lineage: SourceLineage = raw.lineage
    ?? (raw.originFamily ? "original" : "unknown");
  const role: SourceRole = raw.role ?? "unknown";

  return {
    sourceId,
    publisher: (raw.publisher ?? sourceId).trim() || "unknown",
    role,
    roleScope: raw.roleScope ?? [],
    canonicalUrl: raw.canonicalUrl,
    origin,
    originFamily: raw.originFamily ?? null,
    lineage,
    originalUrl: raw.originalUrl ?? null,
    sourceType: options.sourceType ?? raw.sourceType ?? "page",
    applicableAt: raw.applicableAt ?? raw.publishedAt ?? null,
    publishedAt: raw.publishedAt ?? null,
    fetchedAt: options.fetchedAt,
    parserVersion,
    version,
    contentFingerprint,
    completeness: "complete",
    integrity: "verified",
    normalizedText,
    excerpt,
    quotes,
    claims,
    laterResults: raw.laterResults ?? [],
  };
}

/** A record's version, fingerprint and quote spans must all agree. */
export function isSelfConsistentRecord(record: SourceRecord): boolean {
  if (!record.parserVersion || !record.version) return false;
  if (record.completeness !== "complete" || record.integrity !== "verified") return false;
  if (record.version !== sourceVersion(record.parserVersion, record.contentFingerprint)) return false;
  if (record.contentFingerprint !== fingerprintText(record.normalizedText)) return false;
  for (const quote of record.quotes) {
    if (quote.start < 0 || quote.end > record.normalizedText.length || quote.end <= quote.start) return false;
    if (record.normalizedText.slice(quote.start, quote.end) !== quote.text) return false;
  }
  for (const claim of record.claims) {
    if (claim.quoteIndex < 0 || claim.quoteIndex >= record.quotes.length) return false;
  }
  return true;
}

export type VersionComparison =
  | { readonly kind: "same" }
  | {
    readonly kind: "changed";
    readonly reason: "substantive_change" | "quote_removed" | "source_qualification_changed";
    readonly missingQuotes: readonly string[];
  }
  | { readonly kind: "incomparable"; readonly reason: "parser_incomparable" | "known_version_unverifiable" | "next_version_unverifiable" | "quote_unlocatable" };

function canonicalScope(scope: readonly string[]): string[] {
  return [...new Set(scope.map((entry) => entry.normalize("NFKC").toLowerCase().trim()).filter(Boolean))].sort();
}

function canonicalOptional(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed ? trimmed : null;
}

/**
 * The source identity/role qualification attached to a record. The body
 * version deliberately covers only text; publisher, official duty, scope and
 * provenance are separate facts that can change while the text stays equal.
 */
export function sourceQualification(record: Pick<SourceRecord,
  "sourceId" | "publisher" | "role" | "roleScope" | "originFamily" | "lineage" | "originalUrl" | "sourceType">): {
  readonly sourceId: string;
  readonly publisher: string;
  readonly role: SourceRole;
  readonly roleScope: readonly string[];
  readonly originFamily: string | null;
  readonly lineage: SourceLineage;
  readonly originalUrl: string | null;
  readonly sourceType: SourceRecord["sourceType"];
} {
  return {
    sourceId: record.sourceId.trim(),
    publisher: record.publisher.trim(),
    role: record.role,
    roleScope: canonicalScope(record.roleScope),
    originFamily: canonicalOptional(record.originFamily),
    lineage: record.lineage,
    originalUrl: canonicalOptional(record.originalUrl),
    sourceType: record.sourceType,
  };
}

/** Qualification fields that changed between the known and fresh record. */
export function sourceQualificationChanges(
  known: Pick<SourceRecord,
    "sourceId" | "publisher" | "role" | "roleScope" | "originFamily" | "lineage" | "originalUrl" | "sourceType">,
  next: Pick<SourceRecord,
    "sourceId" | "publisher" | "role" | "roleScope" | "originFamily" | "lineage" | "originalUrl" | "sourceType">,
): string[] {
  const left = sourceQualification(known);
  const right = sourceQualification(next);
  const changes: string[] = [];
  if (left.sourceId !== right.sourceId) changes.push("sourceId");
  if (left.publisher !== right.publisher) changes.push("publisher");
  if (left.role !== right.role) changes.push("role");
  if (JSON.stringify(left.roleScope) !== JSON.stringify(right.roleScope)) changes.push("roleScope");
  if (left.originFamily !== right.originFamily) changes.push("originFamily");
  if (left.lineage !== right.lineage) changes.push("lineage");
  if (left.originalUrl !== right.originalUrl) changes.push("originalUrl");
  if (left.sourceType !== right.sourceType) changes.push("sourceType");
  return changes;
}

/**
 * Compare the full normalized body of a complete, verified read against a
 * known version. A parser-version change is incomparable even when the text
 * happens to match, because the old draft cannot be assumed equivalent. A
 * publisher/duty/provenance change is `changed` even when the text is equal:
 * the old claim qualification cannot be reused without recomputation.
 */
export function compareSourceVersions(
  known: SourceRecord,
  next: SourceRecord,
  requiredQuotes: readonly string[] = [],
): VersionComparison {
  if (!isSelfConsistentRecord(known)) return { kind: "incomparable", reason: "known_version_unverifiable" };
  if (!isSelfConsistentRecord(next)) return { kind: "incomparable", reason: "next_version_unverifiable" };
  if (known.parserVersion !== next.parserVersion) return { kind: "incomparable", reason: "parser_incomparable" };
  if (known.contentFingerprint === next.contentFingerprint) {
    return sourceQualificationChanges(known, next).length > 0
      ? { kind: "changed", reason: "source_qualification_changed", missingQuotes: [] }
      : { kind: "same" };
  }

  const quotes = new Set<string>();
  for (const quote of known.quotes) quotes.add(quote.text);
  for (const quote of requiredQuotes) if (quote.trim()) quotes.add(normalizeWhitespace(quote).replace(/\n/gu, " "));
  const missingQuotes: string[] = [];
  for (const quote of quotes) {
    const location = locateQuote(next.normalizedText, quote);
    if (!location) {
      missingQuotes.push(quote);
      continue;
    }
    if (location.ambiguous) return { kind: "incomparable", reason: "quote_unlocatable" };
  }
  return missingQuotes.length > 0
    ? { kind: "changed", reason: "quote_removed", missingQuotes }
    : { kind: "changed", reason: "substantive_change", missingQuotes: [] };
}

/** Raw claim helper for fixture construction. */
export function rawClaim(id: string, text: string, quote: string): RawSourceClaim {
  return { id, text, quote };
}
