// Real Host, on-disk journal and native adapter. Only the model and wire are fixtures.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { parseBatchAnswer } from "../../../apps/agentherd/packages/core/src/inbox.ts";
import { Store } from "../../../apps/agentherd/packages/core/src/index.ts";
import { writeConfig } from "../../../apps/agentherd/packages/host/src/config.ts";
import { Host } from "../../../apps/agentherd/packages/host/src/host.ts";
import { withLocalBinding } from "../../../apps/agentherd/packages/host/src/local-channel.ts";
import { openState } from "./bridge.mjs";
import { pairedFixture } from "./fixtures/paired.mjs";
import { WeixinChannel } from "./native-channel.mjs";

const notice = "课程实验报告须附带数据说明，不能缺少附件。";
const relation = "我负责小组的数据说明。";
const reason = "说明是这份报告的必备附件。";

async function until(ok, step) {
  for (let i = 0; i < 200; i++) {
    if (ok()) return;
    await wait(10);
  }
  assert.fail(step);
}

async function journey(t, { decision = "now", noIds = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), "discovery-journey-"));
  let phone;
  writeConfig(home, withLocalBinding({ pet: { quietHours: "" } }));
  const host = new Host({
    home,
    userHome: home,
    env: {},
    profiles: () => [],
    secrets: { get: () => undefined, set() {}, delete() {} },
    createChannel() {
      throw Error("unexpected transport");
    },
    createWeixin() {
      phone = pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer }, noIds);
      phone.channel.followUpScope = "paired-discovery-fixture";
      return phone.channel;
    },
    discoveryComplete: async (_, user) => {
      const input = JSON.parse(user);
      if (input.original) {
        return JSON.stringify({
          decision,
          fact: input.original,
          reason,
          unknown: "尚不能确认是否已提交。",
          timing: "",
          relevance: relation,
          previous: input.academic.previous,
        });
      }
      const source = input.sources.find((s) => s.personal);
      return JSON.stringify(
        source
          ? {
              index: source.index,
              refs: [source.personal.ref],
              question: "需要哪些附件？",
              validUntil: new Date(Date.now() + 3600000).toISOString(),
            }
          : null,
      );
    },
  });
  t.after(async () => {
    try {
      await host.stop();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  await host.start();
  await until(() => host.discovery().paired, "missing fixture binding");
  const view = () => host.discovery();
  const change = (action) => host.changeDiscovery(view().session, action);
  const optIn = () => change({ kind: "weixin", enabled: true });
  const say = async (text, quote) => {
    const count = phone.sent.length;
    await phone.say(text, quote);
    await phone.channel.queue;
    assert.equal(phone.sent.length, count + 1, "expected one new reply");
    return phone.sent.at(-1);
  };
  async function add(title, text = notice, previous) {
    change({
      kind: "shareStudy",
      ...(previous
        ? { id: previous.id, revision: previous.revision }
        : { title, category: "course", relation }),
      entry: {
        kind: "notice",
        text,
        at: new Date(Date.now() - (previous ? 1000 : 9000)).toISOString(),
      },
    });
    await until(() => !view().running, "notice still pending");
    await phone.channel.queue;
    const item = view().items[0];
    assert.equal(item?.fact, text);
    assert.equal(item.status, "verified");
    return item;
  }
  change({ kind: "enable", enabled: true });
  change({ kind: "conversation", enabled: true });
  return { host, home, view, change, optIn, say, add, phone: () => phone };
}

test("one private notice survives a reconnect without becoming a task or approval", async (t) => {
  const h = await journey(t);
  assert.match((await h.say("任务列表")).text, /暂无任务/);
  const local = await h.add("仅限桌面");
  assert.equal(h.phone().sent.length, 1);
  h.optIn();
  const record = await h.add("实验报告");
  await until(() => h.view().items[0].delivery === "accepted", "missing test receipt");
  const alert = h.phone().sent.at(-1);
  assert.equal(h.phone().sent.length, 2);
  assert.ok(record.messageId && alert.text.includes(record.messageId));
  for (const secret of ["实验报告", notice, relation, reason, local.messageId]) {
    assert.equal(alert.text.includes(secret), false);
  }
  assert.ok((await h.say("我还差什么", alert.id)).text.includes(notice));
  assert.ok(h.host.pet().history.at(-1).text.includes(notice));
  assert.match((await h.say("帮我发邮件提交", alert.id)).text, /未执行/);
  assert.equal(h.view().items[0].resolved, false);
  await h.host.reconnect();
  await until(() => h.view().paired, "binding did not return");
  assert.equal(h.phone().sent.length, 0);
  assert.match((await h.say("已解决", alert.id)).text, /已解决/);
  assert.equal(h.view().items.find((i) => i.id === record.id).resolved, true);
  assert.equal(h.view().items.find((i) => i.id === local.id).resolved, false);
  assert.deepEqual(h.host.pet().pending, []);
  assert.match((await h.say("任务列表")).text, /暂无任务/);
});

test("a former quote and untrusted replies cannot close a replacement notice", async (t) => {
  const h = await journey(t);
  await h.say("任务列表");
  h.optIn();
  const old = await h.add("报告变更");
  const first = h.phone().sent.at(-1);
  const updated = await h.add(
    "报告变更",
    "新版报告须另附模型对比表和运行记录。",
    h.view().studies[0],
  );
  const current = h.phone().sent.at(-1);
  assert.equal(updated.id, old.id);
  assert.notEqual(updated.version, old.version);
  assert.notEqual(updated.messageId, old.messageId);
  assert.match((await h.say("已解决", first.id)).text, /失效/);
  const count = h.phone().sent.length;
  const stranger = h.phone().packet("已解决", current.id);
  stranger.from_user_id = "someone-else";
  await h.phone().channel.receive(stranger);
  const delayed = h.phone().packet("已解决", current.id);
  delayed.create_time_ms -= 120000;
  await h.phone().channel.receive(delayed);
  await h.phone().channel.queue;
  assert.equal(h.phone().sent.length, count);
  assert.equal(h.view().items[0].resolved, false);
  assert.match((await h.say("我还差什么", current.id)).text, /模型对比表/);
  const study = h.view().studies[0];
  h.change({ kind: "removeStudy", id: study.id, revision: study.revision });
  assert.deepEqual(h.view().items, []);
  assert.equal(
    h.host.pet().history.some((line) => line.text.includes("模型对比表")),
    false,
  );
  const stale = await h.say("我还差什么", current.id);
  assert.match(stale.text, /失效/);
  assert.doesNotMatch(stale.text, /数据说明|模型对比表/);
});

test("a digest asks which finding, then limits corrections and stops to the chosen records", async (t) => {
  const h = await journey(t, { decision: "digest" });
  await h.say("任务列表");
  h.optIn();
  const a = await h.add("小组实验");
  const b = await h.add("毕业设计", "毕业设计报告须另附实验截图和演示视频。");
  assert.equal(h.phone().sent.length, 1);
  h.change({ kind: "digest" });
  await until(() => h.view().items.every((i) => i.delivery === "accepted"), "missing digest");
  const digest = h.phone().sent.at(-1);
  const code = (item) => h.view().items.find((i) => i.id === item.id).messageId;
  assert.equal(h.phone().sent.length, 2);
  for (const item of [a, b]) assert.ok(code(item) && digest.text.includes(code(item)));
  const clarify = await h.say("我还差什么", digest.id);
  assert.match(clarify.text, /哪一条/);
  assert.doesNotMatch(clarify.text, /小组实验|毕业设计|数据说明|演示视频/);
  await h.host.petSay(`发现 ${code(a)} 纠正：我这次只负责排版`);
  assert.equal(h.view().items.find((i) => i.id === a.id).correction, "我这次只负责排版");
  assert.match((await h.say(`发现 ${code(b)} 这个来源不用看了`, digest.id)).text, /已暂停/);
  assert.deepEqual(
    h.view().paused.map((p) => p.topic),
    [b.topic],
  );
  const count = h.phone().sent.length;
  h.change({ kind: "digest" });
  await h.phone().channel.queue;
  assert.equal(h.phone().sent.length, count);
});

test("a changed owner constraint suppresses a pending digest on both surfaces", async (t) => {
  const h = await journey(t, { decision: "digest" });
  await h.say("任务列表");
  h.optIn();
  await h.add("停止关注");
  const db = Store.open(join(h.home, "herd.db"));
  try {
    db.addHerderTurn("owner", "我已改组，不再负责这份实验报告。");
  } finally {
    db.close();
  }
  h.change({ kind: "digest" });
  await until(() => !h.view().reviewingDigest, "digest did not finish");
  await h.phone().channel.queue;
  assert.equal(h.view().items[0].messageId, null);
  assert.equal(h.phone().sent.length, 1);
  assert.equal(
    h.host.pet().history.some((line) => line.text.includes(notice)),
    false,
  );
});

test("missing contact is not replayed, and acceptance without a server ID needs an explicit code", async (t) => {
  const h = await journey(t, { noIds: true });
  h.optIn();
  const before = await h.add("未联系时");
  await until(() => h.view().items[0].delivery === "unavailable", "expected missing context");
  assert.equal(h.phone().sent.length, 0);
  await h.say("任务列表");
  assert.equal(h.phone().sent.length, 1);
  const item = await h.add("联系之后");
  await until(() => h.view().items[0].delivery === "accepted", "expected service acceptance");
  const unbound = h.phone().sent.at(-1).id;
  assert.match((await h.say("已解决", unbound)).text, /失效/);
  assert.ok(h.view().items.every((i) => !i.resolved));
  assert.match((await h.say(`发现 ${item.messageId} 已解决`)).text, /已解决/);
  assert.equal(h.view().items.find((i) => i.id === item.id).resolved, true);
  assert.equal(h.view().items.find((i) => i.id === before.id).resolved, false);
});
