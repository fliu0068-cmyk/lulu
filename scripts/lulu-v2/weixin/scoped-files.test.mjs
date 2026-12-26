// Use a temporary profile, a simulated Weixin transport and the real file helper.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { binding, pairedFixture } from "./fixtures/paired.mjs";

const candidate = process.env.LULU_TEST_CANDIDATE;
const res = candidate && realpathSync(join(candidate, "Contents/Resources"));
const host = res ? join(res, "host") : join(import.meta.dirname, "../../../apps/agentherd");
const channel = res ? join(res, "trial/scripts/lulu-v2/weixin") : import.meta.dirname;
function runtime(...parts) {
  const file = realpathSync(join(...parts));
  if (res) assert.ok(file.startsWith(res + sep), "runtime escaped the signed candidate");
  return file;
}
if (res) assert.equal(realpathSync(process.execPath), runtime(res, "trial/node"));
const { WeixinChannel } = await import(runtime(channel, "native-channel.mjs"));
const { openState } = await import(runtime(channel, "bridge.mjs"));
const { parseBatchAnswer } = await import(runtime(host, "packages/core/src/inbox.ts"));
const { Herd } = await import(runtime(host, "packages/core/src/herd.ts"));
const { PetFeed } = await import(runtime(host, "packages/host/src/pet.ts"));
const { filePlanner, prepareFileGrant } = await import(
  runtime(host, "packages/host/src/scoped-files.ts")
);

function fixture(t) {
  return pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer });
}

async function outcome(f, pattern) {
  const end = Date.now() + 10000;
  do {
    await f.channel.queue;
    if (f.sent.some((m) => pattern.test(m.text))) return;
    await delay(10);
  } while (Date.now() < end);
  assert.fail("Missing operation result " + pattern);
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
  assert.match(f.sent.at(-1).text, /请引用原审批消息.*按目录允许/u);
  assert.doesNotMatch(f.sent.at(-1).text, /请引用本条/u);
  await f.say("本次整机全权", quote.id);
  await f.say("按目录允许");
  assert.match(f.sent.at(-1).text, /请引用.*选项.*待审批/u);
  assert.doesNotMatch(f.sent.at(-1).text, /「同意」/u);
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

async function ownerFixture(t, prepareGrant, f = fixture(t), home = f.home) {
  const feed = new PetFeed({ changed() {} });
  const herd = new Herd({
    home,
    userHome: f.home,
    channel: feed.wrap(f.channel),
    binding,
    profiles: [],
    mode: "observe",
    bindingCurrent: () => f.channel.live(),
    followUpScope: "a".repeat(64),
    ownerSentAt: (message) => f.channel.ownerSentAt(message),
    prepareGrant,
  });
  await herd.start();
  return { f, feed, herd };
}

test("a standalone revoke needs a reference only when multiple grants exist", async (t) => {
  let runs = 0;
  const { f, feed, herd } = await ownerFixture(t, async () => ({
    title: "整理报告",
    step: "统计数量",
    detail: "仅归档当前目录",
    roots: [{ path: "/demo", use: "移出", recursive: false }],
    modes: ["step"],
    async execute() {
      runs++;
      return "完成";
    },
  }));
  try {
    const words = "按月归档「/demo」到「/target」";
    await f.say(words);
    await f.say(words);
    await f.channel.queue;
    const [first, second] = feed.pending();
    assert.ok(first && second);
    await f.say("撤销授权。");
    await f.say("撤销授权 " + first.target.slice(6, 13) + "。");
    assert.equal(feed.pending().length, 2);
    await f.say("撤销授权");
    await f.channel.queue;
    assert.match(f.sent.at(-1).text, /多.*编号/u);
    assert.equal(feed.pending().length, 2);
    await feed.say("撤销授权 " + first.target.slice(6, 14));
    assert.deepEqual(feed.pending().map((c) => c.target), [second.target]);
    const quote = f.sent.find((m) => m.text?.includes(second.body));
    await f.say("撤销授权", quote.id);
    await f.say("撤销授权 123");
    await f.say("同意");
    assert.equal(feed.pending().length, 1);
    await f.say("撤销授权！！");
    await f.say("撤销授权。", quote.id);
    assert.equal(feed.pending().length, 1);
    const packet = f.packet("撤销授权");
    await f.channel.receive(packet);
    assert.deepEqual(feed.pending(), []);
    await f.say(words);
    await f.channel.receive(packet);
    assert.equal(feed.pending().length, 1);
    await feed.say("撤销授权");
    assert.deepEqual(feed.pending(), []);
    assert.equal(runs, 0);
  } finally {
    await herd.stop();
  }
});

test("the next phone message can revoke a running operation even at the daily budget", {
  timeout: 15000,
}, async (t) => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let runs = 0;
  const { f, feed, herd } = await ownerFixture(t, async () => ({
    title: "整理报告",
    step: "统计数量",
    detail: "仅归档当前目录",
    roots: [{ path: "/demo", use: "移出", recursive: false }],
    modes: ["step", "folders"],
    async execute(mode, signal) {
      runs++;
      started.resolve({ mode, signal });
      await finish.promise;
      return signal.aborted ? "完成 1 份，后续已停止。" : "完成 2 份。";
    },
  }));
  try {
    await f.say("按月归档「/demo」到「/target」");
    await f.channel.queue;
    const card = feed.pending()[0];
    const quote = f.sent.find((m) => m.text?.includes(card.body));
    const revoke = "撤销授权 " + card.target.slice(6, 14);
    assert.ok(quote.text.includes(revoke));
    const approved = f.say("按目录允许", quote.id);
    const { mode, signal } = await started.promise;
    assert.equal(mode, "folders");
    // The listener awaits receive before dispatching the next packet.
    const accepted = await Promise.race([
      approved.then(() => true),
      delay(2000, false, { ref: false }),
    ]);
    assert.ok(accepted, "approving must not block the next inbound message");
    f.channel.overBudget = () => true;
    const voice = f.packet(revoke);
    voice.item_list = [{ type: 3, voice_item: { text: revoke } }];
    await f.channel.receive(voice);
    await f.say(revoke, quote.id);
    await f.channel.receive({ ...f.packet(revoke), from_user_id: "stranger" });
    await f.say(revoke.slice(0, -1));
    assert.equal(signal.aborted, false);
    await f.say("撤销授权");
    assert.equal(signal.aborted, true);
    await f.say("按目录允许", quote.id);
    await f.say(revoke);
    finish.resolve();
    await outcome(f, /完成 1 份，后续已停止/);
    assert.equal(runs, 1);
    assert.equal(f.sent.filter((m) => m.text?.includes("已撤销授权")).length, 1);
    assert.deepEqual(feed.pending(), []);
    assert.equal(herd.openTasks().length, 0);
  } finally {
    finish.resolve();
    await herd.stop();
  }
});

