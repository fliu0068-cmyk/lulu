// Use a temporary profile and a simulated Weixin transport.
import test from "node:test";
import assert from "node:assert/strict";
import { WeixinChannel } from "./native-channel.mjs";
import { openState } from "./bridge.mjs";
import { parseBatchAnswer } from "../../../apps/agentherd/packages/core/src/inbox.ts";
import { pairedFixture } from "./fixtures/paired.mjs";

function fixture(t) {
  return pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer });
}

test("scope cards accept only their own explicit typed option, quote or fresh code", async (t) => {
  const f = fixture(t);
  await f.init();
  const view = {
    kind: "item",
    risk: "medium",
    itemId: "grant:version-one",
    title: "归档报告",
    body: "/demo folder · 仅本次",
    options: [
      { action: "grant-step", label: "仅允许本步" },
      { action: "grant-folders", label: "按目录允许" },
      { action: "deny", label: "拒绝" },
    ],
  };
  const ref = await f.channel.send(view);
  await f.channel.queue;
  const quote = f.sent.at(-1);
  assert.match(quote.text, /按目录允许/);
  await f.say("同意", quote.id);
  await f.say("本次整机全权", quote.id);
  await f.say("按目录允许");
  const voice = f.packet("按目录允许", quote.id);
  voice.item_list[0] = {
    type: 3,
    voice_item: { text: "按目录允许" },
    ref_msg: { svr_id: quote.id },
  };
  await f.channel.receive(voice);
  assert.deepEqual(f.received, []);
  await f.say("待审批");
  const code = f.sent.at(-1).text.match(/[A-F0-9]{8}/)?.[0];
  assert.ok(code);
  await f.channel.update(ref, { ...view, options: [], final: "已调整" });
  await f.channel.send({ ...view, itemId: "grant:version-two", body: "/changed · 仅本次" });
  await f.channel.queue;
  const fresh = f.sent.at(-1);
  await f.say("按目录允许 " + code);
  await f.say("按目录允许", quote.id);
  assert.deepEqual(f.received, []);
  await f.say("按目录允许", fresh.id);
  await f.say("按目录允许", fresh.id);
  assert.deepEqual(f.received, [
    { kind: "action", from: "local-owner", target: "grant:version-two", action: "grant-folders" },
  ]);
});
