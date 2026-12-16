import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openState, listen, poll } from "./bridge.mjs";
const msg = (changes = {}) => ({
	message_id: "m",
	from_user_id: "owner",
	message_type: 1,
	create_time_ms: Date.now(),
	item_list: [{ type: 1, text_item: { text: "你好" } }],
	...changes,
});
function setup(t) {
	const dir = mkdtempSync(join(tmpdir(), "lu-wx-"));
	const s = openState(dir);
	t.after(() => {
		if (s.isOpen !== false) s.close();
		rmSync(dir, { recursive: true, force: true });
	});
	s.bind({ owner: "owner", bot: "test" }, Date.now());
	return { dir, s };
}
test("exclusive instance, private state, cursor recovery and no replay", async (t) => {
	const { dir, s } = setup(t);
	assert.throws(() => openState(dir));
	assert.equal(statSync(join(dir, "channel.sqlite")).mode & 0o777, 0o600);
	const item = msg();
	let calls = 0;
	const api = {
		getUpdates: async () => ({ msgs: [item, item], get_updates_buf: "next" }),
		sendMessage: async () => {
			calls++;
			throw Error();
		},
	};
	await poll(
		s,
		api,
		() => "我在",
		() => {},
	);
	s.close();
	s.isOpen = false;
	const other = openState(dir);
	try {
		assert.equal(other.get().cursor, "next");
		await poll(
			other,
			api,
			() => "我在",
			() => {},
		);
		assert.equal(calls, 1);
		other.clear();
		assert.equal(other.get(), undefined);
	} finally {
		other.close();
	}
});
test("filters old, group, non-owner, media and bot messages before answering", async (t) => {
	const { s } = setup(t);
	let received = 0;
	const sent = [];
	const msgs = [
		{ create_time_ms: 1 },
		{ group_id: "room" },
		{ from_user_id: "other" },
		{ item_list: [{ type: 2 }] },
		{ message_type: 2 },
		{},
	].map((c, i) => msg({ ...c, message_id: String(i) }));
	await poll(
		s,
		{
			getUpdates: async () => ({ msgs }),
			sendMessage: async (x) => {
				sent.push(x.body.msg);
				return { ret: 0 };
			},
		},
		() => {
			received++;
			return "我在";
		},
		() => {},
	);
	assert.equal(received, 1);
	assert.equal(sent.length, 1);
	assert.equal(sent[0].to_user_id, "owner");
});
test("reconnects after network loss but stops on expired binding", async (t) => {
	const { s } = setup(t);
	let n = 0;
	const delays = [];
	await listen(
		s,
		{
			getUpdates: async () => {
				if (!n++) throw Error();
				return n === 2 ? {} : { errcode: -14 };
			},
		},
		() => {},
		new AbortController().signal,
		() => {},
		async (d) => {
			delays.push(d);
		},
	);
	assert.deepEqual(delays, [1000, 500]);
	assert.equal(n, 3);
});

test("only explicit, consistent numeric success enables short replies", async (t) => {
	const { s } = setup(t);
	const receipts = [
		undefined,
		{},
		{ ret: "0" },
		{ ret: 0, errcode: 1 },
		{ ret: false, errcode: 0 },
		{ ret: 0, errcode: null },
		{ ret: 0 },
		{ errcode: 0 },
		{ ret: 0, errcode: 0 },
	];
	const delivered = [];
	const logs = [];
	let index = 0;
	const answer = () => String(index);
	answer.delivered = (text) => delivered.push(text);
	await poll(
		s,
		{
			getUpdates: async () => ({
				msgs: receipts.map((_, i) => msg({ message_id: String(i + 1) })),
			}),
			sendMessage: async () => receipts[index++],
		},
		answer,
		(line) => logs.push(line),
	);
	assert.deepEqual(delivered, ["6", "7", "8"]);
	assert.equal(logs.filter((line) => line.includes("未确认")).length, 6);
	assert.equal(index, receipts.length);
	assert.match(logs.join("\n"), /回执字段 ret,errcode，接收时间差 -?\d+ ms/);
	assert.doesNotMatch(logs.join("\n"), /你好|owner|message_id|text_item/);
});

test("lost reply after a write survives restart without reapplying or crossing bindings", async (t) => {
	const { controls } = await import("./controls.mjs");
	const { appendFileSync, readFileSync } = await import("node:fs");
	const { dir, s } = setup(t);
	const file = join(dir, "result.txt");
	let starts = 0;
	let decisions = 0;
	let attempts = 0;
	const host = {
		status: async () => ({
			mode: "observe",
			home: dir,
			channel: { connected: true, local: true, bound: true },
		}),
		weixinStart: async () => {
			starts++;
			return "task-1";
		},
		tasks: async () => ({
			tasks: [
				{ id: "private", title: "other-user", stage: "done" },
				{
					id: "task-1",
					title: "写入测试",
					stage: decisions ? "done" : "needs-owner",
					lastReport: decisions ? "只写入一次" : "",
				},
			],
			items: decisions
				? []
				: [
						{
							id: "item",
							sessionId: "task-1",
							profileId: "pi",
							risk: "medium",
							title: "写入",
							body: "result.txt",
						},
					],
		}),
		pet: async () => ({
			pending: [
				{ target: "item", options: [{ action: "allow" }, { action: "deny" }] },
			],
		}),
		petPress: async (id, action) => {
			assert.equal(id, "item");
			assert.equal(action, "allow");
			decisions++;
			appendFileSync(file, "once\n");
		},
	};
	const controller = (store) =>
		controls(dir, () => assert.fail("unexpected model request"), true, {
			store,
			connect: async () => ({ host, close() {} }),
		});
	const first = controller(s);
	const draft = await first("/电脑任务 写入测试");
	await first(draft.match(/\/确认执行 \d{6}/u)[0]);
	const card = await first("/待审批");
	const code = card.match(/\/同意 \d{6}/u)[0];
	const input = msg({ item_list: [{ type: 1, text_item: { text: code } }] });
	const api = {
		getUpdates: async () => ({ msgs: [input] }),
		sendMessage: async () => {
			attempts++;
			throw Error("connection lost after write");
		},
	};
	await poll(s, api, first, () => {});
	assert.equal(readFileSync(file, "utf8"), "once\n");
	s.close();
	s.isOpen = false;
	const restored = openState(dir);
	try {
		const second = controller(restored);
		await poll(restored, api, second, () => {});
		assert.match(await second(code), /无效/);
		const progress = await second("/任务 1");
		assert.match(progress, /已完成.*\n.*写入测试\n.*只写入一次/);
		assert.doesNotMatch(progress, /other-user/);
		assert.deepEqual(restored.taskIds(dir), ["task-1"]);
		assert.deepEqual([starts, decisions, attempts], [1, 1, 1]);
		assert.equal(readFileSync(file, "utf8"), "once\n");
		restored.bind({ owner: "new-owner", bot: "test" }, Date.now());
		assert.match(await controller(restored)("/任务 1"), /没有找到/);
	} finally {
		restored.close();
	}
});