async function scopedFileFixture(t) {
  const f = fixture(t),
    base = realpathSync(f.home);
  if (res) return { ...(await ownerFixture(t, prepareFileGrant, f)), base };
  const helper = join(base, "LuluFiles");
  execFileSync("xcrun", [
    "swiftc",
    runtime(host, "apps/desktop/native/LuluFiles.swift"),
    "-o",
    helper,
  ]);
  return { ...(await ownerFixture(t, filePlanner(helper), f)), base };
}

test("a final stop mark retires pending edits and saved access on both surfaces", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const { f, feed, herd } = await scopedFileFixture(t);
  const project = realpathSync(mkdtempSync(join(tmpdir(), "lulu-stop-")));
  try {
    const file = join(project, "sample.md");
    writeFileSync(file, "before");
    const edit = "修改文案「" + file + "」把「before」改为「after」";
    await f.say("开始");
    for (const method of ["quote", "code", "single", "desktop"]) {
      await feed.say(edit);
      await f.channel.queue;
      const card = feed.pending()[0];
      const quote = f.sent.findLast((m) => m.text?.includes(card.body));
      await f.say("仅允许本步。", quote.id);
      assert.equal(feed.pending().length, 1);
      if (method === "quote") await f.say("拒绝！", quote.id);
      if (method === "code") {
        await f.say("待审批");
        await f.channel.queue;
        const code = f.sent.at(-1).text.match(/拒绝 ([A-F0-9]{8})/u)[1];
        await f.say("拒绝 " + code + ".");
      }
      if (method === "single") {
        f.channel.overBudget = () => true;
        await f.say("撤销授权。");
        f.channel.overBudget = () => false;
      }
      if (method === "desktop") await feed.say("撤销授权 " + card.target.slice(6, 14) + "!");
      assert.deepEqual(feed.pending(), [], method);
      await f.say("仅允许本步", quote.id);
      await assert.rejects(feed.press(card.target, "grant-step"));
      assert.equal(readFileSync(file, "utf8"), "before");
    }
    for (const source of [f, feed]) {
      await feed.say("授权项目「" + project + "」");
      await feed.press(feed.pending()[0].target, "grant-project");
      const [entry] = await herd.projectPermissions();
      assert.ok(entry?.active);
      await source.say("撤销项目授权 " + entry.code + "。稍等");
      assert.equal((await herd.projectPermissions()).length, 1);
      await source.say("撤销项目授权 " + entry.code + "。");
      assert.deepEqual(await herd.projectPermissions(), []);
    }
    await feed.say(edit);
    assert.equal(feed.pending().length, 1);
    assert.equal(readFileSync(file, "utf8"), "before");
  } finally {
    await herd.stop();
    rmSync(project, { recursive: true, force: true });
  }
});

test("refusal and revocation leave a real archive intact, and only a fresh code can approve", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const { f, base, feed, herd } = await scopedFileFixture(t);
  try {
    const src = join(base, "input"),
      dst = join(base, "archive");
    mkdirSync(src);
    mkdirSync(dst);
    const file = "2026-08.pdf";
    writeFileSync(join(src, file), "keep me");
    const words = "按月归档「" + src + "」到「" + dst + "」";
    for (const method of ["refuse", "revoke"]) {
      await f.say(words);
      await f.channel.queue;
      const card = feed.pending()[0];
      const quote = f.sent.find((m) => m.text?.includes(card.body));
      if (method === "refuse") await f.say("拒绝", quote.id);
      else await feed.say("撤销授权 " + card.target.slice(6, 14));
      await f.say("按目录允许", quote.id);
      await assert.rejects(feed.press(card.target, "grant-folders"));
      assert.deepEqual(feed.pending(), []);
      assert.deepEqual(readdirSync(dst), []);
      assert.equal(readFileSync(join(src, file), "utf8"), "keep me");
    }
    await f.say(words);
    await f.say("待审批");
    const code = f.sent.at(-1).text.match(/按目录允许 ([A-F0-9]{8})/u)[1];
    await f.say("按目录允许 " + code);
    await f.say("按目录允许 " + code);
    await outcome(f, /完成 1 份/);
    assert.deepEqual(readdirSync(src), []);
    assert.equal(readFileSync(join(dst, "2026-08", file), "utf8"), "keep me");
    assert.equal(f.sent.filter((m) => m.text?.includes("完成 1 份")).length, 1);
    assert.equal(herd.openTasks().length, 0);
  } finally {
    await herd.stop();
  }
});

