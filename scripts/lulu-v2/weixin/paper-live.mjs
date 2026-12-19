// Explicit opt-in. Real local host and model, simulated Weixin transport.
import { supervisor } from "./supervisor.mjs";
import { readRows } from "./revisions.mjs";
import { openState, poll, startupGuard } from "./bridge.mjs";
import { controls } from "./controls.mjs";
import { desktopReady } from "./preview.mjs";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { transport } from "./transport.mjs";
const [flag, home, key, file, output] = process.argv.slice(2);
assert(flag === "--live" && home && key && file && output);
const temp = mkdtempSync(join(tmpdir(), "lulu-paper-"));
const s = openState(temp);
try {
	s.bind(
		{ owner: "fixture", bot: "fixture", baseUrl: "https://fixture.invalid/" },
		Date.now(),
	);
	const attached = process.argv.includes("--attachment")
		? readFileSync(file)
		: null;
	const create = () =>
		startupGuard(
			controls(temp, () => assert.fail("unexpected chat"), true, {
				valid: () => desktopReady(home),
				fetcher: async () => new Response(attached),
				askPaper: (text) => supervisor(home)(text),
				store: s,
			}),
			Date.now(),
		);
	let answer = create();
	let text,
		reply,
		data,
		id = 0;
	const old = globalThis.fetch;
	const api = {
		getUpdates: async () => ({
			msgs: [
				{
					message_id: String(++id),
					from_user_id: "fixture",
					message_type: 1,
					create_time_ms: Date.now(),
					item_list: [
						text === null
							? {
									type: 4,
									file_item: {
										file_name: "source.txt",
										media: { encrypt_query_param: "fixture" },
									},
								}
							: { type: 1, text_item: { text } },
					],
				},
			],
		}),
		upload: async ({ filePath }) => {
			data = readFileSync(filePath);
			return {
				fileSize: data.length,
				aeskey: "fixture",
				downloadEncryptedQueryParam: "fixture",
			};
		},
		sendMessage: async (options) => {
			reply = options.body.msg.item_list[0];
			globalThis.fetch = async (url) => {
				assert.equal(new URL(url).hostname, "fixture.invalid");
				return Response.json({ message_id: "12345678" });
			};
			try {
				return await transport.sendMessage(options);
			} finally {
				globalThis.fetch = old;
			}
		},
	};
	async function send(t) {
		await sleep(30);
		text = t;
		reply = null;
		await poll(s, api, answer, () => {});
		console.log(t, reply?.text_item?.text ?? reply?.file_item?.file_name);
		assert(reply);
		return reply.text_item?.text;
	}
	if (attached) {
		assert.match(await send(null), /已保存附件/);
		assert.match(await send("用这个做PPT"), /六页/);
		await send("可以");
	} else {
		await send("我明天要pre，论文在电脑上，帮我做ppt");
		const choices = await send(key);
		const row = choices.split("\n").find((r) => r.endsWith("/" + file));
		assert(row);
		await send("第" + row[0] + "篇");
	}
	assert.equal(reply.type, 4);
	assert(
		data.equals(
			readFileSync(join(temp, "weixin-workspace", reply.file_item.file_name)),
		),
	);
	writeFileSync(output, data, { flag: "wx" });
	if (process.argv.includes("--revise")) {
		const original = data;
		const before = await readRows(original);
		if (!attached && key === "XBandGS") {
			assert.equal(before[0][0], key);
			assert.match(before[4].join(" "), /0\.822/);
			assert.match(before[4].join(" "), /0\.65/);
			assert.match(
				await send("直接把刚才生成的XBandGS的ppt发到我微信上"),
				/第1版/,
			);
			await send("可以");
			assert.equal(reply.type, 4);
			assert.deepEqual(data, original);
		}
		answer = create();
		await send("帮我把第五页改得更口语化，保留全部数值，标题改成实验结果");
		await send("可以");
		assert.equal(reply.type, 4);
		const newer = data;
		const after = await readRows(newer);
		assert.notDeepEqual(after[4], before[4]);
		assert.match(after[4][0], /实验结果/);
		for (const figure of before[4].join(" ").match(/\d+\.\d+/g) ?? [])
			assert(after[4].join(" ").includes(figure));
		after[4] = before[4];
		assert.deepEqual(after, before);
		writeFileSync(output + ".v2.pptx", newer, { flag: "wx" });
		answer = create();
		await send("把上一版PPT再发给我");
		await send("好的");
		assert.equal(reply.type, 4);
		assert.deepEqual(data, original);
		await send("把最新的PPT发给我");
		await send("可以");
		assert.equal(reply.type, 4);
		assert.deepEqual(data, newer);
		if (!attached) {
			assert.match(await send("把" + key + "的第二版PPT发到我手机上"), /第2版/);
			await send("可以");
			assert.equal(reply.type, 4);
			assert.deepEqual(data, newer);
		}
		console.log("Verified revision and both resends after listener recreation");
	}
} finally {
	s.close();
	rmSync(temp, { recursive: true, force: true });
}
