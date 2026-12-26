import { Store } from "@agentherd/core";
import { afterEach, expect, it, vi } from "vitest";
import type { DiscoveryChange, DiscoveryStudy } from "../src/api.ts";
import { academicDeadline } from "../src/discovery-academic.ts";
import { discoveryOriginal } from "../src/discovery-source.ts";
import { DiscoveryWorker } from "../src/discovery-worker.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanups.splice(0).reverse()) stop();
});
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const relation = "我负责小组的课程报告。";
const details = "本次课程报告须同时附带一份数据说明。";
const prior = "本次课程报告只需要一份正文。";
const material = "手头已有正文和两张图表。";
const base = {
  decision: "digest",
  fact: details,
  relevance: relation,
  reason: "新版要求附带数据说明，现有材料没有提到它。",
  unknown: "请核对是否另备了附件，提交状态未知。",
  timing: "",
};
const fresh = (kind: "course" | "advisor" = "course", text = details): DiscoveryChange => ({
  kind: "shareStudy",
  category: kind,
  title: "实验汇报",
  relation,
  entry: { kind: "notice", text, at: ago(3) },
});
const append = (
  study: DiscoveryStudy,
  kind: "notice" | "receipt" | "material" | "forward",
  text: string,
  at = ago(1),
): DiscoveryChange => ({
  kind: "shareStudy",
  id: study.id,
  revision: study.revision,
  entry: { kind, text, at },
});
function setup(
  opts: { db?: Store; identity?: string; source?: string; responses?: Response[] } = {},
) {
  const db = opts.db ?? Store.open(":memory:");
  if (!opts.db) cleanups.push(() => db.close());
  const rank = vi.fn(async () => JSON.stringify(base));
  const request = vi.fn<typeof fetch>(async () => {
    const response = opts.responses?.shift();
    if (!response) throw Error("unexpected request");
    return response;
  });
  const worker = new DiscoveryWorker({
    db,
    identity: opts.identity ?? "profile",
    live: () => true,
    quiet: () => false,
    overBudget: () => false,
    changed: () => {},
    read: discoveryOriginal((x) => x, { fetch: request, resolve: async () => ["1.1.1.1"] }),
    complete: async (_, user) => {
      const payload = JSON.parse(user);
      if ("original" in payload) return rank();
      const chosen = payload.sources.find((s: { source: string; kind?: string }) =>
        opts.source ? s.source === opts.source : s.kind === "study",
      );
      if (!chosen) return "null";
      return JSON.stringify({
        index: chosen.index,
        refs: chosen.personal ? [chosen.personal.ref, chosen.event.ref] : [payload.clues[0].ref],
        question: "这次要求有变化吗？",
        validUntil: new Date(Date.now() + 3_600_000).toISOString(),
      });
    },
  });
  cleanups.push(() => worker.stop());
  const session = worker.view().session;
  const change = (action: DiscoveryChange) => worker.change(session, action);
  const current = () => worker.view().studies?.[0] as DiscoveryStudy;
  const done = async () => {
    await vi.waitFor(() => expect(worker.view().running).toBe(false), { interval: 2 });
    return worker.view();
  };
  change({ kind: "enable", enabled: true });
  return { worker, change, rank, request, db, current, done };
}
it("compares the latest course original with work, then suppresses a current receipt until a newer notice", async () => {
  const h = setup();
  h.change(fresh());
  const initial = await h.done();
  expect(initial.items[0]).toMatchObject({ fact: details, academic: { kind: "course" } });
  h.rank.mockResolvedValueOnce(JSON.stringify({ ...base, material }));
  h.change(append(h.current(), "material", material, ago(2)));
  const revised = await h.done();
  expect(revised.items).toHaveLength(1);
  expect(revised.items[0].academic?.material).toBe(material);
  expect(h.request).not.toHaveBeenCalled();
  h.change(append(h.current(), "receipt", "本次课程报告已收取，提交成功。"));
  h.change({ kind: "check" });
  expect((await h.done()).items[0].resolved).toBe(true);
  expect(h.rank).toHaveBeenCalledTimes(2);
  h.rank.mockResolvedValueOnce(
    JSON.stringify({ ...base, fact: prior, previous: details, material }),
  );
  h.change(append(h.current(), "notice", prior, ago(0.5)));
  const updated = await h.done();
  expect(updated.items[0]).toMatchObject({
    resolved: false,
    fact: prior,
    academic: { previous: details },
  });
  expect(updated.items).toHaveLength(1);
});

it("keeps an older notice and an unconfirmed forward from overriding an advisor change", async () => {
  const h = setup();
  h.rank.mockResolvedValueOnce(JSON.stringify({ ...base, fact: prior }));
  h.change(fresh("advisor", prior));
  await h.done();
  h.rank.mockResolvedValueOnce(JSON.stringify({ ...base, previous: prior }));
  h.change(append(h.current(), "notice", details));
  const result = await h.done();
  expect(result.items[0].academic).toMatchObject({ kind: "advisor", previous: prior });
  h.change(append(h.current(), "forward", "转发的其他同学的任务。", ago(0.1)));
  const before = h.current().revision;
  expect(() => h.change(append(h.current(), "notice", "过时的旧安排。", ago(2)))).toThrow();
  expect(h.current().revision).toBe(before);
  expect(h.rank).toHaveBeenCalledTimes(2);
  expect(h.worker.view().items[0].fact).toBe(details);
});

