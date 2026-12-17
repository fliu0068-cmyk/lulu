import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { controls } from "./controls.mjs";
import { workFiles } from "../../../apps/agentherd/packages/host/src/lulu-workspace.ts";
function fixture(t) {
	const home = mkdtempSync(join(tmpdir(), "lulu-menu-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const files = workFiles(home);
	let clock = 100,
		online = true;
	const answer = controls(home, async () => "普通对话", true, {
		now: () => clock,
		valid: async () => online,
	});
	async function send(text, deliver = true) {
		const result = await answer(text, ++clock);
		if (deliver && typeof result === "string") answer.delivered(result);
		return result;
	}
	return {
		send,
		files,
		offline: () => {
			online = false;
		},
		expire: () => {
			clock += 300001;
		},
	};
}
test("choose from a stable list and confirm the exact document, including spaces and Chinese", async (t) => {
	const { files, send } = fixture(t);
	for (let i = 1; i <= 9; i++)
		files.save(i + " 组会.docx", Buffer.from(String(i)));
	assert.match(await send("把刚才的文件发给我"), /下一页/);
	files.save("0.txt", Buffer.from("not selected"));
	assert.match(await send("下一页"), /9 组会/);
	assert.match(await send("第一个"), /上传并发给本人微信 9 组会/);
	assert.deepEqual(await send("可以"), {
		name: "9 组会.docx",
		data: Buffer.from("9"),
	});
	assert.equal(await send("可以"), "普通对话");
	assert.match(await send("请把「2 组会.docx」发给我。"), /2 组会/);
	assert.match(await send("取消"), /取消/);
});
test("no menu approval after missing receipt, expiry, intervening turn, edited file or disconnection", async (t) => {
	const { files, send, offline, expire } = fixture(t);
	files.save("报告.pdf", Buffer.from("original"));
	await send("工作文件", false);
	assert.match(await send("第一个"), /失效/);
	await send("工作文件");
	expire();
	assert.match(await send("1"), /失效/);
	await send("工作文件");
	await send("你好");
	assert.equal(await send("1"), "普通对话");
	await send("给我发报告.pdf");
	writeFileSync(join(files.dir(), "报告.pdf"), "new");
	assert.match(await send("好"), /变化/);
	await send("文件列表");
	offline();
	assert.match(await send("第一个"), /连接/);
});

test("retry uncertain send or failed upload requires a fresh preview of the same bytes", async (t) => {
	const { openState, poll, startupGuard } = await import("./bridge.mjs");
	const home = mkdtempSync(join(tmpdir(), "lulu-retry-"));
	const state = openState(home);
	t.after(() => {
		state.close();
		rmSync(home, { recursive: true, force: true });
	});
	state.bind({ owner: "local", bot: "fixture" }, Date.now());
	const files = workFiles(home);
	const data = Buffer.from("result");
	files.save("report v2.pptx", data);
	files.save("aaa.txt", Buffer.from("other"));
	let now = Date.now(),
		uploads = 0,
		sent = 0;
	const answer = startupGuard(
		controls(home, () => assert.fail("unexpected chat"), true, {
			now: () => now,
			valid: async () => true,
		}),
		now,
	);
	async function send(text) {
		const msg = {
			from_user_id: "local",
			message_id: String(++now),
			create_time_ms: Math.min(now, Date.now() + 50000),
			message_type: 1,
			item_list: [{ type: 1, text_item: { text } }],
		};
		let out;
		await poll(
			state,
			{
				getUpdates: async () => ({ msgs: [msg, msg] }),
				upload: async ({ filePath }) => {
					const { readFileSync } = await import("node:fs");
					assert.deepEqual(readFileSync(filePath), data);
					if (++uploads === 1) throw Error("upload");
					return {
						downloadEncryptedQueryParam: "mock",
						aeskey: "mock",
						fileSize: data.length,
					};
				},
				sendMessage: async ({ body }) => {
					const item = body.msg.item_list[0];
					if (item.file_item && ++sent === 1) throw Error("lost reply");
					out = item.text_item?.text ?? item.file_item.file_name;
					return { ret: 0 };
				},
			},
			answer,
			() => {},
		);
		return out;
	}
	assert.match(await send("把report v2.pptx发给我"), /上传并发/);
	assert.match(await send("可以"), /再发一次/);
	assert.match(await send("再发一次"), /report v2/);
	assert.equal(await send("可以"), undefined);
	assert.equal(uploads, 2);
	assert.match(await send("我没收到，再发一遍"), /report v2/);
	assert.equal(await send("可以"), "report v2.pptx");
	assert.equal(uploads, 3);
	writeFileSync(join(files.dir(), "report v2.pptx"), "other!");
	assert.match(await send("没收到"), /已变化/);
	now += 1800001;
	assert.match(await send("重新发一下"), /微信工作目录/);
	assert.equal(uploads, 3);
});
