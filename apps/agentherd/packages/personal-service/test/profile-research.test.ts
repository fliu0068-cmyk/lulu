import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFauxCore,
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import { expect, onTestFinished, test, vi } from "vitest";
import type { AnonymousNetwork } from "../src/anonymous-research.ts";
import { managedCapabilities, profileBinding } from "../src/managed-capabilities.ts";
import { day, minute } from "../src/presence.ts";
import { interpretOriginals, PersonalService } from "../src/run.ts";

// Only replace DNS and the HTTPS exchange. Keep the production parser, provider,
// policy, interpreter, SQLite service and original recheck in this path.
const network = vi.hoisted(() => ({
  resolve: vi.fn<AnonymousNetwork["resolve"]>(),
  get: vi.fn<AnonymousNetwork["get"]>(),
}));
vi.mock("../src/anonymous-research.ts", async (original) => {
  const real = await original<typeof import("../src/anonymous-research.ts")>();
  return {
    ...real,
    anonymousPublicResearch: (o: Parameters<typeof real.anonymousPublicResearch>[0]) =>
      real.anonymousPublicResearch(o, network),
  };
});
const account = {
  owner: "accountPrivate",
  sender: "senderPrivate",
  bot: "botPrivate",
  generation: 1,
};
const owner = account.owner;
const origin = "https://press.example.org";
const start = `${origin}/first`;
const end = `${origin}/update`;
const now0 = Date.parse("2026-12-28T02:00:00Z");
const topic = "天文公开课";
const field = "开课时间";
const question = { subject: topic, fields: [field] };
const watch = "请关注天文公开课的开课时间，持续3天";
const research = {
  searchUrl: "https://index.example.org/find",
  publishers: [{ origin, name: "公开课中心" }],
  questions: [question],
};
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "profile-research-"));
  const file = join(root, "capabilities.json");
  const fake = createFauxCore({});
  const model = { model: fake.getModel(), streamFn: vi.fn(fake.streamSimple) };
  let service: PersonalService | undefined;
  let now = now0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  onTestFinished(() => {
    clock.mockRestore();
  });
  const config = {
    version: 2,
    enable: ["memory", "research"],
    zone: "Asia/Shanghai",
    binding: profileBinding(account),
    research,
  };
  const write = (extra: Record<string, unknown> = {}) =>
    writeFileSync(file, JSON.stringify({ ...config, ...extra }), { mode: 0o600 });
  write();
  const select = () => managedCapabilities(root, account, model, { interpret: interpretOriginals });
  network.resolve.mockReset().mockResolvedValue(["93.184.216.34"]);
  network.get.mockReset().mockRejectedValue(Error("unplanned request"));
  onTestFinished(() => {
    service?.close();
    rmSync(root, { recursive: true, force: true });
  });
  const open = () => {
    const capabilities = select();
    const s = new PersonalService({ path: ":memory:", capabilities, model, now: () => now });
    service = s;
    s.inbox.bind(account, now - 10);
    const poll = () =>
      s.receive({
        ...account,
        previous: s.inbox.cursor(owner) ?? "",
        next: randomUUID(),
        continuous: true,
        messages: [],
      });
    poll();
    const { token } = s.devices.pair(s.devices.invite(owner));
    const send = async (text: string) => {
      s.devices.send(token, { requestId: randomUUID(), text });
      await s.idle(owner);
      await s.memory?.settled(owner);
      return s.timeline.at(owner, s.store.head(owner).seq)?.text;
    };
    const idle = () => {
      for (const d of [5, 5, 1]) {
        now += d * minute;
        poll();
      }
    };
    const recover = async (text: string) => {
      now += 11 * minute;
      s.receive({
        ...account,
        previous: s.inbox.cursor(owner) ?? "",
        next: randomUUID(),
        continuous: true,
        messages: [{ ...account, direct: true, id: "900", at: now - minute, text }],
      });
      poll();
      await s.idle(owner);
    };
    return { s, send, idle, capabilities, recover };
  };
  return { write, select, open, fake, model, clock: () => now };
}

