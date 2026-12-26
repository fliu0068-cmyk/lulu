import { Store } from "@agentherd/core";
import { afterEach, expect, it, vi } from "vitest";
import { admissions } from "../src/discovery-academic.ts";
import { publicSources, type Source } from "../src/discovery-context.ts";
import { opportunitySources } from "../src/discovery-opportunities.ts";
import * as readers from "../src/discovery-source.ts";
import { DiscoveryWorker } from "../src/discovery-worker.ts";
import { intent, post, replayJob } from "./job-replay.ts";

const job = "腾讯招聘 · 后端开发";
const paper = "arXiv · inference serving";
const position = "2098594908700061696";
const responsibility = "负责建设低延迟的后端服务。";
const requirement = "要求熟悉 Java 和关系数据库。";
const abstract = "Scheduling improves inference latency under bursty arrivals.";
const posting = {
  PostId: position,
  RecruitPostName: "Java 后端开发",
  LocationName: "武汉",
  Responsibility: responsibility,
  Requirement: requirement,
};
const article = "2612.12345";
const feed = (id = article) =>
  new Response(
    "<feed><entry><id>http://arxiv.org/abs/" +
      id +
      "v2</id><summary>Only a snippet.</summary></entry></feed>",
    { headers: { "content-type": "application/atom+xml" } },
  );
const page = (id = article, history = "[v1] [v2]") =>
  new Response(
    "<title>[" +
      id +
      'v2] Scheduling for inference</title><meta name="citation_arxiv_id" content="' +
      id +
      '" />' +
      '<blockquote class="abstract mathjax"><span>Abstract:</span>' +
      abstract +
      `</blockquote><div class="submission-history">${history}</div>`,
    { headers: { "content-type": "text/html" } },
  );
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
});
function setup(source: string, responses: Response[], assessment?: Record<string, unknown> | null) {
  const db = Store.open(":memory:");
  cleanups.push(() => db.close());
  const owner = source === paper ? "我在研究突发请求下的推理调度。" : "我在找 Java 后端岗位。";
  db.addHerderTurn("owner", owner);
  const request = vi.fn<typeof fetch>(async () => {
    const response = responses.shift();
    if (!response) throw Error("unexpected request");
    return response;
  });
  const rank = vi.fn(async () =>
    JSON.stringify(
      assessment === undefined
        ? {
            decision: "digest",
            fact: source === paper ? abstract : responsibility,
            ...(source === paper ? {} : { requirement }),
            relevance: owner,
            reason: "这能帮助比较现有方案。",
            unknown: "仍需核对个人限制。",
          }
        : assessment,
    ),
  );
  const worker = new DiscoveryWorker({
    live: () => true,
    quiet: () => false,
    overBudget: () => false,
    changed: () => {},
    db,
    identity: "example",
    read: (...args) =>
      readers.discoveryOriginal((s) => s, { fetch: request, resolve: async () => ["1.1.1.1"] })(
        ...args,
      ),
    complete: async (_, raw) => {
      const data = JSON.parse(raw);
      if ("original" in data) return rank();
      const choice = data.sources.find((s: Source) => s.source === source);
      return JSON.stringify(
        choice
          ? {
              index: choice.index,
              refs: ["turn:1"],
              question: "有什么直接相关的新进展？",
              validUntil: new Date(Date.now() + 36_000_000).toISOString(),
            }
          : null,
      );
    },
  });
  cleanups.push(() => worker.stop());
  const session = worker.view().session;
  worker.change(session, { kind: "enable", enabled: true });
  const check = async () => {
    worker.change(session, { kind: "check" });
    await vi.waitFor(() => expect(worker.view().running).toBe(false), { interval: 2 });
    return worker.view();
  };
  return { check, worker, request, rank, session, db };
}
const list = () => Response.json({ Code: 200, Data: { Count: 1, Posts: [{ PostId: position }] } });
const detail = (changes = {}) => Response.json({ Code: 200, Data: { ...posting, ...changes } });

