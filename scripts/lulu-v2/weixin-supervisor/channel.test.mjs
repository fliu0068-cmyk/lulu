import test from "node:test";
import assert from "node:assert/strict";
import { channel } from "./channel.mjs";
import { tmpdir } from "node:os";
test("plain chat bypass, single-use, expiry, binding and interruption", async () => {
	let n = 1,
		ready = true;
	const calls = [];
	const ask = channel(async (t) => "Lulu " + t, {
		now: () => n,
		valid: async () => ready,
		cwd: tmpdir(),
		execute: async (t) => {
			calls.push(t);
			return {
				events: [],
				final: { reason: { kind: "completed" }, text: "ok" },
			};
		},
	});
	const offer = async () => ask.delivered(await ask("直连 找文档", ++n));
	assert.equal(await ask("找文档", n), "Lulu 找文档");
	await ask("直连 未送达", ++n);
	await ask("同意", ++n);
	await offer();
	await ask("取消", ++n);
	await offer();
	n += 300001;
	await ask("同意", n);
	await offer();
	ready = false;
	await ask("同意", ++n);
	ready = true;
	await offer();
	ask.interrupt();
	await ask("同意", ++n);
	await offer();
	await ask("同意，但先别执行", ++n);
	assert.deepEqual(calls, []);
	await offer();
	assert.match(await ask("同意", ++n), /已开始/);
	await ask.idle();
	const msg = await ask.outbox();
	assert.match(msg, /ok$/);
	ask.delivered(msg);
	await ask("同意", ++n);
	assert.deepEqual(calls, ["找文档"]);
});
test("provider is visible before consent, unknown Gemini never silently falls back", async () => {
	const calls = [];
	let n = 2;
	const ask = channel(async () => "", {
		cwd: tmpdir(),
		valid: async () => true,
		now: () => n,
		execute: async (t) => {
			calls.push(t);
			return {
				events: [],
				final: { reason: { kind: "completed" }, text: "ok" },
			};
		},
	});
	const msg = await ask("直连 Codex 找文件", n);
	assert.match(msg, /Codex/);
	ask.delivered(msg);
	await ask("同意", ++n);
	await ask.idle();
	ask.delivered(await ask.outbox());
	assert.match(await ask("直连 Gemini 找文件", ++n), /尚未接入/);
	assert.deepEqual(calls, ["找文件"]);
});

test("版本查询不派工", async () => {
	const ask = channel(async () => assert.fail(), {
		cwd: tmpdir(),
		valid: async () => true,
		execute: async () => assert.fail(),
	});
	assert.match(await ask("直连版本"), /2026\.12\.17-test\.3/);
});
test("no-space entry, context, retry, fast approval, revision and exit", async () => {
	let n = 5000;
	const calls = [];
	const ask = channel(async (t) => "旧版 " + t, {
		cwd: tmpdir(),
		now: () => n,
		valid: async () => true,
		interpret: async ({ text }) => ({
			action: text.includes("检查") ? "task" : "detail",
		}),
		execute: async (t) => {
			calls.push(t);
			return {
				events: [],
				final: { reason: { kind: "completed" }, text: "完成" },
			};
		},
	});
	async function say(t) {
		const msg = await ask(t, ++n);
		ask.delivered(msg);
		return msg;
	}
	assert.match(await say("直连任务"), /直接说/);
	assert.match(await say("检查我 github 的 lulu 仓库"), /同意/);
	assert.match(await say("youbb1n"), /已补上/);
	assert.doesNotMatch(await say("重新做"), /旧版|模型|已提交/);
	assert.equal(calls.length, 0);
	await say("同意");
	await ask.idle();
	assert.match(calls[0], /lulu.*\n.*youbb1n/);
	ask.delivered(await ask.outbox());
	await say("重新做");
	await ask.idle();
	assert.equal(calls.length, 2);
	assert.match(calls[1], /youbb1n/);
	await say("退出直连");
	assert.equal(await say("你好"), "旧版 你好");
	await ask.close();
});
test("natural conversation never treats model text as confirmation", async () => {
	let n = 2000;
	const ask = channel(async () => assert.fail(), {
		cwd: tmpdir(),
		valid: async () => true,
		now: () => n,
		interpret: async ({ text }) =>
			text === "为什么"
				? { action: "answer", reply: "我只能只读核对。" }
				: { action: "task" },
		execute: async () => assert.fail(),
	});
	await ask("直连帮助", ++n);
	ask.delivered(await ask("查一下", ++n));
	assert.match(await ask("为什么", ++n), /只读/);
	assert.match(await ask("同意", ++n), /没有待确认/);
	await ask.close();
});
