import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { type HerderPort, Store } from "@agentherd/core";
import { registerFauxProvider, streamSimple } from "@earendil-works/pi-ai/compat";
import { afterEach, expect, it, vi } from "vitest";
import { Herder } from "../src/herder.ts";
import type { ShadowOptions } from "../src/weixin-shadow.ts";
import { fakeHost, task } from "./helpers.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const fn of cleanup.splice(0)) fn();
});
function setup(enabled = true, live = false) {
  const f = registerFauxProvider();
  const db = Store.open(":memory:");
  cleanup.push(() => {
    db.close();
    f.unregister();
  });
  const a = task(randomUUID(), "统计北店本周客流"),
    b = task(randomUUID(), "统计南店本周客流"),
    hidden = task(randomUUID(), "其他绑定");
  for (const t of [a, b, hidden])
    db.saveTask({ task: t, cwd: "/test", profileId: "mock", failed: false });
  const { host, rec } = fakeHost();
  host.tasks = () => db.tasks().map((t) => t.task);
  const offer = {
    id: "question",
    owner: "owner",
    binding: "test",
    task: b.id,
    op: "send",
    version: b.updatedAt,
    scope: "single",
    recipient: "self",
    digest: "fixed",
    epoch: 1,
    issued: Date.now() - 1000,
    delivered: true,
    revoked: false,
    ambiguous: false,
  };
  let active = false;
  const state = new DatabaseSync(":memory:");
  cleanup.push(() => state.close());
  const options: ShadowOptions = {
    state,
    owner: "owner",
    binding: "test",
    visible: (t) => [a.id, b.id].includes(t.id),
    currentOffer: () => (active ? offer : undefined),
    key: () => (live ? (process.env.DEEPSEEK_API_KEY ?? "") : "test-only"),
  };
  const port: HerderPort = new Herder({
    host,
    model: f.getModel(),
    streamFn: streamSimple,
    weixinShadow: enabled ? options : undefined,
  });
  const turn = {
    owner: "owner",
    binding: "test",
    messageId: "one",
    sequence: 1,
    text: "确认",
    replyTo: "question",
  };
  const before = db.tasks(),
    record = structuredClone(rec);
  const verify = () => {
    expect(db.tasks()).toEqual(before);
    expect(rec).toEqual(record);
  };
  return {
    port,
    observe:
      port.observeWeixin ??
      (() => {
        throw Error("disabled");
      }),
    a,
    b,
    hidden,
    offer,
    turn,
    activate: () => {
      active = true;
    },
    verify,
  };
}
function reply(actions: unknown) {
  return Response.json({
    model: "deepseek-flash",
    choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ actions }) } }],
  });
}
it("is opt-in and leaves the regular turn available", () => {
  const { port } = setup(false);
  expect(port.observeWeixin).toBeUndefined();
  expect(port.weixinTurn).toBeTypeOf("function");
});
it("filters data before calling Flash, serializes duplicates and consumes the offer once", async () => {
  const { observe, b, hidden, turn, activate, verify } = setup();
  activate();
  const request = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe("deepseek-flash");
    expect(init.body).not.toContain(hidden.id);
    expect(init.body).not.toContain("other-user");
    return reply([{ op: "send", id: b.id }]);
  });
  vi.stubGlobal("fetch", request);
  for (const patch of [{ owner: "other-user" }, { binding: "other-user" }])
    expect((await observe({ ...turn, ...patch })).status).toBe("dropped");
  const [x, y] = await Promise.all([observe(turn), observe(turn)]);
  expect(x.confirmationMatched).toBe(true);
  expect(y.status).toBe("duplicate");
  expect((await observe({ ...turn, sequence: 2, messageId: "2" })).confirmationMatched).toBe(false);
  expect(request).toHaveBeenCalledTimes(2);
  verify();
});
it.each([
  { revoked: true },
  { issued: 0 },
  { issued: NaN },
  { ambiguous: true },
  { delivered: false },
  { version: "changed" },
  { owner: "other" },
  { op: "approve" },
])("rejects mismatched or stale confirmations %j", async (patch) => {
  const { observe, b, turn, offer, activate, verify } = setup();
  activate();
  Object.assign(offer, patch);
  vi.stubGlobal("fetch", async () => reply([{ op: "send", id: b.id }]));
  expect((await observe(turn)).confirmationMatched).toBe(false);
  verify();
});
it("rechecks scope after inference", async () => {
  const { observe, b, turn, offer, activate, verify } = setup();
  activate();
  vi.stubGlobal("fetch", async () => {
    offer.recipient = "other";
    return reply([{ op: "send", id: b.id }]);
  });
  expect((await observe(turn)).confirmationMatched).toBe(false);
  verify();
});
it("fails closed on unknown tasks, secrets, reordering and provider failure", async () => {
  const { observe, hidden, turn, verify } = setup();
  const request = vi
    .fn()
    .mockResolvedValueOnce(reply([{ op: "send", id: hidden.id }]))
    .mockRejectedValueOnce(Error("offline"));
  vi.stubGlobal("fetch", request);
  for (const [sequence, patch] of [
    [1, {}],
    [2, { reference: hidden.id }],
    [4, { text: "Bearer placeholder" }],
    [3, {}],
    [5, {}],
  ] as const) {
    expect(
      (await observe({ ...turn, sequence, messageId: String(sequence), ...patch })).status,
    ).toBe("escalate");
  }
  expect(request).toHaveBeenCalledTimes(2);
  verify();
});
it.skipIf(process.env.LULU_P1_LIVE !== "1")(
  "runs synthetic turns through HerderPort with Flash",
  async () => {
    const { observe, a, b, turn, activate, verify } = setup(true, true);
    const checks = [
      ["南店客流统计到哪儿了", "query", b.id],
      ["北店只统计周末", "update", a.id],
      ["把南店的统计发给我", "send", b.id],
      ["确认", "send", b.id],
      ["确认", "send", b.id],
    ];
    for (const [i, [text, op, id]] of checks.entries()) {
      if (i === 3) activate();
      const result = await observe({
        ...turn,
        messageId: String(i),
        sequence: i + 1,
        text,
        replyTo: i >= 3 ? "question" : undefined,
      });
      console.log(
        i + 1,
        result.status,
        result.proposals.map((x) => x.op),
        result.confirmationMatched,
      );
      expect.soft(result.status).toBe("observed");
      if (i < 4) expect.soft(result.proposals).toEqual([{ op, id }]);
      expect.soft(result.confirmationMatched).toBe(i === 3);
    }
    verify();
  },
  75000,
);
it.each(["send", "approve", "deny", "stop", "resume"])(
  "checks %s independently without invoking tools",
  async (op) => {
    const { observe, b, turn, activate, offer, verify } = setup();
    offer.op = op;
    activate();
    vi.stubGlobal("fetch", async () => reply([{ op, id: b.id }]));
    expect((await observe(turn)).confirmationMatched).toBe(true);
    verify();
  },
);
it("rejects extra model arguments and conditional consent", async () => {
  const { observe, b, turn, activate, verify } = setup();
  activate();
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(reply([{ op: "send", id: b.id }]))
      .mockResolvedValueOnce(reply([{ op: "send", id: b.id, recipient: "other" }])),
  );
  expect((await observe({ ...turn, text: "可以，但要换人" })).confirmationMatched).toBe(false);
  expect((await observe({ ...turn, messageId: "2", sequence: 2 })).status).toBe("escalate");
  verify();
});