it("keeps long recruitment IDs exact and verifies duties and requirements before showing an opening", async () => {
  const h = setup(job, [
    list(),
    detail(),
    list(),
    detail(),
    list(),
    detail({ Requirement: `${requirement}需全职。` }),
  ]);
  const first = await h.check();
  expect(first.last?.outcome).toBe("verified");
  expect(first.items[0]).toMatchObject({
    url: `https://careers.tencent.com/jobdesc.html?postId=${position}`,
    fact: responsibility,
    opportunity: { kind: "job", title: posting.RecruitPostName, location: "武汉", requirement },
  });
  expect(h.request.mock.calls.map(([url]) => decodeURIComponent(String(url)))).toEqual([
    "https://careers.tencent.com/tencentcareer/api/post/Query?pageIndex=1&pageSize=5&language=zh-cn&keyword=后端开发",
    "https://careers.tencent.com/tencentcareer/api/post/ByPostId?postId=" +
      position +
      "&language=zh-cn",
  ]);
  expect((await h.check()).last?.outcome).toBe("unchanged");
  const changed = await h.check();
  expect(changed.items).toHaveLength(1);
  expect(changed.items[0].version).not.toBe(first.items[0].version);
  expect(h.rank).toHaveBeenCalledTimes(2);
  const { id, version, topic } = changed.items[0];
  h.worker.change(h.session, { kind: "resolve", id, version, resolved: true });
  h.worker.change(h.session, { kind: "pause", topic, paused: true });
  expect((await h.check()).last?.outcome).toBe("empty");
  expect(h.request).toHaveBeenCalledTimes(6);
});

it("checks the versioned paper page, never the index snippet, and records its canonical identity", async () => {
  const h = setup(paper, [feed(), page()]);
  const result = await h.check();
  expect(result.items[0]).toMatchObject({
    id: `arxiv:${article}`,
    url: `https://arxiv.org/abs/${article}v2`,
    fact: abstract,
    opportunity: { kind: "paper", title: "Scheduling for inference" },
  });
  expect(h.request).toHaveBeenCalledTimes(2);
  expect(String(h.request.mock.calls[0][0])).not.toContain(encodeURIComponent("研究"));
});
it("separates a valid empty list and no personal impact from a failed or mismatched original", async () => {
  const h = setup(
    job,
    [
      Response.json({ Code: 200, Data: { Count: 0, Posts: [] } }),
      list(),
      detail({ PostId: "1" }),
      list(),
      detail(),
      list(),
      new Response("denied", { status: 403 }),
    ],
    null,
  );
  const outcomes = [];
  for (let i = 0; i < 4; i++) outcomes.push((await h.check()).last?.outcome);
  expect(outcomes).toEqual(["empty", "unavailable", "empty", "unavailable"]);
  expect(h.worker.view().items).toHaveLength(0);
  expect(h.rank).toHaveBeenCalledOnce();
});
it("refuses a substituted paper, a foreign ID or a snippet cited as proof", async () => {
  const h = setup(paper, [feed(), page("2612.99999"), feed("../../private"), feed(), page()], {
    decision: "now",
    fact: "Only a snippet.",
    relevance: "我在研究突发请求下的推理调度。",
    reason: "需要关注",
    unknown: "未复现",
  });
  for (const outcome of ["unavailable", "unavailable", "model"])
    expect((await h.check()).last?.outcome).toBe(outcome);
  expect(h.request).toHaveBeenCalledTimes(5);
  expect(h.worker.view().items).toHaveLength(0);
});

