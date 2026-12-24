// Use synthetic titles only. Never ask a running chat client for real data.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { join, sep } from "node:path";
import test from "node:test";
import { pairedFixture } from "./fixtures/paired.mjs";

const app = process.env.LULU_TEST_CANDIDATE;
const res = app && realpathSync(join(app, "Contents/Resources"));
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

const query = "列出豆包当前可见的会话名";
test("a private title request must never enter the general owner conversation", async (t) => {
  const f = pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer });
  await f.init();
  let reads = 0;
  f.channel.titleQuery = async (text, direct) => {
    if (text === query && direct) {
      reads++;
      return "合成标题 · 周末计划";
    }
  };
  const packet = f.packet(query);
  await f.channel.receive(packet);
  await f.channel.receive(packet);
  await f.channel.queue;
  assert.deepEqual(f.received, []);
  assert.equal(reads, 1);
  assert.equal(f.sent.filter((message) => message.text?.includes("合成标题")).length, 1);
  assert.equal(f.channel.messages.size, 0);
});
