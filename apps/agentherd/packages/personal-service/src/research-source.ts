import { type JobFilters, normalize, validLabel, validPublicTerms } from "./interest-evidence.ts";
import { clean, digest } from "./store.ts";

/** The isolated reader attests authority, transport checks, exact coordinates and extracted facts.
 * Search results alone never implement this contract. No cookies, redirects, scripts or retries. */
export interface Original {
  url: string;
  trusted: boolean;
  version: string;
  fetchedAt: number;
  location: string;
  excerpt: string;
  city: string;
  role: string;
  position: string;
  employer: string;
  direct: boolean;
  deadline: string;
}
export interface Continuation {
  source: string;
  topic: string;
  due: number;
}
export interface ResearchProvider {
  /** One provider invocation represents at most one attempt. Only public terms cross this boundary. */
  search: (query: string, signal: AbortSignal) => Promise<readonly string[]>;
  read: (url: string, signal: AbortSignal) => Promise<Original | undefined>;
  /** No tools. The selector cannot generate an action or the outgoing text. */
  decide: (
    evidence: Readonly<Original | Continuation>,
    signal: AbortSignal,
  ) => Promise<"say" | "later" | "skip">;
}
export function publicOriginal(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length > 512 ||
    clean(value) !== value ||
    !/^https:\/\/[a-z0-9.-]+\/[a-zA-Z0-9/_~.%-]+$/u.test(value)
  )
    return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const parts = url.hostname.split(".");
  if (
    parts.length < 2 ||
    url.href !== value ||
    !parts.every((p) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(p))
  )
    return false;
  const tld = parts.at(-1) ?? "";
  return (
    /^[a-z]{2,}$/u.test(tld) &&
    !["internal", "local", "localhost", "home", "arpa", "lan", "onion", "invalid"].includes(tld)
  );
}

export function rejection(
  p: Original | undefined,
  url: string,
  f: JobFilters,
  started: number,
  now: number,
  localDay: string,
) {
  if (p?.trusted !== true || !publicOriginal(url) || p.url !== url) return "untrusted";
  if (!Number.isSafeInteger(p.fetchedAt) || p.fetchedAt < started || p.fetchedAt > now)
    return "stale";
  if (
    ![p.version, p.location, p.excerpt].every(
      (s) => typeof s === "string" && s.trim() && s.length <= 1_000 && clean(s) === s,
    ) ||
    ![p.employer, p.city, p.role, p.position].every(validLabel)
  )
    return "missing evidence";
  if (
    typeof p.deadline !== "string" ||
    !/^\d{4}-\d\d-\d\d$/u.test(p.deadline) ||
    !Number.isFinite(Date.parse(p.deadline)) ||
    new Date(p.deadline).toISOString().slice(0, 10) !== p.deadline ||
    p.deadline < localDay
  )
    return "expired";
  if (normalize(f.city) !== normalize(p.city)) return "city";
  if (normalize(f.role) !== normalize(p.role) || normalize(f.position) !== normalize(p.position))
    return "role";
  if (
    typeof p.direct !== "boolean" ||
    (f.direct && !p.direct) ||
    (p.direct && /(?:非直接签约|外包|派遣)/u.test(p.excerpt))
  )
    return "contract";
  if (f.exclude?.some((employer) => normalize(employer) === normalize(p.employer)))
    return "employer";
  const required = [
    p.city,
    p.role,
    p.position,
    p.employer,
    p.deadline,
    p.direct ? "直接签约" : "外包",
  ];
  if (!required.every((s) => normalize(p.excerpt).includes(normalize(s)))) return "unsupported";
  return undefined;
}

export function originalFields(p: Original): Original {
  const {
    url,
    trusted,
    version,
    fetchedAt,
    location,
    excerpt,
    city,
    role,
    position,
    employer,
    direct,
    deadline,
  } = p;
  return {
    url,
    trusted,
    version,
    fetchedAt,
    location,
    excerpt,
    city,
    role,
    position,
    employer,
    direct,
    deadline,
  };
}
export function signature(p: Original) {
  return digest(JSON.stringify({ ...originalFields(p), fetchedAt: 0 }));
}
/** Fields that can change the facts presented to the owner. Proof still uses the entire original. */
export function sameOpening(a: Original, b: Original) {
  return (
    a.url === b.url &&
    a.direct === b.direct &&
    a.deadline === b.deadline &&
    (["city", "role", "position", "employer"] as const).every(
      (key) => normalize(a[key]) === normalize(b[key]),
    )
  );
}
export function queries(f: JobFilters) {
  if (!validPublicTerms([f.city, f.role, f.position])) return [];
  return [
    [f.city, f.role, f.position],
    [f.role, f.position],
  ].map((parts) => parts.join(" "));
}
export function opening(p: Original) {
  return `你关注的${p.city}${p.role}${p.position}有一条符合条件的岗位。\n${p.employer}，${p.direct ? "直接签约" : "外包"}，截止 ${p.deadline}。\n原文 ${p.url}`;
}
