import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeChannel } from "@agentherd/channel-fake";
import { Store } from "@agentherd/core";
import { afterEach, expect, it, vi } from "vitest";
import type { DiscoveryChange } from "../src/api.ts";
import { writeConfig } from "../src/config.ts";
import type { DiscoverySend } from "../src/discovery-conversation.ts";
import { DiscoveryWorker } from "../src/discovery-worker.ts";
import { Host } from "../src/host.ts";
import { withLocalBinding } from "../src/local-channel.ts";
import { jobDemo } from "./job-demo.ts";
import { post, replayJob, seedJob } from "./job-replay.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});
const fact = "本次汇报须附上数据说明和一张对照图。";
const relation = "我负责准备实验报告的附件。";
const unknown = "是否已经提交仍需自己确认。";
const reason = "你负责附件，这次还需要一张对照图。";
const entry = (title: string): DiscoveryChange => ({
  kind: "shareStudy",
  title,
  category: "course",
  relation,
  entry: { kind: "notice", at: new Date(Date.now() - 60000).toISOString(), text: fact },
});
async function setup(decision = "now", send?: DiscoverySend, quietHours = "") {
  let live = true;
  let channel: {
    discoveryReply?: (text: string, quoted: string | undefined, fresh: boolean) => boolean;
  } = {};
  const home = mkdtempSync(join(tmpdir(), "lulu-conversation-"));
  writeConfig(home, withLocalBinding({ pet: { quietHours } }));
  const complete = vi.fn(async (_system: string, data: string) => {
    const input = JSON.parse(data);
    if (input.original)
      return JSON.stringify({ decision, fact, relevance: relation, reason, unknown, timing: "" });
    const chosen = input.sources.find((s: { personal?: unknown }) => s.personal);
    return JSON.stringify({
      index: chosen.index,
      refs: [chosen.personal.ref],
      question: "这次还需要准备什么？",
      validUntil: new Date(Date.now() + 86400000).toISOString(),
    });
  });
  const host = new Host({
    home,
    userHome: home,
    env: {},
    profiles: () => [],
    secrets: { get: () => undefined, set: () => {}, delete: () => {} },
    createChannel: () => new FakeChannel(),
    createWeixin: send
      ? () => {
          const fake = Object.assign(new FakeChannel(), {
            followUpScope: "paired-profile",
            live: () => live,
            progress: () => {},
            sendDiscovery: send,
            discoveryReply: undefined,
          });
          Object.defineProperty(fake, "id", { value: "weixin" });
          channel = fake;
          return fake;
        }
      : undefined,
    discoveryComplete: complete,
  });
  cleanup.push(async () => {
    await host.stop();
    rmSync(home, { recursive: true, force: true });
  });
  await host.start();
  const change = (action: DiscoveryChange) =>
    host.changeDiscovery(host.discovery().session, action);
  const done = async () => {
    await vi.waitFor(() => expect(host.discovery().running).toBe(false), { interval: 4 });
    return host.discovery();
  };
  change({ kind: "enable", enabled: true });
  const history = () => host.pet().history;
  const add = async (title: string) => {
    change(entry(title));
    return (await done()).items[0];
  };
  return {
    host,
    change,
    done,
    history,
    add,
    complete,
    home,
    phone: (words: string, id?: string, fresh = true) => channel.discoveryReply?.(words, id, fresh),
    lose: () => {
      live = false;
    },
  };
}
it("speaks in the main conversation only with consent, answers in place and never creates an owner turn", async () => {
  const h = await setup();
  await h.add("历史通知");
  expect(h.history()).toHaveLength(0);
  h.change({ kind: "conversation", enabled: true });
  const item = await h.add("课程项目");
  expect(item.messageId).toBeTruthy();
  const line = h.history().at(-1)!;
  expect(line.kind).toBe("say");
  for (const part of [fact, reason, unknown, "课程项目", item.messageId!])
    expect(line.text).toContain(part);
  expect(h.host.pet().last?.text).toBe(line.text);
  await h.host.petSay("我还差什么？");
  expect(h.history().at(-1)?.text).toContain("数据说明");
  expect(h.history().at(-2)?.kind).toBe("owner");
  await h.host.reconnect();
  expect(h.history()).toHaveLength(3);
  h.change({ kind: "check" });
  expect((await h.done()).items[0].messageId).toBe(item.messageId);
  expect(h.history()).toHaveLength(3);
  const db = Store.open(join(h.home, "herd.db"));
  try {
    expect(db.herderTurns(50)).toEqual([]);
  } finally {
    db.close();
  }
});
it("asks which finding, honors an explicit code and scopes corrections and stops", async () => {
  const h = await setup();
  h.change({ kind: "conversation", enabled: true });
  const a = await h.add("第一门课");
  const b = await h.add("第二门课");
  await h.host.petSay("我还差什么");
  expect(h.history().at(-1)?.text).toContain("哪一条");
  await h.host.petSay("发现 " + a.messageId + " 纠正：这次只负责排版");
  expect(h.host.discovery().items.find((i) => i.id === a.id)).toMatchObject({
    resolved: true,
    correction: "这次只负责排版",
  });
  await h.host.petSay("发现 " + b.messageId + " 这个来源不用看了");
  expect(h.host.discovery().paused.map((p) => p.topic)).toEqual([b.topic]);
  await h.host.petSay("发现 " + a.messageId + " 已解决");
  expect(h.history().at(-1)?.text).toContain("失效");
  expect(h.host.discovery().items.find((i) => i.id === b.id)?.resolved).toBe(false);
});
it("reviews the digest, excludes a withdrawn original, and never repeats it", async () => {
  const h = await setup("digest");
  h.change({ kind: "conversation", enabled: true });
  await h.add("待撤回");
  const removed = h.host.discovery().studies![0];
  await h.add("待汇总");
  expect(h.history()).toHaveLength(0);
  h.change({ kind: "removeStudy", id: removed.id, revision: removed.revision });
  h.change({ kind: "digest" });
  await vi.waitFor(() => expect(h.history()).toHaveLength(1));
  expect(h.history()[0].text).toContain("摘要");
  expect(h.history()[0].text).toContain("待汇总");
  expect(h.history()[0].text).not.toContain("待撤回");
  h.change({ kind: "digest" });
  await h.done();
  expect(h.history()).toHaveLength(1);
  const current = h.host.discovery().studies![0];
  h.change({ kind: "removeStudy", id: current.id, revision: current.revision });
  expect(h.history()).toEqual([]);
  expect(h.host.pet().last).toBeUndefined();
});

