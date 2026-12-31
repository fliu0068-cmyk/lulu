// Real Tencent 2.4.10 adapter evidence on loopback only. It imports the locked
// compiled channel / send / inbound modules and answers their HTTP requests
// with a synthetic local server. No WeChat endpoint, phone or account is used.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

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
  const state = await mkdtemp(join(tmpdir(), "lulu-wechat-c-tencent-"));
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

test("Tencent 2.4.10 keeps the trusted server id in send.ts but the channel outbound returns only the client id", { timeout: 60_000 }, async () => {
  const api = await fakeWeixinApi();
  try {
    await withState(async (state) => {
      const send = await importFile(join(tencentRoot, "dist/src/messaging/send.js"));
      const channelModule = await importFile(join(tencentRoot, "dist/src/channel.js"));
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
        const firstRequest = api.requests[0];
        assert.equal(firstRequest.url, "/ilink/bot/sendmessage");
        assert.equal(firstRequest.authorization, "Bearer synthetic-token");
        assert.equal(direct.messageId, firstRequest.body.msg.client_id);
        assert.match(direct.messageId, /^openclaw-weixin:/u);
        assert.equal(direct.serverMessageId, longServerId);
        assert.equal(typeof direct.serverMessageId, "string");
        assert.equal(Number.isSafeInteger(Number(direct.serverMessageId)), false,
          "the long server id is not representable as a safe integer");
        assert.notEqual(direct.messageId, direct.serverMessageId);
        const cached = quote.getQuoteStore().find("fake-account", "owner@im.wechat", longServerId);
        assert.equal(cached.body, "direct tencent send");
        assert.equal(cached.direction, "outbound");

        const outer = await channelModule.weixinPlugin.outbound.sendText({
          cfg: configuration, to: "owner@im.wechat", text: "channel outbound", accountId: "fake-account",
        });
        const secondRequest = api.requests[1];
        assert.equal(api.requests.length, 2);
        assert.deepEqual(Object.keys(outer).toSorted(), ["channel", "messageId"]);
        assert.equal(outer.channel, "openclaw-weixin");
        assert.equal(outer.messageId, secondRequest.body.msg.client_id);
        assert.equal(outer.serverMessageId, undefined);
        assert.equal(outer.receipt, undefined);
        assert.equal(JSON.stringify(outer).includes(longServerId.slice(0, -1) + "2"), false,
          "the server id accepted by the transport is not returned to the host");
        const cachedOuter = quote.getQuoteStore().find("fake-account", "owner@im.wechat",
          longServerId.slice(0, -1) + "2");
        assert.equal(cachedOuter.body, "channel outbound",
          "Tencent internally cached the accepted server id even though the outer result dropped it");
      } finally { quote.closeQuoteStore(); }
    });
  } finally { api.close(); }
});

test("Tencent 2.4.10 inbound quotes expose svr_id (or msg_id fallback) only as one replyToId; conflicts are collapsed", { timeout: 60_000 }, async () => {
  const inbound = await importFile(join(tencentRoot, "dist/src/messaging/inbound.js"));
  const host = await importFile(join(hostDist, "message-hook-mappers-Bfcg8Rvp.mjs"));
  const base = { from_user_id: "owner@im.wechat", to_user_id: "bot",
    message_id: "7321215900123456799", create_time_ms: Date.now() };
  const text = { type: 1, text_item: { text: "回复" } };
  const quoted = (ref) => {
    const ctx = inbound.weixinMessageToMsgContext({ ...base, item_list: [{ ...text, ref_msg: ref }] }, "fake-account");
    return { ctx, hook: host.n(ctx, { messageId: ctx.MessageSidFull ?? ctx.MessageSid }) };
  };
  const serverOnly = quoted({ svr_id: longServerId,
    message_item: { type: 1, text_item: { text: "opening text" } } });
  assert.equal(serverOnly.ctx.ReplyToId, longServerId);
  assert.equal(serverOnly.ctx.ReplyToIsQuote, true);
  assert.equal(serverOnly.ctx.ReplyToBody, "opening text");
  assert.equal(serverOnly.hook.replyToId, longServerId);
  assert.equal(serverOnly.hook.replyToIdFull, undefined);
  assert.equal(serverOnly.hook.messageId, "7321215900123456799");

  const msgIdOnly = quoted({ message_item: { msg_id: "client-123", type: 1, text_item: { text: "opening text" } } });
  assert.equal(msgIdOnly.ctx.ReplyToId, "client-123");
  assert.equal(msgIdOnly.hook.replyToId, "client-123");

  const conflict = quoted({ svr_id: longServerId,
    message_item: { msg_id: "client-123", type: 1, text_item: { text: "opening text" } } });
  assert.equal(conflict.ctx.ReplyToId, longServerId, "svr_id wins over the item msg_id");
  assert.equal(conflict.hook.replyToId, longServerId);
  assert.equal(conflict.hook.replyToIdFull, undefined, "host forwards no second candidate for conflict checks");

  const neither = quoted({ message_item: { type: 1, text_item: { text: "opening text" } } });
  assert.equal(neither.ctx.ReplyToId, undefined);
  assert.equal(neither.ctx.ReplyToIsQuote, true);
  assert.equal(neither.hook.replyToId, undefined, "a quote body alone is not an id");

  const noQuote = inbound.weixinMessageToMsgContext({ ...base, message_id: "7321215900123456798",
    item_list: [{ ...text }] }, "fake-account");
  const noQuoteHook = host.n(noQuote, { messageId: noQuote.MessageSidFull ?? noQuote.MessageSid });
  assert.equal(noQuote.ReplyToId, undefined);
  assert.equal(noQuoteHook.replyToId, undefined);
  assert.equal(noQuoteHook.replyToBody, undefined);
});