test("a private research selection needs an independent source and public projection", () => {
  const { write, select, model } = fixture();
  expect(select().allows("research")).toBe(true);
  for (const bad of [
    undefined,
    {},
    { ...research, key: "not-a-secret" },
    { ...research, questions: [] },
    { ...research, questions: [question, question] },
    { ...research, questions: [{ subject: "0123456789", fields: ["time"] }] },
    { ...research, publishers: [{ origin: `${origin}/elsewhere`, name: "publisher" }] },
    { ...research, searchUrl: "https://index.example.org/find?q=appended" },
    { ...research, searchUrl: "http://index.example.org/find" },
  ]) {
    write({ research: bad });
    expect(select).toThrow();
  }
  write({ version: 1 });
  expect(select).toThrow();
  write({ enable: ["memory"] });
  expect(select).toThrow();
  expect(network.resolve).not.toHaveBeenCalled();
  expect(model.streamFn).not.toHaveBeenCalled();
});

test("owner controls are specific and work when the model is offline", async () => {
  const { open, model } = fixture();
  const { s, send } = open();
  const state = () => s.proactive?.interests.get(owner, topic);
  expect(await send(watch)).toContain("已关注");
  expect(state()).toMatchObject({ kind: "watch", question, until: now0 + 3 * day });
  expect(await send("为什么关注天文公开课？")).toContain(watch);
  expect(await send("暂停关注天文公开课")).toContain("已暂停");
  expect(state()?.state).toBe("paused");
  await s.proactive?.cycle(owner);
  expect(await send("恢复关注天文公开课")).toContain("已恢复");
  expect(await send("今天别提醒我天文公开课")).toContain("今天不再提醒");
  expect(state()?.quietDay).toBeTruthy();
  expect(await send("停止关注天文公开课")).toContain("已停止");
  expect(state()?.state).toBe("stopped");
  expect(await send("忘掉对天文公开课的关注")).toContain("已忘掉");
  expect(state()).toBeUndefined();
  expect(model.streamFn).not.toHaveBeenCalled();
  expect(network.resolve).not.toHaveBeenCalled();
});

