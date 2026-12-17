import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controls } from "./controls.mjs";
import { findLessons } from "../../../apps/agentherd/packages/host/src/lulu-class.ts";
test("course capture is scoped, searchable by concept across restarts, and transparent about missing bytes", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "lesson-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	let now = Date.now();
	const bytes = Buffer.from("#!SILK_V3fixture");
	const create = () =>
		controls(home, async () => "chat", true, {
			valid: async () => true,
			now: () => now,
			fetcher: async () => new Response(bytes),
		});
	const ask = create();
	const item = {
		type: 3,
		voice_item: {
			text: "老师强调事务隔离级别会影响脏读。",
			media: { encrypt_query_param: "test" },
		},
	};
	assert.match(await ask("现在上数据库课"), /开始记录/);
	assert.match(await ask.media(item), /备份录音原件/);
	assert.match(
		await ask.media({ type: 3, voice_item: { text: "索引和查询优化" } }),
		/未备份录音/,
	);
	assert.match(await ask("下课了"), /结束/);
	const q = "帮我找一下老师说的两个人同时改一条记录会怎样";
	const result = await create()(q);
	assert.match(result, /数据库.*\n｜老师强调事务/);
	assert.equal(result, findLessons(home, q));
	const dir = join(home, "class-notes", "数据库");
	const day = join(dir, readdirSync(dir)[0]);
	assert.deepEqual(
		readFileSync(
			join(
				day,
				readdirSync(day).find((x) => x.endsWith(".silk")),
			),
		),
		bytes,
	);
	assert.match(await ask("找找查询加速的课堂笔记"), /索引/);
	await ask("现在上数学课");
	await ask("记一下，今天讲了概率密度");
	now += 10800001;
	assert.match(await ask("正在上什么课"), /没有/);
	assert.match(await ask("查看概率密度的课堂笔记"), /数学/);
});

import { execFileSync } from "node:child_process";
test("real Chinese OCR indexed and original photo preserved", {
	skip: process.platform !== "darwin",
	timeout: 60000,
}, async (t) => {
	const home = mkdtempSync(join(tmpdir(), "lesson-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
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
 ("事务隔离级别" as NSString).draw(at:NSPoint(x:40,y:40),withAttributes:[.font:NSFont.systemFont(ofSize:85),.foregroundColor:NSColor.black])
 image.unlockFocus()
 try! NSBitmapImageRep(data:image.tiffRepresentation!)!.representation(using:.png,properties:[:])!.write(to:URL(fileURLWithPath:CommandLine.arguments.last!))
 `,
			image,
		],
		{ timeout: 25000 },
	);
	const bytes = readFileSync(image);

	const ask = controls(home, () => assert.fail("model"), true, {
		valid: async () => true,
		fetcher: async () => new Response(bytes),
	});
	await ask("现在上数据库课");
	assert.match(
		await ask.media({
			type: 2,
			image_item: { media: { encrypt_query_param: "mock" } },
		}),
		/文字已可检索/,
	);
	assert.match(await ask("查一下老师讲的脏读"), /事务隔离/);
	const dir = join(home, "class-notes", "数据库");
	const day = join(dir, readdirSync(dir)[0]);
	assert.deepEqual(
		readFileSync(
			join(
				day,
				readdirSync(day).find((x) => x.endsWith(".png")),
			),
		),
		bytes,
	);
});
test("a short caption can locate the original recording without a transcript", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "lesson-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const ask = controls(home, async () => "chat", true, {
		valid: async () => true,
		fetcher: async () => new Response(Buffer.from("fixture")),
	});
	await ask("现在上数据库课");
	assert.match(
		await ask.media({
			type: 4,
			file_item: {
				file_name: "lecture.m4a",
				media: { encrypt_query_param: "mock" },
			},
		}),
		/暂无文字/,
	);
	assert.match(await ask("记一下，这段是索引优化"), /关联/);
	const result = await ask("找找老师说的查询加速");
	assert.match(result, /原件补注/);
	assert.equal(
		readFileSync(join(home, result.split("原件 ")[1]), "utf8"),
		"fixture",
	);
});