it("routes an authenticated quote after restart and never falls through to another item", async () => {
  let seq = 0;
  const send = vi.fn<DiscoverySend>(async () => ({ status: "accepted", serverId: String(++seq) }));
  const h = await setup("now", send);
  h.change({ kind: "conversation", enabled: true });
  const first = await h.add("仅在桌面");
  expect(send).not.toHaveBeenCalled();
  h.change({ kind: "weixin", enabled: true });
  const second = await h.add("私人标题");
  expect(send).toHaveBeenCalledTimes(1);
  const notice = send.mock.calls[0][0];
  expect(notice).toContain(second.messageId);
  for (const privateText of ["私人标题", relation, fact, reason])
    expect(notice).not.toContain(privateText);
  expect(h.host.discovery().items[0].delivery).toBe("accepted");
  await h.host.reconnect();
  expect(send).toHaveBeenCalledTimes(1);
  expect(h.phone("已解决", "unrelated")).toBe(false);
  expect(h.phone("已解决", "1", false)).toBe(true);
  expect(h.host.discovery().items[0].resolved).toBe(false);
  expect(h.phone("我还差什么", "1")).toBe(true);
  expect(h.history().at(-1)?.text).toContain(second.messageId);
  expect(h.phone("发现 " + first.messageId + " 已解决", "1")).toBe(true);
  expect(h.history().at(-1)?.text).toContain("失效");
  expect(h.host.discovery().items.every((i) => !i.resolved)).toBe(true);
  expect(h.phone("已解决", "1")).toBe(true);
  expect(h.host.discovery().items.find((i) => i.id === second.id)?.resolved).toBe(true);
  expect(h.host.discovery().items.find((i) => i.id === first.id)?.resolved).toBe(false);
});