test.each(["complete", "gap", "revised", "revoke", "skip", "invalid", "untrusted"] as const)(
  "the installed research loop follows actual first-page evidence and checks publication (%s)",
  async (variant) => {
    const { open, write, fake, clock } = fixture();
    const { s, send, idle } = open();
    const clue = `X${randomUUID().slice(0, 6)}3`;
    const queries: string[] = [];
    const reads: string[] = [];
    network.get.mockImplementation(async ({ address, hostname, path }) => {
      const response = (type: string, text: string) => ({
        address,
        status: 200,
        type,
        body: Buffer.from(text),
      });
      if (hostname === "index.example.org") {
        const q = new URL(path, "https://index.example.org").searchParams.get("q") ?? "";
        queries.push(q);
        return response(
          "application/json",
          JSON.stringify({
            results: [
              { url: "https://stranger.example.org/trap", title: "Untrusted claim" },
              {
                url:
                  variant === "untrusted"
                    ? "https://press.example.org.other.example.org/path"
                    : q === clue
                      ? end
                      : start,
              },
            ],
          }),
        );
      }
      reads.push(path);
      const missing = variant === "gap" && path === "/first";
      const value = variant === "revised" && reads.length > 1 ? "周五" : "周三";
      const passage = [
        `主题：${topic}`,
        `版本：${missing ? "v1" : "v2"}`,
        "位置：公告",
        missing ? `编号：${clue}` : `${field}：${value}`,
      ].join("\n");
      return response("text/plain; charset=utf-8", passage);
    });
    expect(await send(watch)).toContain("已关注");
    const stages: string[] = [];
    const prompts: string[] = [];
    const tools: number[] = [];
    fake.setResponses(
      Array.from({ length: 16 }, () => (context) => {
        prompts.push(JSON.stringify(context.messages));
        tools.push(getCurrentTools(context.messages).length);
        const msg = context.messages.at(-1);
        const raw = msg?.role === "user" ? msg.content : "";
        const data = JSON.parse(typeof raw === "string" ? raw : "{}");
        const { stage, view: v } = data;
        stages.push(stage);
        const reply = (value: unknown) => fauxAssistantMessage(JSON.stringify(value));
        if (stage === "opportunity")
          return reply({ action: "research", reason: "initial", nextAt: v.now + 60 * minute });
        if (stage === "choose") {
          if (variant === "invalid")
            return fauxAssistantMessage(fauxToolCall("execute", {}), { stopReason: "toolUse" });
          const latest = v.sources.at(-1);
          if (latest && !latest.unknown.length) return reply({ kind: "stop", url: latest.url });
          const unread = v.leads.find(
            (url: string) => !v.sources.some((p: { url: string }) => p.url === url),
          );
          if (unread) return reply({ kind: "read", urls: [unread] });
          if (queries.length && variant === "untrusted") return reply(null);
          return reply({ kind: "search", terms: latest?.references ?? v.goal.terms });
        }
        if (stage === "decide")
          return reply({
            action: variant === "skip" ? "skip" : "say",
            evidence: v.evidence,
            value: 1,
            timing: 1,
          });
        if (stage === "compose")
          return reply({
            evidence: v.evidence,
            text: "你提到的{{topic}}有了新安排，原文是{{original}}。",
          });
        if (stage === "verify") {
          if (variant === "revoke") write({ enable: ["memory"], research: undefined });
          return reply({ evidence: v.evidence, text: v.text, grounded: true });
        }
        throw Error("unexpected stage");
      }),
    );
    idle();
    const opening = await s.proactive?.cycle(owner);
    expect(stages.slice(0, 2)).toEqual(["opportunity", "choose"]);
    expect(prompts.join("")).not.toMatch(
      /accountPrivate|senderPrivate|botPrivate|stranger.example|not-a-secret/u,
    );
    expect(tools.every((n) => n === 0)).toBe(true);
    expect(queries).toEqual(
      variant === "invalid" ? [] : variant === "gap" ? [topic, clue] : [topic],
    );
    expect(
      network.resolve.mock.calls.every(([host]) =>
        ["press.example.org", "index.example.org"].includes(host),
      ),
    ).toBe(true);
    const published = variant === "complete" || variant === "gap";
    if (published) {
      expect(opening?.text).toContain(`${field}：周三`);
      expect(opening?.text).toContain(variant === "gap" ? end : start);
      expect(opening?.text).toContain("公开课中心");
      expect(stages.slice(-3)).toEqual(["decide", "compose", "verify"]);
      expect(reads).toEqual(
        variant === "gap" ? ["/first", "/update", "/update"] : ["/first", "/first"],
      );
      expect(opening?.at).toBe(clock());
    } else {
      expect(opening).toBeUndefined();
      if (variant === "revised") expect(reads).toHaveLength(2);
      if (variant === "revoke") expect(reads).toHaveLength(1);
      if (variant === "skip") expect(stages).not.toContain("compose");
      if (variant === "untrusted" || variant === "invalid") expect(reads).toHaveLength(0);
    }
    expect(s.timeline.page(owner, 0).messages.filter((m) => m.kind === "opening")).toHaveLength(
      Number(published),
    );
  },
);

