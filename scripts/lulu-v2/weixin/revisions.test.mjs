import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controls } from "./controls.mjs";
import { readRows } from "./revisions.mjs";
import { saveDeck } from "./paper.mjs";
const rows = Array.from({ length: 6 }, (_, i) => [
	"标题" + i,
	"实验 & 结果",
	"测试 < 说明",
]);
async function fixture(t) {
	const home = mkdtempSync(join(tmpdir(), "revision-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const valid = async () => true;
	const file = await saveDeck(home, "Paper.pdf", valid, rows);
	let clock = 100,
		calls = 0;
	const create = () =>
		controls(home, async () => "聊天", true, {
			valid,
			now: () => clock,
			askPaper: async () => {
				calls++;
				return "量化结果4|两组数据|仿真与实测\n附加问候";
			},
		});
	let answer = create();
	const send = async (text, deliver = true) => {
		const reply = await answer(text, ++clock);
		if (deliver && typeof reply === "string") answer.delivered(reply);
		return reply;
	};
	return {
		send,
		file,
		home,
		calls: () => calls,
		restart: () => {
			answer = create();
		},
		expire: () => {
			clock += 300001;
		},
	};
}
test("edit one slide, persist, resend exact bytes, leave original and other pages unchanged", async (t) => {
	const f = await fixture(t);
	assert.match(await f.send("把第五页改得更简洁"), /第5页/);
	const next = await f.send("好的");
	assert.match(next.name, /v2/);
	const edited = await readRows(next.data);
	assert.deepEqual(edited[4], ["量化结果4", "两组数据", "仿真与实测"]);
	edited[4] = rows[4];
	assert.deepEqual(edited, rows);
	f.restart();
	assert.match(await f.send("查看PPT版本"), /第2版/);
	await f.send("把上一版PPT再发给我");
	assert.deepEqual(await f.send("可以"), f.file);
	await f.send("把最新的PPT发给我");
	assert.deepEqual(await f.send("可以"), next);
	assert.equal(f.calls(), 1);
	assert.deepEqual(
		readFileSync(join(f.home, "weixin-workspace", f.file.name)),
		f.file.data,
	);
});
test("cancel, interruption, stale confirmation, altered file and invalid page never submit a revision", async (t) => {
	const f = await fixture(t);
	const request = "把第3页改成中文";
	await f.send(request);
	assert.match(await f.send("取消"), /已取消/);
	await f.send(request, false);
	assert.match(await f.send("好"), /失效/);
	await f.send(request);
	f.expire();
	assert.match(await f.send("好"), /失效/);
	await f.send(request);
	await f.send("换个话题");
	assert.equal(await f.send("可以"), "聊天");
	assert.match(await f.send("把第7页改短"), /六页/);
	await f.send(request);
	writeFileSync(join(f.home, "weixin-workspace", f.file.name), "changed");
	assert.match(await f.send("好"), /变化/);
	assert.equal(f.calls(), 0);
});

test("a specific replacement title changes only the title, without a model round", async (t) => {
	const f = await fixture(t);
	const message = await f.send("把第五页的标题改成「实验结果与分析」");
	assert.match(message, /不调用模型/);
	const changed = await f.send("好");
	const next = await readRows(changed.data);
	const expected = structuredClone(rows);
	expected[4][0] = "实验结果与分析";
	assert.deepEqual(next, expected);
	assert.equal(f.calls(), 0);
	await f.send("第五页标题改为实验结果与分析");
	assert.match(await f.send("可以"), /未生成重复文件/);
	assert.match(
		await f.send("把第五页标题改为实验结果，正文也改得更简洁"),
		/交给模型/,
	);
	await f.send("取消");
	assert.equal(f.calls(), 0);
});

test("named and numbered requests resolve one paper series or ask for clarification", async (t) => {
	const f = await fixture(t);
	await f.send("把第五页标题换成实验对比");
	const v2 = await f.send("可以");
	const current = await saveDeck(
		f.home,
		"XBandGS_MobiCom2026.pdf",
		async () => true,
		rows,
	);
	f.restart();
	for (const [query, want] of [
		["把Paper的第二版PPT发给我", v2],
		["把Paper上一版汇报发给我", f.file],
		["把Paper的PPT v2发我", v2],
		["重发第1版", current],
		["把xbandgs的PPT再发给我", current],
		["把最新的PPT再发给我", current],
	]) {
		const preview = await f.send(query);
		assert.ok(preview.includes(want.name), query + " " + preview);
		assert.deepEqual(await f.send("可以"), want);
	}
	assert.match(await f.send("重发第2版"), /未找到/);
	assert.match(await f.send("把Unknown的PPT发给我"), /没找到/);
	assert.match(await f.send("把第一版和第二版PPT发给我"), /一次只/);
	assert.match(await f.send("把Paper的PPT第五页改得更简洁"), /只能/);
	await saveDeck(f.home, "XBandGS_extra.pdf", async () => true, rows);
	assert.match(await f.send("重发XBandGS的PPT"), /多份/);
	assert.equal(await f.send("可以"), "聊天");
	assert.equal(f.calls(), 0);
});

test("a page edit after attempting to send an older deck needs an explicit target", async (t) => {
	const f = await fixture(t);
	const latest = await saveDeck(f.home, "Other.pdf", async () => true, rows);
	const answer = controls(f.home, () => assert.fail("unexpected chat"), true, {
		valid: async () => true,
	});
	answer.attempted(f.file);
	assert.match(await answer("把第五页改得更简洁"), /上次尝试/);
	assert.match(await answer("把最新PPT的第五页改得更简洁"), /Other/);
	answer.attempted(latest);
	assert.match(await answer("把第五页改得更简洁"), /Other/);
	assert.match(await answer("把XBandGS的PPT改得更简洁"), /不符/);
});

test("requesting an existing report on my phone never restarts generation", async (t) => {
	const f = await fixture(t);
	for (const text of [
		"直接把刚才生成的Paper的ppt发到我微信上",
		"把刚才生成的论文PPT发到我的手机微信上",
		"把Paper的第一版PPT发送给我的微信",
	]) {
		assert.match(await f.send(text), /第1版 Paper/);
		assert.deepEqual(await f.send("可以"), f.file);
	}
	assert.doesNotMatch(
		await f.send("把刚才生成的Paper的PPT发到别人的微信上"),
		/五分钟内/,
	);
	assert.equal(f.calls(), 0);
});

test("visible footer page numbers match the page edited by chat, including cover", async (t) => {
	const { default: JSZip } = await import("jszip");
	const f = await fixture(t);
	const deck = await JSZip.loadAsync(f.file.data);
	for (let page = 2; page <= 6; page++) {
		const xml = await deck
			.file("ppt/slides/slide" + page + ".xml")
			.async("string");
		assert.ok(xml.includes("标题0     /     " + page + "</a:t>"));
	}
});
