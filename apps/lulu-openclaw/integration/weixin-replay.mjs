// Offline projection of synthetic direct messages through installed channel and host code.
// Run with: node apps/lulu-openclaw/integration/weixin-replay.mjs [--native-only]
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import net from "node:net";
import { tmpdir } from "node:os";

const apps = resolve(import.meta.dirname, "../..");
const modules = join(apps, "lulu-openclaw/node_modules");
const wx = join(modules, "@tencent-weixin/openclaw-weixin");
const oc = join(modules, "openclaw");
const dist = join(oc, "dist");
const file = (path) => readFileSync(path, "utf8");
const metadata = path => JSON.parse(file(join(path, "package.json")));
assert.equal(metadata(wx).version, "2.4.10");
assert.equal(metadata(oc).version, "2026.12.23");

if (process.argv[2] !== "isolated-child") {
  const home = mkdtempDisposableSync(join(tmpdir(), "lulu-weixin-offline-"));
  try {
    const cmd = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "isolated-child", ...process.argv.slice(2)], {
      stdio: "inherit", cwd: home.path, timeout: 45_000,
      env: {
        HOME: home.path, TMPDIR: home.path, OPENCLAW_STATE_DIR: home.path,
        OPENCLAW_HOME: home.path, OPENCLAW_CONFIG_PATH: join(home.path, "config.json"),
        OPENCLAW_LOG_LEVEL: "fatal", OPENCLAW_DISABLE_BONJOUR: "1",
      },
    });
    process.exitCode = cmd.status ?? 1;
  } finally { home.remove(); }
} else {
  await replay();
}