test.each([
  "own",
  "quoted",
  "third",
  "misread",
  "truncated",
  "outside",
  "empty",
  "stopped",
] as const)(
  "no subscription is required, but the model alone cannot opt a topic into research (%s)",
  async (variant) => {
    const { open, fake } = fixture();
    const { s, send, idle } = open();
    const subject = variant === "outside" ? "私人讨论组" : topic;
    const practice = `我这周每天都在准备${subject}，正在核对${field}`;
    const text =
      variant === "quoted"
        ? `示例：“${practice}”`
        : ["third", "misread", "truncated"].includes(variant)
          ? `朋友说他这周每天都在准备${subject}，正在核对${field}`
          : practice;
    const proposal = {
      topic: subject,
      family: subject,
      matter: "排课实践",
      subject: "self",
      kind: "practice",
      reviewed: true,
      reported: variant === "third",
      tense: "current",
      exclusions: [],
      span: [variant === "truncated" ? text.indexOf(subject) : 0, text.length],
      until: now0 + 2 * day,
      question: { subject, fields: [field] },
    };
    const answer = fauxAssistantMessage("好，我们先看排课。");
    const modelData: string[] = [];
    fake.setResponses([
      answer,
      (context) => {
        modelData.push(JSON.stringify(context.messages));
        return fauxAssistantMessage(JSON.stringify(variant === "empty" ? null : proposal));
      },
      fauxAssistantMessage(
        JSON.stringify({ action: "research", reason: "initial", nextAt: now0 + day }),
      ),
      fauxAssistantMessage(JSON.stringify({ kind: "search", terms: [subject] })),
      fauxAssistantMessage("null"),
    ]);
    expect(await send(text)).toBe("好，我们先看排课。");
    expect(modelData).toHaveLength(1);
    expect(modelData[0]).not.toMatch(/accountPrivate|senderPrivate|排课实践|好，我们先看排课/u);
    const item = s.proactive?.interests.get(owner, subject);
    if (variant === "outside") expect(item?.question).toBeUndefined();
    if (variant === "own" || variant === "stopped")
      expect(item).toMatchObject({ kind: "practice", question });
    if (variant === "stopped") expect(await send("停止关注天文公开课")).toContain("已停止");
    network.get.mockImplementation(async ({ address }) => ({
      address,
      status: 200,
      type: "application/json",
      body: Buffer.from('{"results":[]}'),
    }));
    idle();
    await s.proactive?.cycle(owner);
    expect(network.get).toHaveBeenCalledTimes(variant === "own" ? 1 : 0);
    expect(s.timeline.page(owner, 0).messages.filter((m) => m.kind === "opening")).toHaveLength(0);
  },
);

test("revocation while DNS is pending prevents the HTTP request", async () => {
  const { open, fake, write } = fixture();
  const { s, send, idle } = open();
  await send(watch);
  fake.setResponses([
    fauxAssistantMessage(
      JSON.stringify({ action: "research", reason: "initial", nextAt: now0 + day }),
    ),
    fauxAssistantMessage(JSON.stringify({ kind: "search", terms: [topic] })),
  ]);
  network.resolve.mockImplementationOnce(async () => {
    write({ enable: ["memory"], research: undefined });
    return ["93.184.216.34"];
  });
  idle();
  await s.proactive?.cycle(owner);
  expect(network.resolve).toHaveBeenCalledTimes(1);
  expect(network.get).not.toHaveBeenCalled();
});

test("a later explicit watch can revise the same scope and owner deadline", async () => {
  const { open, model } = fixture();
  const { s, send } = open();
  await send(watch);
  expect(await send("关注天文公开课的开课时间，持续5天")).toContain("已关注");
  expect(s.proactive?.interests.get(owner, topic)?.hardUntil).toBe(now0 + 5 * day);
  expect(model.streamFn).not.toHaveBeenCalled();
});

test("an unavailable public scope is explained locally and cannot silently become an inferred watch", async () => {
  const { open, model } = fixture();
  const { s, send } = open();
  const reply = await send("请关注私人讨论组的报名时间，持续3天");
  expect(reply).toContain("公开查证范围");
  expect(s.proactive?.interests.list(owner)).toHaveLength(0);
  expect(model.streamFn).not.toHaveBeenCalled();
  expect(network.resolve).not.toHaveBeenCalled();
});

