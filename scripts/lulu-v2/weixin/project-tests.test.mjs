// An ordinary approval must never start an install or select machine access.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { join, sep } from "node:path";
import test from "node:test";
import { pairedFixture } from "./fixtures/paired.mjs";

const candidate = process.env.LULU_TEST_CANDIDATE;
const res = candidate && realpathSync(join(candidate, "Contents/Resources"));
const host = res ? join(res, "host") : join(import.meta.dirname, "../../../apps/agentherd");
const channel = res ? join(res, "trial/scripts/lulu-v2/weixin") : import.meta.dirname;
function runtime(...parts) {
  const path = realpathSync(join(...parts));
  if (res) assert.ok(path.startsWith(res + sep), "module outside signed app");
  return path;
}
if (res) assert.equal(realpathSync(process.execPath), runtime(res, "trial/node"));
const { WeixinChannel } = await import(runtime(channel, "native-channel.mjs"));
const { openState } = await import(runtime(channel, "bridge.mjs"));
const { parseBatchAnswer } = await import(runtime(host, "packages/core/src/inbox.ts"));

test("only the matching explicit one-request machine decision can start project tests", async (t) => {
  const f = pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer });
  await f.init();
  const offer = {
    kind: "item",
    risk: "high",
    itemId: "grant:machine-decision",
    title: "安装依赖并测试",
    body: "仅本次。在选定项目运行 npm install 及 npm test。可访问项目外文件和网络。",
    options: [
      { action: "grant-machine", label: "本次整机全权" },
      { action: "deny", label: "拒绝" },
    ],
  };
  await f.channel.send(offer);
  await f.channel.queue;
  const quote = f.sent.at(-1);
  assert.match(quote.text, /本次整机全权/u);
  for (const answer of ["同意", "仅允许本步", "按目录允许", "始终允许这个项目"])
    await f.say(answer, quote.id);
  await f.say("本次整机全权");
  const voice = f.packet("本次整机全权", quote.id);
  voice.item_list[0] = {
    type: 3,
    voice_item: { text: "本次整机全权" },
    ref_msg: { svr_id: quote.id },
  };
  await f.channel.receive(voice);
  assert.deepEqual(f.received, []);
  await f.say("本次整机全权", quote.id);
  await f.say("本次整机全权", quote.id);
  assert.deepEqual(f.received, [
    { kind: "action", from: "local-owner", target: offer.itemId, action: "grant-machine" },
  ]);
});
