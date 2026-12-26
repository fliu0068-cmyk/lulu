// A search grants access only to an ID on the same service. Never use a link,
// keyword or instruction from the model, the owner or a returned description.
import { createHash } from "node:crypto";
import {
  decodeEntities,
  htmlToText,
  type LookupOptions,
  readPublicOriginal,
} from "@agentherd/herder";
import type { Source } from "./discovery-context.ts";
import type { Original, ReadOriginal, SavedOriginal } from "./discovery-source.ts";

const TENCENT = "https://careers.tencent.com/tencentcareer/api/post/";
const GREENHOUSE = "https://boards-api.greenhouse.io/v1/boards/";
const ARXIV = "https://export.arxiv.org/api/query";
const directions = [
  "inference serving",
  "retrieval augmented generation",
  "multi-agent systems",
  "reinforcement learning",
  "multimodal learning",
  "embodied intelligence",
  "recommender systems",
];

function search(kind: "job" | "paper", topic: string, source: string, resource: string): Source {
  return { kind, topic, source, resource, repo: "", url: "" };
}

export const opportunitySources: Source[] = [
  ...["后端开发", "机器学习", "大模型", "前端开发", "数据开发"].map((term) =>
    search("job", "jobs:tencent", `腾讯招聘 · ${term}`, term),
  ),
  search("job", "jobs:cloudflare", "Cloudflare · Software Engineering Intern", "cloudflare"),
  search("job", "jobs:canonical", "Canonical · Graduate Software Engineer", "canonical"),
  ...directions.map((term) => search("paper", `arxiv:${term}`, `arXiv · ${term}`, term)),
];

type Row = Record<string, unknown>;
function row(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("missing record");
  return value as Row;
}
function required(value: unknown) {
  if (typeof value !== "string" || !value.trim()) throw Error("empty record");
  return value.trim().replace(/\s+/g, " ");
}
function version(fields: unknown[]) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

type Selected = (id: string) => void;
type Get = (url: string) => ReturnType<typeof readPublicOriginal>;
async function json(get: Get, url: string) {
  const r = await get(url);
  if (r.status !== 200 || !/application\/json\b/i.test(r.type)) throw Error("no record");
  return row(JSON.parse(r.text));
}
function job(
  id: string,
  url: string,
  title: string,
  location: string,
  duties: string,
  requirements: string,
  expired: boolean,
  deadline?: string,
): Original {
  const text = [title, location, deadline, "职责", duties, "条件", requirements]
    .filter(Boolean)
    .join(" · ");
  return {
    id,
    url,
    expired,
    text,
    version: version([title, location, duties, requirements, deadline, expired]),
    opportunity: { kind: "job", title, location, deadline, duties, requirements },
  };
}

async function tencentId(get: Get, term: string, skip: Set<string>) {
  const query = `${TENCENT}Query?pageIndex=1&pageSize=5&language=zh-cn&keyword=${encodeURIComponent(term)}`;
  const list = await json(get, query);
  if (list.Code !== 200) throw Error("invalid list");
  const { Count, Posts } = row(list.Data);
  if (Count === 0 && (Posts == null || (Array.isArray(Posts) && !Posts.length))) return;
  if (!Array.isArray(Posts) || !Posts.length) throw Error("missing posts");
  for (const entry of Posts.slice(0, 5)) {
    const { PostId } = row(entry);
    if (typeof PostId !== "string" || !/^[1-9]\d{0,20}$/.test(PostId)) throw Error("invalid ID");
    if (!skip.has(`jobs:tencent:${PostId}`)) return PostId;
  }
}

