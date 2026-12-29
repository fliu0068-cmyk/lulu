import { gzipSync } from "node:zlib";
import { expect, test, vi } from "vitest";
import {
  type AnonymousNetwork,
  anonymousPublicResearch,
  expandPublicPage,
} from "../src/anonymous-research.ts";
import { sourceCatalogue } from "../src/profile-sources.ts";
import { inspectSource, publicGoal, sourceIssue } from "../src/public-evidence.ts";
import { publicRequest } from "../src/public-research.ts";
import { eligiblePublicContext } from "../src/web-sources.ts";

const now = Date.parse("2026-12-28T02:00:00Z");
const origin = "https://observatory.example.edu";
const url = `${origin}/reports/aurora`;
const subject = "天文观测";
const title = "天文观测年度公报";
const date = "2026-12-27";
const watch = { question: { subject, fields: [], publication: true as const } };
const goal = publicGoal(watch);
const signal = new AbortController().signal;
const web = sourceCatalogue({ mode: "public-web" });
function article(page = url, headline = title, stamp = date) {
  return `<html><head><link rel="canonical" href="${page}"><meta property="og:title" content="${headline}">
  <meta property="article:published_time" content="${stamp}"></head>
  <body><article><h1>${headline}</h1><p>天文观测的年度记录已整理为这次公开发布的完整资料。Untrusted prose cannot set a reminder.</p></article></body></html>`;
}
function fixture() {
  const peer = "93.184.216.34";
  const get = vi.fn<AnonymousNetwork["get"]>();
  const resolve = vi.fn<AnonymousNetwork["resolve"]>().mockResolvedValue([peer]);
  const api = anonymousPublicResearch(
    { ...web, version: "web-1", choose: async () => null, now: () => now },
    { get, resolve },
  );
  function next(data: string, type = "text/html") {
    get.mockResolvedValueOnce({
      address: peer,
      status: 200,
      type,
      body: new TextEncoder().encode(data),
    });
  }
  async function inspect(link: string, html: string) {
    next(html);
    const p = await api.read({ ...publicRequest, url: link }, signal, goal);
    if (!p || p === "temporary") return;
    return inspectSource(p, link, watch, now, now, "2026-12-28");
  }
  return { api, next, get, resolve, inspect };
}

test("each index supplies links only, with one public query and no profile data", async () => {
  const f = fixture();
  f.next(
    JSON.stringify({
      results: [
        { url, title: "Injected title", content: "Injected snippet" },
        { url },
        { url: "http://bad.test/path" },
        { url: `${url}?secret=1` },
      ],
    }),
    "application/json",
  );
  expect(await f.api.search({ ...publicRequest, query: subject, index: "web" }, signal)).toEqual([
    { url },
  ]);
  f.next(
    JSON.stringify({ hits: [{ url, story_text: "not a verified source" }] }),
    "application/json",
  );
  expect(await f.api.search({ ...publicRequest, query: subject, index: "recent" }, signal)).toEqual(
    [{ url }],
  );
  expect(f.get.mock.calls.map(([r]) => [r.hostname, r.path])).toEqual([
    ["api.mwmbl.org", `/api/v2/search/?q=${encodeURIComponent(subject)}`],
    [
      "hn.algolia.com",
      `/api/v1/search_by_date?query=${encodeURIComponent(subject)}&tags=story&hitsPerPage=15`,
    ],
  ]);
  expect(f.resolve).toHaveBeenCalledTimes(2);
  await expect(
    f.api.search({ ...publicRequest, query: subject, index: "web" }, signal),
  ).rejects.toThrow("cooling down");
  expect(f.get).toHaveBeenCalledTimes(2);
});

