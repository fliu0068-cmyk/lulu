import { mkdirSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { controls } from "./controls.mjs";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discover } from "./local-search.mjs";

function fixture(t) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "wx-lookup-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	let now = new Date(2026, 11, 17, 10).getTime(),
		scans = 0,
		valid = true;
	const chat = Object.assign(async () => "普通聊天", { taskResult() {} });
	const ask = controls(home, chat, true, {
		conversational: true,
		valid: async () => valid,
		now: () => now,
		connect: () => assert.fail("unexpected task dispatch"),
		lookupModel: async (p) =>
			p.includes("index")
				? { index: 1 }
				: { terms: "Gaussian signal XBandGS", extension: "pdf" },
		lookupFiles: async (h, q) => {
			scans++;
			return discover(h, q, h);
		},
	});
	mkdirSync(join(home, "weixin-workspace"), { recursive: true });
	writeFileSync(join(home, "weixin-workspace", "XBandGS.pdf"), "paper");
	return {
		ask,
		send: async (s) => ask(s, ++now),
		count: () => scans,
		expire: () => (now += 300001),
		invalidate: () => (valid = false),
	};
}
const request = "帮我找电脑里昨天一篇论文，和3d高斯，信号相关的";
test("one delivered consent runs a read-only search and returns the exact file without desktop dispatch", async (t) => {
	const f = fixture(t);
	const msg = await f.send(request);
	assert.match(msg, /同意/);
	assert.equal(f.count(), 0);
	f.ask.delivered(msg);
	assert.match(await f.send("同意"), /XBandGS.pdf/);
	assert.equal(f.count(), 1);
	await f.send("同意");
	assert.equal(f.count(), 1);
});
test("no search on decline, unrelated reply, stale message, unconfirmed delivery or invalid binding", async (t) => {
	const f = fixture(t);
	await f.send(request);
	await f.send("同意");
	f.ask.delivered(await f.send(request));
	await f.send("拒绝");
	f.ask.delivered(await f.send(request));
	await f.send("天气如何");
	await f.send("同意");
	f.ask.delivered(await f.send(request));
	f.expire();
	await f.send("同意");
	f.ask.delivered(await f.send(request));
	f.invalidate();
	await f.send("同意");
	assert.equal(f.count(), 0);
});
test("short follow-up never starts unrelated work and explicit return is part of one confirmation", async (t) => {
	const f = fixture(t);
	assert.match(await f.send("找一下"), /哪份文件/);
	const msg = await f.send(request + "，发给我");
	assert.match(msg, /原件/);
	f.ask.delivered(msg);
	const result = await f.send("可以");
	assert.equal(result.name, "XBandGS.pdf");
	assert.equal(result.data.toString(), "paper");
});

test("portrait request, Downloads correction and capability question stay in one authorized search", async (t) => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "wx-portrait-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	let now = 1000;
	const dirs = [];
	const chat = Object.assign(
		async () => assert.fail("no supervisor dispatch"),
		{ taskResult() {} },
	);
	const ask = controls(home, chat, true, {
		valid: async () => true,
		conversational: true,
		now: () => now,
		lookupModel: () => assert.fail("no remote image ranking"),
		photoSearch: async (h, where) => {
			dirs.push(where);
			return {
				checked: 25,
				hits: [
					{
						face: false,
						color: "白",
						size: "884×1250",
						score: 2,
						info: { name: "number.png" },
					},
				],
			};
		},
	});
	async function send(s) {
		const m = await ask(s, ++now);
		ask.delivered(m);
		return m;
	}
	assert.match(await send("帮我找电脑上的证件照"), /缩略图/);
	assert.deepEqual(dirs, []);
	assert.match(await send("同意"), /没检测到/);
	assert.match(
		await send("不在这些里，在别的文件目录，应该在download里"),
		/在下载检查/,
	);
	const a = await send(
		"你只能在这里找吗，download里有我的证件照，但是名字我不记得",
	);
	assert.match(a, /不需要知道文件名/);
	assert.doesNotMatch(a, /同意|\.md/);
	assert.deepEqual(dirs, ["", "下载"]);
	assert.match(await send("看看候选"), /number.png/);
	now += 300001;
	assert.doesNotMatch(await send("你只能在这里找吗"), /检查了 25/);
});
