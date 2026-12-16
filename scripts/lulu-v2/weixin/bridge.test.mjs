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
