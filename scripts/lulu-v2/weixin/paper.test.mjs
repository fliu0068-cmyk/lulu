import test from "node:test";
import assert from "node:assert/strict";
import {
	mkdtempSync,
	mkdirSync,
	writeFileSync,
	rmSync,
	symlinkSync,
	realpathSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { paperFlow } from "./paper.mjs";

test("paper choice binds to one fresh displayed file and refuses changed or ambiguous inputs", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "lu-pdf-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dir = join(root, "Documents");
	mkdirSync(dir);
	const path = join(dir, "XBandGS.pdf");
	writeFileSync(path, "fake");
	writeFileSync(join(dir, "XBandGS-two.pdf"), "test");
	symlinkSync(path, join(dir, "XBandGS-link.pdf"));
	let n = 100;
	const ask = paperFlow(root, {
		root,
		valid: async () => true,
		now: () => n,
		askPaper: () => assert.fail(),
	});
	const select = async () => {
		ask.delivered(await ask("我明天要pre，论文在电脑上，帮我做ppt", ++n));
		const options = await ask("XBandGS", ++n);
		assert.match(options, /XBandGS.pdf/);
		assert.doesNotMatch(options, /link/);
		ask.delivered(options);
		return options.split("\n").find((r) => r.endsWith("/XBandGS.pdf"))[0];
	};
	await select();
	assert.match(await ask("可以", ++n), /未选择/);
	const i = await select();
	writeFileSync(path, "different");
	assert.match(await ask("第" + i + "篇", ++n), /变化/);
	await select();
	n += 300001;
	assert.match(await ask("第一篇", n), /失效/);
	await select();
	assert.match(await ask("取消", ++n), /取消/);
});

test("include explicit limitations past a long conclusion within the host text limit", async () => {
	const { generateFromText } = await import("./paper.mjs");
	const paper =
		"Abstract " +
		"x".repeat(3500) +
		"\fConclusion " +
		"y".repeat(900) +
		"\fSeveral limitations of the current work include fixed receiver positions. foo@example.org " +
		"z".repeat(800);
	let prompt = "";
	await assert.rejects(
		generateFromText(
			"unused",
			"test.pdf",
			paper,
			async () => true,
			async (text) => {
				prompt = text;
				return "invalid";
			},
		),
		/format/,
	);
	assert.match(prompt, /fixed receiver positions/);
	assert.doesNotMatch(prompt, /foo@example/);
	assert.ok(prompt.length <= 3000);
});

test("named paper shorthand and natural keyword replies only offer choices until confirmed", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "lu-named-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dir = join(root, "Documents");
	mkdirSync(dir);
	const path = join(dir, "XBandGS_MobiCom2026.pdf");
	writeFileSync(path, "fixture");
	writeFileSync(join(dir, "XBandGS_other.pdf"), "fixture");
	let n = 5;
	const ask = paperFlow(root, {
		root,
		valid: async () => true,
		now: () => n,
		askPaper: () => assert.fail(),
	});
	const send = async (text) => {
		const answer = await ask(text, ++n);
		if (typeof answer === "string") ask.delivered(answer);
		return answer;
	};
	assert.match(
		await send("帮我把 XBandGS 做成PPT发给我"),
		/XBandGS_MobiCom2026/,
	);
	assert.match(await send("可以"), /未选择/);
	assert.match(await send("把电脑上的论文做成PPT"), /关键词/);
	assert.match(await send("文件名是「XBandGS」。"), /完整文件名/);
	writeFileSync(path, "changed");
	assert.match(await send("就用XBandGS_MobiCom2026.pdf"), /变化/);
	assert.equal(await send("不要把 XBandGS 做成PPT"), undefined);
});
