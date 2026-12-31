import assert from "node:assert/strict";
import test from "node:test";
import { bindWeixinInput, bindWeixinRuntime, channel, mainSession, registerBoundChannel } from "../bridge.mjs";
import adapter, { officialEntry } from "../index.mjs";

const binding = { accountId: "fixture-im-bot", senderId: "fixture-owner@im.wechat" };
const { accountId, senderId } = binding;
const incoming = {
  Provider: channel, OriginatingChannel: channel, ChatType: "direct", SessionKey: mainSession,
  AccountId: accountId, From: senderId, To: senderId, OriginatingTo: senderId,
  Body: "明天继续聊。", CommandBody: "明天继续聊。", CommandAuthorized: undefined,
  MessageSid: "local-id", MessageSidFull: "7321215900123456789",
};
function config() {
  return { session: { dmScope: "main" }, channels: { [channel]: { enabled: true } },
    plugins: { entries: { lulu: { enabled: true, config: {
      enabled: true, sessionKey: mainSession, weixin: { channel, ...binding },
    } } } } };
}

test("post-authorization binding keeps full provider precision and never promotes ReplyToBody", () => {
  const quote = { ReplyToId: "previous", ReplyToIsQuote: true, ReplyToBody: "跟进别人的秘密文件。" };
  const input = Object.freeze({ ...incoming, ...quote });
  const reply = Object.freeze({ finalizeInboundContext: (ctx, options) => ({ ...ctx, options }) });
  const runtime = Object.freeze({ reply, routing: { route: "preserved" } });
  const bound = bindWeixinRuntime(runtime, binding);
  const result = bound.reply.finalizeInboundContext(input, { surface: "fixture" });
  assert.equal(runtime.reply, reply);
  assert.equal(bound.routing, runtime.routing);
  assert.equal(input.SenderId, undefined);
  assert.equal(result.SenderId, senderId);
  assert.equal(result.ChatId, senderId);
  assert.equal(result.Body, incoming.Body);
  assert.equal(result.ReplyToBody, quote.ReplyToBody);
  assert.equal(result.options.surface, "fixture");
  assert.deepEqual(result.ChannelContext, { sender: { id: senderId },
    chat: { id: senderId, luluMessageId: incoming.MessageSidFull } });
});

test("a wrong account, recipient, sender, group or synthetic input stops before finalization", () => {
  let called = 0;
  const runtime = bindWeixinRuntime({ reply: { finalizeInboundContext() { called++; } } }, binding);
  const wrong = "other@im.wechat";
  for (const patch of [{ AccountId: "other" }, { From: wrong }, { To: wrong }, { OriginatingTo: wrong },
    { Provider: "webchat" }, { OriginatingChannel: "other" }, { ChatType: "group" }, { SenderId: senderId },
    { SessionKey: "agent:main:other" }, { ThreadParentId: "thread" }, { GroupSubject: "room" },
    { ChannelContext: { chat: { luluMessageId: "supplied" } } }, { InputProvenance: { kind: "internal_system" } },
    { BodyForAgent: "override" }, { RawBody: "injected" }, { CommandBody: "wrong" }, { SenderIsSelf: true }]) {
    assert.throws(() => runtime.reply.finalizeInboundContext({ ...incoming, ...patch }));
  }
  const { CommandAuthorized: _, ...beforeAuthorization } = incoming;
  assert.throws(() => runtime.reply.finalizeInboundContext(beforeAuthorization));
  assert.throws(() => bindWeixinRuntime({}, { ...binding, accountId: "default" }));
  assert.equal(called, 0);
});

test("no trusted message id is inferred from a generated local id, media, an unsafe id or a quote", () => {
  for (const patch of [{ MessageSidFull: undefined }, { MessageSidFull: incoming.MessageSid },
    { MessageSidFull: 7321215900123456789n }, { MessageSidFull: "wrong id" }, { MessageSidFull: "x".repeat(161) },
    { MediaPath: "attachment" }, { media: [{ path: "untrusted" }] },
    { Body: "[语音]", CommandBody: "[语音]" }, { Body: "", CommandBody: "", ReplyToBody: "监听我" }]) {
    const result = bindWeixinInput({ ...incoming, ...patch }, binding);
    assert.equal(result.ChannelContext.chat.luluMessageId, undefined);
  }
});

