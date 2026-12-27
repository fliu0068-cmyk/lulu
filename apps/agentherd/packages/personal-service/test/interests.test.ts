import { afterEach, expect, test, vi } from "vitest";
import { Actions } from "../src/actions.ts";
import { Inbox } from "../src/inbox.ts";
import { ownerSpan } from "../src/interest-evidence.ts";
import { type Evidence, Interests } from "../src/interests.ts";
import { day } from "../src/presence.ts";
import { Research } from "../src/research.ts";
import { PersonalStore } from "../src/store.ts";
import { Timeline } from "../src/timeline.ts";
import type { Message } from "../src/types.ts";

const owner = "alice";
const start = Date.parse("2026-12-27T00:00:00Z");
const stores: PersonalStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
function setup() {
  let now = start;
  let n = 0;
  const store = new PersonalStore({ path: ":memory:", now: () => now });
  stores.push(store);
  const timeline = new Timeline(store);
  const inbox = new Inbox(store, timeline, new Actions(store));
  const interests = new Interests(store, timeline, "Asia/Shanghai");
  const input = (text: string, who = owner) => {
    const m = inbox.desktop(who, `m-${n++}`, text);
    if (!m) throw Error("missing input");
    inbox.resolve(who, m.seq, "unrelated");
    return m;
  };
  function result(m: Message, extra: Partial<Evidence> = {}): Evidence {
    return {
      subject: "self",
      topic: "Rust",
      kind: "practice",
      matter: "project-A",
      span: [0, m.text.length],
      reviewed: true,
      ...extra,
    };
  }
  const extract = (m: Message, e: Partial<Evidence> = {}) =>
    interests.extract(owner, m.id, async () => [result(m, e)]);
  return {
    store,
    timeline,
    inbox,
    interests,
    input,
    result,
    extract,
    at: (time: number) => {
      now = time;
    },
  };
}

test("NL09–12: classify a mixed owner message into separate decisions and retain the supporting span only", async () => {
  const s = setup();
  const q = s.input("量化怎么做？");
  expect(await s.extract(q, { kind: "question" })).toEqual([]);
  for (const subject of ["third-party", "quotation", "hypothetical"] as const) {
    expect(await s.extract(q, { subject })).toEqual([]);
  }
  expect(await s.extract(q, { reported: true })).toEqual([]);
  expect(await s.extract(q, { reviewed: false })).toEqual([]);
  expect(await s.extract(q, { tense: "past" })).toEqual([]);
  expect(s.interests.list(owner)).toEqual([]);
  const action = "我这阵子每晚做端侧推理实验。";
  const m = s.input(`${action}量化怎么做？`);
  const topics = await s.interests.extract(owner, m.id, async () => [
    s.result(m, { topic: "端侧推理", span: [0, action.length] }),
    s.result(m, { topic: "量化", kind: "question", span: [action.length, m.text.length] }),
  ]);
  expect(topics).toHaveLength(1);
  expect(topics[0]).toMatchObject({ topic: "端侧推理", until: start + 14 * day });
  expect(s.interests.why(owner, "端侧推理")).toMatchObject([
    { source: m.id, start: 0, end: action.length },
  ]);
  expect(await s.extract(s.input("校准数据怎么选？"), { kind: "question" })).toEqual([]);
  expect(s.interests.list(owner)).toHaveLength(1);
});

test("NL13: polite responses, assistant speech, replays and cross-day repeats of the same work never renew", async () => {
  const s = setup();
  const m = s.input("我每晚都在写 Rust 项目");
  const [topic] = await s.extract(m);
  s.at(start + 5 * day);
  const a = s.timeline.publish(owner, "example", "一份 Rust 资料", "opening");
  const classify = vi.fn(async () => [s.result(m)]);
  expect(await s.interests.extract(owner, a.id, classify)).toEqual([]);
  expect(await s.extract(s.input("挺有意思，那性能呢？"), { kind: "courtesy" })).toEqual([]);
  expect(await s.extract(s.input("同一作业继续写"))).toEqual([]);
  s.at(start + 6 * day);
  const replay = s.timeline.append(owner, {
    role: "owner",
    source: "history",
    eventKey: "replay",
    text: m.text,
  });
  expect(await s.interests.extract(owner, replay.id, classify)).toEqual([]);
  expect(classify).not.toHaveBeenCalled();
  expect(await s.extract(m, { matter: "another-label" })).toEqual([]);
  s.at(start + 15 * day);
  expect(s.interests.valid(topic)).toBe(false);
  expect(s.interests.why(owner, topic.topic)).toHaveLength(1);
  expect(s.interests.get(owner, topic.topic)?.until).toBe(start + 14 * day);
});

