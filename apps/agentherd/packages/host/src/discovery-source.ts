import { createHash } from "node:crypto";
import { type LookupOptions, readPublicOriginal } from "@agentherd/herder";
import type { Source } from "./discovery-context.ts";

export interface Original {
  id: string;
  version: string;
  url: string;
  text: string;
  expired: boolean;
}

export type ReadOriginal = (
  source: Source,
  signal: AbortSignal,
) => Promise<Original | "expired" | "unavailable">;

/** Get the first-party record itself. Do not accept snippets, search results,
 * repository home pages, redirects, or the text of the mailbox letter as proof. */
export function githubOriginal(
  redact: (text: string) => string,
  network: Pick<LookupOptions, "fetch" | "resolve"> = {},
): ReadOriginal {
  return async (source, signal) => {
    const { resource, repo, topic } = source;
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
      typeof data.body !== "string" ||
      !data.body.trim()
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
        !/^[\w.+-]{1,100}$/.test(data.tag_name) ||
        originalUrl.toLowerCase() !==
          `https://github.com/${repo}/releases/tag/${data.tag_name}`.toLowerCase() ||
        (resource !== "releases/latest" && resource !== `releases/${data.id}`)
      )
        return "unavailable";
      id = `${topic}:releases/${data.id}`;
      state = data.tag_name;
    }
    const body = redact(data.body).replace(/\s+/g, " ").trim();
    if (!body || body === "«redacted»") return "unavailable";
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
      expired: issue && state === "closed",
      text: `${state} — ${body}`.slice(0, 8_000),
    };
  };
}