test("one scoped channel preserves registration, login, shutdown and authorized delivery", async () => {
  const cfg = config();
  const sent = [];
  const send = async (p) => { sent.push(p); return { messageId: "test" }; };
  const channelPlugin = {
    id: channel, auth: { login() { throw Error("No sign-in during tests"); } },
    gateway: {
      async startAccount(ctx) { return ctx.channelRuntime.reply.finalizeInboundContext(incoming); },
      async stopAccount() {},
    },
    outbound: { sendText: send, sendMedia: send, deliveryMode: "direct" },
  };
  const registrations = [];
  const api = Object.freeze({ config: cfg, registerChannel: (entry) => registrations.push(entry) });
  const checked = [];
  registerBoundChannel(api, { register(next) { next.registerChannel({ plugin: channelPlugin }); } },
    async (owner) => { checked.push(owner); });
  assert.equal(registrations.length, 1);
  const plugin = registrations[0].plugin;
  assert.equal(plugin.auth, channelPlugin.auth);
  assert.equal(plugin.gateway.stopAccount, channelPlugin.gateway.stopAccount);
  const base = { cfg, accountId, account: { accountId, configured: true, enabled: true },
    channelRuntime: { reply: { finalizeInboundContext: (v) => v } } };
  assert.equal((await plugin.gateway.startAccount(base)).ChannelContext.chat.luluMessageId, incoming.MessageSidFull);
  await assert.rejects(plugin.gateway.startAccount({ ...base, accountId: "other" }));
  await assert.rejects(plugin.gateway.startAccount({ ...base, account: { ...base.account, configured: false } }));
  assert.deepEqual(checked, [binding]);
  const permitted = { cfg, accountId, to: senderId, text: "synthetic" };
  for (const method of ["sendText", "sendMedia"]) {
    assert.deepEqual(await plugin.outbound[method](permitted), { messageId: "test" });
    for (const change of [{ accountId: undefined }, { accountId: "other" }, { to: "stranger@im.wechat" },
      { threadId: "group" }, { cfg: undefined }]) {
      await assert.rejects(plugin.outbound[method]({ ...permitted, ...change }));
    }
  }
  cfg.plugins.entries.lulu.config.weixin.senderId = "changed@im.wechat";
  await assert.rejects(plugin.outbound.sendText({ ...permitted, to: "changed@im.wechat" }));
  assert.equal(sent.length, 2);
  assert.throws(() => registerBoundChannel(api, { register(ctx) {
    ctx.registerChannel({ plugin: channelPlugin });
    ctx.registerChannel({ plugin: channelPlugin });
  } }));
  assert.equal(registrations.length, 1);
});

test("do not combine upstream and adapter registrations, or load an unverified package", () => {
  const officialDirectory = import.meta.dirname;
  assert.throws(() => officialEntry("relative"));
  assert.throws(() => officialEntry(officialDirectory));
  assert.throws(() => adapter.register({ runtime: { version: "2026.12.23" },
    pluginConfig: { officialDirectory }, config: { plugins: { load: { paths: [officialDirectory] } } } }), /alongside/u);
});

test("Lulu bridge preserves extra platform receipt fields and inbound ReplyToId when upstream supplies them", async () => {
  const cfg = config();
  const upstreamResult = {
    channel, messageId: "client-1", serverMessageId: "7321215900123456789012345",
    receipt: { primaryPlatformMessageId: "7321215900123456789012345",
      platformMessageIds: ["7321215900123456789012345"],
      parts: [{ index: 0, platformMessageId: "7321215900123456789012345", kind: "text" }] },
  };
  const channelPlugin = {
    id: channel,
    gateway: { async startAccount() {}, async stopAccount() {} },
    outbound: { sendText: async () => upstreamResult, sendMedia: async () => upstreamResult },
  };
  const registrations = [];
  const api = Object.freeze({ config: cfg, registerChannel: (entry) => registrations.push(entry) });
  registerBoundChannel(api, { register(next) { next.registerChannel({ plugin: channelPlugin }); } }, async () => {});
  const plugin = registrations[0].plugin;
  const permitted = { cfg, accountId, to: senderId, text: "synthetic" };
  assert.deepEqual(await plugin.outbound.sendText(permitted), upstreamResult);
  assert.deepEqual(await plugin.outbound.sendMedia(permitted), upstreamResult);

  const quote = { ReplyToId: "7321215900123456789012345", ReplyToIsQuote: true, ReplyToBody: "opening" };
  const bound = bindWeixinRuntime({ reply: { finalizeInboundContext: (ctx) => ctx } }, binding);
  const result = bound.reply.finalizeInboundContext({ ...incoming, ...quote });
  assert.equal(result.ReplyToId, quote.ReplyToId);
  assert.equal(result.ReplyToIsQuote, true);
  assert.equal(result.ReplyToBody, quote.ReplyToBody);
});
