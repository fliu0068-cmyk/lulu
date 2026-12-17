import test from "node:test";
import assert from "node:assert/strict";
import { controls } from "./controls.mjs";
import { usageSummary, usageIntent } from "./usage.mjs";
import { workFiles } from "../../../apps/agentherd/packages/host/src/lulu-workspace.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const now = new Date(2026, 11, 17, 0, 1).getTime();
const rows = ["2026-12-10", "2026-12-11", "2026-12-16", "2026-12-17"].map(
	(day) => ({ day, requests: 2, cost: 0.25, unknown: 1 }),
);
test("Weixin local budget lookups do not use a model or expose desktop data", async () => {
	const home = "/fixture";
	const host = {
		status: () => ({
			mode: "observe",
			home,
			channel: { bound: true, local: true, connected: true },
		}),
		pet: (withUsage) => {
			assert(withUsage);
			return { history: ["secret"], meter: { dailyUSD: 1, rows } };
		},
	};
	const ask = controls(home, () => assert.fail("model"), true, {
		now: () => now,
		connect: async () => ({ host, close() {} }),
	});
	const today = await ask("今天花了多少钱？");
	assert.match(today, /2 次请求，已报 0.2500/);
	assert.match(today, /还剩 0.7500/);
	assert.doesNotMatch(today, /secret/);
	assert.equal(await ask("预算还剩多少？"), today);
	assert.match(
		await ask("最近七天用量"),
		/6 次请求，已报 0.7500.*3 次费用未知.*\n今日预算还剩 0.7500/,
	);
	assert.match(await ask("/每日预算 关闭"), /微信不会更改/);
	assert.match(usageSummary({ dailyUSD: 0.25, rows }, now), /已达每日预算/);
	assert.match(usageSummary(undefined, now), /读不到/);
	assert.equal(usageIntent("帮我修改预算表"), undefined);
});
test("a budget refusal or timeout never becomes an exported report or generated deck", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "lu-meter-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	workFiles(home).save("方案.txt", Buffer.from("资料"));
	let clock = now;
	for (const notice of [
		"今日已报费用达到预算，暂停分析。",
		"等待电脑主管回复超时，没有自动重试。请稍后再试。",
	]) {
		const ask = controls(home, async () => notice, true, {
			valid: async () => true,
			now: () => clock,
			askPaper: async () => notice,
		});
		const result = await ask("/分析文件 方案.txt 营销 导出 测试.docx", ++clock);
		assert.match(result, /未生成文档/);
		assert.doesNotMatch(result, /确认操作/);
		ask.delivered(
			await ask.media({ type: 3, voice_item: { text: "资料".repeat(260) } }),
		);
		ask.delivered(await ask("用这个做PPT", ++clock));
		const failure = await ask("好的", ++clock);
		assert.match(failure, /未生成PPT/);
		assert.match(failure, /预算|超时/);
		assert.doesNotMatch(failure, /格式/);
		assert(
			!workFiles(home)
				.list()
				.some((name) => /\.(docx|pptx)$/.test(name)),
		);
	}
});