test("one archive decision crosses the real pet and simulated Weixin without a worker", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const { f, base, feed, herd } = await scopedFileFixture(t);
  try {
    const src = join(base, "测试报告"),
      dst = join(base, "原位置"),
      next = join(base, "New Folder");
    for (const dir of [src, dst, next]) mkdirSync(dir);
    const name = "2026-03-测试.docx";
    writeFileSync(join(src, name), "march");
    const words = "按月归档「" + src + "」到「" + dst + "」";
    await f.say(words);
    await f.channel.queue;
    const original = feed.pending()[0];
    assert.ok(original?.target.startsWith("grant:"));
    assert.ok(original.body.includes(dst));
    const first = f.sent.find((m) => m.text?.includes(dst));
    assert.ok(first.text.includes(original.body));
    const code = original.target.slice(6, 14);
    await feed.say("调整目录 " + code + " 「" + src + "」到「" + next + "」");
    await f.channel.queue;
    const edited = feed.pending()[0];
    assert.notEqual(edited.target, original.target);
    assert.ok(edited.body.includes(next));
    assert.equal(edited.body.includes(dst), false);
    const fresh = f.sent.find((m) => m.text?.includes(next));
    assert.ok(fresh.text.includes(edited.body));
    await f.say("按目录允许", first.id);
    await f.say("同意", fresh.id);
    await assert.rejects(feed.press(original.target, "grant-folders"));
    assert.equal(readFileSync(join(src, name), "utf8"), "march");
    await Promise.allSettled([
      f.say("按目录允许", fresh.id),
      feed.press(edited.target, "grant-folders"),
    ]);
    await outcome(f, /完成 1 份/);
    assert.deepEqual(readdirSync(dst), []);
    assert.equal(readFileSync(join(next, "2026-03", name), "utf8"), "march");
    assert.equal(existsSync(join(src, name)), false);
    assert.deepEqual(feed.pending(), []);
    assert.equal(f.sent.filter((m) => m.text?.includes("完成 1 份")).length, 1);
    assert.equal(herd.openTasks().length, 0);
    writeFileSync(join(src, name), "retained");
    await feed.say(words + "，先建 2026-06");
    await f.channel.queue;
    const step = f.sent.find((m) => m.text?.includes("仅创建"));
    assert.ok(step);
    await f.say("仅允许本步", step.id);
    await outcome(f, /2026-06 已创建/);
    assert.deepEqual(readdirSync(dst), ["2026-06"]);
    assert.equal(readFileSync(join(src, name), "utf8"), "retained");
    assert.deepEqual(feed.pending(), []);
    await f.say(words);
    const last = feed.pending()[0];
    f.invalid();
    await feed.press(last.target, "grant-folders");
    assert.deepEqual(readdirSync(dst), ["2026-06"]);
    assert.equal(readFileSync(join(src, name), "utf8"), "retained");
  } finally {
    await herd.stop();
  }
});