it("drops late answers after withdrawal and refuses stale, secret or cross-profile input", async () => {
  const h = setup();
  let finish!: (text: string) => void;
  h.rank.mockImplementationOnce(
    () =>
      new Promise<string>((done) => {
        finish = done;
      }),
  );
  h.change(fresh());
  await vi.waitFor(() => expect(h.rank).toHaveBeenCalledOnce(), { interval: 2 });
  const { id, revision } = h.current();
  expect(() => h.change({ kind: "removeStudy", id, revision: "old" })).toThrow();
  h.change({ kind: "removeStudy", id, revision });
  finish(JSON.stringify(base));
  await h.done();
  expect(h.worker.view().items).toHaveLength(0);
  expect(h.worker.view().studies ?? []).toHaveLength(0);
  expect(() =>
    h.change(
      fresh("advisor", "秘密\n-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----"),
    ),
  ).toThrow();
  h.change(fresh());
  await h.done();
  h.worker.stop();
  const same = setup({ db: h.db });
  expect(same.current().title).toBe("实验汇报");
  same.worker.stop();
  const other = setup({ db: h.db, identity: "other" });
  expect(other.current()).toBeUndefined();
});
const admission = "东南大学 · 博士报名须知";
const cohort = new Date().getFullYear() + 1;
const title = `东南大学${cohort}年全日制博士研究生报名须知`;
const path = "/2026/1103/c6677a588544/page.htm";
const html = (s: string) => new Response(s, { headers: { "content-type": "text/html" } });
const index = (href = path) => html(`<a href="${href}">${title}</a>`);
const source = (text: string, name = title) =>
  html(
    "<title>" +
      name +
      '</title><span class="Article_Title">' +
      name +
      '</span><div class="wp_articlecontent"><div class="Article_Content"><p>' +
      text +
      "</p></div></div>",
  );
it("checks a specific admissions batch on its official host and enforces the original closing date", async () => {
  const audience = "全日制在读硕士生";
  const fact = "请上传加盖公章的成绩单。";
  const timing = `${cohort}年11月30日12时`;
  const text = `适用对象为${audience}。报名截止时间：${timing}。${fact}`;
  const h = setup({
    source: admission,
    responses: [
      index(),
      source(text),
      index(),
      source(text.replace(timing, "2001年11月6日12时---11月30日12时")),
    ],
  });
  const interest = "我打算申请东南大学全日制博士。";
  h.db.addHerderTurn("owner", interest);
  h.rank.mockResolvedValueOnce(
    JSON.stringify({ ...base, relevance: interest, fact, audience, timing }),
  );
  h.change({ kind: "check" });
  const result = await h.done();
  expect(result.items[0]).toMatchObject({
    fact,
    url: `https://yzb.seu.edu.cn${path}`,
    academic: { kind: "admission", audience, timing },
  });
  h.change({ kind: "check" });
  expect((await h.done()).last?.outcome).toBe("expired");
  expect(h.rank).toHaveBeenCalledOnce();
});
it("does not follow off-site admissions links or rank substituted pages", async () => {
  const h = setup({
    source: admission,
    responses: [index(`https://other.example${path}`), index(), source("材料", "其他项目")],
  });
  h.db.addHerderTurn("owner", "我打算申请东南大学全日制博士。");
  for (const i of [1, 2]) {
    h.change({ kind: "check" });
    expect((await h.done()).last?.outcome, i.toString()).toBe("unavailable");
  }
  expect(h.request).toHaveBeenCalledTimes(3);
  expect(h.rank).not.toHaveBeenCalled();
});

it("uses the actual meeting dates when a model reverses the direction of the change", async () => {
  const h = setup();
  const earlier = "下次周会定于2098年1月5日14时，需汇报结果。";
  const later = "周会改到2098年1月6日10时，另需提交对照表。";
  h.rank.mockResolvedValueOnce(
    JSON.stringify({ ...base, fact: earlier, timing: "2098年1月5日14时" }),
  );
  h.change(fresh("advisor", earlier));
  await h.done();
  h.rank.mockResolvedValueOnce(
    JSON.stringify({
      ...base,
      fact: later,
      previous: earlier,
      timing: "2098年1月6日10时",
      reason: "周会提前了，请准备材料。",
    }),
  );
  h.change(append(h.current(), "notice", later));
  const updated = await h.done();
  expect(updated.items[0].reason).not.toContain("提前");
  expect(updated.items[0].reason).toContain("1月6日10时");
  expect(updated.items[0].reason).toContain("1月5日14时");
});

