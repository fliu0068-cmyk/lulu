import test from "node:test";
import assert from "node:assert/strict";
import { chat } from "./chat.mjs";
test("includes only six recent turns and clears on demand", async () => {
	const calls = [];
	const ask = chat(async (messages) => {
		calls.push(messages);
		return "收到";
	});
	for (let i = 0; i < 8; i++) await ask(String(i));
	assert.equal(calls[7].length, 14);
	assert.equal(calls[7][1].content, "1");
	assert.equal(calls[7][0].role, "system");
	assert.match(calls[7][0].content, /噜噜/);
	await ask("/清空");
	assert.match(await ask("/帮助"), /我是噜噜/);
	await ask("新话题");
	assert.equal(calls.length, 9);
	assert.equal(calls[8].length, 2);
});
test("does not retry failures or leak details, and continues after 30 requests", async () => {
	const logs = [];
	let n = 0;
	const ask = chat(
		async () => {
			n++;
			if (n <= 30) throw Error("hidden");
			return "ok";
		},
		(line) => logs.push(line),
	);
	assert.doesNotMatch(await ask("你好"), /hidden/);
	assert.equal(n, 1);
	assert.deepEqual(logs, ["模型请求失败，请求异常，使用提示语。"]);
	for (let i = 0; i < 29; i++) await ask("再说一次");
	assert.equal(await ask("再来"), "ok");
	assert.equal(n, 31);
});

test("a restarted listener routes only fresh private text to the chat and sends once", async (t) => {
	const { openState, poll } = await import("./bridge.mjs");
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const dir = mkdtempSync(join(tmpdir(), "lu-chat-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const since = Date.now();
	const first = openState(dir);
	first.bind({ owner: "me", bot: "bot" }, since - 20000);
	first.close();
	const db = openState(dir);
	try {
		const msg = {
			from_user_id: "me",
			message_type: 1,
			message_id: "current",
			create_time_ms: since,
			item_list: [{ type: 1, text_item: { text: "你叫什么名字？" } }],
		};
		const api = {
			getUpdates: async () => ({
				msgs: [
					{ ...msg, message_id: "previous", create_time_ms: since - 10000 },
					msg,
					msg,
				],
				get_updates_buf: "last",
			}),
			sendMessage: async ({ body }) => {
				out.push(body.msg);
				return { ret: 0 };
			},
		};
		const out = [];
		let calls = 0;
		const answer = chat(async (messages) => {
			calls++;
			assert.equal(messages.at(-1).content, "你叫什么名字？");
			return "噜噜";
		});
		await poll(
			db,
			api,
			(text, at) => (at >= since - 2000 ? answer(text) : null),
			() => {},
		);
		assert.equal(calls, 1);
		assert.equal(out.length, 1);
		assert.equal(out[0].to_user_id, "me");
		assert.equal(out[0].item_list[0].text_item.text, "噜噜");
	} finally {
		db.close();
	}
});

test("shared commands stay out of model calls and chat history even on failure", async () => {
	const calls = [];
	const complete = async (messages) => {
		calls.push(messages);
		return "收到";
	};
	const offline = chat(complete);
	for (const cmd of [
		"我最近在做软件项目",
		"查看跨端记忆？",
		"/共享 标签 内容",
		" ／改共享 标签 内容",
		"/撤回共享 标签",
		"/查共享 标签",
	]) {
		assert.match(await offline(cmd), /尚未启用/);
	}
	const ask = chat(complete, undefined, async (text) => {
		if (text.startsWith("/查")) return "私有测试结果";
		throw Error("隐藏错误");
	});
	assert.equal(await ask("/查共享 标签"), "私有测试结果");
	assert.match(await ask("/共享 标签 内容"), /未确认/);
	await ask("你好");
	assert.equal(calls.length, 1);
	assert.equal(calls[0].length, 2);
	assert.equal(calls[0][1].content, "你好");
});
