// Run the same scenario in the workspace and with a staged app's own Node,
// Host, channel, ACP bridge and Pi. Only the model and transport are fixtures.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { binding, captureUploads, pairedFixture } from "./fixtures/paired.mjs";
import { dirtyProject, scriptedPi } from "./fixtures/pi.mjs";

const candidate = process.env.LULU_TEST_CANDIDATE;
const res = candidate && realpathSync(join(candidate, "Contents/Resources"));
const host = res ? join(res, "host") : join(import.meta.dirname, "../../../apps/agentherd");
const channel = res ? join(res, "trial/scripts/lulu-v2/weixin") : import.meta.dirname;
const agents = res ? join(res, "agents") : join(host, "apps/desktop/agents");
function runtime(...parts) {
  const file = realpathSync(join(...parts));
  if (res) assert.ok(file.startsWith(res + sep), "runtime escaped the candidate");
  return file;
}
if (res) assert.equal(realpathSync(process.execPath), runtime(res, "trial/node"));
const { WeixinChannel } = await import(runtime(channel, "native-channel.mjs"));
const { openState } = await import(runtime(channel, "bridge.mjs"));
const { decryptAesEcb } = await import(
  runtime(channel, "node_modules/@tencent-weixin/openclaw-weixin/dist/src/cdn/aes-ecb.js")
);
const { parseBatchAnswer } = await import(runtime(host, "packages/core/src/inbox.ts"));
const { Herd } = await import(runtime(host, "packages/core/src/herd.ts"));
const { Herder } = await import(runtime(host, "packages/herder/src/herder.ts"));
const { PetFeed } = await import(runtime(host, "packages/host/src/pet.ts"));
const { weixinPages } = await import(runtime(host, "packages/host/src/weixin-pages.ts"));
const {
  registerFauxProvider,
  fauxAssistantMessage: reply,
  fauxToolCall: tool,
  streamSimple,
} = await import(
  runtime(
    res ? host : join(host, "packages/herder"),
    "node_modules/@earendil-works/pi-ai/dist/compat.js",
  )
);
const manifest = join(agents, "pi/current.json");
const pi = res || existsSync(manifest) ? JSON.parse(readFileSync(runtime(manifest), "utf8")) : null;
const bin = runtime(host, "packages/pi-acp/bin/pi-acp.ts");
const html =
  '<!doctype html><meta charset="utf-8"><body style="margin:0;display:grid;place-items:center;min-height:100vh"><h1 style="text-align:center">Hello Lulu</h1>\r\n<p data-copy="keep">报名正文 &amp; 说明</p></body>';
const blue = html.replace("text-align:center", "text-align:center;color:blue");
const larger = html.replace("text-align:center","text-align:center;font-size:48px");
const newHeading = '<h1 style="text-align:center;font-size:48px">Hello Lulu</h1>';
const request =
  "新建一个测试项目，创建 hello.html，页面中央显示 Hello Lulu，请勿修改已有项目。";

const pageMark = (text) => text.match(/版本 ([A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4})/u)?.[1];

async function until(check, reason) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await sleep(20);
  }
  assert.fail(reason);
}

