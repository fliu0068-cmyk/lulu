import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controls, linkDesktop } from "./controls.mjs";
import { openState, poll } from "./bridge.mjs";
import { goalDialog } from "../../../apps/agentherd/packages/herder/src/lulu-dialog.ts";

test("owner binding, shared progress, desktop reminders and duplicate delivery", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "lulu-phone-"));
	const db = openState(home);
	t.after(() => {
		db.close();
		rmSync(home, { recursive: true, force: true });
	});
	db.bind({ owner: "a", bot: "b" }, Date.now());
	const binding = db.get();
	assert.equal(linkDesktop(home, home, binding), false);
	assert.equal(linkDesktop(home, home, binding, true), true);
	for (const change of [
		{ bot: "c" },
		{ owner: "c" },
		{ since: binding.since + 1 },
	])
		assert.equal(linkDesktop(home, home, { ...binding, ...change }), false);
	const calls = [];
	const answer = controls(home, (text) => calls.push(text), true);
	assert.match(await answer("我下个月要面试，帮我安排一下"), /草稿/);
	assert.match(await answer("确认目标"), /0\/12/);
	const msg = {
		message_id: "1",
		from_user_id: "a",
		message_type: 1,
		create_time_ms: Date.now(),
		item_list: [{ type: 1, text_item: { text: "/目标 记录 1 1 2" } }],
	};
	const sent = [];
	await poll(
		db,
		{
			getUpdates: async () => ({
				msgs: [{ ...msg, from_user_id: "stranger" }, msg, msg],
			}),
			sendMessage: async (x) => {
				sent.push(x);
			},
		},
		answer,
		() => {},
	);
	assert.equal(sent.length, 1);
	assert.match(await goalDialog(home, "/目标 列表", false), /2\/12/);
	await goalDialog(home, "/目标 暂停 1 2", false);
	assert.match(await answer("/进度"), /暂停/);
	assert.match(await answer("/进度 1"), /2\/12/);
	assert.match(await answer("你能做什么？"), /电脑任务/);
	assert.match(await answer("/提醒 19:30"), /电脑端设置/);
	assert.match(await goalDialog(home, "查看陪伴设置", false), /19:30/);
	assert.match(await answer("/提醒 关闭"), /关闭/);
	assert.match(await answer("/目标 记录 1 1 2"), /版本/);
	assert.match(await controls(home, () => {}, false)("/进度"), /未连接/);
	await answer("你好");
	assert.deepEqual(calls, ["你好"]);
});