it("fences queued phone sends, disables separately and isolates a lost binding", async () => {
  let guard: () => boolean = () => false;
  const send = vi.fn<DiscoverySend>(async (_text, current) => {
    guard = current;
    return { status: "unknown" };
  });
  const h = await setup("now", send);
  h.change({ kind: "conversation", enabled: true });
  h.change({ kind: "weixin", enabled: true });
  await h.add("第一份报告");
  expect(guard()).toBe(true);
  h.change({ kind: "weixin", enabled: false });
  expect(guard()).toBe(false);
  await h.add("第二份报告");
  expect(send).toHaveBeenCalledOnce();
  h.change({ kind: "weixin", enabled: true });
  await h.add("第三份报告");
  expect(guard()).toBe(true);
  h.lose();
  expect(guard()).toBe(false);
  expect(h.host.discovery().enabled).toBe(false);
  expect(h.history()).toEqual([]);
  expect(h.host.pet().last).toBeUndefined();
});

it("keeps noted findings quiet and refuses action text as discovery authority", async () => {
  const quiet = await setup("noted");
  quiet.change({ kind: "conversation", enabled: true });
  await quiet.add("普通记录");
  quiet.change({ kind: "digest" });
  expect(quiet.history()).toHaveLength(0);
  const h = await setup();
  h.change({ kind: "conversation", enabled: true });
  const item = await h.add("操作边界");
  await h.host.petSay("发现 " + item.messageId + " 帮我发邮件提交");
  expect(h.history().at(-1)?.text).toContain("未执行");
  expect(h.host.discovery().items[0].resolved).toBe(false);
  expect(h.host.pet().pending).toHaveLength(0);
});

it("drops queued evidence after a correction and does not restore a cancelled send on re-enable", async () => {
  const guards: (() => boolean)[] = [];
  const send = vi.fn<DiscoverySend>(async (_text, current) => {
    guards.push(current);
    return { status: "accepted", serverId: String(guards.length) };
  });
  const h = await setup("now", send);
  h.change({ kind: "conversation", enabled: true });
  h.change({ kind: "weixin", enabled: true });
  const item = await h.add("当前资料");
  h.phone("我还差什么", "1");
  expect(guards[1]()).toBe(true);
  await h.host.petSay("发现 " + item.messageId + " 纠正：我已不负责附件");
  expect(guards[1]()).toBe(false);
  await h.add("另一条通知");
  const pending = guards.at(-1);
  expect(pending?.()).toBe(true);
  h.change({ kind: "weixin", enabled: false });
  h.change({ kind: "weixin", enabled: true });
  expect(pending?.()).toBe(false);
});

it("does not treat a request to submit as completion or shift a repeated completion to another finding", async () => {
  const h = await setup();
  h.change({ kind: "conversation", enabled: true });
  const a = await h.add("项目一");
  await h.host.petSay("发现 " + a.messageId + " 提交");
  expect(h.host.discovery().items[0].resolved).toBe(false);
  const b = await h.add("项目二");
  await h.host.petSay("发现 " + b.messageId + " 已解决");
  await h.host.petSay("已解决");
  expect(h.host.discovery().items.find((i) => i.id === a.id)?.resolved).toBe(false);
});

it("returns a visible local rejection when an owner submits a reference after disabling conversation", async () => {
  const h = await setup();
  h.change({ kind: "conversation", enabled: true });
  const item = await h.add("关闭提醒");
  h.change({ kind: "conversation", enabled: false });
  const view = await h.host.petSay("发现 " + item.messageId + " 已解决");
  expect(view.goalReply).toContain("已关闭");
  expect(h.host.discovery().items[0].resolved).toBe(false);
  expect(h.history()).toHaveLength(1);
});