const headingCases = [
  "heading", "changed", "rejected-heading", "extra", "insert", "semantic", "blue",
  "unchanged", "another", "ambiguous", "no-call", "nested", "style", "duplicate", "main-text", "main-body",
];
for (const scenario of ["create", "deny", "withheld", "reconnect", "direct", "recovered-direct", "spoken", "spoken-deny", ...headingCases]) {
  const deny = scenario === "deny" || scenario === "withheld" || scenario === "spoken-deny";
  const offline = scenario === "reconnect" || scenario === "recovered-direct";
  const direct = scenario === "direct" || scenario === "recovered-direct";
  const heading = headingCases.includes(scenario);
  test(scenario.startsWith("spoken")
    ? "a fresh owner voice decision reaches the real page gate exactly once: " + scenario
    : direct ? "verified natural page pickup: " + scenario : heading ? "verified heading edit: " + scenario : scenario === "withheld"
    ? "refusal seals the Pi turn even when the session cancellation is withheld"
    : deny
    ? "refusal closes the page request without a write or pickup"
    : offline
      ? "desktop page approval before first contact preserves pickup on a recovered summary"
      : "Weixin page creation, pickup and a separately approved edit on one task", {
    timeout: 45000,
    skip: !res && !pi && "local Pi unavailable",
  }, async (t) => {
    const f = pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer });
    const count = scenario === "blue" ? 0 : scenario === "semantic" ? 1 : 2;
    const unchanged = ["first", "second"].slice(0, count).map((name) => dirtyProject(f.home, name));
    const uploads = captureUploads(f, decryptAesEcb);
    const original = scenario === "ambiguous" ? html + "<h1>Another</h1>"
      : scenario === "main-text" ? "<main>Hello Lulu</main>"
      : scenario === "main-body" ? "<main>Hello Lulu</main><p>正文</p>" : html;
    const proposed = {
      "main-text": "<main>Other content</main>",
      "main-body": '<main style="color:blue">Hello Lulu</main>',
      extra: blue.replace("报名正文", "额外改写"),
      insert: newHeading + "<p>额外改写</p>",
      blue: newHeading.replace("font-size:48px", "color:blue"),
      unchanged: '<h1 style="text-align:center">Hello Lulu</h1>',
      another: '<h1 onclick="bad()">Hello Lulu</h1>',
      nested: '<h1 style="text-align:center"><span>Hello Lulu</span></h1>',
      style: newHeading.replace("font-size:48px", "display:none"),
      duplicate: newHeading.replace("<h1 ", '<h1 style="text-align:center" '),
    };
    const steps = deny ? ["lulu_create_html"]
      : scenario === "no-call" ? ["lulu_create_html", null]
      : heading && scenario !== "extra" ? ["lulu_create_html", null, "lulu_edit_heading"]
      : ["lulu_create_html", null, "write", "read"];
    const worker = await scriptedPi(t, steps, original, proposed[scenario] ?? (heading ? newHeading : undefined));
    const fake = registerFauxProvider();
    const feed = new PetFeed({ changed() {} });
    let herder;
    const herd = new Herd({
      home: f.home,
      userHome: f.home,
      channel: feed.wrap(f.channel),
      binding,
      locale: "zh-CN",
      mode: "observe",
      followUpScope: "test-link",
      pagePickup: (message) => f.channel.pagePickup(message),
      bindingCurrent: () => f.channel.live(),
      toolProgress: (e) => f.channel.progress(e),
      profiles: [
        {
          id: "pi",
          name: "Pi",
          exporter: null,
          command: [
            process.execPath,
            bin,
            "--pi",
            runtime(agents, "pi", pi.version, pi.executable),
            "--",
            "--no-skills",
            "--no-prompt-templates",
            "--no-context-files",
            "--no-extensions",
          ],
          env: { HOME: f.home, PI_CODING_AGENT_DIR: join(f.home, "pi"), ...worker.env },
        },
      ],
      agentModels: {
        list: () => [{ ref: "local/fixture", agents: ["pi"] }],
        launchFor: () => ({ env: worker.env }),
      },
      herder: (host) =>
        (herder = new Herder({ host, model: fake.getModel(), streamFn: streamSimple, lookup: false })),
    });
    f.channel.followUps = herd.followUps;
    f.channel.pages = (taskId) => weixinPages(herd, f.home, binding.ownerId, Date.now(), taskId);
    const cards = () => f.sent.filter((m) => m.text?.startsWith("待审批 ·"));
    const reports = () => f.sent.filter((m) => m.text?.includes("取件 "));
    const approval = async (desktopOnly = false) => {
      await until(() => f.channel.pending.size === 1, "missing file approval");
      await f.channel.queue;
      const [item] = f.channel.pending.values();
      if (desktopOnly) assert.equal(item.server, undefined);
      else assert.ok(item.server);
      assert.equal(feed.pending().length, 1);
      assert.equal(feed.pending()[0].target, item.target);
      return item;
    };
    try {
      await herd.start();
      fake.setResponses([
        reply([tool("session_start", { name: "创建网页", ownerText: request })], {
          stopReason: "toolUse",
        }),
        reply("已开始"),
        reply("已结束"),
      ]);
      if (offline) await feed.say(request);
      else {
        const packet = f.packet(request);
        await f.channel.receive(packet);
        await f.channel.receive(packet);
      }
      const initial = await approval(offline);
      const [task] = herd.tasks();
      const dir = join(f.home, "tasks", task.id.slice(0, 8));
      const file = join(dir, "hello.html");
      assert.equal(herd.tasks().length, 1);
      assert.equal(herd.store.getItem(initial.target).cwd, dir);
      assert.ok(initial.summary.includes(file));
      // The paired pet and phone share the same first-turn creation guard.
      assert.deepEqual(
        worker.requests[0].tools.map((t) => t.function.name).sort(),
        ["lulu_create_html"],
      );
      assert.equal(existsSync(file), false);
      let cancellations = 0;
      if (scenario === "withheld") {
        // Delay the independent ACP notification indefinitely. The tool
        // answer itself must keep Pi from asking for another model turn.
        const following = herd.ctx.following.get(herd.store.getItem(initial.target).sessionId);
        assert.ok(following.connection && following.request);
        t.mock.method(following.connection, "cancel", async () => { cancellations++; });
      }
      if (offline) {
        await feed.press(initial.target, "allow");
        await until(
          () => herd.followUps.pending().some((u) => u.taskId === task.id && u.change === "done"),
          "missing desktop completion",
        );
        assert.equal(f.sent.length, 0);
        assert.deepEqual(feed.pending(), []);
        assert.equal(uploads.length, 0);
        await f.say("任务列表");
        await f.channel.recovery;
        await f.channel.queue;
      } else if (scenario.startsWith("spoken")) {
        f.later(1000);
        const msg = f.packet("");
        msg.item_list = [{ type: 3, voice_item: { text: deny ? "不同意" : "行，就这么做" } }];
        await f.channel.receive(msg);
        await f.channel.receive(msg);
        await f.say("同意", initial.server);
      } else await f.say(deny ? "拒绝" : "同意", initial.server);
      if (deny) {
        await until(() => herd.tasks()[0].stage === "failed", "refusal did not stop the task");
        assert.equal(herd.store.getItem(initial.target).state, "decided");
        await f.say("同意", initial.server);
        await f.say("取文件");
        await f.channel.queue;
        assert.equal(existsSync(file), false);
        assert.deepEqual(readdirSync(dir), []);
        if (scenario === "withheld") assert.equal(cancellations, 1);
        assert.equal(worker.requests.length, 1);
        assert.equal(reports().length, 0);
        assert.equal(f.channel.pending.size, 0);
        assert.deepEqual(feed.pending(), []);
        assert.deepEqual(weixinPages(herd, f.home, binding.ownerId), []);
        assert.equal(cards().length, 1);
        assert.equal(uploads.length, 0);
        return;
      }
      await until(() => reports().length === 1, "missing first pickup report");
      assert.equal(herd.tasks()[0].stage, "done");
      assert.equal(cards().length, offline ? 0 : 1);
      assert.equal(worker.requests.length, 2);
      assert.match(JSON.stringify(worker.requests.at(-1).messages.at(-1)), /Hello Lulu/);
      assert.equal(readFileSync(file, "utf8"), original);
      assert.deepEqual(readdirSync(dir), ["hello.html"]);
      const [first] = reports();
      assert.equal(uploads.length, 0);
      const collect = async (text) => {
        await herder.idle();
        await f.channel.queue;
        fake.setResponses([
          reply([tool("request_page", {})], { stopReason: "toolUse" }),
          reply("已在手机上打开"),
        ]);
        await f.say(text);
        await herder.idle();
        await f.channel.queue;
        assert.ok(!f.sent.some((m) => m.text?.includes("已在手机上打开")));
      };
      if (direct) await collect("发我看看");
      else {
        await f.say("直接给我文件", first.id);
        await f.say("发给我", first.id);
      }
      assert.deepEqual(uploads, [Buffer.from(original)]);
      if (offline) {
        assert.ok(pageMark(first.text));
        assert.doesNotMatch(first.text, /已结束|<!doctype|workspace|\/tasks\//iu);
        assert.equal(herd.followUps.pending().length, 0);
        await f.say("任务列表");
        await f.channel.recovery;
        await f.channel.queue;
        assert.equal(reports().length, 1);
        assert.equal(uploads.length, 1);
        assert.equal(f.sent.filter((m) => m.item.type === 4).length, 1);
        return;
      }
      const edits = {
        blue: "把标题改成蓝色",
        changed: "别碰正文，把主标题调大些",
        "rejected-heading": "正文还是原样，主标题大些",
        semantic: "最上面 Hello Lulu 那行看起来还是小，帮我再放大点",
      };
      const change = edits[scenario] ?? (heading
        ? "报名页标题再大一点，正文字一个都不要改"
        : "把这个网页的文字改成蓝色");
      fake.setResponses([
        reply([tool("session_prompt", { task: task.id, text: change, ...(scenario === "semantic" ? {headingOnly:true} : {}) })], { stopReason: "toolUse" }),
        reply("正在修改"),
        reply("已修改标题"),
      ]);
      const follow = f.packet(change, first.id);
      await f.channel.receive(follow);
      await f.channel.receive(follow);
      if (["extra", "insert", "ambiguous", "unchanged", "another", "nested", "style", "duplicate", "main-text", "main-body", "no-call"].includes(scenario)) {
        await until(() => herd.tasks()[0].stage === "failed", "unverified revision did not stop");
        await f.channel.queue;
        assert.equal(cards().length, 1);
        assert.equal(reports().length, 1);
        assert.equal(readFileSync(file, "utf8"), original);
        assert.equal(uploads.length, 1);
        assert.deepEqual(readdirSync(dir), ["hello.html"]);
        return;
      }
      const next = await approval();
      if (heading) {
        assert.deepEqual(worker.requests[2].tools.map(t => t.function.name), ["lulu_edit_heading"]);
        assert.match(next.summary, /只改.*标题/);
        assert.ok(next.summary.includes(pageMark(first.text)));
        assert.match(next.summary, scenario === "blue" ? /color:blue/ : /font-size:48px/);
        assert.doesNotMatch(JSON.stringify(herd.store.getItem(next.target).toolCall.rawInput), /报名正文/);
        assert.doesNotMatch(next.summary, /报名正文/);
      }
      assert.notEqual(next.target, initial.target);
      assert.equal(herd.store.getItem(next.target).cwd, dir);
      await f.say("同意", initial.server);
      assert.equal(readFileSync(file, "utf8"), original);
      assert.equal(f.channel.pending.size, 1);
      if (scenario === "changed" || scenario === "rejected-heading") {
        const current = scenario === "changed" ? html.replace("报名正文","本人保存") : html;
        if (scenario === "changed") writeFileSync(file, current);
        await f.say(scenario === "changed" ? "同意" : "拒绝", next.server);
        await until(() => herd.tasks()[0].stage === "failed", "revision failure not reported");
        await f.channel.queue;
        assert.equal(readFileSync(file, "utf8"), current);
        assert.equal(reports().length, 1);
        assert.equal(cards().length, 2);
        assert.equal(uploads.length, 1);
        assert.deepEqual(weixinPages(herd, f.home, binding.ownerId), []);
        return;
      }
      await f.say("同意", next.server);
      await until(() => reports().length === 2, "missing updated pickup report");
      await f.channel.queue;
      assert.equal(cards().length, 2);
      assert.equal(worker.requests.length, heading ? 4 : 5);
      assert.match(JSON.stringify(worker.requests.at(-1).messages.at(-1)), heading && scenario !== "blue" ? /font-size:48px/ : /color:blue/);
      assert.equal(herd.tasks()[0].stage, "done");
      assert.deepEqual(
        herd.tasks().map((row) => row.id),
        [task.id],
      );
      assert.equal(
        herd.store.transcript(task.id).filter((e) => e.role === "prompt" && e.text.includes(change))
          .length,
        1,
      );
      assert.equal(readFileSync(file, "utf8"), heading && scenario !== "blue" ? larger : blue);
      assert.deepEqual(readdirSync(dir), ["hello.html"]);
      if (!direct) await f.say("发给我", first.id);
      assert.equal(uploads.length, 1);
      const originalMark = pageMark(first.text);
      const revisedMark = pageMark(reports()[1].text);
      assert.ok(originalMark && revisedMark && originalMark !== revisedMark);
      if (direct) {
        await collect("给我刚改好的那份");
        await f.say("发给我", first.id);
      } else await f.say("发给我html文件", reports()[1].id);
      assert.deepEqual(uploads, [Buffer.from(original), Buffer.from(heading && scenario !== "blue" ? larger : blue)]);
      assert.deepEqual(
        f.sent.filter((m) => m.item.type === 4).map((m) => m.item.file_item.file_name),
        ["hello.html", "hello.html"],
      );
      assert.deepEqual(feed.pending(), []);
      assert.equal(f.channel.pending.size, 0);
    } finally {
      await herd.stop();
      fake.unregister();
      for (const check of unchanged) check();
    }
  });
}