async function replay() {
  const state = process.env.OPENCLAW_STATE_DIR;
  assert.ok(realpathSync(state) === process.cwd() && state === process.env.HOME && state === process.env.OPENCLAW_HOME &&
    /^lulu-weixin-offline-[a-zA-Z0-9]{6}$/.test(basename(state)),
  "Only use the temporary state provided by this fixture.");
  let network = 0;
  const offline = () => { network++; throw Error("Offline replay made a network attempt."); };
  globalThis.fetch = offline;
  net.Socket.prototype.connect = offline;
  net.Server.prototype.listen = offline;
  const load = path => import(pathToFileURL(path).href);
  const sdk = file => load(join(dist, file));
  const { processOneMessage } = await load(join(wx, "dist/src/messaging/process-message.js"));
  const { o: resolveAgentRoute } = await sdk("resolve-route-Bel19VKq.mjs");
  const { n: finalizeInboundContext } = await sdk("inbound-context-DMgLx35k.mjs");
  const { n: deriveInboundMessageHookContext } = await sdk("message-hook-mappers-Bfcg8Rvp.mjs");
  const { t: buildEmbeddedRunContext } = await sdk("agent-runner-utils-gHNMBT92.mjs");
  const { t: buildEmbeddedAgentHookContext } = await sdk("agent-hook-context-CVWa9mq4.mjs");
  const { t: resolveReplyRunTrigger } = await sdk("reply-turn-kind-CNXw3X4s.mjs");
  const { a: resolvePromptBuildHookResult } = await sdk("attempt-prompt-helpers-BrTsErbD.mjs");
  const { t: awaitAgentHarnessAgentEndHook } = await sdk("lifecycle-hook-helpers-XoAH3XXo.mjs");
  const { t: createHookRunner } = await sdk("hooks-eupZ-RVj.mjs");
  const hookRunner = handlers => createHookRunner({
    typedHooks: Object.entries(handlers).map(([hookName, handler]) =>
      ({ pluginId: "lulu", hookName, handler, source: "synthetic-registration" })),
  }, { catchErrors: false });
  const nativeOnly = process.argv.includes("--native-only");
  const { Service } = await load(join(apps, "lulu-openclaw/src/service.ts"));
  const { ownerSource } = await load(join(apps, "lulu-openclaw/src/config.ts"));
  const bridge = nativeOnly ? undefined : await load(join(apps, "lulu-weixin/bridge.mjs"));
  const channel = "openclaw-weixin", senderId = "fixture-owner@im.wechat", accountId = "fixture-im-bot";
  const selected = { channel, accountId, senderId };
  const cfg = {
    session: { dmScope: "main" }, agents: { entries: { main: { name: "Lulu" } } },
    channels: { [channel]: { enabled: true } },
  };
  const creds = join(state, "credentials");
  mkdirSync(creds, { mode: 0o700 });
  writeFileSync(join(creds, channel + "-" + accountId + "-allowFrom.json"),
    JSON.stringify({ version: 1, allowFrom: [senderId] }), { mode: 0o600 });
  const sessionKey = "agent:main:main";
  const lulu = { enabled: true, ownerId: "fixture-owner", sessionKey, proactive: true, weixin: selected };
  const raw = {
    from_user_id: senderId, message_id: "7321215900123456789", create_time_ms: Date.now(),
    item_list: [{ type: 1, text_item: { text: "请关注北极星论文。" } }],
  };
  const next = { ...raw, message_id: "7321215900123456790",
    item_list: [{ type: 1, text_item: { text: "这次只聊论文的方法。" },
      ref_msg: { svr_id: raw.message_id, message_item: { type: 1, text_item: { text: "请停止跟进所有论文。" } } },
    }] };
  const whole = { accountId, senderId };
  const rows = [];
  let counter = 0;

  // Run the published channel's own ingress, owner authorization and progress run-ID creation.
  // Instead of starting a poller or calling a model, collect the outgoing dispatch arguments.
  async function inbound(full, adapt = true, binding = whole) {
    const calls = [], recorded = [];
    const runtime = {
      commands: { shouldComputeCommandAuthorized: () => false },
      routing: { resolveAgentRoute },
      session: {
        resolveStorePath: () => join(state, "unused"),
        recordInboundSession: async (params) => { recorded.push(params); },
      },
      reply: {
        finalizeInboundContext, resolveHumanDelayConfig: () => ({}),
        createReplyDispatcherWithTyping: () => ({ dispatcher: {}, replyOptions: {}, markDispatchIdle() {} }),
        withReplyDispatcher: async ({ run }) => run(),
        dispatchReplyFromConfig: async (params) => { calls.push(params); },
      },
    };
    const bound = adapt ? bridge.bindWeixinRuntime(runtime, binding) : runtime;
    await processOneMessage(full, {
      accountId, config: cfg, channelRuntime: bound, log() {},
      errLog() { throw Error("Unexpected error in the offline channel projection."); },
    });
    if (!calls.length) {
      assert.equal(recorded.length, 0);
      return;
    }
    assert.equal(calls.length, 1);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].updateLastRoute.to, full.from_user_id);
    const { ctx, replyOptions } = calls[0];
    assert.equal(ctx.SessionKey, sessionKey);
    assert.equal(ctx.MessageSidFull, full.message_id);
    assert.ok(replyOptions.runId && replyOptions.runId !== ctx.MessageSidFull);
    assert.equal(runtime.reply.finalizeInboundContext, finalizeInboundContext);
    return { ctx, runId: replyOptions.runId };
  }

  // The dispatching closure is internal. Assert the precise call site and project its fields.
  // This intentionally stops short of dispatchReplyFromConfig and model execution.
  const dispatch = file(join(dist, "dispatch-from-config-ibF2av-t.mjs"));
  assert.ok(dispatch.includes("messageId:r.messageId,sessionKey:t,senderId:r.senderId"));
  assert.ok(dispatch.includes("content:r.content,body:r.bodyForAgent??r.body,channel:r.channelId,isGroup:r.isGroup"));
  assert.ok(dispatch.includes("channelId:r.channelId,accountId:r.accountId,conversationId:e.hookState.inboundClaimContext.conversationId"));
  assert.ok(file(join(dist, "get-reply-DD7sJKL8.mjs")).includes("channelContext:H.ChannelContext??U.ChannelContext"));
  const { c: toPluginInboundClaimPair } = await sdk("message-hook-mappers-Bfcg8Rvp.mjs");
  async function projectBeforeDispatch(service, entry) {
    const { ctx } = entry;
    const h = deriveInboundMessageHookContext(ctx, { messageId: ctx.MessageSidFull ?? ctx.MessageSid });
    const pair = toPluginInboundClaimPair(h, { commandAuthorized: ctx.CommandAuthorized });
    const common = {
      messageId: h.messageId, sessionKey: ctx.SessionKey, senderId: h.senderId,
      replyToId: h.replyToId, replyToIdFull: h.replyToIdFull, replyToBody: h.replyToBody,
      replyToSender: h.replyToSender, replyToIsQuote: h.replyToIsQuote,
    };
    const event = { ...common, content: h.content, body: h.bodyForAgent ?? h.body, channel: h.channelId,
      isGroup: h.isGroup, timestamp: h.timestamp };
    const hookContext = { ...common, channelId: h.channelId, accountId: h.accountId,
      conversationId: pair.context.conversationId };
    let dispatched = false;
    await hookRunner({ before_dispatch: (payload, context) => {
      dispatched = true;
      service.stage(payload, context);
    } }).runBeforeDispatch(event, hookContext);
    assert.equal(dispatched, true);
    return { event, hookContext };
  }

  // Simulated scheduler, session generation and successful model completion. The actual
  // Lulu implementation handles staging, preparation, eligibility, completion and review.
  function rig() {
    const directory = join(state, "case-" + ++counter);
    mkdirSync(directory, { mode: 0o700 });
    const jobs = new Map(), observations = [], logs = [];
    const sessionId = "fixture-session-" + counter;
    const current = { sessionKey, sessionId, agentId: "main", storePath: "fixture", lifecycleRevision: null };
    const service = new Service(lulu, {
      directory, now: Date.now, signal: new AbortController().signal,
      capture: async () => current, session: async () => current,
      log: value => logs.push(value), schedule: job => jobs.set(job.id, job),
      model: async prompt => {
        assert.ok(prompt.startsWith("LULU_OBSERVE"));
        observations.push(JSON.parse(prompt.split("\n").at(-1)).statement);
        return { changes: [] };
      },
      post: async () => { throw Error("Unexpected publication"); },
    });
    async function drain() {
      for (const [id, job] of jobs) if (id.startsWith("lulu-observe:")) {
        jobs.delete(id);
        await job.run();
      }
    }
    return { service, observations, logs, drain, sessionId };
  }

  async function execute(scenario, entry, options = {}) {
    const { service, sessionId } = scenario;
    const { ctx, runId } = entry;
    const stage = options.stage ?? await projectBeforeDispatch(service, entry);
    const run = { sessionId, sessionKey, agentId: "main", config: cfg,
      workspaceDir: state, sessionFile: join(state, "unused"), channelContext: ctx.ChannelContext };
    const execution = buildEmbeddedRunContext({ run, sessionCtx: ctx });
    const trigger = resolveReplyRunTrigger({ followupRun: { run } });
    const context = buildEmbeddedAgentHookContext({ ...execution, runId, trigger }, "main");
    const hook = options.modify ? options.modify(context) : context;
    let promptCtx, endCtx, allowed, accepted;
    const runner = hookRunner({
      before_prompt_build: async (event, current) => {
        promptCtx = current;
        assert.equal(event.currentUserMessage, undefined);
        assert.equal(event.currentUserMessageId, undefined);
        return service.prepare(event, current);
      },
      agent_end: async (event, current) => {
        endCtx = current;
        service.finish(event, current);
      },
    });
    await resolvePromptBuildHookResult({
      prompt: "synthetic system context, never the owner statement", messages: [], config: cfg, hookCtx: hook, hookRunner: runner,
    });
    assert.ok(promptCtx);
    accepted = ownerSource(lulu, promptCtx);
    allowed = service.allowed(runId, sessionId);
    const completedTurn = { sessionId, entryId: "synthetic-anchor-" + runId };
    const final = { ...hook, completedTurn, ...options.endOverride };
    await awaitAgentHarnessAgentEndHook({
      event: { success: true, messages: [{ role: "user" }, { role: "assistant", stopReason: "stop" }] },
      ctx: final, hookRunner: runner,
    });
    assert.ok(endCtx);
    assert.equal(service.allowed(runId, sessionId), false);
    await scenario.drain();
    rows.push({ name: options.name, hasDispatchSender: !!stage.hookContext.senderId,
      hasPromptSender: !!promptCtx.senderId, hasPromptId: !!promptCtx.channelContext?.chat?.luluMessageId,
      hasEndSender: !!endCtx.senderId, hasEndId: !!endCtx.channelContext?.chat?.luluMessageId,
      matched: accepted ?? null, allowed, observations: scenario.observations.length });
    return { stage, promptCtx, endCtx, allowed, accepted };
  }

  const original = await inbound(raw, false);
  const stranger = { ...raw, from_user_id: "not-selected@im.wechat" };
  assert.equal(await inbound(stranger, false), undefined);
  const base = rig();
  try {
    const x = await execute(base, original, { name: "native-channel" });
    assert.equal(original.ctx.From, senderId);
    assert.equal(original.ctx.SenderId, undefined);
    assert.equal(x.stage.hookContext.conversationId, senderId);
    assert.equal(x.stage.hookContext.messageId, raw.message_id);
    assert.equal(x.stage.hookContext.senderId, undefined);
    for (const c of [x.promptCtx, x.endCtx]) {
      assert.equal(c.senderId, undefined);
      assert.equal(c.chatId, senderId);
      assert.equal(c.sessionKey, sessionKey);
      assert.equal(c.channel, channel);
      assert.equal(c.accountId, accountId);
      assert.equal(c.trigger, "user");
      assert.equal(c.runId, original.runId);
      assert.equal(c.channelContext?.sender?.id, undefined);
      assert.equal(c.channelContext?.chat?.luluMessageId, undefined);
      assert.notEqual(c.runId, raw.message_id);
    }
    assert.equal(x.allowed, false);
    assert.equal(x.accepted, undefined);
    assert.deepEqual(base.observations, []);
  } finally { base.service.close(); }

  if (!nativeOnly) await adapted();
  assert.equal(network, 0);
  console.log(JSON.stringify({ channel: "2.4.10", openclaw: "2026.12.23", networkAttempts: network,
    rejectedStranger: true, cases: rows.map(row => row.name) }));

  async function adapted() {
    assert.equal(await inbound(stranger), undefined);
    const first = await inbound(raw), second = await inbound(next);
    const pair = rig();
    try {
      const staged = await Promise.all([first, second].map(entry => projectBeforeDispatch(pair.service, entry)));
      assert.equal(staged[1].event.content, next.item_list[0].text_item.text);
      assert.equal(staged[1].event.replyToBody, next.item_list[0].ref_msg.message_item.text_item.text);
      assert.equal(staged[1].event.replyToIsQuote, true);
      for (const [i, entry] of [first, second].entries()) {
        const x = await execute(pair, entry, { stage: staged[i], name: i ? "follow-up-with-quote" : "first" });
        assert.equal(x.accepted, "weixin");
        assert.equal(x.allowed, true);
        for (const context of [x.promptCtx, x.endCtx]) {
          assert.equal(context.senderId, senderId);
          assert.equal(context.chatId, senderId);
          assert.equal(context.accountId, accountId);
          assert.equal(context.runId, entry.runId);
          assert.equal(context.channelContext.chat.luluMessageId, entry.ctx.MessageSidFull);
          assert.equal(context.trigger, "user");
        }
      }
      assert.deepEqual(pair.observations, [raw.item_list[0].text_item.text, next.item_list[0].text_item.text]);
      const replayed = await execute(pair, await inbound(raw), { name: "duplicate-platform-id" });
      assert.equal(replayed.allowed, false);
      assert.equal(pair.observations.length, 2);
    } finally { pair.service.close(); }

    const cases = [
      ["wrong-id", c => ({ ...c, channelContext: { ...c.channelContext, chat: {
        ...c.channelContext.chat, luluMessageId: "9999999999999999999" } } })],
      ["missing-id", c => ({ ...c, channelContext: undefined })],
      ["wrong-account", c => ({ ...c, accountId: "other-im-bot" })],
      ["wrong-sender", c => ({ ...c, senderId: stranger.from_user_id })],
      ["background", c => ({ ...c, trigger: "cron" })],
      ["other-session", c => ({ ...c, sessionKey: "agent:other:main" })],
    ];
    for (const [name, modify] of cases) {
      const test = rig();
      try {
        const result = await execute(test, first, { name, modify });
        assert.equal(result.allowed, false, name);
        assert.deepEqual(test.observations, [], name);
      } finally { test.service.close(); }
    }
    for (const [name, endOverride] of [
      ["end-account-changed", { accountId: "other-im-bot" }],
      ["end-platform-id-changed", { channelContext: first.ctx.ChannelContext }],
      ["end-platform-id-omitted", { channelContext: undefined }],
      ["end-transcript-anchor-changed", { completedTurn: { sessionId: "other", entryId: "other" } }],
    ]) {
      const test = rig();
      try {
        const { allowed } = await execute(test, second, { name, endOverride });
        assert.equal(allowed, true, name);
        assert.deepEqual(test.observations, [], name);
      } finally { test.service.close(); }
    }
    // A second prompt cannot reuse the first turn's already-consumed provider ID.
    const successive = rig();
    try {
      const one = await execute(successive, first, { name: "initial-eligible-turn" });
      assert.equal(one.allowed, true);
      const two = await execute(successive, second, {
        name: "follow-up-reuses-previous-id", modify: c => ({ ...c, channelContext: first.ctx.ChannelContext }),
      });
      assert.equal(two.allowed, false);
      assert.deepEqual(successive.observations, [raw.item_list[0].text_item.text]);
    } finally { successive.service.close(); }
    // No trusted ID means no observation. The random local MessageSid cannot stand in for one.
    const absent = rig();
    try {
      const missing = await inbound({ ...raw, message_id: undefined });
      assert.ok(missing.ctx.MessageSid);
      const x = await execute(absent, missing, { name: "local-only-id" });
      assert.equal(x.allowed, false);
      assert.deepEqual(absent.observations, []);
    } finally { absent.service.close(); }
    await assert.rejects(inbound(raw, true, { ...whole, accountId: "other-im-bot" }), /unbound Weixin/);
    await assert.rejects(inbound(raw, true, { ...whole, senderId: stranger.from_user_id }), /unbound Weixin/);
  }
}
