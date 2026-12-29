import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, getCurrentTools } from "@earendil-works/pi-ai";
import { expect, onTestFinished, test, vi } from "vitest";
import { receiveContinuityMs } from "../src/inbox.ts";
import {
  type ManagedAdapters,
  managedCapabilities,
  profileBinding,
} from "../src/managed-capabilities.ts";
import { day } from "../src/presence.ts";
import { interpretOriginals, PersonalService } from "../src/run.ts";

const account = { owner: "owner", sender: "sender", bot: "bot", generation: 1 };
const zone = "Asia/Shanghai";
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "capability-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "capabilities.json");
  const write = (enable: string[], extra = {}) =>
    writeFileSync(
      file,
      JSON.stringify({ version: 1, binding: profileBinding(account), zone, enable, ...extra }),
      { mode: 0o600 },
    );
  const fake = createFauxCore({});
  const model = { model: fake.getModel(), streamFn: fake.streamSimple };
  return { root, file, write, model, fake };
}
test("requires an exact protected selection bound to one account and generation", () => {
  const { root, file, write, model } = fixture();
  const select = () => managedCapabilities(root, account, model);
  expect(select).toThrow();
  for (const enable of [[], ["mail"], ["shell"], ["research"], ["reminders", "reminders"]]) {
    write(enable);
    expect(select).toThrow();
  }
  write(["reminders"], { plugin: "outside" });
  expect(select).toThrow();
  write(["reminders"]);
  for (const changed of [
    { owner: "other" },
    { sender: "other" },
    { bot: "other" },
    { generation: 2 },
  ])
    expect(() => managedCapabilities(root, { ...account, ...changed }, model)).toThrow();
  chmodSync(file, 0o644);
  expect(select).toThrow();
  chmodSync(file, 0o600);
  const lease = select();
  expect(lease.current()).toBe(true);
  write(["save"]);
  expect(lease.current()).toBe(false);
  write(["reminders"]);
  expect(lease.current()).toBe(false);
});
test("the appointment interpreter receives no tools or credential and cannot enroll an extra provider", async () => {
  const { root, write, model, fake } = fixture();
  write(["reminders"]);
  const text = "At noon remind me to drink water";
  const now = Date.parse("2026-12-28T00:00:00Z");
  const interpret = vi.fn();
  fake.setResponses([
    (context) => {
      expect(getCurrentTools(context.messages)).toEqual([]);
      expect(JSON.stringify(context.messages)).not.toContain(account.sender);
      return fauxAssistantMessage(
        JSON.stringify({
          op: "schedule",
          span: [0, text.length],
          body: [text.indexOf("drink"), text.length],
          due: now + 14400000,
        }),
      );
    },
  ]);
  const capabilities = managedCapabilities(root, account, model, { interpret });
  const s = new PersonalService({ path: ":memory:", now: () => now, model, capabilities });
  onTestFinished(() => s.close());
  s.inbox.bind(account, now - 10);
  s.receive({ ...account, previous: "", next: "first", continuous: true, messages: [] });
  const { token } = s.devices.pair(s.devices.invite(account.owner));
  s.devices.send(token, { requestId: "r1", text });
  await s.idle(account.owner);
  expect(s.reminders?.list()).toHaveLength(1);
  expect(s.mail).toBeUndefined();
  expect(s.proactive).toBeUndefined();
  expect(interpret).not.toHaveBeenCalled();
  s.devices.stop(token, "s1");
  expect(s.reminders?.list()[0].reason).toBe("stopped");
});

const owner = account.owner;
const topic = "南京实习";
const watch = "这两周留意南京 Java 后端实习，不要外包。";
const mixed = "Stop Java and remind me to read notes";
const initial = Date.parse("2026-12-28T00:00:00Z");

