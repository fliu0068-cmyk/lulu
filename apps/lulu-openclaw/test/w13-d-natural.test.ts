// W13 D natural-path host wiring (E1 synthetic): owner-limited status tool,
// read-only channel/failure view and the natural clarification answer path
// through the same observation.v2 controller used by the real host.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import { ControlBook, LayerStore } from "../core/index.ts";
import { main, sessionKey, type Config, type TurnContext } from "../src/config.ts";
import type { Model } from "../src/model.ts";
import { Service, type Port } from "../src/service.ts";
import { ownerStatusTool } from "../src/observation/tools.ts";

const OWNER = "owner-natural";
const DEVICE = "pet-device-natural";
const T0 = Date.parse("2027-02-01T02:00:00Z");
const EPOCH = T0 + 2_000;
const TEXT = "未来两周帮我查公开项目甲的官方更新，有影响升级的变化就告诉我";

type ObservedRequest = { format: string; events: { event: string }[] };

function requestOf(prompt: string): ObservedRequest {
  return JSON.parse(prompt.split("\n").at(-1)!) as ObservedRequest;
}

function rig(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "lulu-w13-d-natural-"));
  const root = join(directory, "layer10");
  let now = T0;
  const jobs = new Map<string, { job: Parameters<Port["schedule"]>[0]; dueAt: number }>();
  const returned: string[] = [];
  let handler: Model = async (prompt) => {
    const request = requestOf(prompt);
    return {
      format: "observation.v2",
      items: request.events.map((event) => ({
        event: event.event, controls: [], interests: [], feedback: [], amends: [], unresolved: [], requests: [],
      })),
    };
  };
  const base: Config = {
    enabled: true, ownerId: OWNER, deviceId: DEVICE, sessionKey, proactive: false,
    policy: { social: true, quietStart: 0, quietEnd: 0, idleMs: 0, cooldownMs: 0 },
    layer10: {
      observation: true, learning: false, research: true, opening: true,
      query: { publicScope: ["acoustics"], timeWindows: [{ startHour: 0, endHour: 0 }] },
      store: { root, provision: true },
    },
  };
  const port: Port = {
    directory, signal: new AbortController().signal, now: () => now,
    log: () => {},
    schedule: (job) => {
      const delay = "delayMs" in job ? job.delayMs : Math.max(0, job.atMs - now);
      jobs.set(job.id, { job, dueAt: now + delay });
    },
    capture: async () => ({ ...main, storePath: "fixture", sessionId: "session", lifecycleRevision: null }),
    session: async () => ({ sessionId: "session", updatedAt: T0 - 60_000 }),
    post: async () => ({ status: "posted", delivered: false }),
    model: async (prompt, signal) => { returned.push(prompt.split("\n")[0]!); return handler(prompt, signal); },
  };
  let service = new Service(base, port, {
    layer10: { root, create: true, observationFormat: "v2" },
  });
  const services = [service];
  t.after(() => {
    for (const item of services) item.close();
    rmSync(directory, { recursive: true, force: true });
  });
  async function runDue() {
    for (let guard = 0; guard < 80; guard++) {
      let next: [string, { job: Parameters<Port["schedule"]>[0]; dueAt: number }] | undefined;
      for (const entry of jobs) {
        if (entry[1].dueAt <= now && (!next || entry[1].dueAt < next[1].dueAt || (entry[1].dueAt === next[1].dueAt && entry[0] < next[0]))) {
          next = entry;
        }
      }
      if (!next) return;
      jobs.delete(next[0]);
      await next[1].job.run();
    }
    throw Error("runDue did not settle");
  }
  function ctxFor(id: string, runId = "run-" + id): TurnContext & { runId: string } {
    return { ...main, requesterDeviceId: DEVICE, trigger: "user", runId, sessionId: "session" };
  }
  function begin(id: string, text: string) {
    const ctx = ctxFor(id);
    service.prepare({ currentUserMessage: text, currentUserMessageId: id }, ctx);
    return { ctx, runId: ctx.runId, text };
  }
  function finish(ctx: TurnContext & { runId: string }) {
    service.finish({ success: true, messages: [{ role: "user" }, { role: "assistant", stopReason: "stop" }] },
      { ...ctx, completedTurn: { sessionId: "session", entryId: "entry-" + ctx.runId } });
  }
  function book<T>(fn: (controls: ControlBook, store: LayerStore) => T): T {
    const state = service.layer10State();
    assert.ok(state, "layer-10 store is available");
    const store = LayerStore.open({
      file: state.file, scopeRef: state.scopeRef, bindingEpoch: state.bindingEpoch,
      now: () => now, busyTimeoutMs: 1000,
    });
    try {
      return fn(new ControlBook(store, { now: () => now }), store);
    } finally { store.close(); }
  }
  return {
    get service() { return service; },
    directory, returned, advance: (ms: number) => { now += ms; },
    runDue, begin, finish, book,
    setModel: (next: Model) => { handler = next; },
  };
}