function answer(value: unknown) {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      model: "deepseek-flash",
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify(value) } }],
    }),
  );
}
it.each(["send", "approve", "deny", "stop", "resume"])(
  "binds acceptance only to the host operation %s",
  async (op) => {
    const { observe, offer, activate, b, turn, verify } = setup();
    offer.op = op;
    activate();
    answer({ answer: "accept" });
    const r = await observe(turn);
    expect(r.proposals).toEqual([{ op, id: b.id }]);
    expect(r.confirmationMatched).toBe(true);
    verify();
  },
);
it.each(["确认暂停", "同意，但请换个目标", "“确认”", "确认后问我", "不同意"])(
  "does not trust an affirmative model label for %s",
  async (text) => {
    const { observe, activate, turn } = setup();
    activate();
    answer({ answer: "accept" });
    expect((await observe({ ...turn, text })).confirmationMatched).toBe(false);
  },
);
it("keeps rejection separate from task control", async () => {
  const { observe, activate, b, turn } = setup();
  activate();
  answer({ answer: "reject" });
  const r = await observe({ ...turn, text: "拒绝" });
  expect(r.proposals).toEqual([{ op: "deny", id: b.id }]);
  expect(r.confirmationMatched).toBe(false);
});
it("drops a model-supplied target on an offer answer", async () => {
  const { observe, activate, a, turn } = setup();
  activate();
  answer({ answer: "accept", id: a.id });
  expect((await observe(turn)).status).toBe("escalate");
});
it("clarifies an expired reply", async () => {
  const { observe, activate, offer, turn } = setup();
  activate();
  offer.revoked = true;
  answer({ answer: "accept" });
  const r = await observe(turn);
  expect(r.proposals).toEqual([{ op: "clarify" }]);
  expect(r.confirmationMatched).toBe(false);
});

