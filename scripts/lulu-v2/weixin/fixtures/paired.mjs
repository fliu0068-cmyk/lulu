// Test-only transport. The caller supplies either the workspace or the signed app modules.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const binding = { channelId: "weixin", ownerId: "local-owner", data: {} };

export function pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer }, noIds = false) {
  const home = mkdtempSync(join(tmpdir(), "wx-native-"));
  const store = openState(home);
  const a = { bot: "bot", owner: "phone", token: "mock", baseUrl: "invalid" };
  store.bind(a, Date.now() - 10000);
  const sent = [],
    received = [];
  let n = 0,
    valid = true,
    now = Date.now();
  const api = {
    getUpdates: ({ abortSignal }) =>
      new Promise((resolve) =>
        abortSignal.addEventListener("abort", () => resolve({}), {
          once: true,
        }),
      ),
    sendMessage: async ({ body: { msg } }) => {
      const id = String(90071992547409930n + BigInt(sent.length));
      sent.push({
        id,
        msg,
        item: msg.item_list[0],
        text: msg.item_list[0].text_item?.text,
      });
      return noIds ? { ret: 0 } : { ret: 0, message_id: id };
    },
  };
  const channel = new WeixinChannel({
    api,
    open: () => ({ store, valid: () => valid }),
    now: () => now,
    batchAnswer: parseBatchAnswer,
  });
  const packet = (text, quote) => ({
    from_user_id: "phone",
    message_type: 1,
    message_id: String(++n),
    create_time_ms: now,
    context_token: "mock-context",
    item_list: [
      {
        type: 1,
        text_item: { text },
        ...(quote ? { ref_msg: { svr_id: quote } } : {}),
      },
    ],
  });
  const say = (text, quote) => channel.receive(packet(text, quote));
  const init = async () => {
    await channel.start(binding, (m) => received.push(m));
    await say("开始");
    received.length = 0;
  };
  t.after(async () => {
    if (channel.io) await channel.stop();
    rmSync(home, { recursive: true, force: true });
  });
  return {
    channel,
    sent,
    received,
    packet,
    say,
    home,
    init,
    invalid: () => {
      valid = false;
    },
    later: (ms = 3600001) => {
      now += ms;
    },
  };
}

export function captureUploads(f, decryptAesEcb) {
  let ticket;
  const uploads = [];
  f.channel.api.getUploadUrl = async (params) => {
    ticket = params;
    assert.equal(params.to_user_id, "phone");
    assert.equal(params.media_type, 3);
    return { upload_param: "opaque" };
  };
  f.channel.api.uploadFetch = async (url, options) => {
    assert.equal(url.origin, "https://novac2c.cdn.weixin.qq.com");
    assert.equal(options.redirect, "error");
    uploads.push(decryptAesEcb(options.body, Buffer.from(ticket.aeskey, "hex")));
    return new Response(null, { headers: { "x-encrypted-param": "fixture" } });
  };
  return uploads;
}