test("revising archive sources retires old codes and moves only the final list once", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const { f, base, feed, herd } = await scopedFileFixture(t);
  try {
    const [removed, kept, added, dst] = ["旧来源", "来源 A", "New Reports", "归档"].map((name) =>
      join(base, name),
    );
    for (const dir of [removed, kept, added, dst]) mkdirSync(dir);
    const files = ["2026-01.pdf", "2026-02.pdf", "2026-03.pdf"];
    [removed, kept, added].forEach((dir, i) => writeFileSync(join(dir, files[i]), "file " + i));
    await f.say(`按月归档「${removed}」到「${dst}」`);
    await f.channel.queue;
    const original = feed.pending()[0];
    const revision = (card) => card.body.match(/调整目录 ([a-f0-9]{8})/u)[1];
    assert.match(
      original.body,
      /列全.*\n调整目录 [a-f0-9]{8} 「\/来源一」、「\/来源二」到「\/目标」/u,
    );
    await feed.say(
      `调整目录 ${revision(original)} 「${removed}」、「${kept}」、「${added}」到「${dst}」`,
    );
    await f.channel.queue;
    const expanded = feed.pending()[0];
    assert.ok(expanded?.body.includes(added));
    assert.ok(expanded.body.includes(removed));
    const old = f.sent.find((m) => m.text?.includes(expanded.body));
    assert.ok(old);
    await f.say("待审批");
    const code = f.sent.at(-1).text.match(/按目录允许 ([A-F0-9]{8})/u)[1];
    await f.say(`调整目录 ${revision(expanded)} 「${kept}」、「${added}」到「${dst}」`);
    await f.channel.queue;
    const current = feed.pending()[0];
    assert.equal(feed.pending().length, 1);
    assert.ok(
      current.body.includes(kept) && current.body.includes(added) && current.body.includes(dst),
    );
    assert.equal(current.body.includes(removed), false);
    const fresh = f.sent.find((m) => m.text?.includes(current.body));
    assert.ok(fresh);
    await f.say("按目录允许 " + code);
    await f.say("按目录允许", old.id);
    await feed.say(`调整目录 ${revision(expanded)} 「${removed}」到「${dst}」`);
    await assert.rejects(feed.press(expanded.target, "grant-folders"));
    assert.equal(feed.pending()[0].target, current.target);
    assert.deepEqual(readdirSync(dst), []);
    await f.say("按目录允许", fresh.id);
    await f.say("按目录允许", fresh.id);
    await outcome(f, /完成 2 份/);
    assert.equal(readFileSync(join(removed, files[0]), "utf8"), "file 0");
    assert.deepEqual(readdirSync(dst).sort(), ["2026-02", "2026-03"]);
    for (const i of [1, 2])
      assert.equal(readFileSync(join(dst, files[i].slice(0, 7), files[i]), "utf8"), "file " + i);
    assert.deepEqual(readdirSync(kept), []);
    assert.deepEqual(readdirSync(added), []);
    assert.deepEqual(feed.pending(), []);
    assert.equal(f.sent.filter((m) => m.text?.includes("完成 2 份")).length, 1);
    assert.equal(herd.openTasks().length, 0);
    await feed.say(`按月归档「${removed}」到「${dst}」`);
    await f.channel.queue;
    const pending = feed.pending()[0];
    await f.say(`调整目录 ${revision(pending)} 「${removed}」、「${dst}」到「${dst}」`);
    await f.channel.queue;
    assert.deepEqual(feed.pending(), []);
    assert.match(f.sent.at(-1).text, /新目录无法核实/);
    await assert.rejects(feed.press(pending.target, "grant-folders"));
    assert.equal(readFileSync(join(removed, files[0]), "utf8"), "file 0");
    await f.say(`按月归档「${removed}」、「${dst}」到「${dst}」`);
    await f.channel.queue;
    assert.match(f.sent.at(-1).text, /1 至 8 个来源.*一个目标/u);
    assert.deepEqual(feed.pending(), []);
  } finally {
    await herd.stop();
  }
});

test("a literal edit needs its own one-step approval and never delegates to a worker", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const { f, base, feed, herd } = await scopedFileFixture(t);
  try {
    const file = join(base, "示例 文案.md");
    const request = `修改文案「${file}」把「原版」改为「新版」`;
    const content = "# 原版\n不会出现在卡片里的正文";
    writeFileSync(file, content);
    const voice = f.packet(request);
    voice.item_list = [{ type: 3, voice_item: { text: request } }];
    await f.channel.receive(voice);
    await f.say(request, "12345");
    assert.deepEqual(feed.pending(), []);
    await f.say(request);
    await f.channel.queue;
    const card = feed.pending()[0];
    assert.ok(card?.body.includes(file));
    assert.match(card.body, /原版.*新版/u);
    assert.doesNotMatch(card.body, /按目录|调整目录|整机全权|不会出现在/u);
    assert.deepEqual(
      card.options.map((o) => o.action),
      ["grant-step", "deny"],
    );
    const quote = f.sent.find((m) => m.text?.includes(card.body));
    assert.ok(quote);
    await f.say("同意", quote.id);
    await f.say("按目录允许", quote.id);
    await f.say("仅允许本步");
    assert.equal(readFileSync(file, "utf8"), content);
    await feed.press(card.target, "deny");
    f.later(1000);
    const tooLate = f.packet("");
    tooLate.item_list = [{ type: 3, voice_item: { text: "可以" }, ref_msg: { svr_id: quote.id } }];
    await f.channel.receive(tooLate);
    await f.say("仅允许本步", quote.id);
    assert.equal(readFileSync(file, "utf8"), content);
    await feed.say(request);
    await f.channel.queue;
    const fresh = feed.pending()[0];
    const approval = f.sent.findLast((m) => m.text?.includes(fresh.body));
    assert.notEqual(approval.id, quote.id);
    await f.say("仅允许本步", approval.id);
    await f.say("仅允许本步", approval.id);
    await outcome(f, /已修改 1 处/);
    assert.equal(readFileSync(file, "utf8"), content.replace("原版", "新版"));
    assert.equal(f.sent.filter((m) => m.text?.includes("已修改 1 处")).length, 1);
    await f.say(request.replace("原版", "新版").replace("改为「新版」", "改为「下一版」"));
    const changed = feed.pending()[0];
    writeFileSync(file, "新版，另一人刚改过");
    await feed.press(changed.target, "grant-step");
    await outcome(f, /变化.*未修改/u);
    assert.match(f.sent.at(-1).text, /变化.*未修改/u);
    assert.equal(readFileSync(file, "utf8"), "新版，另一人刚改过");
    await f.say(request.replace("新版", "TOKEN=fixture-only"));
    await f.channel.queue;
    assert.deepEqual(feed.pending(), []);
    assert.equal(
      f.sent.some((m) => /不会出现在卡片里的正文|fixture-only/u.test(m.text)),
      false,
    );
    assert.equal(herd.openTasks().length, 0);
  } finally {
    await herd.stop();
  }
});

