// Read only the owner's own records. A mailbox event can suggest a source but
// cannot stand in for a personal reason to check it.
import type { Store, StoredLetter } from "@agentherd/core";
import type { DiscoveryItem } from "./api.ts";
import { withWords, wordsOf } from "./mailbox-sources.ts";

export type Clue = DiscoveryItem["basis"][number] & { text: string };

const MONTH = 30 * 86_400_000;

export function ownerClues(db: Store, since: number, now: number): Clue[] {
  const clues: Clue[] = [];
  const add = (role: "owner" | "memory", ref: string, at: string, text: string) => {
    const time = Date.parse(at);
    if (!(time >= since && time <= now) || (role === "owner" && time < now - MONTH)) return;
    const line = db.memory.redact(text).replace(/\s+/g, " ").trim();
    if (!line || line.length > 600 || line.includes("«redacted»")) return;
    clues.push({ role, ref, at, text: line });
  };
  for (const turn of db.herderTurns(48)) {
    if (turn.role === "owner") add("owner", `turn:${turn.id}`, turn.at, turn.text);
  }
  for (const row of db.memory.recentOwnerNotes(12)) {
    if (Date.parse(row.createdAt) < since) continue;
    add(
      "memory",
      `note:${row.id}:${row.rev}`,
      row.updatedAt,
      row.source === "owner_edit" ? row.abstract : (row.evidence ?? ""),
    );
  }
  return clues.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 20);
}

export interface Source {
  kind?: "job" | "paper" | "study" | "admission";
  personal?: Clue;
  revision?: string;
  topic: string;
  source: string;
  repo: string;
  resource: string;
  url: string;
  event?: Clue;
  letterId?: number;
}

// Public destinations are chosen here, never built from a prompt or model answer.
// A first check needs neither a subscription nor a user-supplied search string.
const PROJECTS = [
  "vllm-project/vllm",
  "huggingface/transformers",
  "pytorch/pytorch",
  "microsoft/TypeScript",
  "ollama/ollama",
  "microsoft/onnxruntime",
  "langchain-ai/langchain",
  "spring-projects/spring-boot",
];

function project(repo: string): Source {
  return {
    topic: `github:${repo.toLowerCase()}`,
    source: repo,
    repo,
    resource: "releases/latest",
    url: `https://github.com/${repo}/releases/latest`,
  };
}

export const publicSources = PROJECTS.map(project);

/** GitHub percent-encodes punctuation in release links. Accept only the
 * supported tag characters, never an encoded path segment or query. */
export function releaseTag(repo: string, pathname: string): string | undefined {
  const prefix = `/${repo}/releases/tag/`;
  if (!pathname.toLowerCase().startsWith(prefix.toLowerCase())) return;
  const tag = pathname.slice(prefix.length).replace(/%3d/gi, "=").replace(/%2b/gi, "+");
  return /^[\w.+=-]{1,100}$/.test(tag) ? tag : undefined;
}

/** Only a fresh letter of a still-enabled GitHub source supplies a numeric
 * resource ID. Never follow a link or instruction supplied in its text. */
export function eventSource(db: Store, letter: StoredLetter, since: number): Source | undefined {
  const age = Date.now() - Date.parse(letter.at);
  if (!(age >= 0 && age <= MONTH)) return;
  const original = db.mailbox.letter(letter.id);
  if (
    !original ||
    original.sourceId !== letter.sourceId ||
    original.letterId !== letter.letterId ||
    original.link !== letter.link ||
    original.at !== letter.at ||
    original.title !== letter.title
  )
    return;
  const s = db.mailbox.source(letter.sourceId);
  if (
    s?.kind !== "github" ||
    !s.started ||
    s.paused ||
    s.act !== "sort" ||
    !(Date.parse(s.createdAt) >= since) ||
    !(Date.parse(letter.at) >= since)
  )
    return;
  const repo = s.config.repo;
  if (
    typeof repo !== "string" ||
    !/^[\w-]+\/[\w.-]+$/.test(repo) ||
    repo.includes("..") ||
    repo.endsWith("/.") ||
    db.memory.redact(repo) !== repo
  )
    return;
  const match = /^(issue|pr|release):([1-9]\d{0,14})$/.exec(letter.letterId);
  if (!match) return;
  const [, kind, id] = match;
  const selected =
    Array.isArray(s.config.what) && s.config.what.length ? s.config.what : ["issues", "releases"];
  // A subscription edit starts a new baseline but keeps its old letters.
  if (!selected.includes(`${kind}s`) || !withWords([original], wordsOf(s.config)).length) return;
  if (!letter.link || !URL.canParse(letter.link)) return;
  const url = new URL(letter.link);
  const path = `/${repo}/${kind === "pr" ? "pull" : "issues"}/${id}`;
  if (
    url.username ||
    url.password ||
    url.origin !== "https://github.com" ||
    db.memory.redact(url.pathname) !== url.pathname ||
    (kind === "release"
      ? !releaseTag(repo, url.pathname)
      : url.pathname.toLowerCase() !== path.toLowerCase())
  )
    return;
  return {
    ...project(repo),
    letterId: letter.id,
    resource: `${kind === "release" ? "releases" : "issues"}/${id}`,
    url: url.origin + url.pathname,
    event: {
      role: "mailbox",
      ref: `letter:${letter.id}`,
      at: letter.at,
      text: db.memory.redact(letter.title).slice(0, 200),
    },
  };
}
