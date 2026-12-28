import { bounded } from "./bounded.ts";
import { validLabel, validPublicTerms } from "./interest-evidence.ts";
import type { Topic } from "./interests.ts";
import {
  type InspectedSource,
  inspectSource,
  type PublicOriginal,
  publicGoal,
  publicLink,
  type SourceEvidence,
  sourceIssue,
} from "./public-evidence.ts";

type Stop = "cancelled" | "deadline" | "offline";
export interface ResearchSession {
  now: () => number;
  date: (at: number) => string;
  signal: AbortSignal;
  stopped: () => Stop | undefined;
  /** Only for local comparisons of inspections that finished on time. */
  canRetain: () => boolean;
  start: (kind: string, target: string) => (result: string) => void;
}

export type ResearchDecision =
  | { kind: "search"; terms: readonly string[]; index?: "web" | "recent" }
  | { kind: "read"; urls: readonly string[] }
  | { kind: "stop"; url?: string };

export interface ResearchView {
  goal: { terms: readonly string[]; fields: readonly string[]; publication?: true };
  tools: readonly ResearchDecision["kind"][];
  leads: readonly string[];
  unresolved: readonly { target: string; issue: string }[];
  sources: readonly (Omit<SourceEvidence, "proof" | "facts" | "location"> & {
    facts: readonly { field: string; value: string }[];
  })[];
}

export const publicRequest = {
  credentials: "omit",
  redirect: "error",
  network: "public",
  retries: 0,
} as const;
type Request = typeof publicRequest;
/** Each callback performs at most one request. The transport must reject nonpublic DNS
 * answers and connections, disable ambient authentication and never follow redirects. */
export interface PublicResearchProvider {
  version: string;
  /** Per investigation. These are local reservation units, not a currency estimate. */
  units?: number;
  choose: (view: ResearchView, signal: AbortSignal) => Promise<ResearchDecision | null>;
  search: (
    request: Request & { query: string; index?: "web" | "recent" },
    signal: AbortSignal,
  ) => Promise<readonly { url: string }[] | "temporary">;
  read: (
    request: Request & { url: string },
    signal: AbortSignal,
    /** Local extraction hint. Never part of the HTTP request. */
    goal?: ResearchView["goal"],
  ) => Promise<PublicOriginal | undefined | "temporary">;
}

type Reason =
  | Stop
  | "budget"
  | "no-progress"
  | "unavailable"
  | "invalid"
  | "unverified"
  | "conflict"
  | "changed"
  | "selected"
  | "verified";
interface Attempt {
  kind:
    | "opportunity"
    | "choose"
    | "query"
    | "read"
    | "recheck"
    | "retry"
    | "decide"
    | "compose"
    | "verify";
  target: string;
  started: number;
  ended: number;
  remaining: number;
  result: string;
  leads?: string[];
  source?: { proof?: string; unknown?: string[]; issue?: string };
}
export interface ResearchReport {
  version: string;
  reason: Reason;
  attempts: Attempt[];
  sources: SourceEvidence[];
  evidence?: SourceEvidence;
}

export class Halt {
  readonly reason: Reason;
  constructor(reason: Reason) {
    this.reason = reason;
  }
}

