import test from "node:test";
import assert from "node:assert/strict";
import {
	mkdtempSync,
	rmSync,
	writeFileSync,
	mkdirSync,
	readFileSync,
	symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { p2 } from "./p2.mjs";
import { wx } from "./engine.mjs";
import { supervise } from "./inbox.mjs";
const { openState, inbound, poll, startupGuard } = await import(
	wx + "/bridge.mjs"
);
const tool = (name, args) => ({
	tool_calls: [
		{
			type: "function",
			id: "c",
			function: { name, arguments: JSON.stringify(args) },
		},
	],
});
function fixture(t, overrides = {}) {
	const lab = mkdtempSync("/private/tmp/lulu-tools-"),
		home = join(lab, "profile");
	for (const path of ["Downloads", "Desktop", "Documents", "profile"])
		mkdirSync(join(lab, path));
	const store = openState(lab),
		saved = { owner: "owner", bot: "bot", since: Date.now() - 2000 };
	store.bind(saved, saved.since);
	let at = Date.now(),
		bound = true,
		notice;
	const controller = new AbortController(),
		plan = [],
		submitted = [],
		opened = [],
		tasks = [],
		sent = [],
		uploads = [];
	const port = async () => {};
	port.submitConfirmed = async (cmd) => {
		submitted.push(cmd);
		return { number: 1, state: "queued" };
	};
	const valid = async () => bound;
	const legacy = Object.assign(async () => "legacy", {
		valid,
		notice: async () => {
			const v = notice;
			notice = undefined;
			return v;
		},
	});
	const answer = p2(legacy, {
		port,
		lab,
		home,
		saved,
		store,
		valid,
		searchRoot: lab,
		view: async () => ({ tasks, items: [] }),
		readResult: async () => "完成",
		signal: controller.signal,
		now: () => at + 50,
		resolveApplication: async (name) => ({ name, path: "app" }),
		openApplication: async (a) => {
			opened.push(a.name);
			return "已启动";
		},
		judge: async () => ({ verdict: "supported" }),
		resolveConsent: async ({ latest }) => ({
			decision: ["好", "对，打开并检查我的余额"].includes(latest)
				? "accept"
				: "decline",
			index: 0,
			more: latest.length > 1,
		}),
		complete: async (m) => {
			const next = plan.shift();
			return typeof next === "function" ? next(m) : next;
		},
		policy: async (r) =>
			r.latest !== "先不要打开" &&
			r.operation !== "deliver_file" &&
			r.latest !== "假设打开应用",
		...overrides,
	});
	const message = (id, text) => ({
		message_id: id,
		from_user_id: "owner",
		message_type: 1,
		create_time_ms: (at += 700),
		item_list: [{ type: 1, text_item: { text } }],
	});
	const api = {
		sendMessage: async ({ body }) => {
			sent.push(body.msg.item_list[0]);
			return { ret: 0 };
		},
		upload: async ({ filePath }) => {
			const b = readFileSync(filePath);
			uploads.push(b.toString());
			return {
				downloadEncryptedQueryParam: "ok",
				aeskey: "x",
				fileSize: b.length,
			};
		},
	};
	const ask = async (id, text) => {
		await poll(
			store,
			{ ...api, getUpdates: async () => ({ msgs: [message(id, text)] }) },
			answer,
			() => {},
			controller.signal,
		);
		return sent.at(-1);
	};
	t.after(async () => {
		controller.abort();
		await answer.close();
		store.close();
		rmSync(lab, { recursive: true, force: true });
	});
	return {
		lab,
		store,
		api,
		controller,
		message,
		answer,
		ask,
		plan,
		submitted,
		opened,
		tasks,
		sent,
		uploads,
		expire: () => {
			at += 301000;
		},
		unbind: () => (bound = false),
		event: (n) => (notice = n),
	};
}
test("model gets real app result and can keep reasoning; no task or replay", async (t) => {
	const k = fixture(t);
	k.plan.push(tool("open_application", { name: "计算器" }), (m) => ({
		content: m.at(-1).content.includes("已启动") ? "已打开" : "没有",
	}));
	const r = await k.ask("a", "帮我打开计算器");
	assert.equal(r.text_item.text, "已打开");
	await k.ask("a", "帮我打开计算器");
	assert.deepEqual(k.opened, ["计算器"]);
	assert.equal(k.submitted.length, 0);
});
test("scoped search and confirmed owner delivery through bridge, no duplicate", async (t) => {
	const k = fixture(t);
	for (const dir of ["Downloads", "Desktop"])
		writeFileSync(join(k.lab, dir, "周报.txt"), dir);
	symlinkSync(
		join(k.lab, "Desktop", "周报.txt"),
		join(k.lab, "Downloads", "周报2.txt"),
	);
	let found;
	k.plan.push(
		tool("find_files", { scope: "downloads", terms: "周报" }),
		(m) => {
			found = JSON.parse(m.at(-1).content).hits;
			return tool("deliver_file", { ref: found[0].ref });
		},
	);
	const preview = await k.ask("find", "把下载里的周报发我");
	assert.equal(found.length, 1);
	assert.match(preview.text_item.text, /周报/);
	assert.equal(k.uploads.length, 0);
	const r = await k.ask("confirm", "好");
	assert.equal(r.type, 4);
	assert.equal(r.file_item.file_name, "周报.txt");
	await k.ask("confirm", "好");
	assert.deepEqual(k.uploads, ["Downloads"]);
});
test("change after preview blocks upload", async (t) => {
	const k = fixture(t),
		path = join(k.lab, "Downloads", "样例.txt");
	writeFileSync(path, "original");
	k.plan.push(tool("find_files", { scope: "downloads", terms: "样例" }), (m) =>
		tool("deliver_file", { ref: JSON.parse(m.at(-1).content).hits[0].ref }),
	);
	await k.ask("1", "发我样例");
	writeFileSync(path, "changed");
	const r = await k.ask("2", "好");
	assert.match(r.text_item.text, /变化/);
	assert.equal(k.uploads.length, 0);
});
test("queued revision runs on original ID once, prior output suppressed", async (t) => {
	const k = fixture(t);
	k.store.rememberTask(join(k.lab, "profile"), "id");
	const task = { id: "id", updatedAt: "one", stage: "working", title: "计划" };
	k.tasks.push(task);
	k.plan.push(tool("revise_task", { number: 1, instruction: "改到周五" }), {
		content: "已排队",
	});
	await k.ask("m", "改到周五");
	assert.equal(k.submitted.length, 0);
	task.stage = "done";
	task.updatedAt = "two";
	k.event({ completed: "id", version: "two", n: 1 });
	assert.match(await k.answer.notice(), /补充/);
	assert.equal(k.submitted.length, 1);
	assert.equal(k.submitted[0].id, "id");
	assert.equal(await k.answer.notice(), undefined);
});
test("only one network reader; cancel can arrive during a pending tool turn", async (t) => {
	const k = fixture(t);
	let reads = 0,
		started = false,
		interrupted = false;
	const a = Object.assign(
		async (s) => {
			if (s === "first") {
				started = true;
				await new Promise((resolve) => {
					a.wake = resolve;
				});
			} else k.controller.abort();
			return "ok";
		},
		{
			arrival(i) {
				if (i.text === "取消" && started) {
					interrupted = true;
					a.wake();
				}
			},
			valid: async () => true,
		},
	);
	await supervise(
		k.store,
		{
			...k.api,
			getUpdates: async () => {
				reads++;
				return {
					msgs: [k.message(String(reads), reads === 1 ? "first" : "取消")],
					get_updates_buf: String(reads),
				};
			},
		},
		startupGuard(a, Date.now()),
		k.controller.signal,
		{ poll, inbound, log: () => {} },
	);
	assert(interrupted);
	assert.equal(reads, 2);
});
test("document returned to planner and verified again if replaced during upload", async (t) => {
	const k = fixture(t);
	k.plan.push(
		tool("make_document", { name: "brief.md", content: "草稿正文" }),
		(m) => tool("deliver_file", { ref: JSON.parse(m.at(-1).content).ref }),
	);
	const preview = await k.ask("create", "整理成文档发我");
	assert.match(preview.text_item.text, /brief.md/);
	const { readdirSync } = await import("node:fs");
	const path = join(
		k.lab,
		readdirSync(k.lab, { recursive: true }).find((p) => p.endsWith("brief.md")),
	);
	const upload = k.api.upload;
	k.api.upload = async (args) => {
		const r = await upload(args);
		writeFileSync(path, "被替换");
		return r;
	};
	await k.ask("yes", "好");
	assert.deepEqual(k.uploads, ["草稿正文"]);
	assert.equal(k.sent.filter((m) => m.type === 4).length, 0);
});
test("background events cannot launch apps, create new tasks or touch other tasks", async (t) => {
	const k = fixture(t);
	k.store.rememberTask(join(k.lab, "profile"), "id");
	const task = { id: "id", updatedAt: "one", stage: "working", title: "草稿" };
	k.tasks.push(task);
	k.plan.push(tool("prepare_tasks", { tasks: ["起草"] }), {
		content: "已安排",
	});
	await k.ask("a", "请电脑起草");
	task.stage = "done";
	task.updatedAt = "two";
	k.event({ completed: "id", version: "two", n: 1 });
	k.plan.push(
		tool("open_application", { name: "计算器" }),
		tool("prepare_tasks", { tasks: ["新任务"] }),
		{ content: "完成" },
	);
	assert.equal(await k.answer.notice(), "完成");
	assert.equal(k.submitted.length, 1);
	assert.equal(k.opened.length, 0);
});
import { matchBundle } from "./native-app.mjs";
test("bundle suffix aliases resolve only when unique; actual names take precedence", () => {
	const a = {
		id: "org.sample.writer",
		name: "编辑器",
		path: "/Applications/Editor.app",
	};
	const b = {
		id: "org.other.writer",
		name: "文稿",
		path: "/Applications/Notes.app",
	};
	assert.equal(matchBundle([a], "Writer"), a);
	assert.equal(matchBundle([a, b], "writer"), undefined);
	assert.equal(matchBundle([a, b], "editor"), a);
	assert.equal(matchBundle([a, b], "org.other.writer"), b);
});
test("follow-up preserves the exact issued action and the rest of the request", async (t) => {
	const k = fixture(t);
	k.plan.push(
		tool("open_application", { name: "编辑器" }),
		tool("open_application", { name: "编辑器" }),
		(m) => ({
			content: m.at(-1).content.includes("已启动")
				? "已启动，无法读取账户"
				: "失败",
		}),
	);
	const first = await k.ask("m1", "假设打开应用");
	assert.match(first.text_item.text, /打开/);
	const second = await k.ask("m2", "对，打开并检查我的余额");
	assert.match(second.text_item.text, /无法读取账户/);
	await k.ask("m2", "对，打开并检查我的余额");
	assert.deepEqual(k.opened, ["编辑器"]);
});
test("a denied or expired approval never launches or regenerates the same confirmation", async (t) => {
	const k = fixture(t);
	const action = tool("open_application", { name: "编辑器" });
	k.plan.push(action, action, { content: "未打开" });
	const first = await k.ask("a1", "假设打开应用");
	const next = await k.ask("a2", "先不要打开");
	assert.notEqual(first.text_item.text, next.text_item.text);
	assert.equal(k.opened.length, 0);
	k.plan.push(action, action, { content: "请求过期" });
	await k.ask("a3", "假设打开应用");
	k.expire();
	await k.ask("a4", "对");
	assert.equal(k.opened.length, 0);
});

import { overlap } from "./inbox.mjs";
import { journal, deliveryReport } from "./journal.mjs";
import { DatabaseSync } from "node:sqlite";

function choose(k, name = "memo.txt") {
	writeFileSync(join(k.lab, "Documents", name), "draft " + name);
	k.plan.push(tool("find_files", { terms: name, scope: "documents" }), (m) =>
		tool("deliver_file", { ref: JSON.parse(m.at(-1).content).hits[0].ref }),
	);
}
test("unrelated task completion does not wait for or consume an outstanding file offer", async (t) => {
	const k = fixture(t, {
		resolveConsent: async () => ({
			decision: "accept",
			index: 0,
			explicit: true,
		}),
	});
	k.store.rememberTask(join(k.lab, "profile"), "bg");
	k.tasks.push({ id: "bg", updatedAt: "v2", stage: "done", title: "summary" });
	choose(k);
	await k.ask("a", "帮我转一份 memo");
	k.event({ completed: "bg", version: "v2", n: 1 });
	const notice = await k.answer.notice();
	assert.match(notice, /summary/);
	k.answer.delivered(notice);
	assert.equal((await k.ask("b", "把 memo 传过来")).type, 4);
	assert.equal(k.uploads.length, 1);
});
test("multiple live proposals require a named target, then only that proposal is consumed", async (t) => {
	let step = 0;
	const k = fixture(t, {
		resolveConsent: async ({ proposals }) => {
			step++;
			if (step === 1) return { decision: "other" };
			const target = step === 3 ? "red.txt" : "blue.txt";
			return {
				decision: "accept",
				explicit: step !== 2,
				index: proposals.findIndex((p) => p.question.includes(target)),
			};
		},
	});
	for (const name of ["red.txt", "blue.txt"]) {
		choose(k, name);
		await k.ask(name, "交付" + name);
	}
	await k.ask("yes", "可以啊");
	assert.equal(k.uploads.length, 0);
	await k.ask("r", "给我red.txt");
	await k.ask("b", "再把blue.txt发我");
	assert.deepEqual(k.uploads, ["draft red.txt", "draft blue.txt"]);
});
test("delivery receipt is scoped, terminal and cannot be invented by planner", async (t) => {
	const k = fixture(t, {
		judge: async () => ({ verdict: "delivery", index: 0 }),
	});
	k.plan.push({ content: "已经发了，你看一下" });
	assert.match((await k.ask("a", "发哪了")).text_item.text, /没有查到/);
	choose(k);
	await k.ask("draft", "发我这个");
	assert.equal((await k.ask("b", "好")).type, 4);
	k.plan.push({ content: "对方收到了" });
	const msg = await k.ask("c", "到账了吗");
	assert.match(msg.text_item.text, /受理.*无法确认/);
	assert.equal(k.uploads.length, 1);
});
test("upload failure does not become an accepted file when fallback text succeeds", async (t) => {
	const k = fixture(t, {
		judge: async () => ({ verdict: "delivery", index: 0 }),
	});
	k.api.upload = async () => {
		throw Error("timeout");
	};
	choose(k);
	await k.ask("1", "传我");
	await k.ask("2", "好");
	k.plan.push({ content: "已经发送" });
	assert.match((await k.ask("3", "发过了？")).text_item.text, /上传失败/);
	assert.ok(!k.sent.some((m) => m.type === 4));
});
test("unknown transport outcome is retained and not automatically retried", async (t) => {
	const k = fixture(t, {
		judge: async () => ({ verdict: "delivery", index: 0 }),
	});
	choose(k);
	await k.ask("1", "发过来");
	const send = k.api.sendMessage;
	k.api.sendMessage = async () => {
		throw Error("timeout");
	};
	await k.ask("2", "好");
	k.api.sendMessage = send;
	k.plan.push({ content: "发送成功" });
	assert.match((await k.ask("3", "发送成功吗")).text_item.text, /结果未确认/);
	assert.equal(k.uploads.length, 1);
});
test("a consumed confirmation cannot resend, even if planner calls the same tool", async (t) => {
	const k = fixture(t, { policy: async () => true, repeat: async () => false });
	choose(k);
	await k.ask("1", "传我");
	chooseSame();
	function chooseSame() {
		k.plan.push((m) => {
			const context = JSON.parse(m[0].content.split("当前状态如下。\n").at(-1));
			return tool("deliver_file", { ref: context.files[0].ref });
		});
	}
	const r = await k.ask("2", "好的");
	assert.match(r.text_item.text, /微信接口已受理|接口受理/);
	assert.equal(k.uploads.length, 1);
});
test("unsupported claim gets one evidence repair, audit outage fails closed", async (t) => {
	let n = 0;
	const k = fixture(t, {
		judge: async () => {
			if (++n === 1) return { verdict: "retry" };
			throw Error("unavailable");
		},
	});
	k.plan.push({ content: "已经完成" }, { content: "真的完成了" });
	const r = await k.ask("a", "弄好了吗");
	assert.match(r.text_item.text, /无法确认/);
	assert.equal(n, 2);
});
test("unknown action after restart is not replayed, preferences survive and can be erased", () => {
	const db = new DatabaseSync(":memory:");
	const open = () =>
		journal(
			db,
			() => 1000,
			(x) => x,
		);
	const one = open();
	one.remember("喜欢看书");
	one.write("delivery", "attempting", { name: "one.md" });
	one.offer({
		op: "delivery",
		natural: true,
		ref: "a",
		sent: 1000,
		expires: 9000,
	});
	const two = open();
	assert.deepEqual(two.list(), []);
	assert.equal(two.recent("delivery")[0].state, "interrupted");
	assert.match(deliveryReport(two.recent("delivery")[0]), /未确认/);
	const pref = two.memories()[0];
	assert.equal(pref.content, "喜欢看书");
	assert.equal(two.forget(pref.id), true);
	assert.deepEqual(open().memories(), []);
	db.close();
});
test("a long running model turn cannot starve a separate short query", async (t) => {
	const k = fixture(t, { split: async () => true });
	const gate = Promise.withResolvers(),
		order = [];
	k.plan.push(
		async () => {
			await gate.promise;
			return { content: "长任务" };
		},
		{ content: "短任务" },
	);
	const a = k.answer,
		first = k.message("1", "长事"),
		second = k.message("2", "问个别的");
	const consume = (r, parallel) =>
		a.inLane(parallel, async () => {
			await poll(
				k.store,
				{ ...k.api, getUpdates: async () => r },
				a,
				() => {},
				k.controller.signal,
			);
			order.push(r.msgs[0].message_id);
			if (parallel) gate.resolve();
			return "ok";
		});
	const timeout = setTimeout(() => gate.resolve(), 4500);
	try {
		await overlap({
			first: inbound(first, k.store.get(), Date.now(), true, true),
			consume,
			r: { msgs: [first] },
			queue: [{ msgs: [second] }],
			answer: a,
			live: k.controller.signal,
			inbound,
			store: k.store,
			delay: 350,
		});
		assert.deepEqual(order, ["2", "1"]);
		await consume({ msgs: [second], get_updates_buf: "next" }, false);
		assert.equal(k.sent.length, 2);
		assert.equal(k.store.get().cursor, "next");
	} finally {
		clearTimeout(timeout);
	}
});
test("in one request a gated job cannot starve the separately authorized job", async (t) => {
	const k = fixture(t, {
		policy: async (r) => r.parameters.tasks[0] === "可启动任务",
	});
	k.plan.push(tool("prepare_tasks", { tasks: ["需确认任务", "可启动任务"] }), {
		content: "第二项已排队",
	});
	const response = await k.ask("a", "安排两个独立任务");
	assert.match(response.text_item.text, /需确认任务/);
	assert.deepEqual(
		k.submitted.map((x) => x.prompt),
		["可启动任务"],
	);
	await k.ask("b", "好");
	assert.deepEqual(
		k.submitted.map((x) => x.prompt),
		["可启动任务", "需确认任务"],
	);
});
test("separate actions requested in one model response continue beyond the first question", async (t) => {
	const k = fixture(t, { policy: async (r) => r.parameters.name === "计算器" });
	k.plan.push(
		{
			tool_calls: [
				...tool("open_application", { name: "编辑器" }).tool_calls,
				...tool("open_application", { name: "计算器" }).tool_calls,
			],
		},
		{ content: "计算器启动" },
	);
	const r = await k.ask("a", "打开编辑器和计算器");
	assert.deepEqual(k.opened, ["计算器"]);
	assert.match(r.text_item.text, /编辑器/);
	assert.match(r.text_item.text, /计算器/);
});
test("arrival of an unrelated message must not abort an active turn", async (t) => {
	const k = fixture(t);
	k.plan.push(() => {
		k.answer.arrival({ id: "2", text: "查另一件事" });
		return { content: "第一项答复" };
	});
	const r = await k.ask("1", "第一项");
	assert.equal(r.text_item.text, "第一项答复");
});
test("explicit user memory is grounded in the actual message and can be removed", async (t) => {
	const k = fixture(t);
	k.plan.push(tool("remember", { quote: "爱看科幻" }), { content: "已记录" });
	await k.ask("a", "请记住我爱看科幻");
	let ref;
	k.plan.push(
		(m) => {
			ref = JSON.parse(m[0].content.split("当前状态如下。\n").at(-1)).memory[0]
				?.id;
			return tool("forget_memory", { id: ref });
		},
		{ content: "已删除" },
	);
	await k.ask("b", "忘掉我爱看科幻这件事");
	assert.ok(ref);
	let count;
	k.plan.push((m) => {
		count = JSON.parse(m[0].content.split("当前状态如下。\n").at(-1)).memory
			.length;
		return { content: "没有记忆" };
	});
	await k.ask("c", "记得什么");
	assert.equal(count, 0);
});
test("task service outage keeps owner-bound local tools available without inventing task state", async (t) => {
	const k = fixture(t, {
		view: async () => {
			throw Error("host down");
		},
	});
	k.plan.push(tool("open_application", { name: "计算器" }), {
		content: "已启动",
	});
	assert.match((await k.ask("1", "打开计算器")).text_item.text, /已启动/);
	assert.equal(k.opened.length, 1);
	assert.match((await k.ask("2", "任务列表")).text_item.text, /没有返回状态/);
	k.unbind();
	await k.ask("3", "打开计算器");
	assert.equal(k.opened.length, 1);
});

test("single reader accepts same batch out of order only for independent goals and advances cursor once", async (t) => {
	const k = fixture(t, { split: async () => true });
	const done = Promise.withResolvers();
	let primaryStarted = false,
		reads = 0,
		claims = [];
	k.plan.push(
		async () => {
			primaryStarted = true;
			await done.promise;
			return { content: "任务甲" };
		},
		{ content: "任务乙" },
	);
	const batch = {
		msgs: [k.message("a", "分析甲"), k.message("b", "查询乙")],
		get_updates_buf: "next",
	};
	const timer = setTimeout(() => {
		done.resolve();
		k.controller.abort();
	}, 6500);
	const api = {
		...k.api,
		async sendMessage({ body }) {
			const text = body.msg.item_list[0].text_item.text;
			claims.push(text);
			if (text === "任务乙") done.resolve();
			return { ret: 0 };
		},
		async getUpdates({ abortSignal }) {
			if (!reads++) return batch;
			if (k.store.get().cursor === "next") {
				k.controller.abort();
				return {};
			}
			await new Promise((r) => setTimeout(r, 70));
			return { msgs: [] };
		},
	};
	try {
		await supervise(
			k.store,
			api,
			startupGuard(k.answer, Date.now()),
			k.controller.signal,
			{ poll, inbound, log: () => {} },
		);
		assert.ok(primaryStarted);
		assert.deepEqual(claims, ["任务乙", "任务甲"]);
		assert.equal(k.store.get().cursor, "next");
	} finally {
		clearTimeout(timer);
	}
});
test("ambiguous approval refuses to pick between multiple targets, decline doesn't release any", async (t) => {
	const k = fixture(t, {
		resolveConsent: async ({ latest }) =>
			latest === "另一个"
				? { decision: "other" }
				: { decision: "decline", index: 0, explicit: false },
	});
	choose(k, "r.txt");
	await k.ask("1", "发送r");
	choose(k, "s.txt");
	await k.ask("2", "另一个");
	const r = await k.ask("3", "不要了");
	assert.match(r.text_item.text, /多项/);
	assert.equal(k.uploads.length, 0);
});

async function assigned(t, overrides = {}) {
	const k = fixture(t, { investigate: async () => true, ...overrides });
	k.store.rememberTask(join(k.lab, "profile"), "original");
	const task = {
		id: "original",
		stage: "working",
		updatedAt: "start",
		title: "核对两个来源",
	};
	k.tasks.push(task);
	k.plan.push(tool("prepare_tasks", { tasks: ["只读核对两个来源"] }), {
		content: "已委派",
	});
	await k.ask("begin", "请委派电脑只读核对两个来源");
	const finish = (version, stage = "done") => {
		Object.assign(task, { updatedAt: version, stage });
		k.event({ completed: task.id, n: 1, version });
	};
	return { ...k, task, finish };
}
const supplement = () =>
	tool("continue_investigation", {
		number: 1,
		gap: "缺少第二个来源",
		proposal: "核对第二个来源的原文",
	});
test("one evidence gap may resume only the original task and version, once", async (t) => {
	const k = await assigned(t);
	k.finish("a");
	k.plan.push(supplement());
	assert.match(await k.answer.notice(), /继续核查/);
	assert.equal(k.submitted.length, 2);
	assert.equal(k.submitted[1].id, "original");
	assert.equal(k.submitted[1].updatedAt, "a");
	k.finish("a");
	assert.equal(await k.answer.notice(), undefined);
	k.finish("b");
	k.plan.push(supplement(), { content: "核实完成" });
	assert.equal(await k.answer.notice(), "核实完成");
	assert.equal(k.submitted.length, 2);
});
for (const mode of ["failed", "stuck", "revoked", "denied", "changed"]) {
	test("background exploration cannot bypass " + mode, async (t) => {
		const k = await assigned(t, {
			investigate: async () => {
				if (mode === "changed") k.task.updatedAt = "new";
				return mode !== "denied";
			},
		});
		if (mode === "revoked") {
			k.answer.arrival({ id: "halt", text: "撤销授权" });
			k.answer.processing({ id: "halt" });
		}
		k.finish("a", ["failed", "stuck"].includes(mode) ? mode : "done");
		k.plan.push(supplement(), { content: "没有补查" });
		await k.answer.notice();
		assert.equal(k.submitted.length, 1);
	});
}
test("interrupted review recovers without replaying submission or losing next event", async (t) => {
	const k = await assigned(t);
	k.finish("a");
	k.plan.push(() => {
		throw Error("offline");
	});
	assert.equal(await k.answer.notice(), undefined);
	k.expire();
	k.plan.push({ content: "重取成功" });
	const r = await k.answer.notice();
	assert.equal(r, "重取成功");
	k.answer.delivered(r);
	k.finish("a");
	assert.equal(await k.answer.notice(), undefined);
	assert.equal(k.submitted.length, 1);
});
test("task activity contains counts and never raw executor text", async (t) => {
	const k = await assigned(t, {
		stats: async () => ({ attempts: 8, completed: 4, failed: 4 }),
	});
	k.plan.push(tool("task_activity", { number: 1 }), (m) => ({
		content: String(JSON.parse(m.at(-1).content).failed),
	}));
	assert.equal((await k.ask("q", "任务尝试情况")).text_item.text, "4");
});
test("exploration lists one approved directory only and never follows symlinks", async (t) => {
	const k = fixture(t);
	mkdirSync(join(k.lab, "Documents", "合法"));
	symlinkSync(join(k.lab, "Desktop"), join(k.lab, "Documents", "跳出"));
	const query = (folder) =>
		tool("browse_folder", { scope: "documents", folder });
	const reply = (m) => ({ content: m.at(-1).content });
	k.plan.push(query(""), reply);
	const r = (await k.ask("q", "列出文稿目录")).text_item.text;
	assert.match(r, /合法/);
	assert.doesNotMatch(r, /跳出/);
	for (const folder of ["跳出", "../Desktop", "/tmp"]) {
		k.plan.push(query(folder), reply);
		assert.match(
			(await k.ask(folder, "列出文稿目录")).text_item.text,
			/无法列出/,
		);
	}
});
test("independent follow-up validator sees later owner corrections", async (t) => {
	let received;
	const k = await assigned(t, {
		investigate: async (data) => {
			received = data;
			return false;
		},
	});
	k.plan.push({ content: "明白" });
	await k.ask("later", "第二份先别查了");
	k.finish("review");
	k.plan.push(supplement(), { content: "没有继续查" });
	await k.answer.notice();
	assert.deepEqual(received.later, ["第二份先别查了"]);
	assert.equal(k.submitted.length, 1);
});

for (const command of ["撤销授权", "停止 #1"]) {
	test(
		command + " prevents queued continuation without deleting the note",
		async (t) => {
			const k = fixture(t);
			const home = join(k.lab, "profile");
			for (const n of [1, 2]) {
				const id = "task" + n;
				k.store.rememberTask(home, id);
				k.tasks.push({
					id,
					updatedAt: "one",
					stage: "working",
					title: "计划" + n,
				});
				k.plan.push(
					tool("revise_task", { number: n, instruction: "调整日期" + n }),
					{ content: "已排队" },
				);
				await k.ask("update" + n, "计划" + n + "调整日期");
			}
			for (const task of k.tasks)
				Object.assign(task, { stage: "done", updatedAt: "two" });
			const input = { id: "stop", text: command };
			k.answer.arrival(input);
			k.answer.processing(input);
			await k.ask("stop", command);
			k.event({ completed: "task1", version: "two", n: 1 });
			assert.match(await k.answer.notice(), /调整日期1/);
			assert.equal(k.submitted.length, 0);
			k.event({ completed: "task2", version: "two", n: 2 });
			await k.answer.notice();
			assert.deepEqual(
				k.submitted.map((x) => x.id),
				command === "撤销授权" ? [] : ["task2"],
			);
		},
	);
}
test("owner control messages cannot bypass dispatch even if a model declares independence", async (t) => {
	const k = fixture(t, { split: async () => true });
	const normal = { text: "独立工作", at: 1 };
	assert.equal(
		await k.answer.canOverlap(normal, { text: "另一件工作", at: 2 }),
		true,
	);
	for (const text of ["撤销授权", "拒绝这一步", "停止 #2", "旧版模式"]) {
		assert.equal(await k.answer.canOverlap(normal, { text, at: 2 }), false);
		assert.equal(await k.answer.canOverlap({ text, at: 0 }, normal), false);
	}
});

test("a denied model stop proposal cannot revoke an unrelated queued revision", async (t) => {
	const k = fixture(t, { policy: async (r) => r.operation !== "stop_task" });
	k.store.rememberTask(join(k.lab, "profile"), "a");
	const task = { id: "a", updatedAt: "one", stage: "working", title: "计划" };
	k.tasks.push(task);
	k.plan.push(tool("revise_task", { number: 1, instruction: "更新日期" }), {
		content: "已排队",
	});
	await k.ask("u", "更新日期");
	k.plan.push(tool("stop_task", { number: 1 }), { content: "查询状态" });
	await k.ask("q", "进度怎么样了");
	Object.assign(task, { stage: "done", updatedAt: "two" });
	k.event({ completed: "a", version: "two", n: 1 });
	await k.answer.notice();
	assert.equal(k.submitted.length, 1);
});

test("revocation during consent lookup invalidates the previous answer", async (t) => {
	const k = fixture(t, {
		resolveConsent: async () => {
			k.answer.arrival({ id: "revoke", text: "撤销授权" });
			return { decision: "accept", index: 0, explicit: true };
		},
	});
	k.plan.push(tool("open_application", { name: "编辑器" }));
	await k.ask("offer", "假设打开应用");
	const reply = await k.ask("accept", "好");
	assert.match(reply.text_item.text, /失效/);
	assert.deepEqual(k.opened, []);
});

test("earlier messages in a batch cannot create work after revocation arrives", async (t) => {
	const k = fixture(t);
	k.answer.arrival({ id: "earlier", text: "新建 工作" });
	k.answer.arrival({ id: "revoke", text: "撤销授权" });
	k.answer.processing({ id: "earlier" });
	assert.match(await k.answer("新建 工作", Date.now()), /未处理/);
	assert.equal(k.submitted.length, 0);
});

for (const change of [
	"summary",
	"late report",
	"new turn",
	"temporarily unavailable",
]) {
	test("queued revision across version drift: " + change, async (t) => {
		const { DatabaseSync } = await import("node:sqlite");
		const k = fixture(t),
			home = join(k.lab, "profile");
		k.store.rememberTask(home, "id");
		const task = {
			id: "id",
			updatedAt: "2026-01-01T00:00:00Z",
			stage: "working",
			title: "Review",
		};
		k.tasks.push(task);
		const db = new DatabaseSync(join(home, "herd.db"));
		try {
			db.exec(
				"CREATE TABLE tasks(id,stage,updated_at); CREATE TABLE transcript(id INTEGER PRIMARY KEY,task_id,role,at,text)",
			);
			const add = (role, at, text = "") =>
				db
					.prepare(
						"INSERT INTO transcript(task_id,role,at,text) VALUES('id',?,?,?)",
					)
					.run(role, at, text);
			add("prompt", task.updatedAt);
			k.plan.push(tool("revise_task", { number: 1, instruction: "加上日期" }), {
				content: "已排队",
			});
			await k.ask("m", "加上日期");
			const version = "2026-01-01T00:00:01Z";
			task.updatedAt = "2026-01-01T00:00:03Z";
			task.stage = "done";
			db.prepare("INSERT INTO tasks VALUES('id','done',?)").run(task.updatedAt);
			if (change === "new turn") add("prompt", "2026-01-01T00:00:02Z");
			if (change === "late report") add("tool", version, "herd_report");
			if (change !== "temporarily unavailable")
				add("agent", change === "summary" ? version : task.updatedAt);
			const event = { completed: "id", version, n: 1 };
			k.event(event);
			let result = await k.answer.notice();
			if (change === "temporarily unavailable") {
				assert.equal(result, undefined);
				assert.equal(k.submitted.length, 0);
				k.expire();
				add("agent", version);
				result = await k.answer.notice();
			}
			if (change === "new turn") {
				assert.match(result, /没有自动提交/);
				assert.equal(k.submitted.length, 0);
			} else {
				assert.match(result, /已接上/);
				assert.equal(k.submitted.length, 1);
				assert.equal(k.submitted[0].updatedAt, task.updatedAt);
				assert.equal(k.submitted[0].prompt, "加上日期");
			}
			k.event(event);
			assert.equal(await k.answer.notice(), undefined);
		} finally {
			db.close();
		}
	});
}

test("preflight conflict requires a refreshed task and a second independent check", async (t) => {
	let checks = 0;
	const k = fixture(t, {
		policy: async (req) => {
			assert.equal(req.operation, "revise_task");
			if (++checks === 1) k.tasks[0].updatedAt = "v2";
			return true;
		},
	});
	k.store.rememberTask(join(k.lab, "profile"), "id");
	k.tasks.push({ id: "id", stage: "done", title: "Review", updatedAt: "v1" });
	const change = tool("revise_task", { number: 1, instruction: "加上日期" });
	k.plan.push(
		change,
		change,
		tool("read_task", { number: 1 }),
		change,
		change,
		{ content: "已提交" },
	);
	await k.ask("x", "加上日期");
	assert.equal(checks, 2);
	assert.equal(k.submitted.length, 1);
	assert.equal(k.submitted[0].updatedAt, "v2");
});
