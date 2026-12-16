// T7 transport fixture. Exercise the production listener without connecting to Weixin.
import assert from "node:assert/strict";
import { listen } from "./bridge.mjs";

export async function checkOffline(state, answer, deny, whileOffline) {
	const log = [],
		replies = [],
		delays = [],
		cursors = [];
	const message = (message_id, text) => ({
		message_id,
		from_user_id: state.get().owner,
		message_type: 1,
		create_time_ms: Date.now(),
		item_list: [{ type: 1, text_item: { text } }],
	});
	const original = message("decision", deny);
	const api = {
		async getUpdates({ get_updates_buf }) {
			cursors.push(get_updates_buf);
			switch (cursors.length) {
				case 1:
					return { msgs: [original], get_updates_buf: "before-loss" };
				case 2:
				case 3:
					throw Error("synthetic outage");
				case 4:
					return {
						msgs: [
							original,
							message("stale", deny),
							message("fresh", "/待审批"),
						],
						get_updates_buf: "recovered",
					};
				default:
					return { errcode: -14 };
			}
		},
		async sendMessage({ body }) {
			replies.push(body.msg.item_list[0].text_item.text);
			if (replies.length === 1) throw Error("lost receipt");
			return { ret: 0 };
		},
	};
	await listen(
		state,
		api,
		answer,
		new AbortController().signal,
		(line) => log.push(line),
		async (delay) => {
			delays.push(delay);
			if (delays.length === 2) await whileOffline();
			if (delays.length > 5) throw Error("listener did not stop");
		},
	);
	assert.deepEqual(delays, [500, 1000, 2000, 500]);
	assert.deepEqual(cursors, [
		"",
		"before-loss",
		"before-loss",
		"before-loss",
		"recovered",
	]);
	assert.equal(replies.length, 3);
	assert.match(replies[0], /已提交拒绝/);
	assert.match(replies[1], /无效|已使用|过期/);
	assert.match(replies[2], /没有可在微信处理/);
	for (const expected of [
		"回复结果未确认",
		"连接中断",
		"连接已恢复",
		"绑定已失效",
	])
		assert.equal(log.filter((line) => line.includes(expected)).length, 1);
	return replies[0];
}
