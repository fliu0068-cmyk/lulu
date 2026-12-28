import { randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFauxCore,
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentTools,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { afterEach, expect, test, vi } from "vitest";
import { day } from "../src/presence.ts";
import { verifyDatabase } from "../src/recovery-schema.ts";
import {
  createMemoryExtractor,
  type Evidence,
  type InterestDirective,
  type MemoryDirective,
  type MemoryExtraction,
  type PersonalOptions,
  PersonalService,
} from "../src/run.ts";
import type { Message } from "../src/types.ts";

const services: PersonalService[] = [];
const files: string[] = [];
const owner = "alice";
const start = Date.parse("2026-12-27T00:00:00Z");
const slot = { scope: "jobs", key: "city" };
const file = () => {
  const path = join(tmpdir(), `memory-${randomUUID()}.sqlite`);
  files.push(path);
  return path;
};
afterEach(() => {
  for (const service of services.splice(0)) service.close();
  for (const path of files.splice(0)) unlinkSync(path);
});
function fixture(extra: Partial<PersonalOptions> = {}) {
  let now = start;
  const service = new PersonalService({
    path: ":memory:",
    now: () => now,
    memory: {},
    conversation: async () => "Understood.",
    proactive: {
      zone: "UTC",
      available: () => true,
      provider: {
        search: async () => [],
        read: async () => undefined,
        decide: async () => "skip",
      },
    },
    ...extra,
  });
  services.push(service);
  function input(text: string, who = owner) {
    const m = service.inbox.desktop(who, randomUUID(), text);
    if (!m) throw Error("Missing input");
    service.inbox.resolve(who, m.seq, "unrelated");
    return m;
  }
  async function send(text: string) {
    const m = service.inbox.desktop(owner, randomUUID(), text);
    if (!m) throw Error("Missing input");
    service.schedule(owner);
    await service.idle(owner);
    return m;
  }
  if (!service.memory || !service.proactive) throw Error("Missing memory or attention");
  return {
    service,
    send,
    memory: service.memory,
    interests: service.proactive.interests,
    input,
    advance: (ms: number) => {
      now += ms;
    },
  };
}
function fact(m: Message, op: MemoryDirective["op"] = "remember"): MemoryDirective {
  return {
    ...slot,
    op,
    subject: "self",
    reported: false,
    matter: "application",
    span: [0, m.text.length],
  };
}
function practice(m: Message): Evidence {
  return {
    subject: "self",
    kind: "practice",
    topic: "Rust",
    family: "compiler",
    matter: "parser",
    reviewed: true,
    span: [0, m.text.length],
  };
}

test("forget rejects the same source even if every proposed label changes", () => {
  const s = fixture();
  const m = s.input("Writing a Rust parser");
  const topic = s.interests.record(owner, m.id, practice(m));
  expect(topic).toBeDefined();
  s.interests.change(owner, s.input("Forget this interest").id, "Rust", { kind: "forget" });
  expect(
    s.interests.record(owner, m.id, {
      ...practice(m),
      topic: "Lang",
      family: "syntax",
      matter: "alias",
    }),
  ).toBeUndefined();
});

test("PA01: manual corrections survive folding, reopening and rebuilding without a stale fallback", () => {
  const path = file();
  const s = fixture({ path });
  const a = s.input("Nanjing");
  s.memory.apply(owner, a.id, [fact(a)]);
  const b = s.input("Shanghai");
  s.memory.apply(owner, b.id, [fact(b, "correct")]);
  const read = (h: typeof s) =>
    h.memory.recall(owner, { scope: "jobs", keys: ["city"] }).map((r) => r.text);
  expect(read(s)).toEqual(["Shanghai"]);
  for (let n = 0; n < 70; n++) s.input("Unrelated");
  expect(read(s)).toEqual(["Shanghai"]);
  expect(s.memory.explain(owner, slot)).toMatchObject([
    { seq: a.seq, state: "superseded", endedBy: b.seq },
    { seq: b.seq, state: "active" },
  ]);
  expect(verifyDatabase(s.service.store.db).has("memory")).toBe(true);
  s.service.close();
  const again = fixture({ path });
  expect(read(again)).toEqual(["Shanghai"]);
  again.memory.rebuild(owner);
  expect(read(again)).toEqual(["Shanghai"]);
  again.service.timeline.publish(owner, "withdraw", "", "deleted", b.id);
  expect(read(again)).toEqual([]);
});

test("T10: sync, summary, migration and index references point to one source, never another owner", () => {
  const s = fixture();
  const original = s.input("Rust parser");
  s.memory.apply(owner, original.id, [fact(original)]);
  const sync = s.input(original.text);
  const origins = new Set<string>();
  for (const kind of ["sync", "summary", "import", "index"] as const) {
    const copy = { kind, id: kind === "sync" ? sync.id : kind };
    expect(s.memory.link(owner, copy, original)).toBe(true);
    expect(s.memory.link(owner, copy, original)).toBe(true);
    expect(s.memory.link("bob", copy, original)).toBe(false);
    expect(s.memory.link(owner, copy, { ...original, version: 2 })).toBe(false);
    expect(s.memory.trace("bob", copy)).toBeUndefined();
    const trace = s.memory.trace(owner, copy);
    expect(trace).toMatchObject({
      id: original.id,
      version: 1,
      seq: 1,
      at: start,
      role: "owner",
      source: "desktop",
    });
    if (trace) origins.add(trace.id);
  }
  expect(origins.size).toBe(1);
  expect(s.memory.recall("bob", { scope: slot.scope })).toEqual([]);
  expect(s.memory.recall(owner, { scope: "course" })).toEqual([]);
  expect(s.memory.recall(owner, { scope: slot.scope })).toHaveLength(1);
  expect(s.interests.record(owner, sync.id, practice(sync))).toBeUndefined();
  const newWork = s.input(original.text);
  s.memory.apply(owner, newWork.id, [{ ...fact(newWork), key: "other", matter: "new" }]);
  expect(s.memory.recall(owner, { scope: "jobs" }).map((r) => r.seq)).toEqual([
    newWork.seq,
    original.seq,
  ]);
  expect(s.memory.recall(owner, { scope: "jobs", limit: 1 }).map((r) => r.seq)).toEqual([
    newWork.seq,
  ]);
  const bot = s.service.timeline.publish(owner, "tick", original.text, "opening");
  expect(s.memory.link(owner, { kind: "index", id: "notice" }, bot)).toBe(false);
  const raw = s.service.timeline.append(owner, {
    eventKey: "impostor",
    role: "owner",
    source: "desktop",
    text: "Unverified",
  });
  expect(s.memory.link(owner, { kind: "index", id: "impostor" }, raw)).toBe(false);
});

test("PA01B: third-party speech, code and quoted spans cannot update a fact, but an independent suffix can", () => {
  const s = fixture();
  const first = s.input("Nanjing");
  s.memory.apply(owner, first.id, [fact(first)]);
  for (const text of [
    '{"quote":"He said \\"Shanghai\\""}',
    "~~~ts\nShanghai\n~~~",
    "> Shanghai",
    "‘Shanghai’",
    "Shanghai",
  ]) {
    const m = s.input(text),
      from = text.indexOf("Shanghai");
    expect(
      s.memory.apply(owner, m.id, [
        { ...fact(m, "correct"), span: [from, from + 8], reported: text === "Shanghai" },
      ]),
    ).toBe("");
  }
  const friend = s.input("My friend moved to Shanghai");
  s.memory.apply(owner, friend.id, [{ ...fact(friend, "correct"), subject: "third-party" }]);
  expect(s.memory.recall(owner, { scope: "jobs" })[0]?.text).toBe("Nanjing");
  const direct = s.input("~~~\nShanghai\n~~~\nHangzhou");
  s.memory.apply(owner, direct.id, [
    { ...fact(direct, "correct"), span: [direct.text.indexOf("Hangzhou"), direct.text.length] },
  ]);
  expect(s.memory.recall(owner, { scope: "jobs" })[0]?.text).toBe("Hangzhou");
});

test("a scoped forget purges aliases after restart, preserves distinct facts and keeps raw chat outside automatic context", () => {
  const path = file();
  const s = fixture({ path });
  const m = s.input("Shanghai Rust");
  s.memory.apply(owner, m.id, [
    { ...fact(m), span: [0, 8] },
    { ...fact(m), key: "role", span: [9, 13] },
  ]);
  const duplicate = s.input(m.text);
  const copied = { kind: "sync" as const, id: duplicate.id };
  expect(s.memory.link(owner, copied, m)).toBe(true);
  const forget = s.input("Forget the city");
  expect(s.memory.apply(owner, forget.id, [fact(forget, "forget")])).toContain("原对话");
  s.service.close();
  const again = fixture({ path });
  expect(again.memory.explain(owner, slot)).toEqual([]);
  expect(again.memory.trace(owner, copied)).toBeUndefined();
  expect(again.memory.link(owner, { kind: "index", id: "late" }, m)).toBe(false);
  expect(again.memory.visible([m, duplicate])).toEqual([]);
  expect(again.service.timeline.get(owner, m.id)?.text).toBe(m.text);
  expect(again.interests.record(owner, duplicate.id, practice(duplicate))).toBeUndefined();
  expect(again.memory.rebuild(owner).retired).toBe(0);
  expect(again.memory.recall(owner, { scope: "jobs" }).map((row) => row.text)).toEqual(["Rust"]);
  expect(() => again.memory.apply(owner, m.id, [fact(m)])).toThrow("inactive");
  const historical = again.service.timeline.append(owner, {
    source: "history",
    eventKey: "old-copy",
    role: "owner",
    text: m.text,
  });
  expect(again.memory.visible([historical])).toEqual([]);
  expect(again.interests.record(owner, historical.id, practice(historical))).toBeUndefined();
});

test("withdrawal, expiry and unresolved conflict never fall back to an older value", () => {
  const s = fixture();
  for (const [op, text] of [
    ["remember", "Nanjing"],
    ["conflict", "Unclear"],
    ["correct", "Shanghai"],
    ["withdraw", "Withdraw"],
  ] as const) {
    const m = s.input(text);
    s.memory.apply(owner, m.id, [fact(m, op)]);
    const rows = s.memory.recall(owner, { scope: "jobs" });
    expect(rows.map((r) => r.text)).toEqual(op === "remember" || op === "correct" ? [text] : []);
  }
  const temporary = s.input("Hangzhou");
  s.memory.apply(owner, temporary.id, [{ ...fact(temporary), until: start + day }]);
  s.advance(day);
  expect(s.memory.recall(owner, { scope: "jobs" })).toEqual([]);
  expect(s.memory.rebuild(owner).retired).toBe(1);
  expect(s.memory.explain(owner, slot).at(-1)?.state).toBe("expired");
});

test("same-turn correction reaches a simulated phone reply without old words leaking through history or a lookup", async () => {
  const fake = createFauxCore({});
  const prompts: string[] = [];
  const lookups: string[] = [];
  fake.setResponses([
    (ctx) => {
      prompts.push(JSON.stringify(ctx.messages));
      return fauxAssistantMessage(fauxToolCall("lookup_history", { query: "Nanjing" }), {
        stopReason: "toolUse",
      });
    },
    (ctx) => {
      prompts.push(JSON.stringify(ctx.messages));
      const result = ctx.messages.at(-1);
      if (result?.role === "toolResult") lookups.push(JSON.stringify(result.content));
      return fauxAssistantMessage("Shanghai [M2v1]");
    },
  ]);
  const s = fixture({
    conversation: undefined,
    model: { model: fake.getModel(), streamFn: fake.streamSimple },
    interpret: async ({ input }) => ({
      pending: "unrelated",
      memory: [fact(input, "correct")],
      recall: { scope: "jobs", keys: ["city"] },
    }),
  });
  const account = { owner, bot: "bot", sender: "sender", generation: 1 };
  s.service.inbox.bind(account);
  const m = s.input("Nanjing");
  s.memory.apply(owner, m.id, [fact(m)]);
  s.service.receive({
    ...account,
    continuous: true,
    previous: "",
    next: "done",
    messages: [{ ...account, direct: true, text: "Shanghai", at: start, id: "1" }],
  });
  await s.service.idle(owner);
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toContain("Shanghai");
  expect(prompts[0]).not.toContain("Nanjing");
  expect(lookups).toHaveLength(1);
  expect(lookups[0]).not.toContain("Nanjing");
  expect(lookups[0]).toContain("evidence");
  expect(s.service.timeline.page(owner, 0).messages.at(-1)?.text).toContain("已更正");
  expect(s.memory.recall(owner, { scope: "jobs" })[0]).toMatchObject({
    text: "Shanghai",
    channel: "weixin",
    version: 1,
  });
});

test("a timed out extractor starts after the answer and only the unfinished source is retried after restart", async () => {
  const path = file();
  const order: string[] = [];
  const s = fixture({
    path,
    conversation: async () => {
      order.push("answer");
      return "Complete";
    },
    memory: {
      revision: "a",
      timeoutMs: 15,
      extract: async (m) => {
        const reply = s.service.timeline.page(owner, m.seq).messages.at(-1);
        order.push(reply?.text ?? "missing");
        if (m.seq === 1) return {};
        return new Promise<MemoryExtraction>(() => {});
      },
    },
  });
  await s.send("Nothing to remember");
  await s.memory.settled(owner);
  const b = await s.send("Rust parser");
  expect(order).toEqual(["answer", "Complete", "answer", "Complete"]);
  await s.memory.settled(owner);
  expect(s.memory.status(owner)).toMatchObject({
    through: 1,
    queued: 2,
    pending: 1,
    gap: { seq: b.seq, reason: "timeout" },
    last: { revision: "a", state: "failed", attempts: 1 },
  });
  expect(s.service.inbox.pending(owner)).toEqual([]);
  s.service.close();
  const retry = vi.fn(async (m: Message) => ({
    interests: [{ ...practice(m), tense: "current" as const, reported: false }],
  }));
  const again = fixture({ path, memory: { revision: "b", extract: retry } });
  again.advance(5 * day);
  await again.service.resume(owner);
  await again.memory.settled(owner);
  expect(retry).toHaveBeenCalledOnce();
  expect(retry.mock.calls[0][0].id).toBe(b.id);
  expect(again.memory.status(owner)).toMatchObject({
    through: b.seq,
    pending: 0,
    last: { revision: "b", state: "done", attempts: 2 },
  });
  expect(again.interests.get(owner, "Rust")?.until).toBe(start + 14 * day);
  await again.memory.maintain(owner);
  expect(retry).toHaveBeenCalledOnce();
  expect(again.interests.why(owner, "Rust")).toHaveLength(1);
});

test("a newer owner edit cancels uncooperative work, and a fresh model suggestion cannot replace it", async () => {
  let release: (value: MemoryExtraction) => void = () => {};
  let interrupted = false;
  const s = fixture({
    memory: {
      extract: async (m, signal) => {
        if (m.seq === 1)
          return new Promise<MemoryExtraction>((resolve) => {
            release = resolve;
            signal.addEventListener("abort", () => {
              interrupted = true;
            });
          });
        return { facts: [fact(m)] };
      },
    },
    interpret: async ({ input }) => ({
      pending: "unrelated",
      memory: input.text === "Shanghai" ? [fact(input, "correct")] : undefined,
    }),
  });
  const old = await s.send("Nanjing");
  await s.send("Shanghai");
  release({
    facts: [fact(old)],
    interests: [{ ...practice(old), reported: false, tense: "current" }],
  });
  await s.memory.settled(owner);
  expect(interrupted).toBe(true);
  await s.send("An unrelated example");
  await s.memory.settled(owner);
  expect(s.memory.recall(owner, { scope: "jobs" }).map((r) => r.text)).toEqual(["Shanghai"]);
  expect(s.memory.explain(owner, slot)).toHaveLength(1);
  expect(s.interests.list(owner)).toEqual([]);
});

test("a proposal alone is never a fact, and restricted, revoked and offline-only sources are never sent", async () => {
  const extract = vi.fn(async (m: Message) => ({ facts: [fact(m)] }));
  const s = fixture({
    memory: { extract, permitted: (m) => m.text !== "Private" },
    interpret: async ({ input }) => ({
      pending: "unrelated",
      noResearch: input.text === "Local only",
    }),
  });
  await s.send("Candidate");
  await s.memory.settled(owner);
  expect(s.memory.explain(owner, slot)[0]?.state).toBe("suggested");
  expect(s.memory.recall(owner, { scope: "jobs" })).toEqual([]);
  await s.send("Private");
  await s.memory.settled(owner);
  await s.send("Local only");
  await s.memory.settled(owner);
  expect(extract).toHaveBeenCalledOnce();
  expect(s.memory.status(owner)).toMatchObject({
    queued: 2,
    pending: 0,
    last: { state: "discarded", reason: "inactive" },
  });
  expect(s.service.timeline.page(owner, 0).messages.at(-1)?.text).toBe("Understood.");
});

test("a scripted, tool-free model can propose one public question, with local exclusions and a renewable suggestion", async () => {
  const fake = createFauxCore({});
  const prompts: string[] = [];
  for (const [n, text] of ["Rust edition solo", "Rust edition second"].entries()) {
    prompts.push(
      JSON.stringify({
        kind: "practice",
        topic: "Rust",
        family: "language",
        matter: `project${n}`,
        subject: "self",
        reported: false,
        tense: "current",
        reviewed: true,
        span: [0, text.length],
        question: { subject: "Rust", fields: ["edition"] },
        exclusions: n === 0 ? ["solo"] : [],
        until: start + (14 + 5 * n) * day,
      }),
    );
  }
  fake.setResponses(
    prompts.map((answer) => (ctx) => {
      expect(getCurrentTools(ctx.messages)).toEqual([]);
      expect(JSON.stringify(ctx.messages)).not.toContain(owner);
      return fauxAssistantMessage(answer);
    }),
  );
  const extract = createMemoryExtractor({ model: fake.getModel(), streamFn: fake.streamSimple });
  const s = fixture({
    memory: { extract, publicTerms: (_m, q) => q.subject === "Rust" && q.fields[0] === "edition" },
  });
  await s.send("Rust edition solo");
  await s.memory.settled(owner);
  expect(s.interests.get(owner, "Rust")).toMatchObject({
    kind: "practice",
    question: { subject: "Rust", fields: ["edition"] },
    exclusions: ["solo"],
    until: start + 14 * day,
  });
  s.advance(5 * day);
  await s.send("Rust edition second");
  await s.memory.settled(owner);
  expect(fake.state.callCount).toBe(2);
  expect(s.interests.get(owner, "Rust")).toMatchObject({
    until: start + 19 * day,
    exclusions: ["solo"],
  });
  expect(s.interests.support(owner, "Rust")).toHaveLength(2);
  expect(s.service.actions.list(owner)).toEqual([]);
});

test.each([
  "reported",
  "third-party",
  "question",
  "watch",
  "invented",
  "private",
  "empty",
  "tool",
] as const)("a proposal cannot authorize research from %s output", async (scenario) => {
  const fake = createFauxCore({});
  const text = "Rust edition";
  const proposal = {
    kind: "practice",
    topic: "Rust",
    family: "language",
    matter: "project",
    subject: "self",
    reported: false,
    tense: "current",
    reviewed: true,
    span: [0, text.length],
    question: { subject: "Rust", fields: ["edition"] },
    exclusions: [],
    until: start + 14 * day,
  };
  if (scenario === "reported") proposal.reported = true;
  if (scenario === "third-party") proposal.subject = "third-party";
  if (scenario === "question" || scenario === "watch") proposal.kind = scenario;
  if (scenario === "invented") proposal.question.subject = "Private";
  fake.setResponses([
    scenario === "tool"
      ? fauxAssistantMessage(fauxToolCall("send", {}), { stopReason: "toolUse" })
      : fauxAssistantMessage(JSON.stringify(scenario === "empty" ? null : proposal)),
  ]);
  const s = fixture({
    memory: {
      extract: createMemoryExtractor({ model: fake.getModel(), streamFn: fake.streamSimple }),
      publicTerms: () => scenario !== "private",
    },
  });
  await s.send(text);
  await s.memory.settled(owner);
  expect(fake.state.callCount).toBe(1);
  expect(s.interests.list(owner).filter((t) => s.interests.valid(t))).toEqual([]);
  expect(s.service.actions.list(owner)).toEqual([]);
  if (scenario === "private") expect(s.interests.get(owner, "Rust")?.kind).toBe("candidate");
});

test("a forgotten span stays closed across restart, relabeling and partial overlap without losing its neighbor", () => {
  const path = file();
  const s = fixture({ path });
  const m = s.input("Rust parser. Swift grammar.");
  const other = m.text.indexOf("Swift");
  const evidence = { ...practice(m), span: [0, other - 1] as const };
  s.interests.record(owner, m.id, evidence);
  const stop = s.input("Stop Rust");
  s.interests.change(owner, stop.id, "Rust", { kind: "stop" });
  const renamed = {
    ...evidence,
    topic: "Other",
    family: "alias",
    matter: "changed",
    span: [1, 5] as const,
  };
  expect(s.interests.record(owner, m.id, renamed)).toBeUndefined();
  s.interests.change(owner, s.input("Forget Rust").id, "Rust", { kind: "forget" });
  s.service.close();
  const again = fixture({ path });
  expect(again.interests.record(owner, m.id, renamed)).toBeUndefined();
  expect(
    again.interests.record(owner, m.id, {
      ...renamed,
      span: [other, m.text.length],
      topic: "Swift",
      family: "swift",
    })?.state,
  ).toBe("active");
  expect(again.interests.list(owner).map((t) => t.topic)).toEqual(["Swift"]);
});

test("an unclear target pauses only that topic and rejects a stale object or version", async () => {
  const s = fixture({
    interpret: async ({ input }) => ({
      pending: "unrelated",
      interests: [
        {
          op: "change",
          topic: "Rust",
          matter: "parser",
          expectedVersion: 1,
          span: [0, input.text.length],
          changes: [{ kind: "clarify" }],
        },
      ],
    }),
  });
  const a = s.input("Rust parser");
  const b = s.input("Swift parser");
  const first = s.interests.record(owner, a.id, practice(a));
  const second = s.interests.record(owner, b.id, {
    ...practice(b),
    family: "swift",
    topic: "Swift",
    matter: "app",
  });
  const m = await s.send("Ignore one of those results");
  const changed = s.interests.get(owner, "Rust");
  expect(changed).toMatchObject({
    version: m.seq,
    state: "paused",
    control: { source: m.id, version: 1, span: [0, m.text.length], at: start, appliedAt: start },
  });
  expect(s.interests.valid(first)).toBe(false);
  expect(s.interests.valid(second)).toBe(true);
  expect(s.service.timeline.page(owner, 0).messages.at(-1)?.text).toContain("哪一项");
  const late = s.input("Resume it");
  for (const target of [{ matter: "app" }, { expectedVersion: 1 }]) {
    expect(() =>
      s.service.proactive?.apply(late, [
        {
          op: "change",
          topic: "Rust",
          ...target,
          span: [0, late.text.length],
          changes: [{ kind: "resume" }],
        },
      ]),
    ).toThrow("stale");
  }
  expect(s.interests.get(owner, "Rust")?.state).toBe("paused");
});

test("offline-only chat cannot add or resume a watch even when the interpreter also suggests it", async () => {
  const extract = vi.fn(async () => ({}));
  const s = fixture({
    memory: { extract },
    interpret: async ({ input }) => ({
      pending: "unrelated",
      noResearch: true,
      interests: [
        {
          op: "watch",
          evidence: {
            ...practice(input),
            topic: "Other",
            family: "other",
            kind: "watch",
            until: start + day,
          },
        },
        {
          op: "change",
          topic: "Rust",
          span: [0, input.text.length],
          changes: [{ kind: "resume" }],
        },
      ],
    }),
  });
  const m = s.input("Writing Rust");
  s.interests.record(owner, m.id, practice(m));
  s.interests.change(owner, s.input("Stop this one").id, "Rust", { kind: "stop" });
  await s.send("Stay offline");
  await s.memory.settled(owner);
  expect(s.interests.get(owner, "Other")).toBeUndefined();
  expect(s.interests.get(owner, "Rust")?.state).toBe("stopped");
  expect(s.service.timeline.page(owner, 0).messages.at(-1)?.text).toBe("Understood.");
  expect(extract).not.toHaveBeenCalled();
});

test("a source gap only suppresses inferred research and does not replay completed work", async () => {
  const extract = vi.fn().mockRejectedValueOnce(Error("discard this detail")).mockResolvedValue({});
  const s = fixture({ memory: { extract } });
  const m = s.input("Writing Rust");
  const practiceTopic = s.interests.record(owner, m.id, practice(m));
  const other = s.input("Track Swift releases");
  const watch = s.interests.record(owner, other.id, {
    ...practice(other),
    topic: "Swift",
    family: "swift",
    kind: "watch",
    until: start + day,
  });
  await s.send("New context");
  await s.memory.settled(owner);
  expect(s.memory.status(owner).gap?.reason).toBe("unavailable");
  expect(JSON.stringify(s.memory.status(owner))).not.toContain("discard this detail");
  expect(s.interests.valid(practiceTopic)).toBe(false);
  expect(s.interests.valid(watch)).toBe(true);
  await s.memory.maintain(owner);
  expect(s.interests.valid(practiceTopic)).toBe(true);
  expect(extract).toHaveBeenCalledTimes(2);
});

test("a retired source cannot win a minimum retrieval slot or authorize an explanation", () => {
  const s = fixture();
  const old = s.input("Rust");
  s.memory.apply(owner, old.id, [{ ...fact(old), key: "language" }]);
  const latest = s.input("Nanjing");
  s.memory.apply(owner, latest.id, [fact(latest)]);
  s.service.timeline.publish(owner, "amend", "Updated", "correction", latest.id);
  expect(s.memory.recall(owner, { scope: "jobs", limit: 1 }).map((r) => r.text)).toEqual(["Rust"]);
  const why = s.input("Why this city");
  expect(s.memory.apply(owner, why.id, [fact(why, "why")])).toContain("没有仍可核对");
});

test("a verified import needs a supplied original identity, and re-import cannot undo forgetting", () => {
  const s = fixture();
  const m = s.input("Rust parser");
  s.memory.apply(owner, m.id, [fact(m)]);
  const row = {
    id: "desktop-copy",
    version: 1,
    type: "message" as const,
    role: "owner" as const,
    text: m.text,
    at: m.at,
  };
  const snapshot = { profile: "synthetic-A", binding: 1, verifiedOwner: owner, rows: [row] };
  s.service.importHistory(owner, snapshot);
  const copy = { kind: "import" as const, id: s.service.archive.history(owner)[0].id };
  expect(s.memory.trace(owner, copy)).toBeUndefined();
  const mapping = { id: row.id, version: 1, origin: m };
  s.service.importHistory(owner, snapshot, [{ ...mapping, origin: { ...m, owner: "bob" } }]);
  expect(s.memory.trace(owner, copy)).toBeUndefined();
  expect(s.service.importHistory(owner, snapshot, [mapping]).added.messages).toBe(0);
  expect(s.memory.trace(owner, copy)?.id).toBe(m.id);
  expect(s.memory.recall(owner, { scope: "jobs" })).toHaveLength(1);
  const forget = s.input("Forget this memory");
  s.memory.apply(owner, forget.id, [fact(forget, "forget")]);
  s.service.importHistory(owner, snapshot, [mapping]);
  expect(s.memory.trace(owner, copy)).toBeUndefined();
  expect(s.memory.recall(owner, { scope: "jobs" })).toEqual([]);
  expect(s.service.archive.history(owner)).toHaveLength(1);
});

test("a shutdown during extraction leaves a single resumable job and never publishes the old completion", async () => {
  const path = file();
  let release: (value: MemoryExtraction) => void = () => {};
  const first = fixture({
    path,
    memory: {
      extract: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    },
  });
  const m = await first.send("Rust parser");
  expect(first.memory.status(owner).last?.state).toBe("running");
  first.service.close();
  release({ interests: [{ ...practice(m), reported: false, tense: "current" }] });
  await first.memory.settled(owner);
  const extract = vi.fn(async () => ({}));
  const next = fixture({ path, memory: { extract } });
  await next.service.resume(owner);
  await next.memory.settled(owner);
  expect(extract).toHaveBeenCalledOnce();
  expect(next.memory.status(owner)).toMatchObject({
    through: m.seq,
    pending: 0,
    last: { attempts: 2, state: "done" },
  });
  expect(next.interests.list(owner)).toEqual([]);
  expect(next.service.timeline.page(owner, 0).messages).toHaveLength(2);
});

test("changed labels do not reopen the same public question, and local exclusions survive an explicit resume", () => {
  const s = fixture();
  const m = s.input("Rust edition and version");
  const publicQuestion = {
    ...practice(m),
    question: { subject: "Rust", fields: ["edition", "version"] },
  };
  const initial = s.interests.record(owner, m.id, publicQuestion);
  expect(initial).toBeDefined();
  const exclude = s.input("Exclude Beta");
  const updated = s.interests.change(owner, exclude.id, "Rust", { kind: "exclude", item: "Beta" });
  expect(updated?.exclusions).toEqual(["Beta"]);
  expect(updated?.question).toEqual(publicQuestion.question);
  s.interests.change(owner, s.input("Stop these updates").id, "Rust", { kind: "stop" });
  const newSource = s.input(m.text);
  const alias = {
    ...publicQuestion,
    topic: "Language",
    family: "alias",
    matter: "another",
    question: { subject: "Rust", fields: ["version", "edition"] },
  };
  expect(s.interests.record(owner, newSource.id, alias)).toBeUndefined();
  const resume = s.input("Resume with the previous restrictions");
  expect(s.interests.change(owner, resume.id, "Rust", { kind: "resume" })).toMatchObject({
    exclusions: ["Beta"],
    state: "active",
    until: initial?.until,
  });
  s.interests.change(owner, s.input("Forget these updates").id, "Rust", { kind: "forget" });
  const later = s.input(m.text);
  expect(s.interests.record(owner, later.id, alias)).toBeUndefined();
  const explicit = s.input(m.text);
  expect(
    s.interests.record(owner, explicit.id, { ...alias, kind: "watch", until: start + day })?.kind,
  ).toBe("watch");
});

test("why and ordinary recall replies stay out of recent context and lookup after correction, forget and restart", async () => {
  const path = file();
  const prompts: string[] = [];
  const lookups: string[] = [];
  const fake = createFauxCore({});
  const options: Partial<PersonalOptions> = {
    path,
    conversation: undefined,
    model: { model: fake.getModel(), streamFn: fake.streamSimple },
    interpret: async ({ input }) => ({
      pending: "unrelated",
      memory:
        input.text === "Why"
          ? [fact(input, "why")]
          : input.text === "Shanghai"
            ? [fact(input, "correct")]
            : input.text === "Forget"
              ? [fact(input, "forget")]
              : undefined,
      recall: { scope: "jobs" },
    }),
  };
  fake.setResponses([
    () => fauxAssistantMessage("Here is the reason."),
    () => fauxAssistantMessage("The current city is Nanjing."),
    ...["Shanghai", "Forget", "Fresh", "Restart"].flatMap(() => [
      (ctx: TranscriptContext) => {
        prompts.push(JSON.stringify(ctx.messages));
        return fauxAssistantMessage(fauxToolCall("lookup_history", { query: "Nanjing" }), {
          stopReason: "toolUse",
        });
      },
      (ctx: TranscriptContext) => {
        const result = ctx.messages.at(-1);
        if (result?.role === "toolResult") lookups.push(JSON.stringify(result.content));
        return fauxAssistantMessage("Done.");
      },
    ]),
  ]);
  const s = fixture(options);
  const original = s.input("Nanjing");
  s.memory.apply(owner, original.id, [fact(original)]);
  for (const text of ["Why", "Read", "Shanghai", "Forget", "Fresh"]) await s.send(text);
  const archived = s.service.timeline.search(owner, "Nanjing", 999);
  expect(archived.map((r) => r.text)).toEqual([
    "The current city is Nanjing.",
    "Here is the reason.\n依据是你在第 1 条消息里说的「Nanjing」。",
    "Nanjing",
  ]);
  s.service.close();
  const again = fixture(options);
  await again.send("Restart");
  expect(prompts).toHaveLength(4);
  expect(lookups).toHaveLength(4);
  expect(prompts.join("")).not.toContain("Nanjing");
  expect(lookups.join("")).not.toContain("Nanjing");
  expect(again.memory.visible(archived)).toEqual([]);
  expect(again.service.timeline.get(owner, archived[0].id)?.text).toContain("Nanjing");
});

test.each([
  { edits: ["Forget"], expected: [] },
  { edits: ["Shanghai"], expected: ["Shanghai"] },
  { edits: ["Shanghai", "Beijing"], expected: ["Beijing"] },
])(
  "earlier edits govern the same batch without granting actions ($edits)",
  async ({ edits, expected }) => {
    const path = file();
    const answers: string[][] = [];
    const history: string[][] = [];
    const s = fixture({
      path,
      interpret: async ({ input }) => ({
        pending: "unrelated",
        memory:
          input.text === "Fresh"
            ? undefined
            : [fact(input, input.text === "Forget" ? "forget" : "correct")],
        recall: { scope: "jobs" },
      }),
      conversation: async (turn) => {
        answers.push(turn.memory?.map((m) => m.text) ?? []);
        history.push(turn.history.map((m) => m.text));
        return "Done.";
      },
    });
    const first = s.input("Nanjing");
    s.memory.apply(owner, first.id, [fact(first)]);
    const sources = edits.map((text) => s.service.inbox.desktop(owner, randomUUID(), text));
    await s.send("Fresh");
    expect(answers).toEqual([expected]);
    expect(history).toEqual([["Fresh"]]);
    expect(s.service.inbox.pending(owner)).toEqual([]);
    for (const source of sources) {
      if (!source) throw Error("Missing input");
      expect(s.interests.record(owner, source.id, practice(source))).toBeUndefined();
      expect(
        s.service.store.db
          .prepare("SELECT actionable FROM personal_inbox WHERE owner=? AND seq=?")
          .get(owner, source.seq)?.actionable,
      ).toBe(0);
    }
    expect(s.service.actions.list(owner)).toEqual([]);
    s.service.close();
    const again = fixture({ path });
    again.memory.rebuild(owner);
    const rows = again.memory.recall(owner, { scope: "jobs" });
    expect(rows.map((r) => r.text)).toEqual(expected);
    if (expected.length) expect(rows[0].seq).toBe(sources.at(-1)?.seq);
  },
);

test.each(["Forget", "Shanghai"])(
  "a recovered edit holds its slot without replaying %s",
  async (text) => {
    const path = file();
    const s = fixture({ path });
    const first = s.input("Nanjing Rust");
    s.memory.apply(owner, first.id, [
      { ...fact(first), span: [0, 7] },
      { ...fact(first), key: "role", span: [8, 12] },
    ]);
    const prior = s.service.inbox.desktop(owner, randomUUID(), text);
    s.service.close();
    const again = fixture({
      path,
      interpret: async ({ input }) => ({
        pending: "unrelated",
        memory:
          input.text === "Fresh"
            ? undefined
            : [fact(input, text === "Forget" ? "forget" : "correct")],
        recall: { scope: "jobs" },
      }),
    });
    await again.send("Fresh");
    expect(again.memory.recall(owner, { scope: "jobs" }).map((r) => r.text)).toEqual(["Rust"]);
    expect(again.memory.explain(owner, slot)).toMatchObject([
      { seq: first.seq, state: "conflict" },
    ]);
    expect(again.service.inbox.pending(owner)).toMatchObject([
      { seq: prior?.seq, actionable: 0, status: "held" },
    ]);
    expect(again.service.actions.list(owner)).toEqual([]);
  },
);

test("a scoped forget removes preexisting fact aliases but retains neighboring and independent evidence", () => {
  const path = file();
  const s = fixture({ path });
  const m = s.input("Shanghai Rust");
  s.memory.apply(owner, m.id, [
    { ...fact(m), span: [0, 8] },
    { ...fact(m), key: "location", span: [0, 8] },
    { ...fact(m), key: "partial", span: [1, 8] },
    { ...fact(m), key: "role", span: [9, 13] },
    { ...fact(m), scope: "course", span: [0, 8] },
  ]);
  const forget = s.input("Forget the city");
  expect(
    s.memory.preview(forget, { scope: "jobs", keys: ["location"] }, [fact(forget, "forget")]),
  ).toEqual([]);
  s.memory.apply(owner, forget.id, [fact(forget, "forget")]);
  s.service.close();
  const again = fixture({ path });
  again.memory.rebuild(owner);
  expect(again.memory.recall(owner, { scope: "jobs" }).map((row) => row.text)).toEqual(["Rust"]);
  expect(again.memory.explain(owner, { ...slot, key: "location" })).toEqual([]);
  expect(again.memory.recall(owner, { scope: "course" }).map((row) => row.text)).toEqual([
    "Shanghai",
  ]);
});

test("forget retires existing interest aliases with matching evidence but keeps adjacent topics", () => {
  const path = file();
  const s = fixture({ path });
  const m = s.input("Rust edition and version Swift");
  const a = { ...practice(m), span: [0, 24] as const };
  const original = s.interests.record(owner, m.id, {
    ...a,
    question: { subject: "Rust", fields: ["edition", "version"] },
  });
  const alias = s.interests.record(owner, m.id, {
    ...a,
    topic: "Language",
    family: "syntax",
    question: { subject: "Rust", fields: ["edition"] },
  });
  const neighbor = s.interests.record(owner, m.id, {
    ...a,
    topic: "Swift",
    family: "swift",
    span: [25, m.text.length],
  });
  for (const t of [original, alias, neighbor]) expect(s.interests.valid(t)).toBe(true);
  s.interests.change(owner, s.input("Forget Rust").id, "Rust", { kind: "forget" });
  s.service.close();
  const again = fixture({ path });
  expect(again.interests.valid(alias)).toBe(false);
  expect(again.interests.support(owner, "Language")).toEqual([]);
  expect(again.interests.why(owner, "Language")).toEqual([]);
  expect(again.interests.valid(neighbor)).toBe(true);
});

test("a fresh correction resolves only its recovered hold and never replays the original action", async () => {
  const path = file();
  const s = fixture({ path });
  const first = s.input("Nanjing");
  s.memory.apply(owner, first.id, [fact(first)]);
  s.service.inbox.desktop(owner, randomUUID(), "Shanghai");
  s.service.close();
  const again = fixture({
    path,
    interpret: async ({ input }) => ({ pending: "unrelated", memory: [fact(input, "correct")] }),
  });
  await again.service.resume(owner);
  expect(again.memory.recall(owner, { scope: "jobs" })).toEqual([]);
  expect(again.service.inbox.pending(owner)).toMatchObject([{ status: "held", actionable: 0 }]);
  await again.send("Beijing");
  expect(again.memory.recall(owner, { scope: "jobs" }).map((r) => r.text)).toEqual(["Beijing"]);
  expect(again.service.inbox.pending(owner)).toEqual([]);
  expect(again.service.actions.list(owner)).toEqual([]);
});

test("an already resolved input cannot be reused as an earlier edit in a new batch", () => {
  const s = fixture();
  const first = s.input("Nanjing");
  s.memory.apply(owner, first.id, [fact(first)]);
  const second = s.input("Shanghai");
  const latest = s.input("Fresh");
  expect(() =>
    s.service.store.write(() =>
      s.memory.applyEarlier(second, latest.seq, [fact(second, "correct")]),
    ),
  ).toThrow("inactive");
  expect(s.memory.recall(owner, { scope: "jobs" })[0]?.text).toBe("Nanjing");
});

test.each(["older", "newer"])(
  "forget keeps an alias's independent %s source without reviving a removed mandate",
  (order) => {
    const s = fixture();
    const independent = () => {
      const m = s.input("Writing a new parser");
      s.interests.record(owner, m.id, {
        ...practice(m),
        topic: "Language",
        family: "syntax",
        matter: "independent",
      });
      return m;
    };
    let other = order === "older" ? independent() : undefined;
    const m = s.input("Writing a Rust parser");
    s.interests.record(owner, m.id, practice(m));
    s.interests.record(owner, m.id, { ...practice(m), topic: "Language", family: "syntax" });
    if (!other) other = independent();
    s.interests.change(owner, s.input("Stop this").id, "Language", { kind: "stop" });
    s.interests.change(owner, s.input("Resume this").id, "Language", { kind: "resume" });
    const alias = s.interests.get(owner, "Language");
    expect(s.interests.valid(alias)).toBe(true);
    s.interests.change(owner, s.input("Forget Rust").id, "Rust", { kind: "forget" });
    expect(s.interests.support(owner, "Language").map((r) => r.source)).toEqual([other.id]);
    expect(s.interests.valid(s.interests.get(owner, "Language"))).toBe(order === "newer");
  },
);

test.each([
  { position: "earlier", kind: "stop" },
  { position: "last", kind: "stop" },
  { position: "last", kind: "quiet" },
] as const)(
  "a recovered $position city hold also applies the Rust $kind through clarification and restart",
  async ({ position, kind }) => {
    const path = file();
    const account = { owner, bot: "bot", sender: "sender", generation: 1 };
    const command = kind === "stop" ? "Stop Rust" : "Mute Rust";
    const mixed = `${command} and forget my city`;
    const s = fixture({
      path,
      interpret: async ({ input }) => ({
        pending: "unrelated",
        memory:
          input.text === mixed
            ? [{ ...fact(input, "forget"), span: [mixed.indexOf("forget"), mixed.length] }]
            : input.text === "Beijing"
              ? [fact(input, "correct")]
              : undefined,
        interests:
          input.text === mixed
            ? [
                {
                  op: "change",
                  topic: "Rust",
                  span: [0, command.length],
                  changes: [{ kind }],
                },
              ]
            : undefined,
      }),
    });
    const city = s.input("Nanjing");
    s.memory.apply(owner, city.id, [fact(city)]);
    const watch = s.input("Track Rust releases");
    const initial = s.interests.record(owner, watch.id, {
      ...practice(watch),
      kind: "watch",
      until: start + day,
    });
    expect(s.interests.valid(initial)).toBe(true);
    s.service.inbox.bind(account);
    s.service.inbox.suspend(account);
    const [source] = s.service.inbox.receive({
      ...account,
      continuous: true,
      previous: "",
      next: "done",
      messages: [{ ...account, text: mixed, direct: true, id: "1", at: start }],
    });
    const observed: number[] = [];
    const unsubscribe = s.service.store.subscribe(() => {
      if (
        s.service.inbox
          .pending(owner)
          .some((row) => row.seq === source.seq && row.status === "held")
      )
        observed.push(s.interests.get(owner, "Rust")?.seq ?? -1);
    });
    if (position === "earlier") await s.send("Fresh");
    else await s.service.resume(owner);
    unsubscribe();
    expect(new Set(observed)).toEqual(new Set([source.seq]));
    const check = (h: typeof s) => {
      const topic = h.interests.get(owner, "Rust");
      expect(topic).toMatchObject({
        state: kind === "stop" ? "stopped" : "active",
        seq: source.seq,
        control: { source: source.id, span: [0, command.length] },
      });
      if (kind === "quiet") expect(topic?.quietDay).toBe(h.interests.date(start));
    };
    expect(s.memory.recall(owner, { scope: "jobs" })).toEqual([]);
    expect(s.service.inbox.pending(owner)).toMatchObject([
      { seq: source.seq, status: "held", actionable: 0 },
    ]);
    check(s);
    await s.send("Beijing");
    expect(s.memory.recall(owner, { scope: "jobs" }).map((row) => row.text)).toEqual(["Beijing"]);
    expect(s.service.inbox.pending(owner)).toEqual([]);
    check(s);
    expect(s.interests.valid(s.interests.get(owner, "Rust"))).toBe(kind === "quiet");
    s.service.close();
    const again = fixture({ path });
    again.service.receive({
      ...account,
      continuous: true,
      previous: "done",
      next: "next",
      messages: [],
    });
    await again.service.idle(owner);
    check(again);
    expect(again.interests.valid(again.interests.get(owner, "Rust"))).toBe(kind === "quiet");
    expect(again.service.inbox.pending(owner)).toEqual([]);
    expect(again.service.actions.list(owner)).toEqual([]);
    expect(again.interests.change(owner, source.id, "Rust", { kind: "resume" })).toBeUndefined();
    expect(() =>
      again.service.actions.prepare(owner, {
        source: source.id,
        step: "mail",
        target: "recipient",
        object: "body",
        version: 1,
        mandate: "send",
        revision: 1,
      }),
    ).toThrow("inactive owner request");
  },
);

test.each([
  { position: "earlier", combination: "resume" },
  { position: "last", combination: "resume" },
  { position: "earlier", combination: "bad target then stop" },
  { position: "last", combination: "malformed topic" },
  { position: "last", combination: "stop then bad span" },
  { position: "last", combination: "stop and resume" },
  { position: "earlier", combination: "stop then stale control" },
  { position: "last", combination: "stop with bad parameter" },
  { position: "earlier", combination: "quiet then stop" },
] as const)(
  "a recovered $position forget survives an independent rejected control ($combination)",
  async ({ position, combination }) => {
    const path = file();
    const account = { owner, generation: 1, bot: "bot", sender: "sender" };
    const onlyResume = combination === "resume";
    const command = onlyResume ? "Resume Rust" : "Stop Rust";
    const mixed = onlyResume
      ? "Resume Rust and forget my city"
      : `${command} and change Swift and forget my city`;
    const rust = {
      op: "change" as const,
      topic: "Rust",
      span: [0, command.length] as const,
      changes: onlyResume ? [{ kind: "resume" as const }] : [{ kind: "stop" as const }],
    };
    const bad = {
      op: "change" as const,
      topic: combination === "bad target then stop" ? "Unknown" : "Swift",
      expectedVersion: combination === "stop then stale control" ? 999 : undefined,
      span:
        combination === "stop then bad span"
          ? ([0, 0] as const)
          : ([mixed.indexOf("change"), mixed.indexOf(" and forget")] as const),
      changes: [{ kind: "stop" as const }],
    };
    let interests: InterestDirective[] = [rust, bad];
    if (onlyResume) interests = [rust];
    if (combination === "malformed topic")
      interests = [{ ...bad, topic: undefined as unknown as string }, rust];
    if (combination === "stop and resume")
      interests = [{ ...rust, changes: [{ kind: "stop" }, { kind: "resume" }] }];
    if (combination === "bad target then stop") interests = [bad, rust];
    if (combination === "stop with bad parameter")
      interests = [{ ...rust, changes: [{ kind: "stop" }, { kind: "resolve", item: "" }] }];
    if (combination === "quiet then stop")
      interests = [{ ...rust, changes: [{ kind: "quiet" }] }, rust];
    const prompts: string[] = [];
    const s = fixture({
      path,
      interpret: async ({ input }) => ({
        pending: "unrelated",
        recall: { scope: "jobs" },
        interests: input.text === mixed ? interests : undefined,
        memory:
          input.text === mixed
            ? [{ ...fact(input, "forget"), span: [mixed.indexOf("forget"), mixed.length] }]
            : input.text === "Beijing"
              ? [fact(input, "correct")]
              : undefined,
      }),
      conversation: async ({ input, memory, history }) => {
        if (input.text === "Fresh") prompts.push(JSON.stringify({ memory, history }));
        return "Done.";
      },
    });
    const city = s.input("Nanjing");
    s.memory.apply(owner, city.id, [fact(city)]);
    for (const topic of ["Rust", "Swift"]) {
      const m = s.input(`Track ${topic}`);
      s.interests.record(owner, m.id, {
        ...practice(m),
        kind: "watch",
        topic,
        family: topic,
        until: start + day,
      });
    }
    if (onlyResume) s.interests.change(owner, s.input("Stop Rust").id, "Rust", { kind: "stop" });
    s.service.inbox.bind(account);
    s.service.inbox.suspend(account);
    const [source] = s.service.inbox.receive({
      ...account,
      continuous: true,
      previous: "",
      next: "done",
      messages: [{ ...account, text: mixed, direct: true, at: start, id: "1" }],
    });
    if (position === "last") await s.service.resume(owner);
    await s.send("Fresh");
    expect(s.memory.recall(owner, { scope: "jobs" })).toEqual([]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain("Nanjing");
    expect(s.memory.explain(owner, slot)).toMatchObject([
      { state: "conflict", endedBy: source.seq },
    ]);
    const check = (h: typeof s) => {
      const t = h.interests.get(owner, "Rust");
      expect(t?.state).toBe("stopped");
      expect(h.interests.valid(t)).toBe(false);
      if (!onlyResume) expect(t?.control?.source).toBe(source.id);
      expect(h.interests.get(owner, "Swift")?.state).toBe("active");
      expect(h.service.inbox.pending(owner)).toMatchObject([
        { seq: source.seq, status: "held", actionable: 0, reason: "interest unresolved" },
      ]);
      expect(h.service.actions.list(owner)).toEqual([]);
    };
    check(s);
    const notice = s.service.timeline
      .page(owner, source.seq)
      .messages.find((row) => row.replyTo === source.id);
    expect(notice?.text).toContain("记忆已暂停使用");
    expect(notice?.text).not.toContain("已恢复");
    expect(notice?.text).toContain("另有关注变更未执行");
    if (!onlyResume) expect(notice?.text).toContain("已停止");
    await s.send("Beijing");
    expect(s.memory.recall(owner, { scope: "jobs" }).map((r) => r.text)).toEqual(["Beijing"]);
    check(s);
    s.service.close();
    const again = fixture({ path });
    again.service.receive({
      ...account,
      continuous: true,
      previous: "done",
      next: "next",
      messages: [],
    });
    await again.service.idle(owner);
    check(again);
  },
);