test("an exclusion is narrow and kept out of the public query", async () => {
  const { open, model } = fixture();
  const { s, send } = open();
  await send(watch);
  expect(await send("关注天文公开课时排除周五")).toContain("已排除周五");
  expect(s.proactive?.interests.get(owner, topic)).toMatchObject({
    exclusions: ["周五"],
    state: "active",
  });
  expect(model.streamFn).not.toHaveBeenCalled();
});

test("refusing an unsupported question does not freeze an independent active watch", async () => {
  const { open, fake } = fixture();
  const { s, send, idle } = open();
  await send(watch);
  expect(await send("请关注私人讨论组的报名时间，持续3天")).toContain("公开查证范围");
  expect(s.inbox.pending(owner)).toHaveLength(0);
  fake.setResponses([
    fauxAssistantMessage(
      JSON.stringify({ action: "research", reason: "initial", nextAt: now0 + day }),
    ),
    fauxAssistantMessage(JSON.stringify({ kind: "search", terms: [topic] })),
    fauxAssistantMessage("null"),
  ]);
  network.get.mockImplementation(async ({ address }) => ({
    address,
    status: 200,
    type: "application/json",
    body: Buffer.from('{"results":[]}'),
  }));
  idle();
  await s.proactive?.cycle(owner);
  expect(network.get).toHaveBeenCalledTimes(1);
});

test.each([
  ["停止关注天文公开课", "stopped"],
  ["暂停关注天文公开课", "paused"],
  ["今天别提醒我天文公开课", "quiet"],
  ["关注天文公开课时排除周五", "exclude"],
  ["忘掉对天文公开课的关注", "retain"],
  ["恢复关注天文公开课", "no-resume"],
  ["请关注天文公开课的开课时间，持续5天", "no-renew"],
])(
  "the last recovered control can restrict an interest, never expand it (%s)",
  async (text, expected) => {
    const { open, model } = fixture();
    const { s, send, recover } = open();
    await send(watch);
    if (expected === "no-resume") await send("暂停关注天文公开课");
    await recover(text);
    const item = s.proactive?.interests.get(owner, topic);
    expect(item).toBeDefined();
    if (expected === "quiet") expect(item?.quietDay).toBeTruthy();
    else if (expected === "exclude") expect(item?.exclusions).toContain("周五");
    else if (expected === "retain" || expected === "no-renew")
      expect(item?.hardUntil).toBe(now0 + 3 * day);
    else expect(item?.state).toBe(expected === "no-resume" ? "paused" : expected);
    if (["quiet", "exclude", "paused", "stopped"].includes(expected))
      expect(s.inbox.pending(owner)).toHaveLength(0);
    expect(model.streamFn).not.toHaveBeenCalled();
  },
);

test("match exactly one configured subject even when it contains a possessive particle", async () => {
  const { open, write } = fixture();
  write({ research: { ...research, questions: [{ subject: "我的公开课", fields: ["时间"] }] } });
  const { send } = open();
  expect(await send("关注我的公开课的时间，持续3天")).toContain("已关注");
});

test("an optional open web selection needs no configured subject, field or publisher", async () => {
  const { open, write, model } = fixture();
  write({ research: { mode: "public-web" } });
  const { s, send } = open();
  expect(await send("帮我留意一下天文观测")).toContain("已关注");
  expect(s.proactive?.interests.get(owner, "天文观测")).toMatchObject({
    kind: "watch",
    until: now0 + 7 * day,
    question: { subject: "天文观测", fields: [], publication: true },
  });
  expect(await send("暂停关注天文观测")).toContain("已暂停");
  expect(await send("关注内部项目，持续3天")).toContain("没有开始查询");
  expect(s.proactive?.interests.get(owner, "内部项目")).toBeUndefined();
  expect(await send("留意南京后端实习")).toContain("已关注");
  expect(s.proactive?.interests.get(owner, "南京后端实习")?.filters).toMatchObject({
    city: "南京",
    role: "后端",
    position: "实习",
    direct: true,
  });
  expect(model.streamFn).not.toHaveBeenCalled();
  expect(network.resolve).not.toHaveBeenCalled();
});