it("skips an applied opening, and never accepts an invented qualification or personal reason", async () => {
  const review = {
    decision: "now",
    fact: responsibility,
    reason: "可以考虑",
    unknown: "没有确认学历",
    requirement,
    relevance: "我在找 Java 后端岗位。",
  };
  for (const bad of [
    { requirement: responsibility },
    { requirement: "完全不要求工作经验。" },
    { relevance: "我已经获得了博士学位。" },
  ]) {
    const h = setup(job, [list(), detail()], { ...review, ...bad });
    expect((await h.check()).last?.outcome).toBe("model");
    expect(h.worker.view().items).toHaveLength(0);
  }
  const h = setup(job, [list(), detail(), list(), detail({ IsClosed: true }), list()]);
  const item = (await h.check()).items[0];
  expect((await h.check()).items[0]).toMatchObject({ status: "expired", decision: "noted" });
  const current = h.worker.view().items[0];
  h.worker.change(h.session, {
    kind: "resolve",
    id: item.id,
    version: current.version,
    resolved: true,
  });
  expect((await h.check()).last?.outcome).toBe("empty");
  expect(h.request).toHaveBeenCalledTimes(5);
  expect(h.rank).toHaveBeenCalledOnce();
});

it("rechecks new owner context even when the model cites the same old message", async () => {
  const h = setup(job, [list(), detail(), list(), detail()]);
  await h.check();
  h.db.addHerderTurn("owner", "这个岗位已投递。");
  h.rank.mockResolvedValueOnce("null");
  const result = await h.check();
  expect(result.last?.outcome).toBe("empty");
  expect(result.items[0].decision).toBe("noted");
  expect(h.rank).toHaveBeenCalledTimes(2);
});

const company = "Cloudflare · Software Engineering Intern";
const title = "Software Engineer Intern";
const board = () => Response.json({ jobs: [{ title, id: 123 }] });
const ad = (changes = {}) =>
  Response.json({
    id: 123,
    title,
    absolute_url: "https://boards.greenhouse.io/cloudflare/jobs/123?gh_jid=123",
    location: { name: "In-Office" },
    application_deadline: null,
    content: `&lt;p&gt;${responsibility}&lt;/p&gt;&lt;h3&gt;Qualifications&lt;/h3&gt;&lt;p&gt;${requirement}&lt;/p&gt;`,
    ...changes,
  });
it("validates the first-party board path, section boundaries, status and deadline", async () => {
  const h = setup(company, [
    board(),
    ad(),
    board(),
    ad({ absolute_url: "https://example.org/cloudflare/jobs/123" }),
    board(),
    ad({ id: 234 }),
    board(),
    ad({ application_deadline: "2000-01-01T01:00:00Z" }),
  ]);
  expect((await h.check()).items[0]).toMatchObject({
    status: "verified",
    url: "https://boards.greenhouse.io/cloudflare/jobs/123",
  });
  for (const outcome of ["unavailable", "unavailable", "expired"])
    expect((await h.check()).last?.outcome).toBe(outcome);
  expect(h.worker.view().items).toHaveLength(1);
  expect(h.rank).toHaveBeenCalledOnce();
});
it("never promotes an index to evidence or turns a model string into a public request", async () => {
  const request = vi.fn<typeof fetch>();
  const read = readers.discoveryOriginal((x) => x, {
    fetch: request,
    resolve: async () => ["1.1.1.1"],
  });
  const signal = new AbortController().signal;
  const bogus: Source = {
    kind: "job",
    repo: "",
    source: "external",
    topic: "jobs:tencent",
    url: "https://example.org",
    resource: "private text",
  };
  expect(await read(bogus, signal)).toBe("unavailable");
  expect(request).not.toHaveBeenCalled();
  const h = setup(job, [
    list(),
    Response.json({ Code: 200, Data: { PostId: position, snippet: responsibility } }),
  ]);
  expect((await h.check()).last?.outcome).toBe("unavailable");
  expect(h.rank).not.toHaveBeenCalled();
});

it("demotes only the selected item on a failed reread and restores it after verification", async () => {
  const h = setup(job, [
    list(),
    detail(),
    list(),
    new Response("denied", { status: 403 }),
    list(),
    detail(),
  ]);
  const previous = (await h.check()).items[0];
  const failed = await h.check();
  expect(failed.last?.outcome).toBe("unavailable");
  expect(failed.items[0]).toMatchObject({
    status: "unavailable",
    decision: "noted",
    checkedAt: previous.checkedAt,
    fact: previous.fact,
  });
  expect((await h.check()).items[0].status).toBe("verified");
  expect(h.rank).toHaveBeenCalledTimes(2);
  const research = setup(paper, [
    feed(),
    page(),
    feed("2612.99999"),
    page(),
    feed(),
    page("2612.99999"),
  ]);
  expect((await research.check()).items[0].status).toBe("verified");
  expect((await research.check()).items[0].status).toBe("verified");
  expect((await research.check()).items[0].status).toBe("unavailable");
});