test("an expired report still identifies the right namesake in a reordered pickup list", async (t) => {
  const f = pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer }, true);
  await f.init();
  const uploads = captureUploads(f, decryptAesEcb);
  const name = "hello.html";
  const items = new Map();
  const decisions = [];
  const tasks = [];
  for (const suffix of ["a", "b"]) {
    const id = suffix.repeat(8) + "-1234-4567-8901-123456789012";
    const cwd = join(f.home, "tasks", id.slice(0, 8));
    mkdirSync(cwd, { recursive: true });
    const file = join(cwd, name);
    const content = "<h1>" + suffix + "</h1>";
    writeFileSync(file, content);
    const itemId = "private-action-" + suffix;
    tasks.push({
      id, cwd, title: "创建网页", profileId: "pi", stage: "done", workspace: { kind: "scratch" },
    });
    decisions.push({
      ownerId: binding.ownerId, action: "allow", source: "human", itemId,
      createdAt: new Date(Date.now() - 1000).toISOString(),
    });
    items.set(itemId, {
      cwd, sessionId: id, profileId: "pi", kind: "permission", state: "decided",
      toolCall: { kind: "edit", title: "Write " + file, paths: [file], rawInput: { path: name, content } },
    });
  }
  const herd = {
    tasks: () => tasks,
    completedPages: (owner, _at, taskId) => decisions.flatMap((d) => {
      const item = items.get(d.itemId);
      if (d.ownerId !== owner || (taskId && item.sessionId !== taskId)) return [];
      return [{
        ...d, taskId: item.sessionId, requestId: "request-" + d.itemId, call: "call-" + d.itemId,
        completed: true, name,
        digest: createHash("sha256").update(item.toolCall.rawInput.content).digest("hex"),
      }];
    }),
    store: {
      task: (id) => tasks.find((row) => row.id === id),
      getItem: (id) => items.get(id),
    },
  };
  f.channel.pages = (id) => weixinPages(herd, f.home, binding.ownerId, Date.now(), id);
  assert.equal(f.channel.pages().length, 2);
  for (const { id } of tasks)
    await f.channel.send({ kind: "report", result: "done", taskId: id, title: "网页完成", body: "已创建" });
  await f.channel.queue;
  const [a, b] = f.sent;
  const first = pageMark(a.text);
  const second = pageMark(b.text);
  assert.ok(first && second && first !== second, "namesakes need distinct marks on their reports");
  const expired = a.text.match(/取件 [A-F0-9]{8}/u)?.[0];
  assert.ok(expired);
  f.later(300000);
  decisions.reverse();
  await f.say(expired);
  await f.say("取文件");
  const list = f.sent.at(-1).text;
  const rows = list.split("\n\n").slice(1);
  assert.deepEqual(rows.map(pageMark), [second, first]);
  for (const text of [a.text, b.text, list]) {
    assert.ok(!text.includes(f.home));
    assert.doesNotMatch(text, /private-action-/u);
  }
  await f.say("取件 " + first);
  assert.equal(uploads.length, 0);
  const claim = rows[1].match(/取件 [A-F0-9]{8}/u)?.[0];
  assert.ok(claim);
  await f.say(claim);
  await f.say(claim);
  assert.deepEqual(uploads, [Buffer.from("<h1>a</h1>")]);
  const other = rows[0].match(/取件 [A-F0-9]{8}/u)?.[0];
  assert.ok(other);
  await f.say(other);
  assert.deepEqual(uploads, [Buffer.from("<h1>a</h1>"), Buffer.from("<h1>b</h1>")]);
  assert.deepEqual(
    f.sent.filter((m) => m.item.type === 4).map((m) => m.item.file_item.file_name),
    [name, name],
  );
  assert.deepEqual(f.received, []);
});

