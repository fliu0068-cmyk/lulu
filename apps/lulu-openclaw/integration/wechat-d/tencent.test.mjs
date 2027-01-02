// Real Tencent 2.4.10 adapter evidence on loopback only. It imports the locked
// compiled channel / send / inbound modules and answers their HTTP requests
// with a synthetic local server. No WeChat endpoint, phone or account is used.
// Run: node --test apps/lulu-openclaw/integration/wechat-d/tencent.test.mjs
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  TENCENT_2_4_10, TENCENT_DIRECT_SEND, normalizeInboundReference, tencentOutboundEvidence,
  tencentRawReference, withAttemptContext, wrapTencentChannelOutbound,
} from "../../src/wechat/tencent.ts";
import { attributeReference, evidenceFromHostReceipt } from "../../src/wechat/evidence.ts";

const tencentRoot = join(import.meta.dirname, "../../node_modules/@tencent-weixin/openclaw-weixin");
const hostDist = join(import.meta.dirname, "../../node_modules/openclaw/dist");
const importFile = (path) => import(pathToFileURL(path).href);
const longServerId = "7321215900123456789012345";

async function fakeWeixinApi() {
  const requests = [];
  let count = 0;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body || "{}");
    requests.push({ url: request.url, authorization: request.headers.authorization ?? null, body: parsed });
    if (request.url !== "/ilink/bot/sendmessage") {
      response.writeHead(404).end();
      return;
    }
    count += 1;
    const messageId = count === 1 ? longServerId : longServerId.slice(0, -1) + count;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ret: 0, message_id: messageId }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: "http://127.0.0.1:" + server.address().port + "/",
    requests,
    close() { server.closeAllConnections?.(); server.close(); },
  };
}