test("only an explicit project decision covers later edits and either surface can revoke", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const { f, feed, herd } = await scopedFileFixture(t);
  const project = realpathSync(mkdtempSync(join(tmpdir(), "lulu-project-")));
  try {
    const folder = join(project, "docs");
    mkdirSync(folder);
    const file = join(folder, "notes.md");
    writeFileSync(file, "first title");
    const edit = (from, to) => `修改文案「${file}」把「${from}」改为「${to}」`;
    await f.say("开始");
    await feed.say(`授权项目「${project}」`);
    await f.channel.queue;
    const offer = feed.pending()[0];
    assert.ok(offer, "missing project confirmation");
    assert.ok(offer.body.includes(project));
    assert.match(offer.body, /文案.*子目录/u);
    assert.deepEqual(offer.options.map((o) => o.action), ["grant-project", "deny"]);
    const quote = f.sent.findLast((m) => m.text?.includes(offer.body));
    assert.ok(quote);
    await f.say("同意", quote.id);
    await f.say("仅允许本步", quote.id);
    assert.equal(feed.pending().length, 1);
    await f.say("始终允许这个项目", quote.id);
    await outcome(f, /已授权项目/u);
    assert.equal(readFileSync(file, "utf8"), "first title");
    await feed.say(edit("first", "second"));
    await outcome(f, /已修改 1 处/u);
    assert.equal(readFileSync(file, "utf8"), "second title");
    assert.deepEqual(feed.pending(), []);
    await f.say("查看项目授权");
    await f.channel.queue;
    const entry = f.sent.findLast((m) => m.text?.includes("撤销项目授权 ") && m.text.includes(project));
    const revoke = entry?.text.match(/撤销项目授权 [a-f0-9]{8}/iu)?.[0];
    assert.ok(revoke);
    await f.say(revoke);
    await outcome(f, /已撤销项目授权/u);
    await feed.say(edit("second", "third"));
    assert.deepEqual(feed.pending()[0]?.options.map((o) => o.action), ["grant-step", "deny"]);
    assert.equal(readFileSync(file, "utf8"), "second title");
    assert.equal(herd.openTasks().length, 0);
  } finally {
    await herd.stop();
    rmSync(project, { recursive: true, force: true });
  }
});

test("a fresh Weixin edit survives a Host restart but never a replacement root or an old quote", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const first = await scopedFileFixture(t);
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lulu-restart-")));
  const root = join(base, "Guide");
  const file = join(root, "title.md");
  const sibling = join(base, "elsewhere", "Guide");
  const other = join(sibling, "title.md");
  const request = (path) => `修改文案「${path}」把「before」改为「after」`;
  mkdirSync(root);
  mkdirSync(sibling, { recursive: true });
  writeFileSync(file, "before");
  writeFileSync(other, "before");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  let stale;
  try {
    await first.f.say(`授权项目「${root}」`);
    await first.f.channel.queue;
    const offer = first.feed.pending()[0];
    assert.ok(offer);
    const quoted = first.f.sent.findLast((m) => m.text?.includes(offer.body));
    const voice = first.f.packet("", quoted.id);
    voice.item_list = [{ type: 3, voice_item: { text: "始终允许这个项目" }, ref_msg: { svr_id: quoted.id } }];
    await first.f.channel.receive(voice);
    await first.f.say("始终允许这个项目");
    assert.equal(first.feed.pending().length, 1);
    first.f.later(1000);
    const decision = first.f.packet("");
    decision.item_list = [{ type: 3, voice_item: { text: "始终允许这个项目" }, ref_msg: { svr_id: quoted.id } }];
    await first.f.channel.receive(decision);
    await first.f.channel.receive(decision);
    await assert.rejects(first.feed.press(offer.target, "grant-project"));
    await outcome(first.f, /已授权项目/u);
    await first.f.say(request(other));
    stale = first.feed.pending()[0].target;
  } finally {
    await first.herd.stop();
  }
  await delay(10);
  const planner = res ? prepareFileGrant : filePlanner(join(first.base, "LuluFiles"));
  const { herd, feed, f } = await ownerFixture(t, planner, fixture(t), first.f.home);
  try {
    await assert.rejects(feed.press(stale, "grant-step"));
    await f.say(request(file), "90071992547400000");
    const voiceEdit = f.packet("");
    voiceEdit.item_list = [{ type: 3, voice_item: { text: request(file) } }];
    await f.channel.receive(voiceEdit);
    assert.equal(readFileSync(file, "utf8"), "before");
    const fresh = f.packet(request(file));
    await f.channel.receive(fresh);
    await f.channel.receive(fresh);
    await outcome(f, /已修改 1 处/u);
    assert.equal(f.sent.filter((m) => m.text?.includes("已修改 1 处")).length, 1);
    assert.equal(readFileSync(file, "utf8"), "after");
    assert.deepEqual(feed.pending(), []);
    await f.say(request(other));
    const pending = feed.pending()[0];
    assert.deepEqual(pending.options.map((v) => v.action), ["grant-step", "deny"]);
    await feed.press(pending.target, "deny");
    assert.equal(readFileSync(other, "utf8"), "before");
    renameSync(root, root + "-old");
    mkdirSync(root);
    writeFileSync(file, "before");
    await f.say(request(file));
    await outcome(f, /项目授权、文件或配对已变化/u);
    assert.equal(readFileSync(file, "utf8"), "before");
    await feed.say("查看项目授权");
    await outcome(f, /暂不可用/u);
    const code = f.sent.findLast((m) => m.text?.includes("暂不可用")).text.match(/撤销项目授权 [a-f0-9]{8}/iu)?.[0];
    await feed.say(code);
    await outcome(f, /已撤销项目授权/u);
    await f.say(request(file));
    assert.equal(feed.pending().length, 1);
    assert.equal(readFileSync(file, "utf8"), "before");
  } finally {
    await herd.stop();
  }
});

