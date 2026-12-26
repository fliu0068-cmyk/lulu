import { createHash } from "node:crypto";
import { type LookupOptions, readPublicOriginal } from "@agentherd/herder";
import { type AcademicOriginal, readAdmission } from "./discovery-academic.ts";
import { releaseTag, type Source } from "./discovery-context.ts";
import { readOpportunity } from "./discovery-opportunities.ts";

export interface Original {
  id: string;
  version: string;
  url: string;
  text: string;
  expired: boolean;
  academic?: AcademicOriginal;
  opportunity?:
    | {
        kind: "job";
        title: string;
        location: string;
        deadline?: string;
        duties: string;
        requirements: string;
      }
    | { kind: "paper"; title: string };
}

// A digest can identify a record inside an existing source. It cannot supply
// a network target. Each reader checks both fields before building a request.
export type SavedOriginal = Pick<Original, "id" | "url">;
export type ReadOriginal = (
  source: Source & { saved?: SavedOriginal },
  signal: AbortSignal,
  skip?: Set<string>,
  selected?: (id: string) => void,
) => Promise<Original | "expired" | "unavailable" | "empty">;

export function discoveryOriginal(
  redact: (text: string) => string,
  network: Pick<LookupOptions, "fetch" | "resolve"> = {},
): ReadOriginal {
  const opportunity = readOpportunity(redact, network);
  const github = githubOriginal(redact, network);
  const admission = readAdmission(redact, network);
  return (source, signal, skip, selected) =>
    source.kind === "admission"
      ? admission(source, signal, skip, selected)
      : source.kind
        ? opportunity(source, signal, skip, selected)
        : github(source, signal);
}

/** Get the first-party record itself. Do not accept snippets, search results,
 * repository home pages, redirects, or the text of the mailbox letter as proof. */
export function githubOriginal(
  redact: (text: string) => string,
  network: Pick<LookupOptions, "fetch" | "resolve"> = {},
): ReadOriginal {
  return async (source, signal) => {
    const { repo, topic, saved } = source;
    let { resource } = source;
    if (saved) {
      if (resource === "releases/latest") {
        const release = /:releases\/([1-9]\d{0,15})$/.exec(saved.id)?.[1];
        if (
          !release ||
          !Number.isSafeInteger(Number(release)) ||
          saved.id !== `${topic}:releases/${release}` ||
          !URL.canParse(saved.url)
        )
          return "unavailable";
        const link = new URL(saved.url);
        if (saved.url !== `https://github.com${link.pathname}` || !releaseTag(repo, link.pathname))
          return "unavailable";
        resource = `releases/${release}`;
      } else if (saved.id !== `${topic}:${resource}` || saved.url !== source.url) {
        return "unavailable";
      }
    }
    const response = await readPublicOriginal(
      `https://api.github.com/repos/${repo}/${resource}`,
      signal,
      network,
    );
    if (response.status === 410) return "expired";
    if (response.status !== 200 || !/application\/(?:[\w.-]+\+)?json\b/i.test(response.type))
      return "unavailable";
    const data: unknown = JSON.parse(response.text);
    if (
      !data ||
      typeof data !== "object" ||
      !("body" in data) ||
      !("html_url" in data) ||
      typeof data.html_url !== "string" ||
      (data.body !== null && typeof data.body !== "string")
    )
      return "unavailable";
    const url = new URL(data.html_url);
    if (
      url.origin !== "https://github.com" ||
      url.username ||
      url.password ||
      redact(url.pathname) !== url.pathname
    )
      return "unavailable";
    const originalUrl = url.origin + url.pathname;
    const issue = resource.startsWith("issues/");
    let id: string;
    let state: string;
    if (issue) {
      if (
        !("state" in data) ||
        (data.state !== "open" && data.state !== "closed") ||
        !("number" in data) ||
        resource !== `issues/${data.number}` ||
        originalUrl.toLowerCase() !== source.url.toLowerCase()
      )
        return "unavailable";
      id = `${topic}:${resource}`;
      state = data.state;
    } else {
      if (
        !("id" in data) ||
        typeof data.id !== "number" ||
        !Number.isSafeInteger(data.id) ||
        data.id < 1 ||
        !("draft" in data) ||
        data.draft !== false ||
        !("tag_name" in data) ||
        typeof data.tag_name !== "string" ||
        releaseTag(repo, url.pathname) !== data.tag_name ||
        (resource !== "releases/latest" && resource !== `releases/${data.id}`)
      )
        return "unavailable";
      id = `${topic}:releases/${data.id}`;
      state = data.tag_name;
    }
    // GitHub can report a closed issue or PR with no description. The
    // matched state proves closure, but an empty body proves nothing else.
    const expired = issue && state === "closed";
    const body = redact(data.body ?? "")
      .replace(/\s+/g, " ")
      .trim();
    if (!expired && (!body || body === "«redacted»")) return "unavailable";
    // Keep title and tracking changes out of identity and material version.
    const version = createHash("sha256")
      .update(
        JSON.stringify([state, body.replace(/([?&])(?:utm_\w+|fbclid|gclid)=[^&#\s)]*/gi, "")]),
      )
      .digest("hex");
    return {
      id,
      version,
      url: originalUrl,
      expired,
      text: expired ? "closed" : `${state} — ${body}`.slice(0, 8_000),
    };
  };
}