test("NL14: new independent investment renews from the original event time, even if classified later", async () => {
  const s = setup();
  const [t] = await s.extract(s.input("我在用 Rust 做项目"));
  s.at(start + 5 * day);
  const m = s.input("另一个项目里用 Rust 写了解析器");
  s.at(start + 6 * day);
  const [next] = await s.extract(m, { matter: "parser" });
  s.at(start + 15 * day);
  expect(s.interests.valid(t)).toBe(false);
  expect(s.interests.valid(next)).toBe(true);
  expect(next.until).toBe(start + 19 * day);
  expect(s.interests.why(owner, t.topic)).toHaveLength(2);
});

test("candidate promotion requires independent, reviewed evidence across owner-local calendar days", async () => {
  const s = setup();
  const [t] = await s.extract(s.input("想试试 Rust"), { kind: "candidate" });
  expect(t.until).toBe(start + 7 * day);
  expect(s.interests.valid(t)).toBe(false);
  const [sameDay] = await s.extract(s.input("想试试另一个例子"), {
    kind: "candidate",
    matter: "b",
  });
  expect(sameDay.kind).toBe("candidate");
  s.at(start + 16 * 60 * 60_000);
  const [weak] = await s.extract(s.input("另一件事"), {
    kind: "candidate",
    matter: "c",
    reviewed: false,
  });
  expect(weak.kind).toBe("candidate");
  const [fresh] = await s.extract(s.input("又一件事"), { kind: "candidate", matter: "d" });
  expect(fresh.kind).toBe("practice");
  expect(s.interests.valid(fresh)).toBe(true);
  expect(s.interests.list(owner)).toHaveLength(1);
});

test.each(["pause", "stop"] as const)(
  "NL15/16: %s cannot be bypassed by aliases, expiry stays fixed on explicit resume",
  async (kind) => {
    const s = setup();
    const watch: Partial<Evidence> = {
      topic: "南京后端岗位",
      kind: "watch",
      until: start + 30 * day,
      filters: {
        city: "南京",
        role: "Java 后端",
        position: "实习",
        direct: true,
        exclude: ["甲公司"],
      },
    };
    const [t] = await s.extract(s.input("关注南京 Java 后端实习一个月，排除外包和甲公司"), watch);
    const [paper] = await s.extract(s.input("我持续做一篇论文"), { topic: "论文" });
    s.at(start + 3 * day);
    const pause = s.input("暂停研究");
    const until = start + 4 * day + 3_600_000;
    const changed = s.interests.change(
      owner,
      pause.id,
      t.topic,
      kind === "pause" ? { kind, until } : { kind },
    );
    if (!changed) throw Error("change missing");
    expect(
      await s.extract(s.input("南京 Java 后端实习重命名"), {
        ...watch,
        topic: "南京服务端岗位",
        matter: "b",
      }),
    ).toEqual([]);
    expect(s.interests.valid(t)).toBe(false);
    expect(s.interests.valid(changed)).toBe(false);
    expect(s.interests.valid(paper)).toBe(true);
    s.at(until);
    expect(s.interests.valid(changed)).toBe(kind === "pause");
    s.at(start + 5 * day);
    const resume = s.input("恢复原来的关注，条件照旧");
    const next = s.interests.change(owner, resume.id, t.topic, { kind: "resume" });
    expect(next).toMatchObject({ state: "active", until: t.until, filters: t.filters });
    expect(s.interests.list(owner)).toHaveLength(2);
    expect(s.interests.valid(changed)).toBe(false);
    expect(s.interests.change(owner, pause.id, t.topic, { kind: "stop" })).toBeUndefined();
  },
);