/** One run owns all reservations, including parallel reads, the sole retry and the recheck. */
export function researchBudget(run: ResearchSession, units = 24, attempts: Attempt[] = []) {
  if (!Number.isSafeInteger(units) || units < 1 || units > 48) throw new Halt("invalid");
  let remaining = attempts.at(-1)?.remaining ?? units;
  const check = () => {
    const reason = run.stopped();
    if (reason) throw new Halt(reason);
  };
  async function attempt<T>(
    kind: Attempt["kind"],
    target: string,
    call: (signal: AbortSignal) => Promise<T>,
  ) {
    check();
    const cost = ["opportunity", "choose", "decide", "compose", "verify"].includes(kind) ? 2 : 1;
    if (remaining < cost || attempts.length >= 24) throw new Halt("budget");
    remaining -= cost;
    const started = run.now();
    const item: Attempt = {
      kind,
      target,
      started,
      remaining,
      ended: started,
      result: "unavailable",
    };
    attempts.push(item);
    const finish = run.start(kind, target);
    try {
      const value = await bounded(call, run.signal);
      check();
      item.result = value === "temporary" ? "temporary" : "received";
      return { value, item };
    } catch {
      const reason = run.stopped() ?? "unavailable";
      item.result = reason;
      throw new Halt(reason);
    } finally {
      item.ended = run.now();
      finish(item.result);
    }
  }
  async function fetch<T>(
    kind: "query" | "read" | "recheck",
    target: string,
    call: (signal: AbortSignal) => Promise<T | "temporary">,
    mayRetry: () => boolean = () => true,
  ) {
    const first = await attempt(kind, target, call);
    return first.value !== "temporary" || !mayRetry() ? first : attempt("retry", target, call);
  }
  return { check, attempt, fetch, attempts };
}

export interface ScheduledResearch {
  budget: ReturnType<typeof researchBudget>;
  originals: InspectedSource[];
  /** An explicitly reviewed partial passage can identify a missing historical proof. */
  incomplete?: SourceEvidence;
}

