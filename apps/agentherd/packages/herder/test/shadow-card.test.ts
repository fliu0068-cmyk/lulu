import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { createObserver } from "../src/weixin-shadow.ts";
import { task } from "./helpers.ts";

const dbs: DatabaseSync[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const db of dbs.splice(0)) db.close();
});
async function setup(op = "send") {
  const state = new DatabaseSync(":memory:");
  dbs.push(state);
  const owner = "user",
    binding = "one",
    item = task("id", "synthetic");
  const p = {
    owner,
    binding,
    id: "q",
    task: item.id,
    version: item.updatedAt,
    op,
    recipient: "self",
    scope: "single",
    digest: "v1",
    artifact: "test.pdf",
    delivered: true,
    revoked: false,
    ambiguous: false,
    epoch: 1,
    issued: Date.now() - 1000,
  };
  const start = () =>
    createObserver(
      { state, owner, binding, key: () => "offline", currentOffer: () => p, visible: () => true },
      () => [item],
      () => false,
    );
  const observe = start();
  vi.stubGlobal("fetch", async () =>
    Response.json({
      model: "deepseek-flash",
      choices: [{ finish_reason: "stop", message: { content: '{"answer":"unclear"}' } }],
    }),
  );
  const turn = { owner, binding, messageId: "m", sequence: 1, text: "?", replyTo: p.id };
  const r = await observe(turn);
  if (!r.card) throw Error("missing card");
  expect(r.confirmationMatched).toBe(false);
  const event = {
    owner,
    binding,
    source: "owner-ui" as const,
    authenticated: true,
    delivered: true,
    card: r.card,
    choice: "confirm" as const,
  };
  return { event, p, item, observe, start, turn };
}
it.each(["send", "approve", "deny", "stop", "resume"])(
  "consumes %s once across instances",
  async (op) => {
    const { event, start, observe } = await setup(op);
    expect(start().choose(event)).toMatchObject({
      confirmationMatched: true,
      operation: op,
      task: "id",
    });
    expect(observe.choose(event).confirmationMatched).toBe(false);
  },
);
it.each(["edit", "cancel"] as const)("invalidates on %s", async (choice) => {
  const { event, observe } = await setup();
  expect(observe.choose({ ...event, choice })).toMatchObject({
    status: choice,
    confirmationMatched: false,
  });
  expect(observe.choose(event).confirmationMatched).toBe(false);
});
it.each([{ owner: "x" }, { binding: "x" }, { authenticated: false }, { delivered: false }])(
  "requires host evidence %j",
  async (patch) => {
    const { event, observe } = await setup();
    expect(observe.choose({ ...event, ...patch }).confirmationMatched).toBe(false);
  },
);
it.each([
  { recipient: "other" },
  { artifact: "second" },
  { digest: "changed" },
  { scope: "more" },
  { issued: 0 },
  { epoch: 2 },
  { revoked: true },
  { task: "another" },
  { version: "later" },
  { op: "stop" },
  { ambiguous: true },
  { id: "replacement" },
])("checks live values %j", async (patch) => {
  const { p, event, observe } = await setup();
  Object.assign(p, patch);
  expect(observe.choose(event).confirmationMatched).toBe(false);
});
it("rejects a modified display and burns the nonce", async () => {
  const { event, observe } = await setup();
  expect(
    observe.choose({ ...event, card: { ...event.card, recipient: "changed" } }).confirmationMatched,
  ).toBe(false);
  expect(observe.choose(event).confirmationMatched).toBe(false);
});
it("invalidates an old card after an intervening message", async () => {
  const { turn, event, observe } = await setup();
  await observe({ ...turn, sequence: 2, messageId: "two", text: "confirm" });
  expect(observe.choose(event).confirmationMatched).toBe(false);
});
it("checks live task title", async () => {
  const { event, item, observe } = await setup();
  item.title = "changed";
  expect(observe.choose(event).confirmationMatched).toBe(false);
});
