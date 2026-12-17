import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import {
	mkdirSync,
	realpathSync,
	mkdtempDisposableSync,
	symlinkSync,
	writeFileSync,
	readFileSync,
	linkSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { channel } from "./channel.mjs";
import { collect } from "./subprocess.mjs";
import { flush } from "./outbox.mjs";
import { wx } from "./engine.mjs";
import { library, restricted } from "./scoped.mjs";
const { poll, startupGuard } = await import(wx + "/bridge.mjs");
const ok = (text) => ({
	events: [],
	final: { reason: { kind: "completed" }, text },
});
function fixture(t, opts = {}) {
	const tmp = mkdtempDisposableSync(join(tmpdir(), "lab-flow-")),
		dir = realpathSync(tmp.path);
	let at = Date.now() - 5,
		alive = true,
		seq = 0;
	const signal = new AbortController(),
		sent = [],
		history = [],
		seen = new Set();
	const saved = { since: at - 3000, owner: "owner", bot: "bot" };
	const state = {
		get: () => saved,
		claim: (id) => !seen.has(id) && !!seen.add(id),
	};
	const route = channel(async (text) => "普通 " + text, {
		valid: async () => alive,
		now: () => at,
		cwd: dir,
		signal: signal.signal,
		save: (r) => history.push(r),
		...opts,
	});
	const answer = startupGuard(route, at);
	const api = {
		sendMessage: async (o) => {
			sent.push(o.body.msg.item_list[0]);
			return { ret: 0 };
		},
	};
	const pump = () =>
		flush({
			poll,
			answer: route,
			state,
			api,
			signal: signal.signal,
			log: () => {},
		});
	async function say(text, changes = {}) {
		at = Math.max(at + 1, Date.now());
		const m = {
			from_user_id: "owner",
			message_id: String(++seq),
			message_type: 1,
			create_time_ms: at,
			context_token: "fixture",
			item_list: [{ type: 1, text_item: { text } }],
			...changes,
		};
		const n = sent.length;
		await poll(
			state,
			{ ...api, getUpdates: async () => ({ msgs: [m] }) },
			answer,
			() => {},
			signal.signal,
		);
		return sent[n]?.text_item?.text;
	}
	async function begin(goal = "直连 查验") {
		assert.match(await say(goal), /同意/);
		assert.match(await say("同意"), /已开始/);
	}
	t.after(async () => {
		signal.abort();
		await route.close();
		tmp.remove();
	});
	return {
		route,
		dir,
		pump,
		say,
		begin,
		sent,
		history,
		api,
		invalidate: () => {
			alive = false;
		},
		advance: () => {
			at += 190000;
		},
	};
}
test("bridge handles status, regular messages and cancellation while model is busy", async (t) => {
	let killed = false;
	const x = fixture(t, {
		execute: async (g, c, { signal }) =>
			new Promise((res) =>
				signal.addEventListener("abort", () => {
					killed = true;
					res(ok("late"));
				}),
			),
	});
	await x.begin();
	assert.match(await x.say("直连进度"), /运行中/);
	assert.equal(await x.say("你好"), "普通 你好");
	assert.match(await x.say("停止直连"), /撤销/);
	await x.route.idle();
	assert.ok(killed);
	assert.equal(x.route.hasNotice(), false);
	assert.match(await x.say("直连进度"), /已取消/);
});
test("only latest revision is delivered once; old approval cannot replay", async (t) => {
	const prompts = [];
	const x = fixture(t, {
		execute: async (g, c, { signal }) => {
			prompts.push(g);
			if (prompts.length === 1)
				await new Promise((r) => signal.addEventListener("abort", r));
			return ok(g);
		},
	});
	await x.begin();
	assert.equal(await x.say("同意", { message_id: "2" }), undefined);
	await x.say("直连补充 限上周");
	await x.route.idle();
	await x.pump();
	await x.pump();
	assert.equal(prompts.length, 2);
	assert.match(x.sent.at(-1).text_item.text, /查验.*\n.*\n限上周/);
	assert.equal(
		x.sent.filter((m) => m.text_item.text.endsWith("限上周")).length,
		1,
	);
	assert.match(await x.say("直连进度"), /微信已受理/);
	await x.say("停止直连");
	assert.match(await x.say("直连补充 过期"), /没有有效/);
});
test("other senders and invalidated bindings never receive a task", async (t) => {
	const x = fixture(t, { execute: async () => ok("result") });
	assert.equal(await x.say("直连 试试", { from_user_id: "other" }), undefined);
	await x.begin();
	await x.route.idle();
	x.invalidate();
	await x.pump();
	assert.equal(x.sent.length, 2);
});
test("an unknown receipt cannot cause an automatic duplicate", async (t) => {
	const x = fixture(t, { execute: async () => ok("result") });
	await x.begin();
	await x.route.idle();
	let n = 0;
	x.api.sendMessage = async () => {
		n++;
		throw Error();
	};
	await x.pump();
	await x.pump();
	assert.equal(n, 1);
	assert.match(x.history.at(-1).status, /回执未知/);
});
test("timeout aborts the runner and only returns the failure", async (t) => {
	const x = fixture(t, {
		deadline: 30,
		execute: async (t, c, { signal }) =>
			new Promise((r) =>
				signal.addEventListener("abort", () => r(ok("stale"))),
			),
	});
	await x.begin();
	await sleep(60);
	await x.pump();
	assert.match(x.sent.at(-1).text_item.text, /到时/);
});
test("kill the entire detached process group", async (t) => {
	const controller = new AbortController(),
		x = fixture(t);
	const js =
		'require("node:child_process").spawn(process.execPath,["-e",\'setTimeout(()=>require("node:fs").writeFileSync("leaked","x"),850)\'],{stdio:"ignore"});process.on("SIGTERM",()=>{});setInterval(()=>{},5000)';
	const p = collect(process.execPath, ["-e", js], "", {
		cwd: x.dir,
		env: {},
		signal: controller.signal,
	});
	await sleep(180);
	controller.abort();
	await assert.rejects(p, /cancelled/);
	await sleep(500);
	assert.throws(() => readFileSync(join(x.dir, "leaked")));
});
test("scope rejects outside roots, symlinks, hidden files, hardlinks and swapped files", async (t) => {
	const { dir } = fixture(t),
		root = join(dir, "folder");
	mkdirSync(root);
	const a = join(root, "item.md"),
		b = join(dir, "outside.md");
	writeFileSync(a, "ok");
	writeFileSync(b, "outside");
	writeFileSync(join(root, ".hidden.md"), "hidden");
	symlinkSync(b, join(root, "link.md"));
	linkSync(b, join(root, "hard.md"));
	const lib = library({ 下载: root });
	await assert.rejects(lib.find({ folder: "../" }));
	const r = await lib.find({});
	assert.equal(r.files.length, 1);
	assert.equal(r.files[0].path, "下载/item.md");
	assert.equal((await lib.read("F1")).text, "ok");
	await assert.rejects(lib.read(b));
	writeFileSync(a, "changed");
	await assert.rejects(lib.read("F1", true));
});
test("model text cannot choose an arbitrary attachment path", async (t) => {
	const { dir } = fixture(t);
	const runner = restricted({
		roots: { 下载: dir },
		query: async () => ({
			content: JSON.stringify({
				action: "finish",
				answer: "查完",
				id: "/etc/hosts",
			}),
		}),
	});
	const r = await runner.execute("找文件", dir, {
		signal: new AbortController().signal,
		delivery: true,
	});
	assert.equal(r.artifact, undefined);
});
function withFile(t) {
	const x = fixture(t, {
		execute: async (g, c, { delivery }) => ({
			...ok("found"),
			artifact: delivery
				? async () => ({ name: "test.md", data: Buffer.from("test") })
				: undefined,
		}),
	});
	return x;
}
const receipt = {
	downloadEncryptedQueryParam: "mock",
	aeskey: "mock",
	fileSize: 4,
};
test("one attachment lease, even after a follow-up", async (t) => {
	const x = withFile(t);
	x.api.upload = async ({ filePath }) => {
		assert.equal(readFileSync(filePath, "utf8"), "test");
		return receipt;
	};
	await x.begin("直连 回传 找一下");
	await x.route.idle();
	await x.pump();
	assert.equal(x.sent.filter((m) => m.type === 4).length, 1);
	await x.say("直连补充 查看第二页");
	await x.route.idle();
	await x.pump();
	assert.equal(x.sent.filter((m) => m.type === 4).length, 1);
});
test("stop while upload is in flight suppresses final dispatch", async (t) => {
	const x = withFile(t);
	const started = Promise.withResolvers(),
		finish = Promise.withResolvers();
	x.api.upload = async () => {
		started.resolve();
		await finish.promise;
		return receipt;
	};
	await x.begin("直连 回传 查验");
	await x.route.idle();
	const flushing = x.pump();
	await started.promise;
	await x.say("停止直连");
	finish.resolve();
	await flushing;
	assert.equal(x.sent.filter((m) => m.type === 4).length, 0);
	assert.equal(await x.say("hi"), "普通 hi");
});
test("failed upload reports an uncertain attachment rather than success", async (t) => {
	const x = withFile(t);
	x.api.upload = async () => {
		throw Error();
	};
	await x.begin("直连 回传 找资料");
	await x.route.idle();
	await x.pump();
	assert.equal(x.history.at(-1).status, "附件未确认");
});
test("expired attachment authorization suppresses delivery after upload", async (t) => {
	const x = withFile(t);
	x.api.upload = async () => {
		x.advance();
		return receipt;
	};
	await x.begin("直连 回传 查合同");
	await x.route.idle();
	await x.pump();
	assert.equal(x.sent.filter((m) => m.type === 4).length, 0);
});
test("after restart only a status summary survives and old agreement does not execute", async (t) => {
	const x = fixture(t, {
		previous: { id: "abcdef", status: "重启中断" },
		execute: async () => assert.fail(),
	});
	assert.match(await x.say("直连进度"), /重启中断/);
	assert.match(await x.say("同意直连"), /没有待确认/);
	assert.match(await x.say("直连补充 更多"), /没有有效/);
});
test("a follow-up sees the last user-visible result without replaying external delivery", async (t) => {
	let context;
	const x = fixture(t, {
		execute: async (s) => {
			context = s;
			return ok("批次998");
		},
	});
	await x.begin();
	await x.route.idle();
	await x.pump();
	await x.say("直连补充 解释结论");
	await x.route.idle();
	assert.match(context, /批次998/);
	assert.match(context, /解释结论/);
});
test("scope can select a verified artifact only from the current lookup", async (t) => {
	const x = fixture(t),
		responses = [
			{ action: "find", terms: ["report"] },
			{ action: "read", id: "F1" },
			{ action: "finish", id: "F1", answer: "ok" },
		];
	writeFileSync(join(x.dir, "report.txt"), "fixture");
	const runner = restricted({
		roots: { 下载: x.dir },
		query: async (messages) => ({ content: JSON.stringify(responses.shift()) }),
	});
	const result = await runner.execute("找原件", x.dir, {
		delivery: true,
		signal: new AbortController().signal,
	});
	assert.equal((await result.artifact()).data.toString(), "fixture");
	writeFileSync(join(x.dir, "report.txt"), "new");
	await assert.rejects(result.artifact);
});