export async function investigate(
  watch: Topic,
  provider: PublicResearchProvider,
  run: ResearchSession,
  resolved: (url: string) => boolean,
  // A scheduled draft is checked only after a successful timing and wording decision.
  schedule?: ScheduledResearch,
): Promise<ResearchReport> {
  const { version, units = 24 } = provider;
  const goal = publicGoal(watch);
  const attempts: Attempt[] = schedule?.budget.attempts ?? [];
  const originals: InspectedSource[] = schedule?.originals ?? [];
  if (!goal || !validLabel(version) || !Number.isSafeInteger(units) || units < 1 || units > 48)
    return { version: "invalid", reason: "invalid", attempts, sources: [] };
  const finish = (reason: Reason, evidence?: SourceEvidence): ResearchReport => {
    run.start("finish", version)(reason);
    return { version, reason, attempts, sources: originals.map((o) => o.evidence), evidence };
  };
  const requestsForRun = schedule?.budget ?? researchBudget(run, units, attempts);
  const leads = new Set<string>();
  const terms = new Set([...goal.terms, ...(watch.question?.fields ?? [])]);
  const seen = new Set<string>();
  let stalled = 0;
  let failed = 0;

  async function read(url: string, kind: "read" | "recheck") {
    if (resolved(url)) return;
    const { value, item } = await requestsForRun.fetch(
      kind,
      url,
      (signal) => provider.read({ ...publicRequest, url }, signal, structuredClone(goal)),
      () => !resolved(url),
    );
    if (resolved(url)) return;
    if (value === "temporary") return "temporary";
    const now = run.now();
    const original = inspectSource(value, url, watch, item.started, now, run.date(now));
    requestsForRun.check();
    const source = original?.evidence;
    item.source = source
      ? { proof: source.proof, unknown: source.unknown, issue: source.issue }
      : { issue: "unverified" };
    return original;
  }

  try {
    for (;;) {
      const sources = originals.map((o) => o.evidence);
      const unresolved = new Map<string, string>();
      for (const { target, result, source } of attempts) {
        if (source?.issue) unresolved.set(target, "unverified");
        else if (result === "temporary") unresolved.set(target, "temporary");
        else unresolved.delete(target);
      }
      const view: ResearchView = {
        goal: structuredClone(goal),
        tools: ["search", "read", "stop"],
        leads: [...leads].filter((url) => !resolved(url)),
        unresolved: [...unresolved].map(([target, issue]) => ({ target, issue })),
        sources: sources
          .filter((s) => !resolved(s.url))
          .map(({ proof: _proof, location: _location, facts, issue, ...s }) => ({
            ...structuredClone(s),
            issue: issue ? "unverified" : undefined,
            facts: facts.map(({ field, value }) => ({ field, value })),
          })),
      };
      const { value: step } = await requestsForRun.attempt("choose", version, (signal) =>
        provider.choose(view, signal),
      );
      requestsForRun.check();
      if (step === null) return finish("unverified");
      if (step?.kind === "stop") {
        const selected = sources.findLast((s) => s.url === step.url);
        if (!selected || resolved(selected.url)) return finish("unverified");
        const issue = sourceIssue(selected, originals);
        if (schedule && issue === "incomplete") schedule.incomplete = selected;
        if (issue) return finish(issue === "conflict" ? "conflict" : "unverified");
        if (schedule) return finish("selected", selected);
        const checked = await read(selected.url, "recheck");
        requestsForRun.check();
        if (checked === "temporary") return finish("unavailable");
        if (
          !checked ||
          checked.evidence.issue ||
          checked.evidence.proof !== selected.proof ||
          resolved(selected.url)
        )
          return finish("changed");
        return finish("verified", checked.evidence);
      }
      const before = seen.size;
      let temporary = false;
      if (step?.kind === "search") {
        if (
          (step.index !== undefined && step.index !== "web" && step.index !== "recent") ||
          !Array.isArray(step.terms) ||
          !step.terms.length ||
          step.terms.length > 6 ||
          !step.terms.every((term) => terms.has(term))
        )
          return finish("invalid");
        // Exempt only complete IDs attested by the reader in this run. Check the
        // remaining terms together so an interleaved ID cannot hide owner fragments.
        const ownerTerms = step.terms.filter(
          (term) => !sources.some((source) => source.references.includes(term)),
        );
        if (!validPublicTerms(ownerTerms)) return finish("invalid");
        const query = step.terms.join(" ");
        const { value, item } = await requestsForRun.fetch("query", query, (signal) =>
          provider.search(
            { ...publicRequest, query, ...(step.index ? { index: step.index } : {}) },
            signal,
          ),
        );
        if (value === "temporary") temporary = true;
        else if (Array.isArray(value)) {
          item.leads = [];
          for (const lead of value.slice(0, 20)) {
            if (!publicLink(lead?.url) || resolved(lead.url)) continue;
            item.leads.push(lead.url);
            leads.add(lead.url);
            seen.add(`url:${lead.url}`);
          }
        } else return finish("invalid");
      } else if (step?.kind === "read") {
        if (
          !Array.isArray(step.urls) ||
          !step.urls.length ||
          step.urls.length > 2 ||
          !step.urls.every((url) => leads.has(url) && !resolved(url)) ||
          new Set(step.urls).size !== step.urls.length
        )
          return finish("invalid");
        const reads = await Promise.allSettled(step.urls.map((url) => read(url, "read")));
        const stopped = run.stopped();
        if (stopped && (stopped !== "deadline" || !run.canRetain())) throw new Halt(stopped);
        for (const result of reads) {
          if (result.status === "rejected") continue;
          const original = result.value;
          if (original === "temporary") {
            temporary = true;
            continue;
          }
          if (!original || resolved(original.evidence.url)) continue;
          const source = original.evidence;
          for (const id of source.references) {
            terms.add(id);
            seen.add(`id:${id}`);
          }
          for (const { field, value } of source.facts)
            seen.add(JSON.stringify([source.subject, field, value]));
          if (!originals.some((o) => o.evidence.proof === source.proof)) originals.push(original);
        }
        // A timely sibling can still veto a waiting finding. Never resume a stopped scan.
        if (stopped) throw new Halt(stopped);
        const failure = reads.find((result) => result.status === "rejected");
        if (failure) throw failure.reason;
      } else return finish("invalid");
      requestsForRun.check();
      failed = temporary && before === seen.size ? failed + 1 : 0;
      stalled = before === seen.size ? stalled + 1 : 0;
      if (failed >= 2) return finish("unavailable");
      if (stalled >= 2) return finish("no-progress");
    }
  } catch (error) {
    return finish(error instanceof Halt ? error.reason : "invalid");
  }
}
