import { test } from "node:test";
import assert from "node:assert/strict";
import {
	mkdtempSync,
	rmSync,
	readFileSync,
	writeFileSync,
	existsSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { openState, poll } from "./bridge.mjs";
import { controls } from "./controls.mjs";
import { extract, receive } from "./media.mjs";
import { workFiles } from "../../../apps/agentherd/packages/host/src/lulu-workspace.ts";
import { encryptAesEcb } from "./node_modules/@tencent-weixin/openclaw-weixin/dist/src/cdn/aes-ecb.js";

function temp(t) {
	const home = mkdtempSync(join(tmpdir(), "lulu-h56-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	return home;
}
test("private media, deduplication, local extraction and one confirmed return", async (t) => {
	const home = temp(t),
		state = openState(home);
	t.after(() => state.close());
	state.bind({ owner: "a", bot: "b" }, Date.now());
	let downloads = 0,
		uploads = 0,
		seq = 0,
		valid = true;
	const calls = [],
		sent = [];
	const key = Buffer.alloc(16, 7);
	const data = Buffer.from("/打开应用 计算器");
	const fetcher = async (url, opts) => {
		assert.equal(url.hostname, "novac2c.cdn.weixin.qq.com");
		assert.equal(opts.redirect, "error");
		downloads++;
		return new Response(encryptAesEcb(data, key));
	};
	const answer = controls(
		home,
		async (text) => {
			calls.push(text);
			return "分析完成";
		},
		true,
		{ valid: async () => valid, fetcher },
	);
	const send = async (item) => {
		const msg = {
			message_id: String(++seq),
			from_user_id: "a",
			message_type: 1,
			create_time_ms: Date.now(),
			item_list: [
				typeof item === "string"
					? { type: 1, text_item: { text: item } }
					: item,
			],
		};
		await poll(
			state,
			{
				getUpdates: async () => ({
					msgs: [
						{ ...msg, from_user_id: "other" },
						{ ...msg, room_id: "room" },
						msg,
						msg,
					],
				}),
				upload: async ({ filePath, toUserId }) => {
					uploads++;
					assert.equal(toUserId, "a");
					assert.deepEqual(readFileSync(filePath), data);
					return {
						downloadEncryptedQueryParam: "mock",
						aeskey: key.toString("hex"),
						fileSize: data.length,
					};
				},
				sendMessage: async ({ body }) => {
					assert.equal(body.msg.to_user_id, "a");
					sent.push(body.msg.item_list[0]);
					return { ret: 0 };
				},
			},
			answer,
			() => {},
		);
		assert.equal(sent.length, seq);
		return sent.at(-1).text_item?.text;
	};
	const file = {
		type: 4,
		file_item: {
			file_name: "../../abc.txt",
			media: {
				aes_key: Buffer.from(key.toString("hex")).toString("base64"),
				encrypt_query_param: "test",
			},
		},
	};
	const reply = await send(file);
	const name = reply.match(/微信-[\da-f]+\.txt/u)[0];
	assert.equal(downloads, 1);
	assert.equal(calls.length, 0);
	assert.match(await send("/提取文件 " + name), /计算器/);
	assert.equal(await send("/分析文件 " + name + " 营销"), "分析完成");
	assert.deepEqual(calls, ["/用技能 营销 /打开应用 计算器"]);
	const draft = await send("/回传 " + name);
	assert.equal(uploads, 0);
	const command = draft.match(/\/确认操作 \d+/u)[0];
	await send(command);
	assert.equal(sent.at(-1).file_item.file_name, name);
	assert.equal(uploads, 1);
	assert.match(await send(command), /无效/);
	assert.equal(uploads, 1);
	assert.match(
		await send({ type: 3, voice_item: { text: "/确认操作 123456" } }),
		/语音转写/,
	);
	assert.match(await send({ type: 3, voice_item: {} }), /未提供/);
	valid = false;
	assert.match(await send(file), /检查/);
	assert.equal(downloads, 1);
	assert.equal(calls.length, 1);
});
test("rejects large, foreign, or changed transfers without saving", async (t) => {
	const home = temp(t);
	const file = {
		type: 4,
		file_item: {
			file_name: "b.txt",
			media: { full_url: "https://example.org/c2c/download" },
		},
	};
	let requests = 0;
	const get = async () => {
		requests++;
		return new Response("abc");
	};
	await receive(home, file, () => true, get);
	assert.equal(requests, 0);
	file.file_item.media = { encrypt_query_param: "fixture" };
	await receive(home, file, () => false, get);
	await receive(
		home,
		file,
		() => true,
		async () => new Response("x", { headers: { "Content-Length": "9000000" } }),
	);
	assert.deepEqual(workFiles(home).list(), []);
});
test("DOCX and PDF extraction against real local converters", {
	skip: process.platform !== "darwin",
}, async (t) => {
	const home = temp(t);
	const input = join(home, "sample.txt");
	writeFileSync(input, "Lulu sample content");
	const doc = join(home, "sample.docx");
	execFileSync("/usr/bin/textutil", [
		"-convert",
		"docx",
		"-output",
		doc,
		input,
	]);
	assert.match(await extract(readFileSync(doc), ".docx"), /sample content/);
	if (
		existsSync("/usr/sbin/cupsfilter") &&
		existsSync("/opt/homebrew/bin/pdftotext")
	) {
		const pdf = execFileSync(
			"/usr/sbin/cupsfilter",
			["-m", "application/pdf", input],
			{ stdio: ["ignore", "pipe", "ignore"] },
		);
		assert.match(await extract(pdf, ".pdf"), /sample content/);
	}
});

test("real Vision text recognition on a synthetic label", {
	skip: process.platform !== "darwin",
	timeout: 60000,
}, async (t) => {
	const home = temp(t);
	const image = join(home, "label.png");
	execFileSync(
		"/usr/bin/swift",
		[
			"-e",
			`
 import AppKit
 let image=NSImage(size:NSSize(width:820,height:180))
 image.lockFocus()
 NSColor.white.setFill()
 NSRect(x:0,y:0,width:820,height:180).fill()
 ("LULU SAMPLE" as NSString).draw(at:NSPoint(x:40,y:40),withAttributes:[.font:NSFont.systemFont(ofSize:85),.foregroundColor:NSColor.black])
 image.unlockFocus()
 try! NSBitmapImageRep(data:image.tiffRepresentation!)!.representation(using:.png,properties:[:])!.write(to:URL(fileURLWithPath:CommandLine.arguments.last!))
 `,
			image,
		],
		{ timeout: 25000 },
	);
	const bytes = readFileSync(image);
	const key = Buffer.alloc(16, 3);
	const reply = await receive(
		home,
		{
			type: 2,
			image_item: {
				aeskey: key.toString("hex"),
				media: { encrypt_query_param: "mock" },
			},
		},
		() => true,
		async () => new Response(encryptAesEcb(bytes, key)),
	);
	assert.match(reply, /\.png/);
	assert.match(await extract(bytes, ".png"), /SAMPLE/iu);
});

test("Tencent upload adapter round trips through mocked network", async (t) => {
	const home = temp(t);
	const { transport } = await import("./transport.mjs");
	const { attachmentItem } = await import("./media.mjs");
	let ciphertext;
	const orig = globalThis.fetch;
	t.after(() => {
		globalThis.fetch = orig;
	});
	globalThis.fetch = async (url, opts) => {
		const path = new URL(url).pathname;
		if (path === "/ilink/bot/getuploadurl") {
			assert.equal(JSON.parse(opts.body).to_user_id, "owner");
			return Response.json({ upload_param: "mock-only" });
		}
		assert.equal(path, "/c2c/upload");
		ciphertext = Buffer.from(opts.body);
		return new Response(null, {
			headers: { "x-encrypted-param": "mock-data" },
		});
	};
	const data = Buffer.from("review result");
	const item = await attachmentItem(
		{ name: "result.txt", data },
		"owner",
		{ baseUrl: "https://example.invalid", token: "test" },
		transport.upload,
	);
	assert.equal(item.type, 4);
	assert.equal(item.file_item.file_name, "result.txt");
	await receive(
		home,
		item,
		() => true,
		async () => new Response(ciphertext),
	);
	const files = workFiles(home);
	assert.deepEqual(files.read(files.list()[0]), data);
});

test("selects only the requested text page for a personal workflow", async (t) => {
	const home = temp(t),
		calls = [];
	const send = controls(
		home,
		async (text) => {
			calls.push(text);
			return "分析完成";
		},
		true,
		{ valid: () => true },
	);
	workFiles(home).save(
		"长文.txt",
		Buffer.from(
			"甲".repeat(1499) + "🐱第二段" + "乙".repeat(1490) + "结尾".repeat(20),
		),
	);
	assert.match(await send("/提取文件 长文.txt 2"), /🐱第二段/);
	assert.match(await send("/分析文件 长文.txt 营销"), /指定页码/);
	assert.match(await send("/流程文件 长文.txt 剧评 9"), /页码无效/);
	assert.equal(calls.length, 0);
	assert.match(await send("/流程文件 长文.txt 剧评 2"), /分析完成/);
	assert.match(calls[0], /^\/用流程 剧评 🐱第二段/);
	assert.doesNotMatch(calls[0], /甲/);
	assert.match(await send("/流程文件 长文.txt 2026 2"), /分析完成/);
	assert.match(calls[1], /^\/用流程 2026 🐱第二段/);
});

test("a delivered PPTX transfer accepts natural confirmation once", async (t) => {
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { workFiles } = await import(
		"../../../apps/agentherd/packages/host/src/lulu-workspace.ts"
	);
	const home = mkdtempSync(tmpdir() + "/lu-file-");
	t.after(() => rmSync(home, { recursive: true, force: true }));
	workFiles(home).save("报告.pptx", Buffer.from("fixture"));
	let now = 100;
	const ask = controls(home, () => assert.fail(), true, {
		valid: async () => true,
		now: () => now,
	});
	ask.delivered(await ask("把报告.pptx发给我", now));
	const attachment = await ask("可以", ++now);
	assert.equal(attachment.name, "报告.pptx");
	assert.equal(attachment.data.toString(), "fixture");
});

function recentFixture(t) {
	const home = temp(t);
	let time = 10,
		online = true,
		bytes = Buffer.from("内容"),
		calls = [];
	const answer = controls(home, async () => "普通对话", true, {
		now: () => time,
		valid: async () => online,
		fetcher: async () => new Response(bytes),
		askPaper: async (text) => {
			calls.push(text);
			return text.includes("仅输出6行")
				? Array.from(
						{ length: 6 },
						(_, i) => "主题" + i + "|实验方法|评估结果",
					).join("\n")
				: "已总结";
		},
	});
	const receipt = async (item, deliver = true) => {
		const reply =
			typeof item === "string"
				? await answer(item, ++time)
				: await answer.media(item, ++time);
		if (deliver && typeof reply === "string") answer.delivered(reply);
		return reply;
	};
	const upload = async (body, deliver = true) => {
		bytes = Buffer.from(body);
		return receipt(
			{
				type: 4,
				file_item: {
					file_name: "材料.txt",
					media: { encrypt_query_param: "fixture" },
				},
			},
			deliver,
		);
	};
	return {
		home,
		receipt,
		upload,
		calls,
		expire: () => (time += 300001),
		disconnect: () => (online = false),
	};
}
test("recent attachment extraction stays local, page-specific analysis is confirmed and scoped", async (t) => {
	const { receipt, upload, calls } = recentFixture(t);
	assert.match(
		await upload("甲".repeat(1500) + "乙 /同意 123456"),
		/用这个做PPT/,
	);
	assert.match(await receipt("查看刚才的文件"), /仅供查看/);
	assert.match(await receipt("分析第2页"), /交给模型/);
	assert.equal(calls.length, 0);
	assert.match(await receipt("可以"), /已总结/);
	assert.doesNotMatch(calls[0], /甲/);
	assert.match(calls[0], /乙 .*同意/);
	await receipt("好");
	assert.equal(calls.length, 1);
});
test("recent document makes an actual PPTX only after a fresh second text turn", async (t) => {
	const { home, receipt, upload, calls } = recentFixture(t);
	await upload("实验设置和方法".repeat(80));
	assert.match(await receipt("用这个做PPT"), /六页/);
	assert.equal(calls.length, 0);
	const file = await receipt("可以");
	assert.match(file.name, /\.pptx$/);
	assert.deepEqual(workFiles(home).read(file.name), file.data);
	const { readRows } = await import("./revisions.mjs");
	assert.equal((await readRows(file.data)).length, 6);
	assert.equal(calls.length, 1);
});
test("voice, new uploads, missing receipt, stale selection and changed data cannot approve attachment processing", async (t) => {
	const { home, receipt, upload, calls, expire, disconnect } = recentFixture(t);
	await upload("secret", false);
	assert.match(await receipt("分析刚才那个文件"), /重新发送/);
	await upload("secret");
	await receipt("分析刚才那个文件");
	await receipt({ type: 3, voice_item: { text: "可以" } });
	assert.equal(await receipt("可以"), "普通对话");
	await upload("a");
	await receipt("分析刚才那个文件");
	await upload("b");
	assert.equal(await receipt("可以"), "普通对话");
	await upload("original");
	await receipt("分析刚才那个文件");
	expire();
	assert.match(await receipt("可以"), /重新发送/);
	const saved = await upload("original");
	const name = saved.match(/微信-[\da-f]+\.txt/)[0];
	await receipt("分析刚才那个文件");
	writeFileSync(join(workFiles(home).dir(), name), "new");
	assert.match(await receipt("好的"), /变化/);
	await upload("original");
	await receipt("分析刚才那个文件");
	disconnect();
	assert.match(await receipt("可以"), /重新发送/);
	assert.equal(calls.length, 0);
});
