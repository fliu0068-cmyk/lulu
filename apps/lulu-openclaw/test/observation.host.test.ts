import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { register } from "../index.ts";
import { main, type Config } from "../src/config.ts";
import { version } from "../src/config.ts";

const EPOCH = Date.parse("2027-01-04T02:00:00.000Z");
const DEVICE = "pet-host";
const generation = { ...main, storePath: "fixture", sessionId: "session", lifecycleRevision: null };
const pluginConfig: Config = {
  enabled: true, ownerId: "owner-host", deviceId: DEVICE, sessionKey: main.sessionKey, proactive: true,
  policy: { social: true, quietStart: 0, quietEnd: 0, idleMs: 0, cooldownMs: 0 },
};
const success = { success: true, messages: [{ role: "user" }, { role: "assistant", stopReason: "stop" }] };
const ENV_KEYS = ["LULU_LAYER10", "LULU_LAYER10_STORE_DIR", "LULU_LAYER10_PROVISION", "LULU_SERVICE_READY"] as const;

function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
  for (const key of ENV_KEYS) {
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

type Scheduled = { job: { id: string; delayMs?: number; atMs?: number; run: () => Promise<void> }; dueAt: number };

function hostRig(t: TestContext, envForLayer?: (layerDir: string) => Partial<Record<(typeof ENV_KEYS)[number], string>>) {
  const directory = mkdtempSync(join(tmpdir(), "lulu-prb-host-"));
  const stateDir = join(directory, "state");
  const layerDir = join(directory, "layer10-env");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(layerDir, { recursive: true });
  if (envForLayer) setEnv(envForLayer(layerDir));
  let now = EPOCH;
  const jobs = new Map<string, Scheduled>();
  const calls: string[] = [];
  const logs: string[] = [];
  const posts: unknown[] = [];
  const hooks = new Map<string, ((event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown)[]>();
  const services = new Map<string, { start: (input: Record<string, unknown>) => void; stop: () => void }>();
  const api = {
    pluginConfig,
    registrationMode: "full",
    config: {},
    logger: {
      info: (line: string) => logs.push(String(line)),
      warn: (line: string) => logs.push("WARN:" + String(line)),
    },
    runtime: {
      version,
      nodes: {},
      webSearch: {
        search: async () => {
          throw Error("synthetic test must not search the web");
        },
      },
      system: {
        captureSessionGeneration: async () => generation,
        postSessionNotice: async (params: unknown) => {
          posts.push(params);
          return { status: "posted", delivered: false };
        },
      },
      agent: {
        session: { getSessionEntryAsync: async () => ({ sessionId: "session", updatedAt: EPOCH }) },
      },
      modelConfig: {
        resolveDefaultModelForAgent: () => ({ provider: "fixture", model: "fixture" }),
      },
      llm: {
        complete: async (request: { messages: { content: unknown }[] }) => {
          const prompt = String(request.messages.at(-1)?.content ?? "");
          calls.push(prompt.split("\n")[0]!);
          const text = prompt.startsWith("LULU_OBSERVE")
            ? JSON.stringify({ changes: [] })
            : JSON.stringify({ format: "observation.v1", items: [] });
          return {
            agentId: "main", model: "fixture", provider: "fixture", stopReason: "stop",
            execution: { mode: "direct-provider" }, text,
          };
        },
      },
    },
    registerTool: () => { /* tools are not exercised by this host isolation check */ },
    registerService: (registration: { id: string; start: (input: Record<string, unknown>) => void; stop: () => void }) => {
      services.set(registration.id, registration);
    },
    on: (name: string, callback: (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown) => {
      const list = hooks.get(name) ?? [];
      list.push(callback);
      hooks.set(name, list);
    },
  };
  register(api as unknown as Parameters<typeof register>[0]);
  const lulu = services.get("lulu");
  assert.ok(lulu, "ordinary plugin registration must expose the lulu service");
  const abort = new AbortController();
  lulu.start({
    stateDir,
    logger: api.logger,
    scheduler: {
      signal: abort.signal,
      now: () => now,
      schedule: (job: { id: string; delayMs?: number; atMs?: number; run: () => Promise<void> }) => {
        const delay = job.delayMs ?? Math.max(0, (job.atMs ?? now) - now);
        jobs.set(job.id, { job, dueAt: now + delay });
      },
    },
  });
  t.after(() => {
    abort.abort();
    try { lulu.stop(); } catch { /* already stopped */ }
    rmSync(directory, { recursive: true, force: true });
  });

  async function emit(name: string, event: Record<string, unknown>, ctx: Record<string, unknown>) {
    for (const callback of hooks.get(name) ?? []) await callback(event, ctx);
  }
  async function runDue() {
    for (let guard = 0; guard < 20; guard += 1) {
      const next = [...jobs].filter(([, item]) => item.dueAt <= now).sort((a, b) => a[1].dueAt - b[1].dueAt)[0];
      if (!next) return;
      jobs.delete(next[0]);
      await next[1].job.run();
      if (next[1].job.id.startsWith("lulu-observe:")) {
        // The preview observation's all-duplicate test uses the same model call
        // path and must still be the only observation for this turn.
        now += 2_000;
      } else {
        now += 2_000;
      }
    }
    throw Error("host jobs did not settle");
  }
  async function turn() {
    const ctx = { ...main, requesterDeviceId: DEVICE, trigger: "user", runId: "run-host-1", sessionId: "session" };
    const event = { currentUserMessage: "随便聊聊", currentUserMessageId: "host-msg-1" };
    await emit("before_prompt_build", event, ctx);
    await emit("agent_end", success, { ...ctx, completedTurn: { sessionId: "session", entryId: "entry-host-1" } });
  }
  return { dir: directory, layerDir, stateDir, jobs, calls, logs, posts, turn, runDue };
}

test("PR166 ordinary host ignores residual layer-10 env and keeps preview chat/observation unchanged", async (t) => {
  const previous = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const cases: { name: string; env: Partial<Record<(typeof ENV_KEYS)[number], string>> }[] = [
    { name: "legacy-config", env: {} },
    { name: "store-dir-only", env: { LULU_LAYER10_STORE_DIR: "LAYER_DIR" } },
    { name: "explicit-off-with-dir", env: { LULU_LAYER10: "0", LULU_LAYER10_STORE_DIR: "LAYER_DIR" } },
    { name: "residual-provision-with-dir", env: { LULU_LAYER10_STORE_DIR: "LAYER_DIR", LULU_LAYER10_PROVISION: "1" } },
    {
      name: "legacy-switch-and-provision",
      env: { LULU_LAYER10: "1", LULU_LAYER10_STORE_DIR: "LAYER_DIR", LULU_LAYER10_PROVISION: "1" },
    },
  ];
  for (const entry of cases) {
    const rig = hostRig(t, (layerDir) =>
      Object.fromEntries(Object.entries(entry.env).map(([key, value]) => [key, value === "LAYER_DIR" ? layerDir : value])));
    await rig.turn();
    await rig.runDue();
    assert.deepEqual(rig.calls, ["LULU_OBSERVE"], entry.name + ": ordinary host still uses the preview classifier once");
    assert.equal(rig.posts.length, 0, entry.name + ": no delivery is attempted");
    assert.deepEqual(readdirSync(rig.layerDir), [], entry.name + ": no layer-10 store is opened or created");
    assert.equal(rig.logs.some((line) => line.includes("layer10")), false,
      entry.name + ": no layer-10 capability log is emitted");
  }
});