test("invalid spans, another owner's message, an unresolved input, a correction and a failed classifier fail closed", async () => {
  const s = setup();
  const m = s.input("🙂 Rust");
  for (const span of [
    [-1, 1],
    [0, 1],
    [0, 100],
    [1, 2],
    [3, 3],
  ] as const)
    expect(await s.extract(m, { span })).toEqual([]);
  expect(await s.extract(s.input("Rust", "bob"))).toEqual([]);
  const pending = s.inbox.desktop(owner, "pending", "Rust");
  if (!pending) throw Error("missing input");
  expect(await s.extract(pending)).toEqual([]);
  expect(
    await s.interests.extract(owner, m.id, async () => {
      throw Error("classifier unavailable");
    }),
  ).toEqual([]);
  expect(s.interests.list(owner)).toEqual([]);
  const [topic] = await s.extract(m);
  s.timeline.publish(owner, "corrected", "更正", "correction", m.id);
  expect(s.interests.valid(topic)).toBe(false);
  expect(await s.extract(m, { matter: "corrected" })).toEqual([]);
});

test("forget removes evidence and leaves a replay barrier even when an old event is reclassified under an alias", async () => {
  const s = setup();
  const m = s.input("我在做 Rust 实验");
  const [topic] = await s.extract(m, { family: "rust" });
  const forget = s.input("忘掉这项兴趣");
  s.interests.change(owner, forget.id, topic.topic, { kind: "forget" });
  expect(s.interests.list(owner)).toEqual([]);
  expect(s.interests.why(owner, topic.topic)).toEqual([]);
  expect(await s.extract(m, { topic: "编译器", family: "rust", matter: "replay" })).toEqual([]);
  expect(s.timeline.get(owner, m.id)?.text).toBe(m.text);
});

test("RS07/08: resume one genuine unfinished topic without claiming progress or creating a search", async () => {
  const s = setup();
  const provider = {
    search: vi.fn(async () => []),
    read: vi.fn(async () => undefined),
    decide: vi.fn(async () => "say" as const),
  };
  const research = new Research(s.interests, provider);
  const extra: Partial<Evidence> = { topic: "项目介绍", kind: "unfinished", due: start + day };
  const a = s.timeline.publish(owner, "offered", "明天想继续练那段项目介绍吗？");
  expect(await s.extract(a, extra)).toEqual([]);
  const m = s.input("明天想继续练那段项目介绍");
  const [t] = await s.extract(m, extra);
  expect(await research.continueTopic(owner, t.topic)).toBeUndefined();
  s.at(start + day);
  const opening = await research.continueTopic(owner, t.topic);
  expect(opening).toMatchObject({
    kind: "opening",
    replyTo: m.id,
    text: "你上次提到的「项目介绍」，今天想接着聊吗？",
  });
  expect(await research.continueTopic(owner, t.topic)).toBeUndefined();
  expect(provider.search).not.toHaveBeenCalled();
  expect(provider.read).not.toHaveBeenCalled();
  expect(provider.decide).toHaveBeenCalledTimes(1);
});

test("new practice cannot override a hard cutoff, and expiry is visible in the owner explanation", async () => {
  const s = setup();
  const [first] = await s.extract(s.input("只关注到本周末"), { until: start + 4 * day });
  s.at(start + 2 * day);
  const [renewed] = await s.extract(s.input("另一个项目"), { matter: "b" });
  expect(renewed.until).toBe(first.until);
  s.at(start + 4 * day);
  expect(s.interests.valid(renewed)).toBe(false);
  expect(s.interests.get(owner, first.topic)?.state).toBe("expired");
});

test("a later quiet instruction never restores permission after a global stop", async () => {
  const s = setup();
  const [topic] = await s.extract(s.input("在做 Rust 实验"));
  s.inbox.desktop(owner, "stop", "停止");
  expect(s.interests.valid(topic)).toBe(false);
  s.interests.change(owner, s.input("今天不提醒").id, topic.topic, { kind: "quiet" });
  s.at(start + 2 * day);
  const after = s.interests.get(owner, topic.topic);
  expect(after && s.interests.valid(after)).toBe(false);
});