it("shows the scheduled invitation in the offline pet and keeps its reference across restart", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 1, 8));
  const { host, home, comparisons, enable, chat } = jobDemo("武汉也可以");
  cleanup.push(async () => {
    vi.useRealTimers();
    await host.stop();
    rmSync(home, { recursive: true, force: true });
  });
  await host.start();
  enable();
  expect(host.discovery().paired).toBe(false);
  expect(() =>
    host.changeDiscovery(host.discovery().session, { kind: "weixin", enabled: true }),
  ).toThrow();
  expect(host.pet().last).toBeUndefined();
  expect(host.pet().history).toEqual([]);
  for (const [text, reply] of chat) {
    await host.petSay(text);
    await vi.waitFor(() => expect(host.pet().last?.text).toBe(reply));
  }
  expect(host.pet().history.map((line) => line.text)).toEqual(chat.flat());
  vi.setSystemTime(new Date(2026, 11, 1, 14));
  await host.reconnect();
  await vi.waitFor(() => expect(host.discovery().last?.outcome).toBe("verified"));
  const item = host.discovery().items[0];
  expect(comparisons).toMatchObject([{ kind: "match", id: item.id, version: item.version }]);
  expect(host.pet().last?.discoveryCodes).toEqual([item.messageId]);
  const answer = (await host.petSay("哪个岗位？")).history.at(-1);
  expect(answer?.text).toContain(post.RecruitPostName);
  expect(answer?.discoveryCodes).toEqual([item.messageId]);
  await host.reconnect();
  expect(host.pet().history.at(-1)).toEqual(answer);
  expect(host.discovery().items[0].messageId).toBe(item.messageId);
  const db = Store.open(join(home, "herd.db"));
  try {
    expect(db.herderTurns(50).map((line) => line.text)).toEqual(chat.flat());
  } finally {
    db.close();
  }
});

async function withCourse(courseRank: "now" | "digest") {
  vi.useFakeTimers();
  // Post the job at 04:00 on the course's digest day. Accidentally marking
  // the entire day complete would now swallow the 08:00 course digest.
  vi.setSystemTime(new Date(2026, 11, 1, 22));
  const db = Store.open(":memory:");
  seedJob(db, "武汉也可以");
  const replay = replayJob();
  const worker = new DiscoveryWorker({
    db,
    identity: "offline",
    live: () => true,
    quiet: () => false,
    overBudget: () => false,
    show: () => {},
    changed: () => {},
    read: replay.read,
    jobDemo: { compared: () => {} },
    complete: async (system, raw, signal) => {
      const data = JSON.parse(raw);
      if (data.academic)
        return JSON.stringify({
          decision: courseRank,
          fact,
          relevance: relation,
          reason,
          unknown,
          timing: "",
        });
      if (data.sources?.length === 1 && data.sources[0].personal)
        return JSON.stringify({
          index: 0,
          refs: [data.sources[0].personal.ref],
          question: "课程需要带什么？",
          validUntil: new Date(Date.now() + 2 * 86400000).toISOString(),
        });
      return replay.complete(system, raw, signal);
    },
  });
  cleanup.push(async () => {
    worker.stop();
    db.close();
    vi.useRealTimers();
  });
  const change = (action: DiscoveryChange) => worker.change(worker.view().session, action);
  change({ kind: "enable", enabled: true });
  change({ kind: "conversation", enabled: true });
  change(entry("课程汇报"));
  await vi.advanceTimersByTimeAsync(0);
  const course = worker.view().items[0];
  expect(course.academic?.title).toBe("课程汇报");
  await vi.advanceTimersByTimeAsync(6 * 3600_000);
  const job = worker.view().items[0];
  expect(job.opportunity?.title).toBe(post.RecruitPostName);
  expect(job.messageId).toBeTruthy();
  const history = () => worker.conversation.history();
  return { worker, change, job, course, history, db, replay };
}