test("the packaged Host socket and Weixin share one permission and publish a path-free change event", {
  skip: !res || process.platform !== "darwin",
}, async (t) => {
  const { Host } = await import(runtime(host, "packages/host/src/host.ts"));
  const { writeConfig } = await import(runtime(host, "packages/host/src/config.ts"));
  const { connectHost, serveApi, socketPath } = await import(runtime(host, "packages/host/src/server.ts"));
  const f = fixture(t);
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lulu-ledger-")));
  const project = join(base, "Guide");
  const file = join(project, "title.md");
  mkdirSync(project);
  writeFileSync(file, "First title");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  f.channel.followUpScope = "b".repeat(64);
  writeConfig(f.home, { channel: { channelId: "local", ownerId: binding.ownerId, data: {} } });
  const service = new Host({
    home: f.home, userHome: f.home, profiles: () => [], env: {},
    secrets: { get: () => undefined, set() {}, delete() {} },
    createChannel: () => { throw Error("Unexpected channel"); },
    createWeixin: () => f.channel,
  });
  let client, server;
  try {
    await service.start();
    const address = socketPath(f.home);
    server = await serveApi(service, address);
    client = await connectHost(address);
    const events = [];
    client.onEvent((e) => { if (e.topic === "project-permissions") events.push(e.data); });
    const api = client.host;
    assert.equal((await api.status()).channel.weixin, true);
    assert.deepEqual(await api.projectPermissions(), []);
    await f.say("任务列表");
    const view = await api.petSay(`授权项目「${project}」`);
    const offer = view.pending.find((p) => p.options.some((o) => o.action === "grant-project"));
    assert.ok(offer);
    assert.deepEqual(await api.projectPermissions(), []);
    await api.petPress(offer.target, "grant-project");
    const [entry] = await api.projectPermissions();
    assert.equal(entry.root, project);
    assert.equal(entry.source, "desktop");
    assert.equal(entry.active, true);
    assert.deepEqual(events, [null]);
    await api.petSay(`修改文案「${file}」把「First」改为「Second」`);
    await outcome(f, /已修改 1 处/u);
    assert.equal(readFileSync(file, "utf8"), "Second title");
    // Exercise both pending branches in one signed Host. The project
    // decision only covered the preceding edit. It cannot run Node or npm.
    const testFile = join(project, "logic.test.cjs");
    const started = join(project, "ran");
    writeFileSync(testFile, 'require("node:assert/strict").equal(6 * 7, 42);');
    writeFileSync(join(project, ".npmrc"), "offline=true\naudit=false\nfund=false\n");
    writeFileSync(join(project, "package.json"), JSON.stringify({
      name: "isolated-joint-project", version: "0.0.1", private: true,
      scripts: { test: "node run.cjs" },
    }));
    writeFileSync(join(project, "run.cjs"), 'require("node:fs").appendFileSync("ran", "once")');
    const limited = await api.petSay("运行受限测试「" + testFile + "」");
    const scoped = limited.pending.find((p) => p.options.some((o) => o.action === "grant-restricted"));
    assert.ok(scoped);
    assert.deepEqual(scoped.options.map((o) => o.action), ["grant-restricted", "deny"]);
    await api.petPress(scoped.target, "grant-restricted");
    await outcome(f, /受限测试正常退出（退出码 0）/u);
    await f.say("整机运行测试「" + project + "」");
    await f.channel.queue;
    const machine = f.sent.findLast((m) => m.text?.includes("本次整机全权") && m.text.includes(project));
    assert.ok(machine);
    await f.say("始终允许这个项目", machine.id);
    await f.say("同意", machine.id);
    assert.equal(existsSync(started), false);
    await f.say("本次整机全权", machine.id);
    await outcome(f, /项目测试正常退出（退出码 0）/u);
    assert.equal(readFileSync(started, "utf8"), "once");
    const repeat = await api.petSay("整机运行测试「" + project + "」");
    const separate = repeat.pending.find((p) => p.options.some((o) => o.action === "grant-machine"));
    assert.ok(separate);
    await api.petPress(separate.target, "deny");
    assert.equal(readFileSync(started, "utf8"), "once");
    assert.deepEqual(await api.projectPermissions(), [entry]);
    assert.deepEqual(events, [null]);
    await f.say("撤销项目授权 " + entry.code);
    await outcome(f, /已撤销项目授权/u);
    assert.deepEqual(await api.projectPermissions(), []);
    assert.deepEqual(events, [null, null]);
    assert.equal(await api.revokeProjectPermission(entry.code), false);
    await f.say(`授权项目「${project}」`);
    await f.channel.queue;
    const quote = f.sent.findLast((m) => m.text?.includes("始终允许这个项目") && m.text.includes(project));
    assert.ok(quote);
    await f.say("始终允许这个项目", quote.id);
    const [next] = await api.projectPermissions();
    assert.equal(next.source, "weixin");
    assert.notEqual(next.code, entry.code);
    assert.equal(await api.revokeProjectPermission(next.code), true);
    assert.deepEqual(await api.projectPermissions(), []);
    assert.deepEqual(events, [null, null, null, null]);
    assert.equal(readFileSync(file, "utf8"), "Second title");

    const script = join(project, "guide.test.cjs");
    writeFileSync(script, 'require("node:assert/strict").equal(require("./gate.cjs"), 42);');
    writeFileSync(join(project, "gate.cjs"), "module.exports = 42;");
    const inspection = await api.petSay(
      "授权项目「" + project + "」并允许受限测试「guide.test.cjs」只读「gate.cjs」",
    );
    const combined = inspection.pending.find((p) => p.options.some((o) => o.action === "grant-project"));
    assert.ok(combined);
    assert.match(combined.body, /guide\.test\.cjs.*gate\.cjs/su);
    await api.petPress(combined.target, "grant-project");
    const [decision] = await api.projectPermissions();
    assert.deepEqual(decision.test, ["guide.test.cjs", "gate.cjs"]);
    assert.equal(decision.testActive, true);
    assert.equal(readFileSync(file, "utf8"), "Second title");
    const offset = f.sent.length;
    await api.petSay("修改文案「" + file + "」把「Second」改为「Third」并运行已授权测试");
    await outcome(f, /已修改 1 处[\s\S]*受限测试正常退出（退出码 0）/u);
    assert.equal(readFileSync(file, "utf8"), "Third title");
    assert.equal(f.sent.slice(offset).filter((m) => m.text?.includes("已修改 1 处")).length, 1);
    writeFileSync(script, "process.exit(46);");
    assert.equal((await api.projectPermissions())[0].testActive, false);
    await api.petSay("修改文案「" + file + "」把「Third」改为「Fourth」并运行已授权测试");
    await outcome(f, /已授权测试或权限已变化，未修改/u);
    assert.equal(readFileSync(file, "utf8"), "Third title");
    await f.say("撤销项目授权 " + decision.code);
    assert.deepEqual(await api.projectPermissions(), []);
    assert.deepEqual(events, [null, null, null, null, null, null]);

    // Use the installed Host through its socket and only a synthetic project.
    // No dependencies, user npm configuration or registry are required.
    const proof = join(project, "ran-sequence");
    writeFileSync(join(project, ".npmrc"), "offline=true\naudit=false\nfund=false\n");
    writeFileSync(join(project, "package.json"), JSON.stringify({
      name: "test-sequence", private: true, scripts: { test: "node verify.cjs" },
    }));
    writeFileSync(join(project, "verify.cjs"), [
      'const fs = require("node:fs");',
      'require("node:assert/strict").equal(fs.readFileSync("title.md", "utf8"), "Fourth title");',
      'fs.appendFileSync("ran-sequence", "once");',
    ].join("\n"));
    const single = await api.petSay(
      "修改文案「" + file + "」把「Third」改为「Fourth」，然后整机运行测试「" + project + "」",
    );
    const proposed = single.pending.find((p) => p.options.some((o) => o.action === "grant-machine"));
    assert.deepEqual(proposed.options.map((o) => o.action), ["grant-step", "grant-machine", "deny"]);
    assert.equal(readFileSync(file, "utf8"), "Third title");
    assert.equal(existsSync(proof), false);
    const start = f.sent.length;
    await api.petPress(proposed.target, "grant-machine");
    await outcome(f, /已修改 1 处[\s\S]*项目测试正常退出（退出码 0）/u);
    assert.equal(readFileSync(file, "utf8"), "Fourth title");
    assert.equal(readFileSync(proof, "utf8"), "once");
    assert.equal(f.sent.slice(start).filter((m) => /已修改 1 处|项目测试正常退出/u.test(m.text)).length, 1);
    assert.deepEqual(await api.projectPermissions(), []);
    assert.deepEqual(events, [null, null, null, null, null, null]);

    // The named entry now exits 46. Verify that a fresh phone decision
    // selects only that entry and cannot run the previous npm command.
    const mark = f.sent.length;
    const temporary = await api.petSay(
      "修改文案「" + file + "」把「Fourth」改为「Fifth」，然后运行受限测试「" + script + "」",
    );
    const check = temporary.pending.find((p) => p.options.some((o) => o.action === "grant-checked"));
    assert.deepEqual(check.options.map((o) => o.action), ["grant-step", "grant-checked", "deny"]);
    await f.channel.queue;
    const request = f.sent.slice(mark).find((m) => m.text?.includes(check.body));
    assert.ok(request);
    await f.say("本次整机全权", request.id);
    assert.equal(readFileSync(file, "utf8"), "Fourth title");
    await f.say("修改并运行受限测试", request.id);
    await outcome(f, /已修改 1 处[\s\S]*受限测试未通过（退出码 46）/u);
    assert.equal(readFileSync(file, "utf8"), "Fifth title");
    assert.equal(readFileSync(proof, "utf8"), "once");
    assert.equal(f.sent.slice(mark).filter((m) => /已修改 1 处|退出码/u.test(m.text)).length, 1);
    assert.deepEqual(await api.projectPermissions(), []);
    assert.deepEqual(events, [null, null, null, null, null, null]);
  } finally {
    client?.close();
    await server?.close();
    await service.stop();
  }
});

