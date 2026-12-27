import { randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { day, minute } from "../src/presence.ts";
import {
  type Classifier,
  deviceHandler,
  type Interpretation,
  type PersonalOptions,
  PersonalService,
  personalClient,
  type ResearchProvider,
} from "../src/run.ts";

const owner = "owner";
const account = { owner, sender: "phone", bot: "bot", generation: 1 };
const url = "https://new.example/job/nanjing";
const origin = "https://test.example";
const watch = "这两周留意南京 Java 后端实习，不要外包。";
const topic = "南京实习";
const services: PersonalService[] = [];
const files: string[] = [];
afterEach(() => {
  for (const s of services.splice(0)) s.close();
  vi.useRealTimers();
  for (const file of files.splice(0)) unlinkSync(file);
});

function fixture(
  opts: {
    classify?: Classifier;
    path?: string;
    provider?: Partial<ResearchProvider>;
    interpret?: PersonalOptions["interpret"];
  } = {},
) {
  let now = Date.parse("2026-12-27T02:00:00Z");
  let online = true;
  const search = vi.fn(async () => [url]);
  const read = vi.fn(async () => ({
    url,
    trusted: true,
    version: "v1",
    fetchedAt: now,
    location: "job-1",
    excerpt: "南京 Java 后端 实习 乙公司 直接签约 2027-01-10",
    city: "南京",
    role: "Java 后端",
    position: "实习",
    employer: "乙公司",
    direct: true,
    deadline: "2027-01-10",
  }));
  const decide = vi.fn(async () => "say" as const);
  const available = vi.fn(() => online);
  const options: PersonalOptions = {
    path: opts.path ?? ":memory:",
    now: () => now,
    conversation: async () => "已收到。",
    interpret:
      opts.interpret ??
      (async ({ input }): Promise<Interpretation> => {
        const pending = "unrelated";
        if (input.text === watch)
          return {
            pending,
            interests: [
              {
                op: "watch",
                evidence: {
                  topic,
                  subject: "self",
                  matter: "intent",
                  span: [0, watch.length],
                  kind: "watch",
                  until: input.at + 14 * day,
                  filters: { city: "南京", role: "Java 后端", position: "实习", direct: true },
                },
              },
            ],
          };
        if (input.text === "为什么") return { pending, interests: [{ op: "why", topic }] };
        if (input.text === "暂停")
          return {
            pending,
            interests: [
              { op: "change", topic, span: [0, input.text.length], changes: [{ kind: "pause" }] },
            ],
          };
        if (input.text === "恢复")
          return {
            pending,
            interests: [
              { op: "change", topic, span: [0, input.text.length], changes: [{ kind: "resume" }] },
            ],
          };
        if (input.text === "忘掉")
          return {
            pending,
            interests: [
              { op: "change", topic, span: [0, input.text.length], changes: [{ kind: "forget" }] },
            ],
          };
        if (input.text === "排除")
          return {
            pending,
            interests: [
              {
                op: "change",
                span: [0, input.text.length],
                topic,
                changes: [{ kind: "exclude", employer: "乙公司" }, { kind: "quiet" }],
              },
            ],
          };
        if (input.text === "不联网") return { pending, noResearch: true };
        return { pending };
      }),
    proactive: {
      zone: "Asia/Shanghai",
      available,
      classify: opts.classify,
      provider: { search, read, decide, ...opts.provider },
    },
  };
  function open() {
    const s = new PersonalService(options);
    services.push(s);
    return s;
  }
  const s = open();
  s.inbox.bind(account);
  const session = s.devices.pair(s.devices.invite(owner));
  const client = personalClient(origin, session.token, deviceHandler(origin, s.devices));
  async function send(text: string) {
    await client.send({ text, requestId: randomUUID() });
    await s.idle(owner);
    return s.timeline.page(owner, 0).messages.at(-1);
  }
  if (!s.proactive) throw Error("missing scheduler");
  return {
    s,
    options,
    a: s.proactive,
    send,
    client,
    session,
    search,
    read,
    decide,
    open,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    offline: (value = true) => {
      online = !value;
    },
  };
}

test("an ordinary owner turn creates the explicit watch, explains and restricts it on the same timeline", async () => {
  const h = fixture();
  expect((await h.send(watch))?.text).toContain(topic);
  expect(h.a.interests.get(owner, topic)?.until).toBe(h.now() + 14 * day);
  expect((await h.send("为什么"))?.text).toContain(watch);
  await h.send("排除");
  expect(h.a.interests.get(owner, topic)).toMatchObject({
    filters: { exclude: ["乙公司"] },
    quietDay: "2026-12-27",
  });
  await h.send("暂停");
  expect(h.a.interests.get(owner, topic)?.state).toBe("paused");
  await h.send("恢复");
  expect(h.a.interests.get(owner, topic)?.state).toBe("active");
  expect((await h.send("忘掉"))?.text).toContain("原对话");
  expect(h.a.interests.list(owner)).toHaveLength(0);
  expect(h.s.actions.list(owner)).toHaveLength(0);
});

test("deferred evidence survives a restart, but never bypasses recovery, offline or concurrent typing leases", async () => {
  const path = join(tmpdir(), `${randomUUID()}.sqlite`);
  files.push(path);
  const h = fixture({ path });
  await h.send(watch);
  h.offline();
  await h.a.cycle(owner);
  expect(h.search).not.toHaveBeenCalled();
  h.offline(false);
  expect(await h.a.cycle(owner)).toBeUndefined();
  expect(h.read).toHaveBeenCalledTimes(1);
  h.s.close();
  const re = h.open();
  const a = re.proactive;
  if (!a) throw Error("missing scheduler");
  h.advance(11 * minute);
  expect(await a.cycle(owner)).toBeUndefined();
  expect(h.decide).not.toHaveBeenCalled();
  re.receive({ ...account, continuous: true, previous: "", next: "1", messages: [] });
  const api = deviceHandler(origin, re.devices);
  const paired = personalClient(origin, h.session.token, api);
  const second = re.devices.pair(re.devices.invite(owner));
  const tablet = personalClient(origin, second.token, api);
  await paired.typing(true);
  await tablet.typing(true);
  await paired.typing(false);
  expect(await a.cycle(owner)).toBeUndefined();
  re.devices.revoke(owner, second.deviceId);
  await paired.typing(true);
  h.advance(30_000);
  const opening = await a.cycle(owner);
  expect(opening?.text).toContain(url);
  expect(h.search).toHaveBeenCalledTimes(1);
  expect(h.read).toHaveBeenCalledTimes(2);
  expect(await a.cycle(owner)).toBeUndefined();
  const accepted: string[] = [];
  const flush = () =>
    re.delivery.flush(account, {
      available: () => true,
      send: async (p) => {
        accepted.push(p.body);
        return { state: "accepted" };
      },
    });
  await paired.typing(true);
  await flush();
  expect(accepted).not.toContain(opening?.text);
  await paired.typing(false);
  expect(await flush()).toBe(1);
  expect(accepted.at(-1)).toBe(opening?.text);
  expect(await flush()).toBe(0);
});

test("background extraction cannot block chat, observe an offline-only turn or recreate a stopped topic", async () => {
  let release: () => void = () => {};
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const classify = vi.fn<Classifier>(async (m) => {
    await waiting;
    return [
      {
        topic: "Rust",
        subject: "self",
        kind: "candidate",
        matter: "course",
        span: [0, m.text.length],
      },
    ];
  });
  const h = fixture({ classify });
  expect((await h.send("周末有点想学 Rust。"))?.text).toContain("已收到");
  expect(classify).toHaveBeenCalledOnce();
  await h.client.stop("stop");
  release();
  await h.a.settled(owner);
  expect(h.a.interests.list(owner)).toEqual([]);
  await h.send("不联网");
  await h.a.settled(owner);
  expect(classify).toHaveBeenCalledOnce();
});

test("a real timer considers an unfinished owner statement once, without a search or a second session", async () => {
  vi.useFakeTimers();
  const text = "还没想好先练项目介绍还是补数据库。";
  const h = fixture({
    classify: async (m) => [
      {
        topic: "项目介绍",
        subject: "self",
        kind: "unfinished",
        matter: "interview",
        span: [0, m.text.length],
        due: m.at + 11 * minute,
      },
    ],
  });
  await h.send(text);
  await h.a.settled(owner);
  h.advance(12 * minute);
  const wake = vi.fn(async () => {});
  const stop = h.a.start(owner, wake);
  expect(() => h.a.start(owner)).toThrow();
  await vi.advanceTimersByTimeAsync(minute);
  expect(wake).toHaveBeenCalledOnce();
  expect(h.s.timeline.page(owner, 0).messages.at(-1)).toMatchObject({
    kind: "opening",
    replyTo: h.s.timeline.at(owner, 1)?.id,
  });
  expect(h.search).not.toHaveBeenCalled();
  stop();
  expect(vi.getTimerCount()).toBe(0);
});

test("a newer stop aborts the in-flight search and a late result cannot generate a finding", async () => {
  let started: () => void = () => {};
  const ready = new Promise<void>((r) => {
    started = r;
  });
  let signal: AbortSignal | undefined;
  const h = fixture({
    provider: {
      search: async (_q, s) => {
        signal = s;
        started();
        return new Promise(() => {});
      },
    },
  });
  await h.send(watch);
  const work = h.a.cycle(owner);
  await ready;
  await h.client.stop("stop");
  expect(signal?.aborted).toBe(true);
  await work;
  expect(h.read).not.toHaveBeenCalled();
  expect(h.a.interests.get(owner, topic)?.state).toBe("stopped");
});

test.each([false, true])(
  "WX05/06: after missing context, verify the original again before a single submission (changed=%s)",
  async (changed) => {
    const h = fixture();
    await h.send(watch);
    h.advance(11 * minute);
    const opening = await h.a.cycle(owner);
    if (!opening) throw Error("missing opening");
    expect(opening.kind).toBe("opening");
    expect(h.read).toHaveBeenCalledTimes(2);
    let connected = false;
    const delivered: string[] = [];
    const flush = () =>
      h.s.delivery.flush(account, {
        available: () => connected,
        // The channel cannot override the service's current evidence.
        eligible: () => "send",
        send: async (part) => {
          delivered.push(part.body);
          return { state: "accepted" };
        },
      });
    await flush();
    expect(delivered).toEqual([]);
    if (changed) {
      const previous = await h.read.mock.results[1].value;
      h.read.mockResolvedValueOnce({ ...previous, version: "changed", fetchedAt: h.now() });
    }
    connected = true;
    await flush();
    expect(h.read).toHaveBeenCalledTimes(3);
    await flush();
    expect(delivered.filter((body) => body === opening?.text)).toHaveLength(changed ? 0 : 1);
    expect(h.s.delivery.parts(owner, opening.id)[0].state).toBe(changed ? "cancelled" : "accepted");
  },
);

test("an earlier restriction in one batch still governs the last reply and cannot authorize a new effect", async () => {
  const h = fixture();
  await h.send(watch);
  h.s.receive({
    ...account,
    continuous: true,
    previous: "",
    next: "two",
    messages: ["排除", "你好"].map((text, n) => ({
      ...account,
      direct: true,
      text,
      at: h.now(),
      id: String(n + 1),
    })),
  });
  await h.s.idle(owner);
  const t = h.a.interests.get(owner, topic);
  expect(t?.filters?.exclude).toContain("乙公司");
  expect(h.a.interests.valid(t)).toBe(true);
  expect(
    h.s.store.db.prepare("SELECT actionable FROM personal_inbox WHERE owner=? AND seq=3").get(owner)
      ?.actionable,
  ).toBe(0);
  expect(h.s.actions.list(owner)).toHaveLength(0);
});

test("a disconnection during search blocks reading even a verified domain", async () => {
  const h = fixture({
    provider: {
      search: async () => {
        h.offline();
        return [url];
      },
    },
  });
  await h.send(watch);
  h.advance(11 * minute);
  expect(await h.a.cycle(owner)).toBeUndefined();
  expect(h.read).not.toHaveBeenCalled();
  expect(h.decide).not.toHaveBeenCalled();
});

test("a scheduler tick spends at most one decision on several due conversations", async () => {
  const decide = vi.fn(async () => "skip" as const);
  const h = fixture({
    provider: { decide },
    classify: async (m) =>
      ["项目介绍", "数据库"].map((topic) => ({
        topic,
        subject: "self" as const,
        kind: "unfinished" as const,
        matter: topic,
        span: [0, m.text.length] as const,
        due: m.at + minute,
      })),
  });
  await h.send("项目介绍和数据库都想晚点聊。");
  await h.a.settled(owner);
  h.advance(11 * minute);
  await h.a.cycle(owner);
  expect(decide).toHaveBeenCalledTimes(1);
  await h.a.cycle(owner);
  expect(decide).toHaveBeenCalledTimes(2);
  expect(h.search).not.toHaveBeenCalled();
});

test("stopping during deferred verification prevents the phone submission and keeps the writer free", async () => {
  const h = fixture();
  await h.send(watch);
  h.advance(11 * minute);
  const opening = await h.a.cycle(owner);
  if (!opening) throw Error("missing opening");
  h.advance(minute);
  let started: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  h.read.mockImplementationOnce(async () => {
    started();
    return new Promise(() => {});
  });
  const send = vi.fn(async () => ({ state: "accepted" as const }));
  const flushing = h.s.delivery.flush(account, {
    openingId: opening.id,
    available: () => true,
    send,
  });
  await ready;
  expect(h.s.store.db.isTransaction).toBe(false);
  await h.client.stop("stop-during-recheck");
  expect(await flushing).toBe(0);
  expect(send).not.toHaveBeenCalled();
  expect(h.s.delivery.parts(owner, opening.id)[0].state).toBe("cancelled");
});

test("a faulty classifier does not change the committed answer and cannot add an explicit watch", async () => {
  const classify = vi
    .fn<Classifier>()
    .mockRejectedValueOnce(Error("classifier unavailable"))
    .mockImplementationOnce(async (m) => [
      {
        topic,
        subject: "self",
        kind: "watch",
        matter: "unsupported",
        span: [0, m.text.length],
        until: m.at + day,
      },
    ]);
  const h = fixture({ classify });
  expect((await h.send("什么是 TypeScript？"))?.text).toBe("已收到。");
  await h.a.settled(owner);
  expect((await h.send("另一个普通问题"))?.text).toBe("已收到。");
  await h.a.settled(owner);
  expect(h.a.interests.list(owner)).toEqual([]);
  expect(h.s.inbox.pending(owner)).toEqual([]);
});

function ownerBatch(at: number, texts: string[]) {
  return {
    ...account,
    continuous: true,
    previous: "",
    next: "done",
    messages: texts.map((text, n) => ({ ...account, direct: true, text, at, id: String(n + 1) })),
  };
}

test.each(["restart", "polling gap", "interrupted", "latest"])(
  "recovered restrictions still govern the topic after %s",
  async (scenario) => {
    const path = join(tmpdir(), `${randomUUID()}.sqlite`);
    files.push(path);
    const h = fixture({ path });
    await h.send(watch);
    const batch = ownerBatch(h.now(), scenario === "latest" ? ["排除"] : ["排除", "你好"]);
    const interrupted = scenario === "interrupted";
    if (interrupted) h.s.inbox.receive(batch);
    let s = h.s;
    if (scenario === "restart" || interrupted) {
      h.s.close();
      s = h.open();
    }
    h.advance(11 * minute);
    s.receive(interrupted ? { ...batch, previous: "done", next: "next", messages: [] } : batch);
    await s.idle(owner);
    const a = s.proactive;
    if (!a) throw Error("missing attention");
    const t = a.interests.get(owner, topic);
    expect(t?.filters?.exclude).toContain("乙公司");
    expect(a.interests.valid(t)).toBe(true);
    expect(s.inbox.pending(owner)).toEqual([]);
    const restriction = s.timeline.at(owner, 3);
    if (!restriction) throw Error("missing restriction");
    expect(() =>
      s.actions.prepare(owner, {
        source: restriction.id,
        step: "mail",
        target: "recipient",
        object: "body",
        version: 1,
        mandate: "send",
        revision: 1,
      }),
    ).toThrow("inactive owner request");
    expect(a.interests.change(owner, restriction.id, topic, { kind: "resume" })).toBeUndefined();
    expect(s.actions.list(owner)).toEqual([]);
    h.advance(11 * minute);
    expect(await a.cycle(owner)).toBeUndefined();
    expect(h.decide).not.toHaveBeenCalled();
  },
);

test.each(["missing interpreter", "uncertain", "unusable", "resume", "forget", "shorter pause"])(
  "recovered text cannot widen a mandate or bypass an unresolved restriction (%s)",
  async (scenario) => {
    const h = fixture();
    await h.send(watch);
    const paused = ["resume", "shorter pause"].includes(scenario);
    if (paused) await h.send("暂停");
    if (scenario === "missing interpreter") h.options.interpret = undefined;
    if (scenario === "uncertain") h.options.interpret = async () => ({ pending: "uncertain" });
    if (scenario === "unusable" || scenario === "shorter pause") {
      h.options.interpret = async ({ input }) => ({
        pending: "unrelated",
        interests: [
          {
            op: "change",
            topic: scenario === "unusable" ? "absent" : topic,
            span: [0, input.text.length],
            changes: [{ kind: "pause", until: input.at + minute }],
          },
        ],
      });
    }
    const text = scenario === "resume" ? "恢复" : scenario === "forget" ? "忘掉" : "排除";
    const batch = ownerBatch(h.now(), [text, "你好"]);
    h.advance(11 * minute);
    h.s.receive(batch);
    await h.s.idle(owner);
    expect(h.a.interests.get(owner, topic)?.state).toBe(paused ? "paused" : "active");
    expect(h.a.research.presence.pending(owner)).toBe(true);
    h.advance(11 * minute);
    expect(await h.a.cycle(owner)).toBeUndefined();
    expect(h.search).not.toHaveBeenCalled();
    expect(h.s.actions.list(owner)).toEqual([]);
  },
);

test("recovered watches never authorize a new topic or extraction", async () => {
  const classify = vi.fn<Classifier>(async () => []);
  const h = fixture({ classify });
  const batch = ownerBatch(h.now(), [watch, "你好"]);
  h.advance(11 * minute);
  h.s.receive(batch);
  await h.s.idle(owner);
  expect(h.a.interests.list(owner)).toEqual([]);
  expect(classify).not.toHaveBeenCalled();
  expect(h.s.actions.list(owner)).toEqual([]);
});

test.each(["quoted", "overlap", "outside"])(
  "the interpreter cannot substitute a quotation for a watch (%s)",
  async (scope) => {
    const h = fixture();
    const text = scope === "outside" ? `朋友说‘随便看看’。${watch}` : `朋友说‘${watch}’。`;
    const start = text.indexOf(watch);
    h.options.interpret = async ({ input }) => ({
      pending: "unrelated",
      interests: [
        {
          op: "watch",
          evidence: {
            topic,
            subject: "self",
            kind: "watch",
            matter: "quoted",
            until: input.at + day,
            span: scope === "overlap" ? [0, text.length] : [start, start + watch.length],
            filters: { city: "南京", role: "Java 后端", position: "实习", direct: true },
          },
        },
      ],
    });
    await h.send(text);
    expect(h.a.interests.list(owner)).toHaveLength(scope === "outside" ? 1 : 0);
    if (scope === "outside") expect(h.a.interests.why(owner, topic)[0].start).toBe(start);
  },
);

test.each(["resume", "forget", "pause"] as const)(
  "a quoted %s cannot change a topic but an independent clause can",
  async (kind) => {
    const h = fixture();
    await h.send(watch);
    if (kind !== "pause") await h.send("暂停");
    const word = { resume: "恢复", forget: "忘掉", pause: "暂停" }[kind];
    h.options.interpret = async ({ input }) => {
      const start = input.text.lastIndexOf(word);
      return {
        pending: "unrelated",
        interests: [
          {
            op: "change",
            topic,
            span: [start, start + word.length],
            changes: [{ kind }],
          },
        ],
      };
    };
    await h.send(`朋友说「“${word}”」。`);
    expect(h.a.interests.get(owner, topic)?.state).toBe(kind === "pause" ? "active" : "paused");
    await h.send(`朋友说「随便吧」。我决定${word}`);
    expect(h.a.interests.get(owner, topic)?.state).toBe(
      kind === "pause" ? "paused" : kind === "resume" ? "active" : undefined,
    );
  },
);

test("a disabled interpreter and scheduler cannot clear a recovered restriction on a stored watch", async () => {
  const path = join(tmpdir(), `${randomUUID()}.sqlite`);
  files.push(path);
  const h = fixture({ path });
  await h.send(watch);
  h.s.close();
  const batch = ownerBatch(h.now(), ["排除", "你好"]);
  h.advance(11 * minute);
  const offline = new PersonalService({ path, now: h.now, conversation: async () => "收到。" });
  services.push(offline);
  offline.receive(batch);
  await offline.idle(owner);
  offline.close();
  const re = h.open();
  re.receive({ ...batch, previous: "done", next: "end", messages: [] });
  await re.idle(owner);
  h.advance(11 * minute);
  expect(await re.proactive?.cycle(owner)).toBeUndefined();
  expect(h.search).not.toHaveBeenCalled();
});

test.each(
  [undefined, [], [0, 0], [0, 100], [0, 1.5], [-1, 1], [0, 2, 3]].map((span) => ({ span })),
)("invalid interest control spans fail closed (%j)", async ({ span }) => {
  const h = fixture();
  await h.send(watch);
  h.options.interpret = async () => ({
    pending: "unrelated",
    interests: [
      {
        op: "change",
        topic,
        span: span as unknown as [number, number],
        changes: [{ kind: "forget" }],
      },
    ],
  });
  await h.send("忘掉");
  expect(h.a.interests.get(owner, topic)?.state).toBe("active");
  expect(h.a.research.presence.pending(owner)).toBe(true);
});

test.each([
  JSON.stringify({ 原话: '朋友说："忘掉这项关注"。' }),
  "下面仅是例子。\n~~~text\n忘掉这项关注\n~~~",
])("a quoted forget in %s preserves a watch until an independent instruction", async (example) => {
  const h = fixture();
  await h.send(watch);
  const phrase = "忘掉这项关注";
  h.options.interpret = async ({ input }) => {
    const start = input.text.lastIndexOf(phrase);
    return {
      pending: "unrelated",
      interests: [
        {
          op: "change",
          topic,
          span: [start, start + phrase.length],
          changes: [{ kind: "forget" }],
        },
      ],
    };
  };
  await h.send(example);
  expect(h.a.interests.get(owner, topic)?.state).toBe("active");
  await h.send(`${example}\n🌟我决定${phrase}。`);
  expect(h.a.interests.get(owner, topic)).toBeUndefined();
  expect(h.s.actions.list(owner)).toEqual([]);
});