it("binds only the immediate read-only job question, even with an older course", async () => {
  const { worker, course, job, history } = await withCourse("now");
  const chat = worker.conversation;
  expect(history()).toHaveLength(2);
  expect(chat.reply("哪个岗位？", true)).toBe(false);
  expect(chat.reply("哪个岗位？")).toBe(true);
  const answer = history().at(-1)!;
  expect(answer.discoveryCodes).toEqual([job.messageId]);
  expect(answer.text).toContain(post.Responsibility);
  expect(answer.text).not.toContain(course.messageId!);
  expect(chat.reply("哪个岗位？")).toBe(false);
  expect(chat.reply("已投过")).toBe(true);
  expect(history().at(-1)?.text).toContain("哪一条");
  expect(worker.view().items.every((item) => !item.resolved)).toBe(true);
  expect(chat.reply("发现 " + job.messageId + " 已投过")).toBe(true);
  expect(worker.view().items.find((i) => i.id === job.id)?.resolved).toBe(true);
  expect(worker.view().items.find((i) => i.id === course.id)?.resolved).toBe(false);
});

it.each(["manual", "morning"])(
  "keeps the other course in the %s digest exactly once",
  async (kind) => {
    const { change, job, history, worker, replay } = await withCourse("digest");
    expect(history()).toHaveLength(1);
    if (kind === "manual") change({ kind: "digest" });
    else vi.setSystemTime(new Date(2026, 11, 2, 8));
    await vi.advanceTimersByTimeAsync(2 * 60000);
    expect(history()).toHaveLength(2);
    expect(history()[1].text).toContain("课程汇报");
    expect(history()[1].text).not.toContain(job.messageId!);
    expect(history()[1].text).not.toContain(post.Responsibility);
    expect(worker.view().items.find((item) => item.id === job.id)?.messageId).toBe(job.messageId);
    change({ kind: "digest" });
    await vi.advanceTimersByTimeAsync(0);
    expect(history()).toHaveLength(2);
    expect(replay.requests.filter((r) => r.endsWith("/ByPostId"))).toHaveLength(1);
  },
);

it.each(["topic", "resolved", "paused", "expired", "command"] as const)(
  "never falls back to the earlier course after a %s change",
  async (changeType) => {
    const { job, worker, change, history, db } = await withCourse("now");
    if (changeType === "topic") db.addHerderTurn("herder", "我们说说晚饭吧。");
    if (changeType === "command") worker.conversation.otherPetInput();
    if (changeType === "resolved")
      change({ kind: "resolve", id: job.id, version: job.version, resolved: true });
    if (changeType === "paused") change({ kind: "pause", topic: job.topic, paused: true });
    if (changeType === "expired") vi.setSystemTime(Date.now() + 86400001);
    const before = history().length;
    worker.conversation.reply("哪个岗位？");
    for (const line of history().slice(before)) {
      expect(line.text).toContain("失效");
      expect(line.discoveryCodes).toEqual([]);
    }
  },
);

it("rejects a demo mixed with a channel factory, personal home or missing fixture before startup", () => {
  const blocked = vi.fn((): never => {
    throw Error("unexpected external operation");
  });
  const opts = {
    home: "fixture",
    userHome: "fixture",
    secrets: { get: blocked, set: blocked, delete: blocked },
    createChannel: blocked,
    discoveryComplete: blocked,
    discoveryRead: blocked,
    discoveryJobDemo: { owner: "fixture", compared: blocked, herder: blocked },
  };
  for (const invalid of [
    { createWeixin: blocked },
    { userHome: "another" },
    { discoveryRead: undefined },
    { discoveryComplete: undefined },
  ])
    expect(() => new Host({ ...opts, ...invalid })).toThrow("offline fixtures");
  expect(blocked).not.toHaveBeenCalled();
});
