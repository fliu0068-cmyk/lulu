// Offline, scripted order and provenance check. This run cannot grade model quality.
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { managedCapabilities, profileBinding } from "../src/managed-capabilities.ts";
import {
  type DiscoveryPolicy,
  deviceHandler,
  interpretOriginals,
  type PersonalOptions,
  PersonalService,
  type PublicOriginal,
  type PublicResearchProvider,
  pairDevice,
  personalClient,
} from "../src/run.ts";

// The synthetic clock also runs against a build without source files.
const minute = 60_000;
const day = 24 * 60 * minute;

type Variant = "gap" | "complete" | "no-owner" | "title" | "withdraw" | "revision" | "policy";
const account = { owner: "trial", bot: "demo-bot", sender: "demo-phone", generation: 1 };
const { owner } = account;
const origin = "https://demo.example";
const zone = "Asia/Shanghai";
const body = "第一条，作者改了样本数。第二条，新版采用 48 个样本。";
const detail = "第二条说的是更正后的样本数量。";

export async function managedJourney(root: string, subject: string, variant: Variant) {
  const path = join(root, "service.sqlite");
  const file = join(root, "capabilities.json");
  if (existsSync(path) || existsSync(file)) throw Error("Use an empty trial directory");
  const config = {
    version: 1,
    binding: profileBinding(account),
    zone,
    enable: ["research", "memory", "save", "pickup", "reminders"],
  };
  writeFileSync(file, JSON.stringify(config), { flag: "wx", mode: 0o600 });
  let now = Date.parse("2026-12-28T02:00:00Z");
  let serial = 0;
  // Source references need at least one digit, including when the random suffix is all letters.
  const clue = `R1-${randomUUID().slice(0, 8)}`;
  const start = `https://catalog.example/${randomUUID()}`;
  const primary = `https://institute.example/${clue}`;
  const watch = `接下来两周关注 ${subject} 的样本数变化。`;
  const exclude = `以后排除 ${subject} 的预印本。`;
  const withdraw = `停止关注 ${subject}。`;
  const order: string[] = [],
    queries: string[] = [],
    reads: string[] = [],
    sent: string[] = [];
  const fake = createFauxCore({});
  const model = { model: fake.getModel(), streamFn: fake.streamSimple };
  const provider: PublicResearchProvider = {
    version: "fake-1",
    choose: async (view) => {
      const latest = view.sources.at(-1);
      if (latest && !latest.unknown.length) return { kind: "stop", url: latest.url };
      const unread = view.leads.find((link) => !view.sources.some((p) => p.url === link));
      if (unread) return { kind: "read", urls: [unread] };
      return { kind: "search", terms: latest?.references ?? view.goal.terms };
    },
    search: async ({ query }) => {
      queries.push(query);
      return [{ url: query === clue ? primary : start }];
    },
    read: async ({ url }) => {
      reads.push(url);
      if (variant === "title") return;
      if (order.at(-1) === "verify") order.push("recheck");
      const value = variant === "revision" && reads.length > 1 ? "50" : "48";
      const quote = `样本数: ${value}`;
      const page: PublicOriginal = {
        url,
        subject,
        fetchedAt: now,
        publisher: "Institute",
        trusted: true,
        publicNetwork: true,
        credentials: "omit",
        redirected: false,
        version: "v2",
        location: "Table 2",
        excerpt: [subject, quote, "revises v1"].join("\n"),
        facts: [{ field: "样本数", value, quote }],
        supersedes: "v1",
      };
      if (variant === "gap" && url === start)
        return {
          ...page,
          version: "v1",
          supersedes: undefined,
          excerpt: [subject, clue].join("\n"),
          facts: [],
          references: [clue],
        };
      return page;
    },
  };
  const policy: DiscoveryPolicy = {
    version: "scripted-1",
    opportunity: async (v) => ({
      action: "research",
      reason: "change",
      nextAt: v.now + 15 * minute,
    }),
    decide: async (v) => {
      order.push("judge");
      return { action: "say", evidence: v.evidence, value: 1, timing: 1 };
    },
    compose: async (v) => {
      order.push("compose");
      return { evidence: v.evidence, text: "你提过的{{topic}}有一份原文，里面写着{{original}}。" };
    },
    verify: async (v) => {
      order.push("verify");
      return { evidence: v.evidence, text: v.text, grounded: true };
    },
  };
  const interpret: NonNullable<PersonalOptions["interpret"]> = async (turn) => {
    const { input } = turn;
    const span = [0, input.text.length] as const;
    if (input.text === watch)
      return {
        pending: "unrelated",
        interests: [
          {
            op: "watch",
            evidence: {
              topic: subject,
              matter: "local",
              kind: "watch",
              subject: "self",
              span,
              until: input.at + 14 * day,
              question: { subject, fields: ["样本数"] },
            },
          },
        ],
      };
    if (input.text === exclude)
      return {
        pending: "unrelated",
        interests: [
          { op: "change", topic: subject, span, changes: [{ kind: "exclude", item: "预印本" }] },
        ],
      };
    if (input.text === withdraw)
      return {
        pending: "unrelated",
        interests: [{ op: "change", topic: subject, span, changes: [{ kind: "stop" }] }],
      };
    if (input.text === "我用第一版。")
      return {
        pending: "unrelated",
        memory: [
          {
            op: "remember",
            scope: "study",
            key: "edition",
            subject: "self",
            reported: false,
            matter: "baseline",
            span,
          },
        ],
      };
    return interpretOriginals(turn);
  };
  function open() {
    const capabilities = managedCapabilities(root, account, model, {
      interpret,
      appointment: async () => ({ op: "unrelated" }),
      research: { zone, available: () => true, investigation: provider, discovery: policy },
      memory: { revision: "offline-1", extract: async () => ({}) },
    });
    return new PersonalService({ path, model, capabilities, now: () => now });
  }
  let s = open();
  try {
    s.inbox.bind(account, now - 1);
    const post = async (text?: string, quote?: string) => {
      const previous = s.inbox.cursor(owner) ?? "";
      const messages = text
        ? [{ ...account, id: String(++serial), at: now, direct: true, text, quote }]
        : [];
      s.receive({ ...account, previous, next: String(++serial), continuous: true, messages });
      await s.idle(owner);
      await s.memory?.settled(owner);
    };
    let comparisonReceipt: string | undefined;
    const route = {
      available: () => true,
      send: async (part: { body: string }) => {
        sent.push(part.body);
        const serverId = String(10000 + sent.length);
        if (part.body === body) comparisonReceipt = serverId;
        return { state: "accepted" as const, serverId };
      },
    };
    await post();
    let api = deviceHandler(origin, s.devices);
    const paired = await pairDevice(origin, s.devices.invite(owner), api);
    // Only the service restarts. Keep the desktop's last continuous page across reconnect.
    const desktop = personalClient(origin, paired.token, (request) => api(request));
    const say = async (text: string) => {
      await desktop.send({ requestId: randomUUID(), text });
      await s.idle(owner);
      await s.memory?.settled(owner);
    };
    fake.setResponses([fauxAssistantMessage("好的。"), fauxAssistantMessage("收到。")]);
    await say("我用第一版。");
    if (variant !== "no-owner") await say(watch);
    await s.delivery.flush(account, route);
    const initial = await desktop.history(0);
    const offline = initial.messages.at(-1)?.seq ?? 0;
    if (
      !offline ||
      offline !== initial.latest ||
      s.devices.progress(paired.token)?.progress !== offline
    )
      throw Error("Missing pre-sleep desktop progress");
    const priorReplies = sent.length;
    await desktop.typing(true);
    await s.proactive?.cycle(owner);
    const count = () =>
      s.timeline.page(owner, 0).messages.filter((x) => x.kind === "opening").length;
    const busy = count();
    if (variant === "withdraw") {
      fake.setResponses([fauxAssistantMessage("收到。")]);
      await post(withdraw);
    }
    if (variant === "policy") writeFileSync(file, JSON.stringify({ ...config, enable: ["save"] }));
    for (const length of [5, 5, 1]) {
      now += length * minute;
      await post();
    }
    const opening = await s.proactive?.cycle(owner);
    if (opening) order.push("publish");
    await s.delivery.flush(account, route);
    await s.delivery.flush(account, route);
    const accepted = sent.filter((x) => x === opening?.text).length;
    const openings = count();
    const base = {
      mode: "offline" as const,
      subject,
      queries,
      reads,
      clue,
      order,
      busy,
      openings,
      accepted,
      researchState: s.proactive?.interests.get(owner, subject)?.state,
      enabled: s.capabilities?.current(),
      unexpected: sent
        .slice(priorReplies)
        .filter((x) => x !== opening?.text && x.indexOf("已停止") === -1).length,
    };
    if (!opening) return { ...base, version: undefined, stored: s.artifacts.list(owner).length };
    const version = opening.text.includes("v2") ? "v2" : "unverified";
    fake.setResponses([
      (ctx) =>
        fauxAssistantMessage(JSON.stringify(ctx.messages).includes(subject) ? body : "缺少上文。"),
    ]);
    now += 1000;
    await post("用两条说说差别。");
    await s.delivery.flush(account, route);
    if (!comparisonReceipt) throw Error("The simulated phone never received the comparison");
    fake.setResponses([fauxAssistantMessage("收到。"), fauxAssistantMessage("收到。")]);
    now += 1000;
    await post(exclude);
    await s.delivery.flush(account, route);
    now += 1000;
    await post("先别投，只保存刚才那版为《比较.md》。", comparisonReceipt);
    const saved = s.artifacts.list(owner).filter((x) => x.title === "比较.md");
    const copy = saved[0];
    if (!copy) throw Error("Missing saved original");
    const mobile = s.original(account, copy.artifactId, copy.version);
    now += 1000;
    await post(withdraw);
    await s.delivery.flush(account, route);
    const prior = sent.length;
    s.close();
    s = open();
    now += 1000;
    await post();
    api = deviceHandler(origin, s.devices);
    const expected = s.timeline.page(owner, offline);
    const sync = await desktop.history(offline);
    const catchUp = {
      before: offline,
      head: expected.latest,
      received: sync.messages.at(-1)?.seq ?? offline,
      acknowledged: s.devices.progress(paired.token)?.progress,
    };
    const firstSync =
      sync.latest === catchUp.head &&
      catchUp.received === catchUp.head &&
      catchUp.acknowledged === catchUp.head &&
      sync.messages.length === expected.messages.length &&
      sync.messages.filter((m) => m.id === opening.id).length === 1 &&
      sync.messages.every((m, i) => m.seq === offline + i + 1 && m.id === expected.messages[i].id);
    const second = await desktop.history(catchUp.received);
    const secondSync = second.messages.length;
    const resumed = second.messages.at(-1)?.seq ?? catchUp.received;
    await s.delivery.flush(account, route);
    const extra = sent.length - prior;
    const retrieved = await desktop.original(copy.artifactId, copy.version);
    const identical =
      Buffer.from(retrieved).toString() === body &&
      Buffer.from(mobile?.bytes ?? []).toString() === body;
    const reply = sync.messages.find((m) => m.text === body);
    fake.setResponses([
      (ctx) =>
        fauxAssistantMessage(
          JSON.stringify(ctx.messages).includes(body) ? detail : "没有对应原话。",
        ),
    ]);
    await desktop.send({ requestId: "expand", text: "第二条具体指什么？", replyTo: reply?.id });
    await s.idle(owner);
    const continued = !!reply && (await desktop.history(resumed)).messages.at(-1)?.text === detail;
    return {
      ...base,
      version,
      stored: saved.length,
      identical,
      extra,
      continued,
      catchUp,
      firstSync,
      secondSync,
      remembered: s.memory?.recall(owner, { scope: "study" })[0]?.text === "我用第一版。",
      exclusions: s.proactive?.interests.get(owner, subject)?.exclusions,
      stopped: s.proactive?.interests.get(owner, subject)?.state === "stopped",
      wrongOwner: s.artifacts.read("another", copy.artifactId, copy.version) ? 1 : 0,
      externalActions: s.actions.list(owner).length,
    };
  } finally {
    s.close();
  }
}