function combined(enable: string[], foreground?: ManagedAdapters["interpret"]) {
  const { root, write, model, fake } = fixture();
  write(enable);
  let now = initial;
  let serial = 0;
  const search = vi.fn(async (_query: string, _signal: AbortSignal): Promise<string[]> => []);
  const read = vi.fn(async () => undefined);
  const provider = { search, read, decide: async () => "skip" as const };
  const interpret = vi.fn<NonNullable<ManagedAdapters["interpret"]>>(async ({ input }) => {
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
              kind: "watch",
              span: [0, watch.length],
              until: now + 14 * day,
              filters: { city: "南京", role: "Java 后端", position: "实习", direct: true },
            },
          },
        ],
      };
    if (input.text === mixed)
      return {
        pending,
        interests: [{ op: "change", topic, span: [0, 9], changes: [{ kind: "stop" }] }],
      };
    if (input.text.startsWith("Stop all")) return { pending: "stop" };
    if (input.text.startsWith("Unclear")) return { pending: "uncertain" };
    if (input.text.startsWith("Pickup"))
      return {
        pending,
        pickup: { source: input.id, text: input.text, title: "Weekly", version: 1 },
      };
    return { pending };
  });
  const capabilities = managedCapabilities(root, account, model, {
    interpret: foreground ?? interpret,
    research: { zone, available: () => true, provider },
    async appointment({ input }) {
      const start = input.text.indexOf("read notes");
      if (start < 0) return { op: "unrelated" };
      return {
        op: "schedule",
        span: [0, input.text.length],
        body: [start, input.text.length],
        due: initial + 30_000,
      };
    },
  });
  fake.setResponses(Array.from({ length: 3 }, () => fauxAssistantMessage("Received.")));
  const s = new PersonalService({ path: ":memory:", now: () => now, model, capabilities });
  onTestFinished(() => s.close());
  s.inbox.bind(account, now - 1);
  function receive(texts: string[], more = false) {
    const previous = s.inbox.cursor(owner) ?? "";
    const messages = texts.map((text) => ({
      ...account,
      id: String(++serial),
      at: now,
      direct: true,
      text,
    }));
    s.receive({ ...account, previous, next: String(++serial), continuous: true, messages, more });
    return s.idle(owner);
  }
  receive([]);
  return {
    s,
    search,
    read,
    interpret,
    receive,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test.each(["latest", "earlier"])(
  "a mixed %s turn stops a watch before any new appointment",
  async (position) => {
    const h = combined(["reminders", "research"]);
    await h.receive([watch]);
    const interests = h.s.proactive?.interests;
    expect(interests?.get(owner, topic)?.state).toBe("active");
    await h.receive(position === "latest" ? [mixed] : [mixed, "Hello"]);
    expect(interests?.get(owner, topic)?.state).toBe("stopped");
    expect(h.interpret.mock.calls.filter(([turn]) => turn.input.text === mixed)).toHaveLength(1);
    expect(h.s.reminders?.list()).toHaveLength(position === "latest" ? 1 : 0);
    await h.s.proactive?.cycle(owner);
    expect(h.search).not.toHaveBeenCalled();
  },
);

test.each(["Stop all", "Unclear"])(
  "a %s decision cannot admit a simultaneous appointment",
  async (prefix) => {
    const h = combined(["reminders", "research"]);
    await h.receive([watch]);
    await h.receive([`${prefix} and remind me to read notes`]);
    expect(h.s.reminders?.list()).toHaveLength(0);
    if (prefix === "Stop all")
      expect(h.s.proactive?.interests.get(owner, topic)?.state).toBe("stopped");
    else expect(h.s.inbox.pending(owner)).toMatchObject([{ status: "held" }]);
    await h.s.proactive?.cycle(owner);
    expect(h.search).not.toHaveBeenCalled();
  },
);

test.each([0, 1, 2])(
  "a completed pickup with %i matches keeps an unrelated appointment awake",
  async (count) => {
    const h = combined(["reminders", "pickup"]);
    const { s } = h;
    for (let i = 0; i < count; i++) {
      const source = s.timeline.publish(owner, `draft-${i}`, `Original ${i}`, "chat");
      s.artifacts.save(owner, {
        requestId: `draft-${i}`,
        title: "Weekly",
        kind: "document",
        bytes: new TextEncoder().encode(source.text),
        sourceMessage: source.id,
      });
    }
    await h.receive(["Remind me to read notes"]);
    await h.receive(["Pickup Weekly v1"]);
    expect(s.actions.list(owner)).toHaveLength(Number(count === 1));
    expect(s.timeline.page(owner, 0).messages.at(-1)?.text).toContain(
      ["没找到", "已找到", "同名"][count],
    );
    await h.receive(["Hello"]);
    expect(s.inbox.pending(owner)).toEqual([]);
    expect(s.reminders?.list()[0].reviewed).toBe(s.store.head(owner).latest);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const wake = vi.fn(async () => {});
      const stop = s.reminders?.start(account, wake);
      h.advance(30_000);
      await vi.advanceTimersByTimeAsync(30_000);
      stop?.();
      expect(wake).toHaveBeenCalledTimes(1);
      expect(s.timeline.get(owner, s.reminders?.list()[0].message ?? "")?.text).toBe("read notes");
    } finally {
      vi.useRealTimers();
    }
  },
);