test("a new opening cannot be scheduled by a name unrelated to the unfinished owner span", async () => {
  const s = setup();
  const m = s.input("明天继续练项目介绍");
  expect(await s.extract(m, { kind: "unfinished", topic: "投递简历", due: start + day })).toEqual(
    [],
  );
});

test("a classifier cannot invent public query terms outside the supporting owner span", async () => {
  const s = setup();
  const m = s.input("南京 Java 后端实习。另一个私人话题");
  const result = await s.extract(m, {
    kind: "watch",
    until: start + 2 * day,
    span: [0, 12],
    filters: { city: "南京", role: "另一个私人话题", position: "实习", direct: true },
  });
  expect(result).toEqual([]);
  expect(s.interests.valid(undefined)).toBe(false);
});

test("a new explicit watch supersedes withdrawn evidence and keeps the original replay barrier", async () => {
  const s = setup();
  const watch: Partial<Evidence> = { kind: "watch", until: start + 14 * day };
  const first = s.input("请继续关注 Rust");
  const [old] = await s.extract(first, watch);
  s.timeline.publish(owner, "withdrawn", "", "deleted", first.id);
  const next = s.input("接下来两周请关注 Rust");
  const [renewed] = await s.extract(next, { ...watch, matter: "new-mandate" });
  expect(s.interests.valid(renewed)).toBe(true);
  expect(s.interests.valid(old)).toBe(false);
  expect(s.interests.why(owner, renewed.topic)).toHaveLength(2);
  expect(await s.extract(next, { ...watch, matter: "replay" })).toEqual([]);
  const stop = s.input("这项以后停掉");
  s.interests.change(owner, stop.id, old.topic, { kind: "stop" });
  const resume = s.input("按原条件恢复");
  s.interests.change(owner, resume.id, old.topic, { kind: "resume" });
  const [after] = await s.extract(s.input("另一个新委托"), { ...watch, matter: "another" });
  s.timeline.publish(owner, "cancel-resume", "", "deleted", resume.id);
  expect(s.interests.valid(after)).toBe(false);
  expect(await s.extract(s.input("该话题新事项"), { ...watch, matter: "again" })).toEqual([]);
});

test("revoked cross-day candidate support cannot promote an inferred interest", async () => {
  const s = setup();
  const old = s.input("我想试试 Rust");
  await s.extract(old, { kind: "candidate" });
  s.timeline.publish(owner, "withdrawn", "", "deleted", old.id);
  s.at(start + day);
  const [next] = await s.extract(s.input("另一个 Rust 例子"), {
    kind: "candidate",
    matter: "another",
  });
  expect(next.kind).toBe("candidate");
  expect(s.interests.valid(next)).toBe(false);
});

test.each([false, true])(
  "one event applies quiet and exclusion atomically in either order (%s)",
  (reverse) => {
    const s = setup();
    const m = s.input("请关注南京 Java 实习");
    const t = s.interests.record(
      owner,
      m.id,
      s.result(m, {
        kind: "watch",
        until: start + day,
        filters: { city: "南京", role: "Java", position: "实习", direct: true },
      }),
    );
    if (!t) throw Error("missing topic");
    const older = s.input("之前的控制");
    const control = s.input("排除甲公司，今天静音");
    const changes = [{ kind: "exclude", employer: "甲公司" }, { kind: "quiet" }] as const;
    const next = s.interests.change(
      owner,
      control.id,
      t.topic,
      reverse ? [...changes].reverse() : changes,
    );
    expect(next).toMatchObject({
      quietDay: s.interests.date(start),
      filters: { exclude: ["甲公司"] },
      version: control.seq,
    });
    expect(s.interests.change(owner, control.id, t.topic, changes)).toBeUndefined();
    expect(s.interests.change(owner, older.id, t.topic, { kind: "stop" })).toBeUndefined();
    expect(s.interests.get(owner, t.topic)).toEqual(next);
    const bad = s.input("不完整的控制");
    expect(
      s.interests.change(owner, bad.id, t.topic, [
        { kind: "resolve", item: "a" },
        { kind: "exclude", employer: "" },
      ]),
    ).toBeUndefined();
    expect(s.interests.resolved(owner, t.topic, "a")).toBe(false);
  },
);

