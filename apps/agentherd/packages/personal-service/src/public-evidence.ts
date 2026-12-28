import {
  type JobFilters,
  normalize,
  type PublicQuestion,
  validLabel,
} from "./interest-evidence.ts";
import { publicOriginal, rejection } from "./research-source.ts";
import { clean, digest } from "./store.ts";

export interface PublicFact {
  field: string;
  value: string;
  quote: string;
}

/** Only the isolated original reader can attest these fields. Search hits are never originals. */
export interface PublicOriginal {
  url: string;
  trusted: boolean;
  publicNetwork: boolean;
  credentials: "omit";
  redirected: boolean;
  publisher: string;
  version: string;
  fetchedAt: number;
  location: string;
  subject: string;
  excerpt: string;
  facts: readonly PublicFact[];
  references?: readonly string[];
  supersedes?: string;
}

export interface SourceEvidence {
  url: string;
  publisher: string;
  version: string;
  fetchedAt: number;
  location: string;
  subject: string;
  facts: PublicFact[];
  references: string[];
  supersedes?: string;
  unknown: string[];
  issue?: string;
  proof: string;
}

const jobFields = ["workplace", "role", "position", "employer", "contract", "deadline"];
export function publicGoal(watch: { filters?: JobFilters; question?: PublicQuestion }) {
  const f = watch.filters;
  if (f) return { terms: [f.city, f.role, f.position], fields: [...jobFields] };
  if (watch.question)
    return { terms: [watch.question.subject], fields: [...watch.question.fields] };
}

export function publicLink(value: unknown): value is string {
  return publicOriginal(value) && !value.includes("%") && !value.includes("//", 8);
}

function text(value: unknown): value is string {
  return (
    typeof value === "string" && !!value.trim() && value.length <= 1000 && clean(value) === value
  );
}

const jobLabels = new Map([
  ["工作地点", "workplace"],
  ["工作地", "workplace"],
  ["岗位", "role"],
  ["职位类型", "position"],
  ["雇主", "employer"],
  ["签约方式", "contract"],
  ["截止日期", "deadline"],
]);

function clauses(excerpt: string) {
  return excerpt.split(/[\r\n;；。]/u).map((line) => line.trim());
}

function support(fact: PublicFact, lines: string[], fields: readonly string[], job: boolean) {
  if (
    !fact ||
    !fields.includes(fact.field) ||
    !validLabel(fact.value) ||
    !text(fact.quote) ||
    !lines.includes(fact.quote)
  )
    return "unsupported";
  // Check complete labeled clauses, including ones a reader omitted from the extraction.
  // A headquarters address cannot stand in for the workplace.
  let supported = false;
  for (const line of lines) {
    const [key, value, extra] = line.split(/[:：]/u);
    if (!value) continue;
    const field = job ? (jobLabels.get(key.trim()) ?? key) : key;
    if (normalize(field) !== normalize(fact.field)) continue;
    if (extra !== undefined || normalize(value) !== normalize(fact.value)) return "conflict";
    if (line === fact.quote) supported = true;
  }
  return supported ? undefined : "unsupported";
}

function correction(excerpt: string, version: string) {
  return clauses(excerpt).some((line) =>
    [`revises ${version}`, `supersedes: ${version}`, `更正版本：${version}`].includes(line),
  );
}

function checkJob(p: PublicOriginal, f: JobFilters, facts: PublicFact[], now: number, day: string) {
  const values = Object.fromEntries(facts.map(({ field, value }) => [field, value]));
  if (!["直接签约", "外包"].includes(values.contract)) return "contract";
  return rejection(
    {
      url: p.url,
      trusted: true,
      version: p.version,
      fetchedAt: p.fetchedAt,
      location: p.location,
      excerpt: p.excerpt,
      city: values.workplace,
      role: values.role,
      position: values.position,
      employer: values.employer,
      direct: values.contract === "直接签约",
      deadline: values.deadline,
    },
    p.url,
    f,
    p.fetchedAt,
    now,
    day,
  );
}

/** Extract a bounded copy. Never pass the reader's object, free text or extra fields to a model. */
export function inspectSource(
  p: PublicOriginal | undefined,
  url: string,
  watch: { filters?: JobFilters; question?: PublicQuestion },
  started: number,
  now: number,
  localDay: string,
): SourceEvidence | undefined {
  const goal = publicGoal(watch);
  if (
    !p ||
    !goal ||
    p.trusted !== true ||
    p.publicNetwork !== true ||
    p.credentials !== "omit" ||
    p.redirected !== false ||
    !publicLink(url) ||
    p.url !== url ||
    !validLabel(p.publisher) ||
    !validLabel(p.version) ||
    !validLabel(p.subject) ||
    !text(p.excerpt) ||
    !text(p.location) ||
    !Number.isSafeInteger(p.fetchedAt) ||
    p.fetchedAt < started ||
    p.fetchedAt > now ||
    !Array.isArray(p.facts) ||
    p.facts.length > 16 ||
    !p.excerpt.includes(p.subject) ||
    (watch.question && normalize(p.subject) !== normalize(watch.question.subject)) ||
    (p.supersedes !== undefined &&
      (!validLabel(p.supersedes) ||
        p.supersedes === p.version ||
        !correction(p.excerpt, p.supersedes)))
  )
    return;
  const refs = p.references ?? [];
  if (!Array.isArray(refs) || refs.length > 8) return;
  const references = refs.filter(
    (id) =>
      validLabel(id) &&
      /^[a-z][a-z0-9_-]{1,31}$/iu.test(id) &&
      /\d/u.test(id) &&
      p.excerpt.includes(id),
  );
  const facts: PublicFact[] = [];
  const lines = clauses(p.excerpt);
  let issue: string | undefined;
  for (const fact of p.facts) {
    const problem = support(fact, lines, goal.fields, !!watch.filters);
    if (problem) {
      if (issue !== "conflict") issue = problem;
      continue;
    }
    const { field, value, quote } = fact;
    if (facts.some((prior) => prior.field === field && prior.value !== value)) issue = "conflict";
    facts.push({ field, value, quote });
  }
  const unknown = goal.fields.filter((field) => !facts.some((fact) => fact.field === field));
  if (watch.filters && !unknown.length && !issue)
    issue = checkJob(p, watch.filters, facts, now, localDay);
  const edition = {
    url,
    publisher: p.publisher,
    version: p.version,
    location: p.location,
    subject: p.subject,
    supersedes: p.supersedes,
    facts,
    references,
  };
  return {
    ...edition,
    fetchedAt: p.fetchedAt,
    unknown,
    issue,
    proof: digest(JSON.stringify([edition, p.excerpt])),
  };
}

/** A new date or a different URL alone cannot resolve competing originals. */
export function sourceIssue(selected: SourceEvidence, sources: readonly SourceEvidence[]) {
  if (selected.issue || selected.unknown.length) return selected.issue ?? "incomplete";
  for (const other of sources) {
    if (other === selected || normalize(other.subject) !== normalize(selected.subject)) continue;
    if (other.publisher === selected.publisher) {
      if (other.supersedes === selected.version) return "superseded";
      if (selected.supersedes === other.version) continue;
    }
    if (
      other.issue === "conflict" ||
      other.facts.some((f) =>
        selected.facts.some(
          (s) => f.field === s.field && normalize(f.value) !== normalize(s.value),
        ),
      )
    )
      return "conflict";
  }
}