async function tencent(
  get: Get,
  term: string,
  clean: (x: unknown) => string,
  skip: Set<string>,
  selected?: Selected,
  saved?: SavedOriginal,
) {
  const PostId = saved
    ? /^jobs:tencent:([1-9]\d{0,20})$/.exec(saved.id)?.[1]
    : await tencentId(get, term, skip);
  if (!PostId) return saved ? "unavailable" : "empty";
  const id = `jobs:tencent:${PostId}`;
  const url = `https://careers.tencent.com/jobdesc.html?postId=${PostId}`;
  if (saved && saved.url !== url) return "unavailable";
  selected?.(id);
  const detail = await json(get, `${TENCENT}ByPostId?postId=${PostId}&language=zh-cn`);
  if (detail.Code !== 200) return "unavailable";
  const data = row(detail.Data);
  if (data.PostId !== PostId) return "unavailable";
  const name = clean(data.RecruitPostName);
  const expired =
    data.IsClosed === true || data.IsOpen === false || /已下架|已结束|停止招聘/.test(name);
  return job(
    id,
    url,
    name,
    clean(data.LocationName),
    clean(data.Responsibility).slice(0, 3500),
    clean(data.Requirement).slice(0, 3500),
    expired,
  );
}

const boards = ["https://boards.greenhouse.io", "https://job-boards.greenhouse.io"];
async function greenhouse(
  get: Get,
  board: string,
  clean: (x: unknown) => string,
  skip: Set<string>,
  selected?: Selected,
  saved?: SavedOriginal,
) {
  const url = `${GREENHOUSE + board}/jobs`;
  const match =
    board === "cloudflare" ? /software engineer(?:ing)? intern\b/i : /graduate software engineer/i;
  let id: unknown;
  if (saved) {
    id = Number(/:([1-9]\d{0,15})$/.exec(saved.id)?.[1]);
    if (
      saved.id !== `jobs:${board}:${id}` ||
      !boards.some((origin) => saved.url === `${origin}/${board}/jobs/${id}`)
    )
      return "unavailable";
  } else {
    const { jobs } = await json(get, url);
    if (!Array.isArray(jobs)) return "unavailable";
    const entry = jobs
      .map(row)
      .find((j) => match.test(required(j.title)) && !skip.has(`jobs:${board}:${j.id}`));
    if (!entry) return "empty";
    id = entry.id;
  }
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) return "unavailable";
  selected?.(`jobs:${board}:${id}`);
  const detail = await json(get, `${url}/${id}`);
  const absolute = new URL(required(detail.absolute_url));
  if (
    detail.id !== id ||
    !boards.includes(absolute.origin) ||
    absolute.username ||
    absolute.password ||
    absolute.pathname !== `/${board}/jobs/${id}` ||
    !match.test(required(detail.title))
  )
    return "unavailable";
  const body = htmlToText(decodeEntities(required(detail.content))).text;
  const split = body.search(
    /^(?:#+\s*)?(?:what we are looking for|what (?:you.ll|you will) bring|(?:examples of )?(?:desirable |desired |required )?(?:skills|qualifications|requirements)|about you|who you are)/im,
  );
  if (split < 1) return "unavailable";
  const deadline =
    detail.application_deadline == null ? undefined : required(detail.application_deadline);
  if (
    deadline &&
    (!/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(deadline) ||
      !Number.isFinite(Date.parse(deadline)))
  )
    return "unavailable";
  const expired =
    detail.active === false || (deadline !== undefined && Date.parse(deadline) <= Date.now());
  return job(
    `jobs:${board}:${id}`,
    absolute.origin + absolute.pathname,
    clean(detail.title),
    clean(row(detail.location).name),
    clean(body.slice(0, split)).slice(-3500),
    clean(body.slice(split)).slice(0, 3500),
    expired,
    deadline,
  );
}