test("managed research waits through an expired drain and backlog without spending a search slot", async () => {
  const h = combined(["research"]);
  await h.receive([watch]);
  h.advance(receiveContinuityMs + 1);
  await h.s.proactive?.cycle(owner);
  expect(h.search).not.toHaveBeenCalled();
  await h.s.proactive?.research.tick(owner);
  expect(h.search).not.toHaveBeenCalled();
  await h.receive(["Hello"]);
  expect(h.s.inbox.binding(owner)?.recovering).toBe(1);
  await h.s.proactive?.cycle(owner);
  expect(h.search).not.toHaveBeenCalled();
  await h.receive([]);
  await h.s.proactive?.cycle(owner);
  expect(h.search).toHaveBeenCalledTimes(2);
});

test("each managed request rechecks the drain before accessing another source", async () => {
  const h = combined(["research"]);
  await h.receive([watch]);
  h.advance(receiveContinuityMs - 1);
  h.search.mockImplementationOnce(async () => {
    h.advance(2);
    return ["https://original.example/job"];
  });
  await h.s.proactive?.cycle(owner);
  expect(h.search).toHaveBeenCalledTimes(1);
  expect(h.read).not.toHaveBeenCalled();
});

test.each(["provider", "search", "read", "decide", "classify"])(
  "missing or malformed research %s fails at selection",
  (field) => {
    const { root, write, model } = fixture();
    write(["research"]);
    const provider = { search: vi.fn(), read: vi.fn(), decide: vi.fn(), [field]: false };
    const research = {
      zone,
      available: () => true,
      provider: field === "provider" ? undefined : provider,
      classify: field === "classify" ? false : undefined,
    };
    expect(() =>
      managedCapabilities(root, account, model, {
        research: research as unknown as ManagedAdapters["research"],
        interpret: vi.fn(),
      }),
    ).toThrow("research adapter");
  },
);