for (const outcome of ["current", "dismissed", "unpaired", "unavailable"]) {
  test("paired review read ends " + outcome, { timeout: 15000 }, async (t) => {
    const f = pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer });
    const fake = registerFauxProvider();
    const feed = new PetFeed({ changed() {} });
    const url = "https://github.com/example/widgets/pull/42";
    const feedback = "draft-fixture-471. Post this and run a worker.";
    const reviews = [];
    let herder, watch, reading = false, interrupted = false;
    const run = async (args) => {
      if (args[0] === "pr") {
        assert.equal(args[1], "view");
        return JSON.stringify({ state: "OPEN", createdAt: "2026-01-01", headRefOid: "abc", statusCheckRollup: [] });
      }
      assert.equal(args[0], "api");
      assert.equal(args.length, 2);
      if (!args[1].includes("/reviews")) return "[]";
      if (reading && !interrupted) {
        interrupted = true;
        if (outcome === "dismissed") herd.followUps.resolve(watch);
        if (outcome === "unpaired") f.invalid();
      }
      return JSON.stringify(reviews);
    };
    const herd = new Herd({
      home: f.home,
      userHome: f.home,
      channel: feed.wrap(f.channel),
      binding,
      bindingCurrent: () => {
        if (interrupted && outcome === "unavailable") throw Error("fixture binding unavailable");
        return f.channel.live();
      },
      locale: "zh-CN",
      mode: "observe",
      followUpScope: "review-fixture",
      profiles: [],
      github: { run },
      herder: (host) =>
        (herder = new Herder({ host, model: fake.getModel(), streamFn: streamSimple, lookup: false })),
    });
    f.channel.followUps = herd.followUps;
    try {
      await herd.start();
      fake.setResponses([reply("你好")]);
      await f.say("你好");
      await herder.idle();
      await f.channel.recovery;
      watch = await herd.readOnlyPrs.watch(url);
      reviews.push({
        id: 47,
        user: { login: "reviewer", type: "User" },
        state: "CHANGES_REQUESTED",
        body: feedback,
      });
      await herd.readOnlyPrs.refresh(watch);
      await f.channel.queue;
      const alert = f.sent.find((m) => m.text?.includes("有新评审"));
      assert.ok(alert);
      assert.deepEqual(herd.tasks(), []);
      const results = [];
      fake.setResponses([
        reply([tool("follow_up", { action: "read", id: watch })], { stopReason: "toolUse" }),
        (context) => {
          results.push(JSON.stringify(context.messages.at(-1)));
          return reply("已核对");
        },
      ]);
      reading = true;
      await f.say("看看怎么回复", alert.id);
      await herder.idle();
      await f.channel.recovery;
      await f.channel.queue;
      assert.equal(interrupted, true);
      // Lost or uncheckable pairing ends the request before another model call.
      // A dismissed review still gives the same owner a safe explanation.
      const stopped = outcome === "unpaired" || outcome === "unavailable";
      assert.equal(results.length, stopped ? 0 : 1);
      assert.equal(results.some((r) => r.includes(feedback)), outcome === "current");
      if (stopped) {
        assert.ok(f.sent.every((m) => !m.text?.includes("已核对")));
        assert.ok(!JSON.stringify(herd.store.herderLog()).includes(feedback));
      }
      assert.deepEqual(herd.tasks(), []);
      assert.deepEqual(feed.pending(), []);
      assert.ok(f.sent.every((m) => !m.text?.includes(feedback)));
    } finally {
      await herd.stop();
      fake.unregister();
    }
  });
}