function referencePair(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lulu-reference-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "Project");
  const target = join(root, "docs", "title.md");
  const folder = join(base, "Design drafts");
  const reference = join(folder, "title.txt");
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(folder);
  const contents = "private fixture title 49";
  writeFileSync(target, contents);
  writeFileSync(reference, contents);
  const request = (file = reference) =>
    "授权项目「" + root + "」并核对文案「" + target + "」与参考稿「" + file + "」";
  return { root, folder, target, reference, contents, request };
}

test("a reference is read once and never becomes a project permission after restart", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const first = await scopedFileFixture(t);
  const { root, folder, target, reference, contents, request } = referencePair(t);
  try {
    await first.f.say(request());
    await first.f.channel.queue;
    const [offer] = first.feed.pending();
    assert.ok(offer, "missing one-time comparison and project choice");
    assert.deepEqual(offer.options.map((o) => o.action), ["grant-step", "grant-project", "deny"]);
    assert.ok([root, target, reference].every((path) => offer.body.includes(path)));
    assert.match(offer.body, /仅本次只读/u);
    const quote = first.f.sent.findLast((m) => m.text?.includes(offer.body));
    assert.ok(quote);
    await first.f.say("同意", quote.id);
    assert.equal(first.feed.pending().length, 1);
    assert.deepEqual(await first.herd.projectPermissions(), []);
    const approve = first.f.packet("始终允许这个项目", quote.id);
    await first.f.channel.receive(approve);
    await first.f.channel.receive(approve);
    await outcome(first.f, /已授权项目/u);
    assert.equal(first.f.sent.filter((m) => m.text?.includes("两份文案一致")).length, 1);
    assert.ok(first.f.sent.every((m) => !m.text?.includes(contents)));
    assert.deepEqual(first.feed.pending(), []);
    assert.deepEqual((await first.herd.projectPermissions()).map((row) => row.root), [root]);
    assert.equal(readFileSync(target, "utf8"), contents);
    assert.equal(readFileSync(reference, "utf8"), contents);
  } finally {
    await first.herd.stop();
  }
  const db = new DatabaseSync(join(first.f.home, "herd.db"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT * FROM project_grants").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].root, root);
    assert.equal(rows[0].action, "edit-v1");
    assert.ok(!JSON.stringify(rows).includes(folder));
  } finally {
    db.close();
  }
  await delay(10);
  const planner = res ? prepareFileGrant : filePlanner(join(first.base, "LuluFiles"));
  const { herd, feed, f } = await ownerFixture(t, planner, fixture(t), first.f.home);
  try {
    const edit = (file) => "修改文案「" + file + "」把「49」改为「50」";
    await f.say(edit(target));
    await outcome(f, /已修改 1 处/u);
    assert.deepEqual(feed.pending(), []);
    assert.equal(readFileSync(target, "utf8"), contents.replace("49", "50"));
    const recheck = request().slice(request().indexOf("核对文案"));
    await f.say(recheck, "90071992547400000");
    assert.deepEqual(feed.pending(), []);
    await f.say(recheck);
    const [again] = feed.pending();
    assert.ok(again, "even a saved project requires fresh consent for the reference");
    assert.deepEqual(again.options.map((o) => o.action), ["grant-step", "deny"]);
    await feed.press(again.target, "grant-step");
    await outcome(f, /两份文案不同/u);
    assert.equal((await herd.projectPermissions()).length, 1);
    await f.say(edit(reference));
    const [pending] = feed.pending();
    assert.deepEqual(pending.options.map((o) => o.action), ["grant-step", "deny"]);
    await feed.press(pending.target, "deny");
    assert.equal(readFileSync(reference, "utf8"), contents);
    const [entry] = await herd.projectPermissions();
    assert.equal(herd.revokeProjectPermission(entry.code), true);
    assert.deepEqual(await herd.projectPermissions(), []);
  } finally {
    await herd.stop();
  }
});

test("a comparison never stores permissions after a step, denial, or a replaced reference", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const { f, feed, herd } = await scopedFileFixture(t);
  const { target, reference, contents, request } = referencePair(t);
  try {
    await f.say(request());
    const [denied] = feed.pending();
    await feed.press(denied.target, "deny");
    await assert.rejects(feed.press(denied.target, "grant-project"));
    await f.say(request());
    const [once] = feed.pending();
    await feed.press(once.target, "grant-step");
    await outcome(f, /仅核对这一次/u);
    assert.deepEqual(await herd.projectPermissions(), []);
    await feed.say(request());
    const [changed] = feed.pending();
    renameSync(reference, reference + "-old");
    writeFileSync(reference, contents);
    await feed.press(changed.target, "grant-project");
    await outcome(f, /未完成核对/u);
    assert.deepEqual(await herd.projectPermissions(), []);
    assert.deepEqual(feed.pending(), []);
    assert.ok(f.sent.every((m) => !m.text?.includes(contents)));
    for (const file of [target, reference, reference + "-old"])
      assert.equal(readFileSync(file, "utf8"), contents);
    assert.deepEqual(herd.tasks(), []);
  } finally {
    await herd.stop();
  }
});