async function withState(action) {
  const state = await mkdtemp(join(tmpdir(), "lulu-wechat-d-tencent-"));
  const previous = { dir: process.env.OPENCLAW_STATE_DIR, config: process.env.OPENCLAW_CONFIG };
  process.env.OPENCLAW_STATE_DIR = state;
  delete process.env.OPENCLAW_CONFIG;
  try {
    await mkdir(join(state, "openclaw-weixin", "accounts"), { recursive: true, mode: 0o700 });
    await writeFile(join(state, "openclaw-weixin", "accounts.json"), JSON.stringify(["fake-account"]));
    return await action(state);
  } finally {
    if (previous.dir === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = previous.dir;
    if (previous.config === undefined) delete process.env.OPENCLAW_CONFIG;
    else process.env.OPENCLAW_CONFIG = previous.config;
    await rm(state, { recursive: true, force: true });
  }
}

function cfg(apiUrl) {
  return {
    channels: { "openclaw-weixin": { enabled: true, accounts: { "fake-account": { enabled: true } },
      quoteCache: { enabled: true } } },
    plugins: { entries: { lulu: { config: { weixin: { channel: "openclaw-weixin",
      accountId: "fake-account", senderId: "owner@im.wechat" } } } } },
  };
}

const facts = {
  attemptId: "attempt-1", deliverRequested: true, channel: "openclaw-weixin",
  to: "owner@im.wechat", accountId: "fake-account", idempotencyKey: "lulu:attempt-1",
};

test("Tencent 2.4.10 send.js keeps the trusted server id; the Lulu adapter preserves it when supplied", { timeout: 60_000 }, async () => {
  const api = await fakeWeixinApi();
  try {
    await withState(async (state) => {
      const send = await importFile(join(tencentRoot, "dist/src/messaging/send.js"));
      const quote = await importFile(join(tencentRoot, "dist/src/messaging/quote-store.js"));
      const configuration = cfg(api.url);
      await writeFile(join(state, "openclaw-weixin", "accounts", "fake-account.json"),
        JSON.stringify({ token: "synthetic-token", baseUrl: api.url, savedAt: new Date().toISOString() }));
      await quote.initializeQuoteStore(configuration, "fake-account");
      try {
        const direct = await send.sendMessageWeixin({
          to: "owner@im.wechat", text: "direct tencent send",
          opts: { baseUrl: api.url, token: "synthetic-token", contextToken: "ctx", accountId: "fake-account" },
        });
        assert.equal(direct.messageId, api.requests[0].body.msg.client_id);
        assert.match(direct.messageId, /^openclaw-weixin:/u);
        assert.equal(direct.serverMessageId, longServerId);
        assert.equal(typeof direct.serverMessageId, "string");
        assert.equal(Number.isSafeInteger(Number(direct.serverMessageId)), false);

        // The Lulu adapter normalizes a direct send result without dropping it.
        const directEvidence = tencentOutboundEvidence(direct, { deliveryPartIndex: 0, deliveryPartCount: 1 },
          "attempt-1", TENCENT_DIRECT_SEND);
        assert.equal(directEvidence.result.serverMessageId, longServerId);
        assert.equal(directEvidence.result.messageId, direct.messageId);
        assert.equal(directEvidence.upstreamDropped, undefined);
        const evidence = evidenceFromHostReceipt(facts, { status: "posted", delivered: true }, directEvidence);
        assert.equal(evidence.channel.called.value, "yes");
        assert.equal(evidence.channel.accepted.value, "yes");
        assert.equal(evidence.channel.serverMessageId.value, longServerId);
        assert.equal(evidence.channel.clientId.value, direct.messageId);
        assert.equal(evidence.channel.segments.value, null, "send.js returned no part receipt");
        assert.equal(evidence.channel.segments.reason, "only-host-part-counter-available");
        assert.equal(evidence.phone.value, null);
        assert.equal(evidence.visibility.value, null);
      } finally { quote.closeQuoteStore(); }
    });
  } finally { api.close(); }
});

test("Tencent 2.4.10 channel outer drops the server id; Lulu marks it unknown and never infers acceptance", { timeout: 60_000 }, async () => {
  const api = await fakeWeixinApi();
  try {
    await withState(async (state) => {
      const channelModule = await importFile(join(tencentRoot, "dist/src/channel.js"));
      const quote = await importFile(join(tencentRoot, "dist/src/messaging/quote-store.js"));
      const configuration = cfg(api.url);
      await writeFile(join(state, "openclaw-weixin", "accounts", "fake-account.json"),
        JSON.stringify({ token: "synthetic-token", baseUrl: api.url, savedAt: new Date().toISOString() }));
      await quote.initializeQuoteStore(configuration, "fake-account");
      try {
        const captures = [];
        const wrapped = wrapTencentChannelOutbound(channelModule.weixinPlugin.outbound, {
          profile: TENCENT_2_4_10,
          observer: (capture) => captures.push(capture),
        });
        const ctx = {
          cfg: configuration, to: "owner@im.wechat", text: "channel outbound", accountId: "fake-account",
          deliveryPartIndex: 0, deliveryPartCount: 1,
        };

        // Without an explicit attempt context no capture is attributed.
        const unattributed = await wrapped.sendText(ctx);
        assert.deepEqual(Object.keys(unattributed).toSorted(), ["channel", "messageId"]);
        assert.equal(captures[0].attemptId, null);
        assert.equal(captures[0].evidence, null);
        assert.equal(captures[0].result.messageId, unattributed.messageId);

        // With an explicit attempt context the capture is tied to that attempt.
        const outer = await withAttemptContext("attempt-1", () => wrapped.sendText({ ...ctx, text: "channel outbound 2" }));
        assert.deepEqual(Object.keys(outer).toSorted(), ["channel", "messageId"]);
        assert.equal(outer.channel, "openclaw-weixin");
        assert.equal(outer.messageId, api.requests[1].body.msg.client_id);
        assert.equal(outer.serverMessageId, undefined);
        assert.equal(outer.receipt, undefined);
        const capture = captures[1];
        assert.equal(capture.attemptId, "attempt-1");
        assert.equal(capture.evidence.called, "yes");
        assert.equal(capture.evidence.upstreamDropped.serverMessageId, true);
        assert.equal(capture.evidence.upstreamDropped.platformParts, true);
        assert.deepEqual(capture.evidence.hostPart, { index: 0, count: 1 });
        assert.equal(JSON.stringify(capture.result).includes(longServerId.slice(0, -1) + "2"), false,
          "the accepted server id is not in the outer result");

        const evidence = evidenceFromHostReceipt(facts, { status: "posted", delivered: true }, capture.evidence);
        assert.equal(evidence.host.delivered.value, true);
        assert.equal(evidence.channel.called.value, "yes");
        assert.equal(evidence.channel.accepted.value, null);
        assert.equal(evidence.channel.accepted.reason, "client-id-is-not-server-receipt");
        assert.equal(evidence.channel.clientId.value, outer.messageId);
        assert.equal(evidence.channel.serverMessageId.value, null);
        assert.equal(evidence.channel.serverMessageId.reason, "upstream-dropped-server-message-id");
        assert.equal(evidence.channel.segments.value, null);
        assert.equal(evidence.channel.segments.reason, "upstream-dropped-platform-parts");
        assert.equal(evidence.channel.receipt.value, null);
        assert.equal(evidence.channel.hostSegment.value.index, 0);
        assert.equal(evidence.phone.value, null);
      } finally { quote.closeQuoteStore(); }
    });
  } finally { api.close(); }
});

test("Lulu adapter preserves server ids, partial segments and suppression when an upstream provides them", async () => {
  const captures = [];
  const upstreamResult = {
    channel: "openclaw-weixin", messageId: "client-x", serverMessageId: "server-x",
    receipt: {
      primaryPlatformMessageId: "server-x", platformMessageIds: ["server-x"],
      parts: [{ index: 0, platformMessageId: "server-x", kind: "text" },
        { index: 1, platformMessageId: "", kind: "text" }],
    },
  };
  const wrapped = wrapTencentChannelOutbound({
    sendText: async () => upstreamResult,
    sendMedia: async () => ({ channel: "openclaw-weixin", messageId: "", suppressed: true }),
  }, { observer: (capture) => captures.push(capture) });

  const same = await withAttemptContext("attempt-1", () => wrapped.sendText({}));
  assert.equal(same, upstreamResult, "the upstream object is returned unchanged and preserves extra fields");
  const partialEvidence = evidenceFromHostReceipt(facts, { status: "posted", delivered: true }, captures[0].evidence);
  assert.equal(partialEvidence.channel.called.value, "yes");
  assert.equal(partialEvidence.channel.accepted.value, "partial");
  assert.equal(partialEvidence.channel.receipt.value, "partial");
  assert.equal(partialEvidence.channel.serverMessageId.value, "server-x");
  assert.deepEqual(partialEvidence.channel.segments.value, [
    { index: 0, platformMessageId: "server-x" },
    { index: 1, platformMessageId: null },
  ]);

  const media = await withAttemptContext("attempt-1", () => wrapped.sendMedia({}));
  assert.equal(media.suppressed, true, "upstream suppression flag is preserved");
  const suppressedEvidence = evidenceFromHostReceipt(facts, { status: "posted", delivered: true }, captures[1].evidence);
  assert.equal(suppressedEvidence.host.delivered.value, true, "host delivered=true can coexist with suppression");
  assert.equal(suppressedEvidence.channel.suppressed.value, true);
  assert.equal(suppressedEvidence.channel.accepted.value, "no");

  // Missing upstream fields stay unknown, never synthesized.
  const missing = evidenceFromHostReceipt(facts, { status: "posted", delivered: true },
    tencentOutboundEvidence({ channel: "openclaw-weixin" }, {}, "attempt-1", TENCENT_2_4_10));
  assert.equal(missing.channel.clientId.value, null);
  assert.equal(missing.channel.serverMessageId.value, null);
  assert.equal(missing.channel.accepted.value, null);
  assert.equal(missing.channel.accepted.reason, "no-delivery-identity");
});

test("Tencent 2.4.10 inbound quotes expose one ReplyToId; Lulu records conflicts and never guesses", { timeout: 60_000 }, async () => {
  const inbound = await importFile(join(tencentRoot, "dist/src/messaging/inbound.js"));
  const host = await importFile(join(hostDist, "message-hook-mappers-Bfcg8Rvp.mjs"));
  const base = { from_user_id: "owner@im.wechat", to_user_id: "bot",
    message_id: "7321215900123456799", create_time_ms: Date.now() };
  const text = { type: 1, text_item: { text: "reply" } };
  const outbounds = [
    { attemptId: "attempt-1", serverMessageIds: [longServerId], clientMessageIds: ["client-123"] },
  ];
  const quoted = (ref) => {
    const event = { ...base, item_list: [{ ...text, ref_msg: ref }] };
    const ctx = inbound.weixinMessageToMsgContext(event, "fake-account");
    const hook = host.n(ctx, { messageId: ctx.MessageSidFull ?? ctx.MessageSid });
    return { event, ctx, hook };
  };

  const serverOnly = quoted({ svr_id: longServerId, message_item: { type: 1, text_item: { text: "opening text" } } });
  assert.equal(serverOnly.ctx.ReplyToId, longServerId);
  assert.equal(serverOnly.hook.replyToId, longServerId);
  const serverCapture = normalizeInboundReference({
    forwardedReplyToId: serverOnly.hook.replyToId,
    raw: tencentRawReference(serverOnly.event),
    replyToIsQuote: serverOnly.ctx.ReplyToIsQuote,
  });
  assert.equal(serverCapture.conflict, false);
  assert.equal(serverCapture.svrId, longServerId);
  assert.equal(serverCapture.itemMsgId, null);
  assert.equal(serverCapture.candidatesAvailable.itemMsgId, false);
  const serverMatch = attributeReference(outbounds, serverCapture.attributeAs);
  assert.equal(serverMatch.kind, "matched");
  assert.equal(serverMatch.attemptId, "attempt-1");
  assert.equal(serverMatch.candidate, "server");

  const msgIdOnly = quoted({ message_item: { msg_id: "client-123", type: 1, text_item: { text: "opening text" } } });
  assert.equal(msgIdOnly.hook.replyToId, "client-123");
  const msgCapture = normalizeInboundReference({
    forwardedReplyToId: msgIdOnly.hook.replyToId, raw: tencentRawReference(msgIdOnly.event),
  });
  assert.equal(msgCapture.itemMsgId, "client-123");
  const msgMatch = attributeReference(outbounds, msgCapture.attributeAs);
  assert.equal(msgMatch.kind, "matched");
  assert.equal(msgMatch.candidate, "client");

  // Both candidates present and different: Tencent forwards svr_id only, the
  // raw event still contains both, and Lulu flags a conflict instead of
  // choosing between them. The host value alone cannot reveal the conflict.
  const conflictEvent = { ...base, item_list: [{ ...text, ref_msg: {
    svr_id: longServerId, message_item: { msg_id: "client-123", type: 1, text_item: { text: "opening text" } },
  } }] };
  const conflictCtx = inbound.weixinMessageToMsgContext(conflictEvent, "fake-account");
  const conflictHook = host.n(conflictCtx, { messageId: conflictCtx.MessageSidFull ?? conflictCtx.MessageSid });
  assert.equal(conflictHook.replyToId, longServerId);
  assert.equal(conflictHook.replyToIdFull, undefined);
  const raw = tencentRawReference(conflictEvent);
  assert.equal(raw.svrId, longServerId);
  assert.equal(raw.itemMsgId, "client-123");
  const conflictCapture = normalizeInboundReference({
    forwardedReplyToId: conflictHook.replyToId, raw, replyToIsQuote: conflictCtx.ReplyToIsQuote,
  });
  assert.equal(conflictCapture.conflict, true);
  const conflictMatch = attributeReference(outbounds, conflictCapture.attributeAs);
  assert.equal(conflictMatch.kind, "conflict");
  // If Lulu only receives the forwarded value, the missing second candidate is
  // explicit unknown, not an assumption that no conflict exists.
  const hostOnly = normalizeInboundReference({ forwardedReplyToId: conflictHook.replyToId, replyToIsQuote: true });
  assert.deepEqual(hostOnly.unknown, ["reference-candidates-not-available-from-host"]);
  assert.equal(hostOnly.candidatesAvailable.svrId, false);
  assert.equal(hostOnly.candidatesAvailable.itemMsgId, false);

  const neither = quoted({ message_item: { type: 1, text_item: { text: "opening text" } } });
  assert.equal(neither.hook.replyToId, undefined);
  const neitherCapture = normalizeInboundReference({
    forwardedReplyToId: neither.hook.replyToId, raw: tencentRawReference(neither.event), replyToIsQuote: true,
  });
  assert.deepEqual(attributeReference(outbounds, neitherCapture.attributeAs),
    { kind: "unmatched", reason: "quote-without-trusted-id" });

  const noQuote = inbound.weixinMessageToMsgContext({ ...base, message_id: "7321215900123456798",
    item_list: [{ ...text }] }, "fake-account");
  const noQuoteHook = host.n(noQuote, { messageId: noQuote.MessageSidFull ?? noQuote.MessageSid });
  assert.equal(noQuoteHook.replyToId, undefined);
  assert.deepEqual(attributeReference(outbounds, normalizeInboundReference({}).attributeAs),
    { kind: "unmatched", reason: "no-quote-id" });
});