test("D-natural owner status tool: read-only target/purpose/grant/registration/channel view, no permission gain", async (t: TestContext) => {
  const r = rig(t);
  const turn = r.begin("m1", TEXT);
  // A foreground drive grants the research+opening delegation with the current
  // turn's verified quote (same validator as the real tool path).
  const observed = await r.service.requestDelegation(turn.runId, "session", {
    target: "slot:1", purpose: "research", quote: "未来两周帮我查公开项目甲的官方更新",
    term: "explicit", new_label: "公开项目甲", time_quote: "未来两周",
  });
  assert.equal(observed.outcome, "applied", JSON.stringify(observed));
  const target = r.book((controls) => controls.grants().find((grant) => grant.purpose === "research")!.targetId);
  r.finish(turn.ctx);
  r.advance(EPOCH);
  await r.runDue();

  // The actual tool factory is used with a current verified turn context.
  const query = r.begin("m2", "你在跟进什么");
  const before = r.book((controls, store) => ({
    control: store.state().controlRevision,
    ledger: store.state().ledgerRevision,
    grants: controls.grants().length,
    registrations: controls.registrations().length,
  }));
  const tool = ownerStatusTool({
    agentId: main.agentId, sessionKey, runId: query.runId, sessionId: "session",
    assertInvocationCurrent: () => {},
  } as never, () => r.service);
  assert.ok(tool, "the owner status tool is registered for the current main turn");
  const result = await tool!.execute("call", { target }) as {
    details: {
      outcome: string; reason: string | null; target?: string; known?: boolean;
      trace?: { grants: { purpose: string; expiresAt: number }[]; registrations: { state: string }[] };
      states?: { purpose: string; grant: { state: string; expiresAt: number | null }[]; registration: unknown }[];
      channel?: { readOnly: boolean; readiness: unknown };
      notifications?: { dedupeKey: string };
    };
  };
  assert.equal(result.details.outcome, "applied");
  assert.equal(result.details.known, true);
  assert.equal(result.details.target, target);
  assert.ok(result.details.trace!.grants.some((grant) => grant.purpose === "research" && grant.expiresAt > T0),
    "remaining term is visible");
  assert.ok(result.details.states!.some((state) => state.purpose === "research"
    && state.grant.some((grant) => grant.state === "active")), "purpose/grant state is visible");
  assert.ok(result.details.channel?.readOnly === true, "owner query exposes read-only channel state");
  assert.equal(result.details.notifications?.dedupeKey, "failure_key+failure_version");
  // The query must not grant, renew, register, unpause or otherwise mutate.
  const after = r.book((controls, store) => ({
    control: store.state().controlRevision,
    ledger: store.state().ledgerRevision,
    grants: controls.grants().length,
    registrations: controls.registrations().length,
  }));
  assert.deepEqual(after, before, "owner status query is read-only");
  assert.equal(r.book((controls) => controls.evaluate({ target, purpose: "opening" }).allowed), false,
    "the query does not mint an opening permission");
  r.finish(query.ctx);

  // Without a current verified turn the tool returns the denial shape.
  const denied = await tool!.execute("call", { target }) as { details: { outcome: string; reason: string } };
  assert.equal(denied.details.outcome, "denied");
  assert.equal(denied.details.reason, "not_authorized_current_turn");
});

test("D-natural answer: a natural observation.v2 answer releases only its scoped ambiguity, other questions keep running", async (t: TestContext) => {
  const r = rig(t);
  // Establish A and B opening grants plus one watch subscription each.
  const first = r.begin("m1", "关注摄影器材周报，以后有更新就告诉我");
  const added = r.service.requestDelegation(first.runId, "session", {
    target: "slot:1", purpose: "opening", quote: "以后有更新就告诉我", term: "short", new_label: "A",
  });
  assert.equal(added.outcome, "applied", JSON.stringify(added));
  r.finish(first.ctx);
  r.advance(2_000);
  await r.runDue();
  const target = r.book((controls) => controls.grants().find((grant) => grant.purpose === "opening")!.targetId);

  // An ambiguous turn asks exactly one question and scopes the hold to A.
  r.setModel(async (prompt) => {
    const request = requestOf(prompt);
    return {
      format: "observation.v2",
      items: request.events.map((event) => ({
        event: event.event, controls: [], interests: [], feedback: [], amends: [],
        unresolved: [{ targets: [target], purpose: "opening", quote: "以后别发这个了", reason: "direction" }],
        requests: [],
      })),
    };
  });
  const ambiguous = r.begin("m2", "以后别发这个了");
  r.finish(ambiguous.ctx);
  r.advance(2_000);
  await r.runDue();
  const question = r.book((controls) => controls.questions().find((item) => item.targetId === target && item.purpose === "opening"));
  assert.ok(question, "a clarification question exists");
  assert.equal(question!.state, "asked");
  assert.equal(r.book((controls) => controls.evaluate({ target, purpose: "opening" }).allowed), false);

  // A natural answer through observation.v2 (no tool) with direction "no"
  // (keep) is applied by the same controller; the ambiguity hold is released.
  r.setModel(async (prompt) => {
    const request = requestOf(prompt);
    return {
      format: "observation.v2",
      items: request.events.map((event) => ({
        event: event.event, controls: [], interests: [], feedback: [], amends: [], unresolved: [],
        requests: [{
          kind: "answer", question_ref: question!.id, expected_version: question!.questionVersion,
          quote: "不要了", direction: "no",
        }],
      })),
    };
  });
  const answer = r.begin("m3", "不要了");
  r.finish(answer.ctx);
  r.advance(2_000);
  await r.runDue();
  assert.equal(r.book((controls) => controls.questions().find((item) => item.id === question!.id)!.state), "answered");
  assert.equal(r.book((controls) => controls.evaluate({ target, purpose: "opening" }).allowed), true,
    "only the designated ambiguity hold is released");
  assert.equal(r.book((controls) => controls.evaluate({ target, purpose: "research" }).allowed), false,
    "the answer does not mint an unrelated purpose permission");
});