it("ages a verified course deadline without waiting for another notification", async () => {
  const h = setup();
  const today = new Date();
  const year = today.getUTCFullYear() + 1;
  const timing = `${year}年3月15日10时`;
  const fact = `课程项目须在${timing}前补交图表。`;
  h.rank.mockResolvedValueOnce(JSON.stringify({ ...base, fact, timing, decision: "now" }));
  h.change(fresh("course", fact));
  expect((await h.done()).items[0].decision).toBe("now");
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(year, 2, 15, 2));
  try {
    expect(h.worker.view().items[0]).toMatchObject({ status: "expired", decision: "noted" });
  } finally {
    clock.mockRestore();
  }
});

it("does not run on a forward, use an unrelated receipt or accept an invented comparison", async () => {
  const h = setup();
  const action = fresh();
  if (action.kind !== "shareStudy") throw Error("fixture");
  h.change({ ...action, entry: { kind: "forward", text: "转发一则他组的课程通知。", at: ago(4) } });
  expect(h.worker.view().running).toBe(false);
  expect(h.rank).not.toHaveBeenCalled();
  h.change(append(h.current(), "notice", details, ago(3)));
  const item = (await h.done()).items[0];
  expect(item.basis.filter((b) => b.role === "notice")).toHaveLength(1);
  expect(() => h.change(append(h.current(), "receipt", "另一轮的提交回执", ago(4)))).toThrow();
  h.rank.mockResolvedValueOnce(JSON.stringify({ ...base, material: "虚构的附件内容" }));
  h.change(append(h.current(), "material", material));
  expect((await h.done()).items[0]).toMatchObject({ status: "unavailable", decision: "noted" });
});

it("keeps distinct pending originals and coalesces two edits to the same study", async () => {
  const h = setup();
  let release!: (s: string) => void;
  h.rank.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  h.change(fresh());
  await vi.waitFor(() => expect(h.rank).toHaveBeenCalledOnce(), { interval: 2 });
  const start = fresh();
  if (start.kind !== "shareStudy" || !("title" in start)) throw Error("fixture");
  h.change({ ...start, title: "第二份报告" });
  const second = h.current();
  h.change(append(second, "notice", prior, ago(1)));
  h.change({ ...start, title: "第三份报告" });
  h.rank.mockResolvedValueOnce(JSON.stringify({ ...base, fact: prior, previous: details }));
  release(JSON.stringify(base));
  const result = await h.done();
  expect(result.items.map((i) => i.academic?.title).sort()).toEqual(
    ["实验汇报", "第二份报告", "第三份报告"].sort(),
  );
  expect(h.rank).toHaveBeenCalledTimes(3);
});

it("uses the end of short date ranges and rejects unclear endpoints", () => {
  expect(academicDeadline("2027年3月1日至15日")).toBe("2027-03-15T15:59:00.000Z");
  expect(academicDeadline("2027年3月1日9时—15日 17:30")).toBe("2027-03-15T09:30:00.000Z");
  expect(academicDeadline("2027年3月1日至4月5日")).toBe("2027-04-05T15:59:00.000Z");
  expect(academicDeadline("2027年2月1日至30日")).toBeUndefined();
  expect(academicDeadline("2027年3月1日至另行通知")).toBeUndefined();
  expect(academicDeadline("2027年3月15日")).toBe("2027-03-15T15:59:00.000Z");
});

it("refuses a stale resolve while assessing the new notice", async () => {
  const h = setup();
  h.change(fresh());
  const { id, version } = (await h.done()).items[0];
  h.rank.mockResolvedValueOnce(JSON.stringify({ ...base, fact: prior, previous: details }));
  h.change(append(h.current(), "notice", prior));
  expect(() => h.change({ kind: "resolve", id, version, resolved: true })).toThrow();
  const latest = (await h.done()).items[0];
  expect(latest).toMatchObject({ fact: prior, resolved: false });
  h.change({ kind: "resolve", id, version: latest.version, resolved: true });
  expect(h.worker.view().items[0].resolved).toBe(true);
});

it("reopens the exact admissions article for a digest without reselecting a newer cohort", async () => {
  const audience = "全日制在读硕士生";
  const fact = "请上传加盖公章的成绩单。";
  const timing = `${cohort}年11月30日12时`;
  const text = `适用对象为${audience}。报名截止时间：${timing}。${fact}`;
  const h = setup({ source: admission, responses: [index(), source(text), source(text)] });
  const interest = "我打算申请东南大学全日制博士。";
  h.db.addHerderTurn("owner", interest);
  h.rank.mockResolvedValueOnce(
    JSON.stringify({ ...base, relevance: interest, fact, audience, timing }),
  );
  h.change({ kind: "conversation", enabled: true });
  h.change({ kind: "check" });
  expect((await h.done()).items[0].decision).toBe("digest");
  h.change({ kind: "digest" });
  await vi.waitFor(() => expect(h.worker.view().reviewingDigest).toBe(false), { interval: 2 });
  expect(h.request.mock.calls.slice(2).map(([url]) => String(url))).toEqual([
    `https://yzb.seu.edu.cn${path}`,
  ]);
  expect(h.worker.view().items[0].messageId).toBeTruthy();
});