test("NL16: a stopped semantic job family survives translated role and topic names within its city", async () => {
  const s = setup();
  const watch = (m: Message, role: string, city: string, topic: string) =>
    s.result(m, {
      topic,
      family: "java-backend-intern",
      kind: "watch",
      until: start + 14 * day,
      filters: { city, role, position: "实习", direct: true },
      matter: topic,
    });
  const original = s.input("南京 Java 后端实习");
  const t = s.interests.record(
    owner,
    original.id,
    watch(original, "Java 后端", "南京", "南京岗位"),
  );
  if (!t) throw Error("missing topic");
  s.interests.change(owner, s.input("以后不看这个了").id, t.topic, { kind: "stop" });
  const alias = s.input("南京 Java backend 实习");
  expect(
    s.interests.record(owner, alias.id, watch(alias, "Java backend", "南京", "岗位新称")),
  ).toBeUndefined();
  const other = s.input("上海 Java backend 实习");
  expect(
    s.interests.record(owner, other.id, watch(other, "Java backend", "上海", "上海岗位"))?.state,
  ).toBe("active");
  const bob = s.input("南京 Java backend 实习", "bob");
  expect(
    s.interests.record("bob", bob.id, watch(bob, "Java backend", "南京", "岗位新称"))?.state,
  ).toBe("active");
});

test.each(["‘Rust’", '"Rust"', "'Rust'", "『Rust』", "«Rust»", "`Rust`", "> Rust", "“Rust"])(
  "a classifier's self label cannot turn quoted evidence into personal work (%s)",
  async (quote) => {
    const s = setup();
    const m = s.input(`${quote}\n我在学别的。`);
    const start = m.text.indexOf("Rust");
    expect(await s.extract(m, { span: [start, start + 4] })).toEqual([]);
    expect(s.interests.list(owner)).toEqual([]);
  },
);

test("an independent span outside a quoted block retains its original UTF-16 offsets", async () => {
  const s = setup();
  const m = s.input("> 有人建议写 Java\n🌟我用 Rust 写解析器。");
  const start = m.text.indexOf("我用");
  expect(await s.extract(m, { span: [start, m.text.length] })).toHaveLength(1);
  expect(s.interests.why(owner, "Rust")[0]).toMatchObject({ start, end: m.text.length });
});

test.each([
  JSON.stringify({ 示例: '他说：\\"继续学 Rust\\"，文件夹是 C:\\' }),
  "🌟代码示例\r\n   ~~~~text\r\n~~~\r\n~~~~ trailing\r\n继续学 Rust\r\n ~~~~~ \t",
  "🌟代码示例\r~~~\r```\r继续学 Rust\r~~~",
])("watch evidence in %s must use an independent UTF-16 span", async (example) => {
  const s = setup();
  const m = s.input(`${example}\n🌟I'll keep ~~~ learning Rust`);
  const first = m.text.indexOf("Rust");
  const last = m.text.lastIndexOf("Rust");
  const watch = { kind: "watch", until: start + 14 * day } as const;
  for (const span of [
    [first, first + 4],
    [first, m.text.length],
  ] as const) {
    expect(s.interests.record(owner, m.id, s.result(m, { ...watch, span }))).toBeUndefined();
  }
  expect(
    s.interests.record(owner, m.id, s.result(m, { ...watch, span: [last, last + 4] }))?.state,
  ).toBe("active");
  expect(s.interests.why(owner, "Rust")[0]).toMatchObject({ start: last, end: last + 4 });
});

test.each([
  ["inside ordinary quotation", "“标记写成\n~~~\n这样”\n请忘掉这项关注。", true],
  ["after a line separator", "~~~text\n示例\u2028~~~\n请忘掉这项关注。", false],
  ["after a paragraph separator", "~~~text\n示例\u2029~~~\n请忘掉这项关注。", false],
  ["before a real closer", "~~~text\n示例\u2028~~~\n~~~\n请忘掉这项关注。", true],
  ["inline after a paragraph separator", "示例\u2029~~~\n请忘掉这项关注。", true],
] as const)("tilde fence context %s", (_scenario, text, allowed) => {
  const phrase = "请忘掉这项关注";
  const start = text.indexOf(phrase);
  expect(ownerSpan(text, [start, start + phrase.length])).toBe(allowed);
});