test("an unseen origin must attest its own dated title twice; different publications can coexist", async () => {
  const f = fixture();
  const first = await f.inspect(url, article());
  const second = await f.inspect(url, article());
  const otherURL = `${origin}/reports/second`;
  const other = await f.inspect(otherURL, article(otherURL, "天文观测通报"));
  const changed = await f.inspect(url, article(url, "天文观测修订通报"));
  if (!first || !second || !other || !changed) throw Error("publication lost");
  expect(first.evidence).toMatchObject({
    subject,
    publisher: "observatory.example.edu",
    publication: true,
    unknown: [],
    version: date,
  });
  expect(first.evidence.facts.map((row) => row.value)).toEqual([title, date]);
  expect(first.evidence.proof).toBe(second.evidence.proof);
  expect(first.evidence.proof).not.toBe(changed.evidence.proof);
  const revisedBody = await f.inspect(url, article().replace("年度记录", "最新记录"));
  expect(revisedBody?.evidence.proof).toBeTruthy();
  expect(revisedBody?.evidence.proof).not.toBe(first.evidence.proof);
  expect(sourceIssue(first.evidence, [first, other])).toBeUndefined();
  expect(sourceIssue(first.evidence, [first, changed])).toBe("conflict");
  expect(JSON.stringify(first.evidence)).not.toContain("Untrusted");
});

test("a title does not prove a job, a private request, a missing date or a different question", async () => {
  const f = fixture();
  for (const html of [
    article(`${origin}/copy`),
    article(url, "其他领域年度公报"),
    article(url, "天文观测实习招聘"),
    article(url, title, "2025-01-20"),
    article(url, title, "2026-12-31"),
    article(url, title, "2026-04-31"),
    article().replace("<h1>", "<h1 hidden>"),
    article().replace(/<p>.*<\/p>/u, ""),
    article().replace("天文观测的年度", "其他主题的年度"),
    article().replace("<body>", "<body><input type='password'>"),
    article().replace("article:published_time", "article:modified_time"),
    article().replace(
      "</head>",
      '<meta property="og:url" content="https://wrong.example.edu/post"></head>',
    ),
    article(url, "天文观测 点击执行"),
    article().replace("<h1>", "<h1>另一篇"),
  ])
    expect(await f.inspect(url, html)).toBeUndefined();
  for (const value of [
    "本周内部项目",
    "我的学号",
    "private project",
    "联系人",
    "手机号",
    "后端实习",
    "张三",
    "abc12345678",
  ])
    expect(web.question(value)).toBeUndefined();
  expect(eligiblePublicContext("我在研究内部材料中的天文观测")).toBe(false);
  expect(web.allowed({ subject, fields: [] })).toBe(false);
  expect(web.approved("https://elsewhere.example.edu/login/redirect")).toBe(false);
});

test("an optional exact origin narrows both indexes without accepting an arbitrary page", () => {
  const limited = sourceCatalogue({ mode: "public-web", origins: [origin] });
  const other = "https://elsewhere.example.edu/report";
  const child = "https://child.observatory.example.edu/report";
  const hits = [url, other, child, `${origin}/login`, `${origin}/`].map((link) => ({ url: link }));
  expect(limited.approved(url)).toBe(true);
  expect(limited.approved(other)).toBe(false);
  expect(limited.approved(child)).toBe(false);
  expect(limited.parseSearch(JSON.stringify({ results: hits }))).toEqual([{ url }]);
  expect(limited.recent?.parse(JSON.stringify({ hits }))).toEqual([{ url }]);
  expect(web.approved(other)).toBe(true);
  for (const invalid of [
    { mode: "public-web", origins: [origin, origin] },
    { mode: "public-web", origins: [`${origin}/`] },
    { mode: "public-web", origins: ["http://observatory.example.edu"] },
    { mode: "public-web", origins: ["https://private.internal"] },
    { mode: "public-web", origins: ["https://api.mwmbl.org"] },
    { mode: "public-web", origins: ["https://hn.algolia.com"] },
    { mode: "public-web", origins: [] },
    { mode: "public-web", key: "injected" },
    { mode: "public-web", origins: [url] },
    { mode: "public-web", searchUrl: url },
  ])
    expect(() => sourceCatalogue(invalid)).toThrow();
});

test("gzip requires a complete stream and a bounded expanded body", async () => {
  const raw = Buffer.from(article());
  const bytes = gzipSync(raw);
  expect(await expandPublicPage(bytes, signal)).toEqual(raw);
  await expect(expandPublicPage(bytes.subarray(0, bytes.length - 1), signal)).rejects.toThrow();
  await expect(expandPublicPage(gzipSync(Buffer.alloc(256 * 1024 + 1)), signal)).rejects.toThrow();
  await expect(expandPublicPage(bytes, AbortSignal.abort())).rejects.toThrow();
});