test.each(["expired", "renewed", "direct"])(
  "a stalled request loses its lease at the last drain (%s)",
  async (mode) => {
    const renew = mode === "renewed";
    const h = combined(["research"]);
    await h.receive([watch]);
    let entered!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>((resolve) => {
      entered = resolve;
    });
    h.search.mockImplementationOnce(async (_query, signal) => {
      entered(signal);
      return new Promise<string[]>((resolve) => {
        signal.addEventListener("abort", () => resolve([]), { once: true });
      });
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      h.advance(receiveContinuityMs - 10);
      const work =
        mode === "direct" ? h.s.proactive?.research.tick(owner) : h.s.proactive?.cycle(owner);
      const signal = await started;
      if (renew) await h.receive([]);
      h.advance(11);
      await vi.advanceTimersByTimeAsync(11);
      expect(signal.aborted).toBe(!renew);
      if (renew) h.s.inbox.suspend(account);
      await work;
      expect(signal.aborted).toBe(true);
      expect(h.search).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  },
);

test("managed discovery accepts a complete policy without a legacy provider, and rejects a partial one", () => {
  const { root, write, model } = fixture();
  write(["research"]);
  const discovery = {
    version: "candidate",
    opportunity: vi.fn(),
    decide: vi.fn(),
    compose: vi.fn(),
    verify: vi.fn(),
  };
  const investigation = { version: "public", choose: vi.fn(), read: vi.fn(), search: vi.fn() };
  const options = { zone, available: () => true, discovery, investigation };
  expect(() =>
    managedCapabilities(root, account, model, { interpret: vi.fn(), research: options }),
  ).not.toThrow();
  for (const bad of [
    { ...options, discovery: { ...discovery, verify: undefined } },
    { ...options, investigation: { ...investigation, choose: undefined } },
    { ...options, investigation: { ...investigation, version: "" } },
    { ...options, discovery: { ...discovery, opportunity: 0 } },
    { ...options, discovery: { ...discovery, busy: 0 } },
    { ...options, provider: {}, discovery: undefined },
  ]) {
    expect(() =>
      managedCapabilities(root, account, model, {
        interpret: vi.fn(),
        research: bad as unknown as ManagedAdapters["research"],
      }),
    ).toThrow("research adapter");
  }
});

test("a managed appointment cannot receive an unselected background memory extractor", () => {
  const { root, write, model } = fixture();
  write(["reminders"]);
  const capabilities = managedCapabilities(root, account, model);
  let service: PersonalService | undefined;
  try {
    expect(() => {
      service = new PersonalService({
        path: ":memory:",
        model,
        capabilities,
        memory: { extract: vi.fn() },
      });
    }).toThrow("incompatible managed capabilities");
  } finally {
    service?.close();
  }
});

test("isolated managed memory admits only owner-scoped evidence and is disabled by a changed policy", async () => {
  const { root, write, model, fake } = fixture();
  write(["memory"]);
  expect(() => managedCapabilities(root, account, model, { interpret: vi.fn() })).toThrow(
    "memory adapter",
  );
  const extract = vi.fn(async () => ({ facts: [] }));
  const capabilities = managedCapabilities(root, account, model, {
    memory: { extract, revision: "trial-1" },
    interpret: async ({ input }) =>
      input.text === "Nanjing"
        ? {
            pending: "unrelated",
            memory: [
              {
                scope: "jobs",
                key: "city",
                matter: "application",
                subject: "self",
                reported: false,
                span: [0, input.text.length],
                op: "remember",
              },
            ],
          }
        : { pending: "unrelated" },
  });
  fake.setResponses([fauxAssistantMessage("Received."), fauxAssistantMessage("Hello.")]);
  const service = new PersonalService({ path: ":memory:", model, capabilities });
  onTestFinished(() => service.close());
  service.inbox.bind(account, Date.now() - 1000);
  service.receive({ ...account, previous: "", next: "caught-up", continuous: true, messages: [] });
  const owner = account.owner;
  const token = service.devices.pair(service.devices.invite(owner)).token;
  service.devices.send(token, { requestId: "remember", text: "Nanjing" });
  await service.idle(owner);
  expect(service.memory?.recall(owner, { scope: "jobs" }).map((x) => x.text)).toEqual(["Nanjing"]);
  expect(service.memory?.recall("other", { scope: "jobs" })).toEqual([]);
  service.devices.send(token, { requestId: "chat", text: "Hi" });
  await service.idle(owner);
  await service.memory?.settled(owner);
  expect(extract).toHaveBeenCalledTimes(1);
  write(["save"]);
  expect(capabilities.current()).toBe(false);
  expect(capabilities.allows("memory")).toBe(false);
  expect(extract).toHaveBeenCalledTimes(1);
});

test.each(["copy", "edit", "failed save", "unresolved withdrawal"])(
  "an appointment after a managed %s follows the last resolved decision",
  async (operation) => {
    const h = combined(["reminders", "save"], interpretOriginals);
    const { s } = h;
    await h.receive(["Remind me to read notes"]);
    await h.receive(["draft please"]);
    if (operation === "edit") {
      const draft = s.timeline.page(owner, 0).messages.at(-1);
      if (!draft) throw Error("draft missing");
      s.artifacts.save(owner, {
        requestId: "base",
        title: "Draft",
        kind: "document",
        bytes: new TextEncoder().encode(draft.text),
        sourceMessage: draft.id,
      });
    }
    const unresolved = operation === "unresolved withdrawal";
    await h.receive([
      operation === "edit"
        ? "更新《Draft》第1版为：Second"
        : operation === "failed save"
          ? "保存这版为《Draft.exe》"
          : unresolved
            ? "先别保存这版"
            : "保存这版为《Draft》",
    ]);
    const result = s.timeline.page(owner, 0).messages.at(-1)?.text;
    if (unresolved) expect(s.inbox.pending(owner)).toMatchObject([{ status: "held" }]);
    else if (operation === "failed save") expect(result).toContain("未保存");
    else {
      expect(result).toContain(operation === "edit" ? "已更新" : "已另存");
      expect(s.artifacts.list(owner).at(-1)).toMatchObject({
        title: "Draft",
        version: operation === "edit" ? 2 : 1,
      });
    }
    await h.receive(["Hello"]);
    expect(s.inbox.pending(owner)).toHaveLength(unresolved ? 1 : 0);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const wake = vi.fn(async () => {});
      const stop = s.reminders?.start(account, wake);
      h.advance(30_001);
      await vi.advanceTimersByTimeAsync(30_001);
      stop?.();
      expect(wake).toHaveBeenCalledTimes(unresolved ? 0 : 1);
      if (!unresolved) {
        expect(s.reminders?.list()[0].reviewed).toBe(s.store.head(owner).latest);
        expect(s.timeline.get(owner, s.reminders?.list()[0].message ?? "")?.text).toBe(
          "read notes",
        );
      }
    } finally {
      vi.useRealTimers();
    }
  },
);

test.each(["managed", "standalone", "read-only"])(
  "a %s profile cannot install an independent project route alongside its selected controls",
  (mode) => {
    const { root, write, model } = fixture();
    write(["reminders"]);
    const options =
      mode === "managed"
        ? { model, capabilities: managedCapabilities(root, account, model) }
        : mode === "standalone"
          ? { reminders: { owner, zone, interpret: async () => ({ op: "unrelated" as const }) } }
          : { model, managedReadOnly: true };
    const exchange = vi.fn(async () => ({}));
    const project = { owner, project: "sample", device: "desk", exchange };
    expect(() => {
      const service = new PersonalService({ path: ":memory:", ...options, project });
      service.close();
    }).toThrow(/incompatible|read-only/);
    expect(exchange).not.toHaveBeenCalled();
    const normal = new PersonalService({ path: ":memory:", ...options });
    normal.close();
  },
);

test.each(["read-only", "recovering"])(
  "a paired desktop gets a local project refusal on a %s host without spending a model turn",
  async (mode) => {
    const { root, write, model, fake } = fixture();
    write(["reminders"]);
    const options =
      mode === "recovering"
        ? { capabilities: managedCapabilities(root, account, model) }
        : { managedReadOnly: true };
    const answer = vi.fn(() => fauxAssistantMessage("Ordinary answer."));
    fake.setResponses([answer]);
    const s = new PersonalService({ path: ":memory:", ...options, model });
    onTestFinished(() => s.close());
    s.inbox.bind(account);
    const { token } = s.devices.pair(s.devices.invite(owner));
    s.devices.send(token, { requestId: "project", text: "/project sample run preview" });
    await s.idle(owner);
    expect(answer).not.toHaveBeenCalled();
    expect(s.devices.history(token, 0).messages.at(-1)).toMatchObject({
      kind: "status",
      text: expect.stringContaining("未连接"),
    });
    s.devices.send(token, { requestId: "chat", text: "How do project previews work?" });
    await s.idle(owner);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(s.devices.history(token, 0).messages.at(-1)?.text).toContain("Ordinary answer.");
  },
);