it("reassesses a renamed position under the same stable ID", async () => {
  const title = "高级 Java 后端开发";
  const h = setup(job, [list(), detail(), list(), detail({ RecruitPostName: title })]);
  const first = (await h.check()).items[0];
  const current = (await h.check()).items;
  expect(current).toHaveLength(1);
  expect(current[0]).toMatchObject({ id: first.id, opportunity: { title } });
  expect(current[0].version).not.toBe(first.version);
  expect(h.rank).toHaveBeenCalledTimes(2);
});

it.each([
  [
    job,
    [list(), detail(), detail()],
    [
      `https://careers.tencent.com/tencentcareer/api/post/ByPostId?postId=${position}&language=zh-cn`,
    ],
  ],
  [
    company,
    [board(), ad(), ad()],
    ["https://boards-api.greenhouse.io/v1/boards/cloudflare/jobs/123"],
  ],
  [paper, [feed(), page(), page()], [`https://arxiv.org/abs/${article}v2`]],
] as const)(
  "reviews the saved %s record without searching a reordered list",
  async (name, responses, paths) => {
    const h = setup(name, [...responses]);
    h.worker.change(h.session, { kind: "conversation", enabled: true });
    const first = (await h.check()).items[0];
    expect(first.decision).toBe("digest");
    h.worker.change(h.session, { kind: "digest" });
    await vi.waitFor(() => expect(h.worker.view().reviewingDigest).toBe(false), { interval: 2 });
    expect(h.request.mock.calls.slice(2).map(([url]) => String(url))).toEqual(paths);
    const item = h.worker.view().items[0];
    expect(item).toMatchObject({ id: first.id, version: first.version, status: "verified" });
    expect(item.messageId).toBeTruthy();
    expect(h.rank).toHaveBeenCalledOnce();
  },
);

it("withholds a closed position or a newer revision during digest review", async () => {
  for (const h of [
    setup(job, [list(), detail(), detail({ IsClosed: true })]),
    setup(paper, [feed(), page(), page(article, "[v1] [v2] [v3]")]),
    setup(paper, [feed(), page(), page(article, "")]),
  ]) {
    h.worker.change(h.session, { kind: "conversation", enabled: true });
    const first = (await h.check()).items[0];
    h.worker.change(h.session, { kind: "digest" });
    await vi.waitFor(() => expect(h.worker.view().reviewingDigest).toBe(false), { interval: 2 });
    expect(h.worker.view().items[0]).toMatchObject({
      id: first.id,
      status: first.topic === "jobs:tencent" ? "expired" : "unavailable",
      decision: "noted",
      messageId: null,
    });
    expect(h.request).toHaveBeenCalledTimes(3);
  }
});