const evidence = {
  decision: "affirm",
  operation: "send",
  unchanged: true,
  only: true,
  immediate: true,
};
function crossCheck(value: unknown, mutation = () => {}) {
  let calls = 0;
  vi.stubGlobal("fetch", async (_url: string, req: RequestInit) => {
    const checking = ++calls === 2;
    if (checking) {
      const data = JSON.parse(JSON.parse(String(req.body)).messages[1].content);
      expect(Object.keys(data).sort()).toEqual(["operation", "reply", "title"]);
      mutation();
    }
    return Response.json({
      model: "deepseek-flash",
      choices: [
        {
          finish_reason: "stop",
          message: { content: JSON.stringify(checking ? value : { answer: "accept" }) },
        },
      ],
    });
  });
  return () => calls;
}
it("checks natural consent with a separate request", async () => {
  const { observe, activate, turn, verify } = setup();
  activate();
  const calls = crossCheck(evidence);
  const r = await observe({ ...turn, text: "按原计划发吧" });
  expect(calls()).toBe(2);
  expect(r.confirmationMatched).toBe(true);
  expect(r.confirmationReview?.method).toBe("semantic");
  verify();
});
it.each([
  { unchanged: false },
  { immediate: false },
  { only: false },
  { decision: "uncertain" },
  { operation: "stop" },
  { extra: "other" },
  { immediate: "true" },
])("requests a fresh confirmation on conflicting evidence %j", async (patch) => {
  const { observe, activate, turn, verify } = setup();
  activate();
  crossCheck({ ...evidence, ...patch });
  const r = await observe({ ...turn, text: "按原计划发吧" });
  expect(r.confirmationMatched).toBe(false);
  expect(r.confirmationReview?.prompt).toContain("原确认已失效");
  const replay = await observe({ ...turn, sequence: 2, messageId: "retry" });
  expect(replay.confirmationMatched).toBe(false);
  verify();
});
it("revalidates the snapshot after a second model call", async () => {
  const { observe, activate, turn, offer } = setup();
  activate();
  crossCheck(evidence, () => {
    offer.digest = "changed";
  });
  const r = await observe({ ...turn, text: "按原计划发吧" });
  expect(r.confirmationReview?.outcome).toBe("invalid");
  expect(r.confirmationMatched).toBe(false);
});

it.each(["改为明天下午发送", "发两份", "发至外部群组", "只发摘要", "好，发送并归档"])(
  "blocks unbound arguments even when both models agree %s",
  async (text) => {
    const { observe, activate, turn, verify } = setup();
    activate();
    crossCheck(evidence);
    const r = await observe({ ...turn, text });
    expect(r.confirmationMatched).toBe(false);
    expect(r.confirmationReview?.outcome).toBe("reconfirm");
    verify();
  },
);