async function paper(
  get: Get,
  term: string,
  clean: (x: unknown) => string,
  skip: Set<string>,
  selected?: Selected,
  saved?: SavedOriginal,
) {
  if (saved) {
    const record = /^https:\/\/arxiv\.org\/abs\/(\d{4}\.\d{4,5})(v[1-9]\d{0,3})$/.exec(saved.url);
    if (!record || saved.id !== `arxiv:${record[1]}`) return "unavailable";
    return paperPage(get, record[1], record[2], clean, true);
  }
  const query =
    ARXIV +
    "?search_query=" +
    encodeURIComponent(`all:"${term}"`) +
    "&start=0&max_results=3&sortBy=submittedDate&sortOrder=descending";
  const feed = await get(query);
  if (
    feed.status !== 200 ||
    !/application\/(?:atom\+)?xml\b/i.test(feed.type) ||
    !/<\/feed>/.test(feed.text)
  )
    return "unavailable";
  const entries = feed.text.split("<entry>").slice(1, 4);
  if (!entries.length)
    return /<opensearch:totalResults[^>]*>\s*0\s*</i.test(feed.text) ? "empty" : "unavailable";
  for (const entry of entries) {
    const m = /<id>\s*https?:\/\/arxiv\.org\/abs\/(\d{4}\.\d{4,5})(v[1-9]\d{0,3})\s*<\/id>/.exec(
      entry,
    );
    if (!m) return "unavailable";
    const [, base, revision] = m;
    const id = `arxiv:${base}`;
    if (skip.has(id)) continue;
    selected?.(id);
    return paperPage(get, base, revision, clean, false);
  }
  return "empty";
}

async function paperPage(
  get: Get,
  base: string,
  revision: string,
  clean: (x: unknown) => string,
  review: boolean,
): ReturnType<ReadOriginal> {
  const id = `arxiv:${base}`;
  const url = `https://arxiv.org/abs/${base}${revision}`;
  const page = await get(url);
  if (page.status !== 200 || !/text\/html\b/i.test(page.type)) return "unavailable";
  const title = /<title>\[([^\]]+)\]\s*([^<]+)<\/title>/i.exec(page.text);
  const meta = /<meta\s+name="citation_arxiv_id"\s+content="([^"]+)"/i.exec(page.text);
  const block = /<blockquote\s+class="abstract\b[^"]*"[^>]*>([\s\S]*?)<\/blockquote>/i.exec(
    page.text,
  );
  if (title?.[1] !== base + revision || meta?.[1] !== base || !block) return "unavailable";
  if (review) {
    // A superseded URL still serves the old text. Check the latest entry
    // in the original's submission history before repeating its claims.
    const history = /<div\s+class="submission-history"[^>]*>([\s\S]*?)<\/div>/i.exec(page.text);
    const revisions = [...(history?.[1] ?? "").matchAll(/\[(v[1-9]\d{0,3})\]/g)];
    if (revisions.at(-1)?.[1] !== revision) return "unavailable";
  }
  const text = clean(htmlToText(block[1]).text.replace(/^\s*Abstract:\s*/i, "")).slice(0, 6000);
  const expired =
    /\b(?:this (?:paper|submission|article) has been withdrawn|withdrawn by the authors)\b/i.test(
      text,
    );
  return {
    id,
    url,
    expired,
    version: version([revision, text]),
    text,
    opportunity: { kind: "paper" as const, title: clean(decodeEntities(title[2])) },
  };
}

export function readOpportunity(
  redact: (text: string) => string,
  network: Pick<LookupOptions, "fetch" | "resolve">,
): ReadOriginal {
  return async (source, signal, skip = new Set(), selected) => {
    const known = opportunitySources.find(
      (s) => s.topic === source.topic && s.resource === source.resource,
    );
    if (!known) return "unavailable";
    const get: Get = (url) => {
      signal.throwIfAborted();
      return readPublicOriginal(url, signal, network);
    };
    const clean = (value: unknown) => required(redact(required(value)));
    try {
      if (known.kind === "paper")
        return await paper(get, known.resource, clean, skip, selected, source.saved);
      if (known.topic === "jobs:tencent")
        return await tencent(get, known.resource, clean, skip, selected, source.saved);
      return await greenhouse(get, known.resource, clean, skip, selected, source.saved);
    } catch {
      return "unavailable";
    }
  };
}