test("an abrupt exit after a write cannot replay the side effect or lose the next message", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "lu-wx-crash-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const item = msg({ message_id: "write" });
	const file = join(dir, "counter");
	// Terminate before sendMessage, cursor advance, and normal database cleanup.
	const child = spawnSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
 import {openState,poll} from "./bridge.mjs";
 import {appendFileSync} from "node:fs";
 const [dir,file,input]=process.argv.slice(1);
 const state=openState(dir);
 state.bind({owner:"owner",bot:"test"},Date.now());
 state.rememberTask(dir,"task-1");
 await poll(state,{getUpdates:async()=>({msgs:[JSON.parse(input)],get_updates_buf:"first"})},async()=>{
 appendFileSync(file,"1");
 process.exit(42);
 });
 `,
			dir,
			file,
			JSON.stringify(item),
		],
		{ cwd: import.meta.dirname, timeout: 10000, encoding: "utf8" },
	);
	assert.equal(child.status, 42, child.stderr);
	const state = openState(dir);
	t.after(() => state.close());
	assert.deepEqual(state.taskIds(dir), ["task-1"]);
	assert.equal(state.get().cursor, "");
	const replies = [];
	await poll(
		state,
		{
			getUpdates: async () => ({
				msgs: [
					item,
					msg({
						message_id: "next",
						item_list: [{ type: 1, text_item: { text: "/任务" } }],
					}),
				],
				get_updates_buf: "second",
			}),
			sendMessage: async ({ body }) => {
				replies.push(body.msg.item_list[0].text_item.text);
				return { ret: 0 };
			},
		},
		async (text) => {
			if (text !== "/任务") appendFileSync(file, "1");
			return state.taskIds(dir)[0];
		},
		() => {},
	);
	assert.equal(readFileSync(file, "utf8"), "1");
	assert.deepEqual(replies, ["task-1"]);
	assert.equal(state.get().cursor, "second");
});

test("send-side expiry stops the batch before a queued confirmation", async (t) => {
	const { s } = setup(t);
	for (const [i, sendMessage] of [
		async () => ({ errcode: -14 }),
		async () => ({ ret: -14 }),
		async () => {
			throw Error("sendMessage ret=-14 errmsg=private-detail");
		},
	].entries()) {
		const seen = [],
			logs = [];
		const status = await poll(
			s,
			{
				getUpdates: async () => ({
					msgs: [
						msg({ message_id: "request-" + i }),
						msg({
							message_id: "confirm-" + i,
							item_list: [{ type: 1, text_item: { text: "确认执行" } }],
						}),
					],
					get_updates_buf: "bad",
				}),
				sendMessage,
			},
			async (text) => {
				seen.push(text);
				return "ok";
			},
			(line) => logs.push(line),
		);
		assert.equal(status, "expired");
		assert.deepEqual(seen, ["你好"]);
		assert.equal(s.get().cursor, "");
		assert.doesNotMatch(logs.join(" "), /private-detail/);
	}
});

test("the installed SDK's expired send stops polling without logging the remote error", async (t) => {
	const { s } = setup(t);
	const paths = [],
		logs = [],
		seen = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		const path = new URL(url).pathname;
		paths.push(path);
		if (path.endsWith("/getupdates"))
			return Response.json(
				paths.length === 1
					? { ret: 0, msgs: [msg(), msg({ message_id: "second" })] }
					: { ret: -14 },
			);
		return Response.json({ ret: -14, errmsg: "synthetic-detail" });
	});
	const { transport } = await import("./transport.mjs");
	s.bind(
		{ owner: "owner", bot: "test", baseUrl: "https://fixture.invalid/" },
		Date.now(),
	);
	await listen(
		s,
		transport,
		async (text) => {
			seen.push(text);
			return "ok";
		},
		new AbortController().signal,
		(line) => logs.push(line),
		async () => assert.fail("unexpected reconnect"),
	);
	assert.deepEqual(paths, ["/ilink/bot/getupdates", "/ilink/bot/sendmessage"]);
	assert.deepEqual(seen, ["你好"]);
	assert.deepEqual(logs, ["绑定已失效。请运行 login 重新扫码。"]);
});
