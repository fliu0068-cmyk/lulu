import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Herd } from "../../../apps/agentherd/packages/core/src/herd.ts";
import { parseBatchAnswer } from "../../../apps/agentherd/packages/core/src/inbox.ts";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as tool,
  registerFauxProvider,
  streamSimple,
} from "../../../apps/agentherd/packages/herder/node_modules/@earendil-works/pi-ai/dist/compat.js";
import { Herder } from "../../../apps/agentherd/packages/herder/src/herder.ts";
import { PetFeed } from "../../../apps/agentherd/packages/host/src/pet.ts";
import { openState } from "./bridge.mjs";
import { binding, pairedFixture } from "./fixtures/paired.mjs";
import { WeixinChannel } from "./native-channel.mjs";

function profile(home, id, turns) {
  const script = join(home, id + ".yaml");
  writeFileSync(script, JSON.stringify({ turns }));
  const bin = join(
    import.meta.dirname,
    "../../../apps/agentherd/packages/mock-agent/bin/mock-agent.ts",
  );
  return {
    id,
    name: id,
    command: [process.execPath, bin, "--script", script],
    env: {},
    exporter: null,
  };
}

async function until(check, reason) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await sleep(15);
  }
  assert.fail(reason);
}

test("a quoted edit and a separate permission keep their targets through a progress burst", {
  timeout: 30000,
}, async (t) => {
  const f = pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer });
  const feed = new PetFeed({ changed() {} });
  const fake = registerFauxProvider();
  const edit = "把这个网页的标题改成蓝色";
  // Cross the channel's 512-entry history limit. Both workers use call-0.
  const reads = Array.from({ length: 600 }, (_, i) => ({
    tool_call: { id: "call-" + i, title: "Read file " + i, kind: "read", status: "completed" },
  }));
  const push = { id: "call-0", title: "Publish branch", kind: "execute", command: "git push" };
  const end = { end_turn: "end_turn" };
  let herder;
  const herd = new Herd({
    home: f.home,
    userHome: f.home,
    channel: feed.wrap(f.channel),
    binding,
    followUpScope: "test-pair",
    mode: "observe",
    locale: "zh-CN",
    profiles: [
      profile(f.home, "page", [
        [{ message: "hello.html 初稿" }, end],
        [...reads, { message: "hello.html 已更新" }, end],
      ]),
      profile(f.home, "publish", [
        [
          { tool_call: { ...push, status: "pending" } },
          { request_permission: { toolCall: push, expect: "deny" } },
          { message: "已拒绝发布" },
          end,
        ],
      ]),
    ],
    toolProgress: (event) => f.channel.progress(event),
    herder: (host) =>
      (herder = new Herder({
        host,
        model: fake.getModel(),
        streamFn: streamSimple,
        lookup: false,
      })),
  });
  f.channel.followUps = herd.followUps;
  const resume = Promise.withResolvers();
  try {
    await herd.start();
    await f.say("任务列表");
    fake.setResponses([reply("hello.html 初稿")]);
    const page = await herd.startTask("page", undefined, "报名页");
    await page.turn;
    await f.channel.queue;
    const report = f.sent.find((m) => m.text?.includes("hello.html 初稿"));
    assert.ok(report);
    const publish = await herd.startTask("publish", undefined, "发布页");
    await until(() => feed.pending().length === 1, "missing permission");
    await f.channel.queue;
    const card = f.sent.find((m) => m.text?.startsWith("待审批 ·"));
    const start = f.sent.find((m) => m.item.tool_call_start_item)?.item.tool_call_start_item;
    assert.ok(card);
    assert.equal(start?.tool_name, "execute");
    await f.say("同意", report.id);
    await f.say(edit, card.id);
    assert.equal(feed.pending().length, 1);

    // A model selecting the more recent task must fail before dispatch.
    const prompt = (task) =>
      reply([tool("session_prompt", { task, text: edit })], {
        stopReason: "toolUse",
      });
    const edits = (task) =>
      herd.transcript(task.taskId).entries.filter((e) => e.text.includes(edit));
    fake.setResponses([prompt(publish.taskId), reply("请核对任务")]);
    await f.say(edit, report.id);
    await herder.idle();
    await f.channel.queue;
    assert.equal(edits(publish).length, 0);
    assert.equal(edits(page).length, 0);
    assert.ok(f.sent.some((m) => m.item.tool_call_result_item?.status === "failed"));

    // Stop a progress write in flight. Incoming decisions must not wait for it.
    const send = f.channel.api.sendMessage;
    let paused = false;
    f.channel.api.sendMessage = async (args) => {
      if (!paused && args.body.msg.item_list[0].tool_call_start_item?.tool_name === "read") {
        paused = true;
        await resume.promise;
      }
      return send(args);
    };
    fake.setResponses([
      prompt(page.taskId),
      reply("已转交"),
      reply("网页已更新"),
      reply("已拒绝发布"),
    ]);
    const dispatch = f.say(edit, report.id);
    await until(() => paused, "no progress write in flight");
    await f.say("拒绝", card.id);
    await until(() => feed.pending().length === 0, "decision blocked by progress");
    resume.resolve();
    await dispatch;
    await herder.idle();
    assert.equal((await publish.turn).stopReason, "end_turn");
    await until(
      () => herd.transcript(page.taskId).entries.some((e) => e.text === "hello.html 已更新"),
      "the edit did not return to the page",
    );
    await f.channel.queue;
    await f.say("同意", card.id);
    await f.say("再改一次", report.id);
    await f.channel.queue;
    assert.match(f.sent.at(-1).text, /引用已失效/);
    assert.equal(edits(page).length, 1);
    assert.equal(edits(publish).length, 0);
    assert.equal(herd.tasks().length, 2);
    const results = f.sent.flatMap((m) => m.item.tool_call_result_item ?? []);
    assert.deepEqual(
      results.filter((r) => r.tool_call_id === start.tool_call_id).map((r) => r.status),
      ["blocked"],
    );
    const completed = results.filter((r) => r.tool_name === "read" && r.status === "completed");
    assert.equal(completed.length, reads.length);
    assert.equal(new Set(completed.map((r) => r.tool_call_id)).size, reads.length);
  } finally {
    resume.resolve();
    await herd.stop();
    fake.unregister();
  }
});