it("rejects mismatched stored IDs, paths and providers before any digest request", async () => {
  const request = vi.fn<typeof fetch>();
  const read = readers.discoveryOriginal((x) => x, {
    fetch: request,
    resolve: async () => ["1.1.1.1"],
  });
  const sources = [...publicSources, ...admissions, ...opportunitySources];
  const signal = new AbortController().signal;
  const selected = (name: string) => {
    const choice = sources.find((source) => source.source === name);
    if (!choice) throw Error("missing fixture source");
    return choice;
  };
  for (const [source, id, url] of [
    [selected(job), "jobs:tencent:42", "https://careers.tencent.com/jobdesc.html?postId=43"],
    [selected(company), "jobs:canonical:123", "https://boards.greenhouse.io/canonical/jobs/123"],
    [selected(company), "jobs:cloudflare:123", "https://other.example/cloudflare/jobs/123"],
    [selected(paper), "arxiv:2612.12345", "https://arxiv.org/abs/2612.12345v2?redirect=1"],
    [selected(paper), "arxiv:2612.12346", "https://arxiv.org/abs/2612.12345v2"],
    [admissions[0], "admission:seu:123", "https://yzb.seu.edu.cn/2027/0101/c6667a123/page.htm"],
    [admissions[0], "admission:seu:123", "https://yzb.seu.edu.cn/2027/0101/c6677a456/page.htm"],
    [admissions[0], "admission:seu:123", "https://other.example/2027/0101/c6677a123/page.htm"],
    [
      publicSources[0],
      `${publicSources[0].topic}:releases/42`,
      "https://github.com/other/project/releases/tag/v1",
    ],
    [
      publicSources[0],
      `${publicSources[0].topic}:releases/42/../1`,
      "https://github.com/vllm-project/vllm/releases/tag/v1",
    ],
  ] as const) {
    expect(await read({ ...source, saved: { id, url } }, signal)).toBe("unavailable");
  }
  expect(request).not.toHaveBeenCalled();
});

it("requires a checked duty, current search intent and compatible terms before inviting", async () => {
  vi.useFakeTimers();
  try {
    const cases = [
      { name: "invented duty", answer: { fact: "用 Java 优化大模型推理服务" }, outcome: "model" },
      {
        name: "invented condition",
        answer: { requirement: "每周需到岗五天以上。" },
        outcome: "model",
      },
      {
        name: "invented owner quote",
        answer: { relevance: "我想找软件开发实习" },
        outcome: "model",
      },
      {
        name: "unquoted hard condition",
        detail: { Requirement: post.Requirement + "，需三年全职经验" },
        outcome: "empty",
      },
      { name: "withdrawn", detail: { IsClosed: true }, outcome: "expired" },
      { name: "applied", newer: "我已经投过这个岗位了", outcome: "empty" },
      { name: "stale preference", newer: "我不再找实习了", outcome: "empty" },
      { name: "ambiguous city", newer: "地点还没想好", outcome: "verified" },
      {
        name: "topic only",
        detail: { Responsibility: "整理 Java 和 Agent 工具调用的宣传资料" },
        answer: { fact: "整理 Java 和 Agent 工具调用的宣传资料" },
        outcome: "verified",
      },
      {
        name: "no explicit search",
        owner: "课程笔记里有 Java 后端实习和 Agent 工具调用",
        answer: { relevance: "Java 后端实习" },
        outcome: "verified",
      },
      {
        name: "an optional city does not exclude other cities",
        detail: { LocationName: "上海" },
        outcome: "verified",
      },
    ];
    for (const trial of cases) {
      const db = Store.open(":memory:");
      db.addHerderTurn("owner", "我在课程项目里做过 Java 接口。");
      db.addHerderTurn("owner", trial.owner ?? intent);
      db.addHerderTurn("owner", "武汉也可以");
      if (trial.newer) db.addHerderTurn("owner", trial.newer);
      // Leave the chat eligible so silence must come from the evidence check.
      db.addHerderTurn("herder", "明白，我会留意具体职责。");
      const { read, complete } = replayJob(trial.detail, trial.answer, trial.owner);
      const show = vi.fn(),
        compared = vi.fn();
      const worker = new DiscoveryWorker({
        db,
        identity: "test",
        live: () => true,
        quiet: () => false,
        overBudget: () => false,
        changed: () => {},
        show,
        read,
        complete,
        jobDemo: { compared },
      });
      try {
        const { session } = worker.view();
        worker.change(session, { kind: "enable", enabled: true });
        worker.change(session, { kind: "conversation", enabled: true });
        await vi.advanceTimersByTimeAsync(6 * 3600_000);
        expect(worker.view().last?.outcome, trial.name).toBe(trial.outcome);
        expect(show, trial.name).not.toHaveBeenCalled();
        if (trial.outcome === "model") expect(compared, trial.name).not.toHaveBeenCalled();
      } finally {
        worker.stop();
        db.close();
      }
    }
  } finally {
    vi.useRealTimers();
  }
});
