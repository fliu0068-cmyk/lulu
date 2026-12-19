import { checkOffline } from "./offline-check.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { controls } from "./controls.mjs";
import { openState } from "./bridge.mjs";
import { remote } from "./remote.mjs";

function fixture(t) {
	const home = mkdtempSync(join(tmpdir(), "lulu-rpc-"));
	const store = openState(home);
	store.bind({ owner: "x", bot: "y" }, 1);
	t.after(() => {
		store.close();
		rmSync(home, { recursive: true, force: true });
	});
	const calls = [];
	let at = 0;
	const status = {
		channel: { local: true, bound: true, connected: true },
		mode: "observe",
		home,
	};
	const card = {
		target: "item",
		options: [{ action: "allow" }, { action: "deny" }],
	};
	const item = {
		id: "item",
		sessionId: "wx1",
		title: "新建 hello.txt",
		body: "hello",
		risk: "medium",
		profileId: "pi",
	};
	const tasks = [
		{ id: "private", title: "不公开", stage: "done" },
		{ id: "wx1", title: "测试", stage: "needs-owner", lastReport: "等待" },
	];
	const host = {
		status: async () => status,
		weixinStart: async (prompt) => {
			calls.push(prompt);
			return "wx1";
		},
		tasks: async () => ({ tasks, items: [item] }),
		pet: async () => ({ pending: [card] }),
		petPress: async (...args) => calls.push(args),
		stopTask: async (id) => calls.push(id),
	};
	const options = {
		store,
		connect: async () => ({ host, close() {} }),
		now: () => at,
	};
	const answer = controls(
		home,
		async (text) => {
			if (text.includes("新建一个文件夹")) return { intent: "session_start" };
			throw Error("reached chat");
		},
		true,
		options,
	);
	const start = async () => {
		const draft = await answer("/电脑任务 写入 hello");
		return draft.match(/\/确认执行 \d{6}/u)[0];
	};
	const code = async () =>
		(await answer("/待审批")).match(/\/拒绝 (\d{6})/u)[1];
	return {
		home,
		store,
		options,
		answer,
		tick: () => ++at,
		advance: () => {
			at += 300001;
		},
		calls,
		status,
		item,
		card,
		host,
		start,
		code,
	};
}
test("start and approve once, including simultaneous duplicates; unrelated tasks stay hidden", async (t) => {
	const f = fixture(t);
	const command = await f.start();
	assert.deepEqual(f.calls, []);
	await Promise.all([f.answer(command), f.answer(command)]);
	assert.deepEqual(f.calls, ["写入 hello"]);
	assert.match(await f.answer("/任务"), /等待确认/);
	assert.doesNotMatch(await f.answer("/任务"), /不公开/);
	const approval = "/同意 " + (await f.code());
	await Promise.all([f.answer(approval), f.answer(approval)]);
	assert.deepEqual(f.calls[1], ["item", "allow"]);
	assert.equal(f.calls.length, 2);
	const next = remote(f.home, f.options);
	assert.match(await next(approval), /无效/);
	assert.match(await next("/任务 1"), /测试/);
	await next("/停止任务 1");
	assert.equal(f.calls[2], "wx1");
	f.store.bind({ owner: "xx", bot: "y" }, 2);
	assert.match(await remote(f.home, f.options)("/任务"), /没有找到/);
});
test("expired codes, changed cards, multi-approval and wrong channels fail closed", async (t) => {
	const f = fixture(t);
	const old = await f.start();
	f.advance();
	assert.match(await f.answer(old), /过期/);
	f.status.channel.local = false;
	await f.answer(await f.start());
	f.status.channel.local = true;
	await f.answer(await f.start());
	const changed = await f.code();
	f.item.body = "内容变化";
	assert.match(await f.answer("/同意 " + changed), /变化/);
	const expired = await f.code();
	f.advance();
	assert.match(await f.answer("/拒绝 " + expired), /过期/);
	f.card.count = 2;
	assert.match(await f.answer("/待审批"), /没有可/);
	delete f.card.count;
	f.item.sessionId = "private";
	assert.match(await f.answer("/待审批"), /没有可/);
	f.item.sessionId = "wx1";
	f.item.risk = "high";
	assert.match(await f.answer("/同意 " + (await f.code())), /电脑核对/);
	await f.answer("/拒绝 " + (await f.code()));
	assert.deepEqual(f.calls, ["写入 hello", ["item", "deny"]]);
});
test("uncertain results never replay; offline commands never fall through to chat", async (t) => {
	const f = fixture(t);
	f.host.weixinStart = async () => {
		f.calls.push("start");
		throw Error("private");
	};
	const cmd = await f.start();
	assert.match(await f.answer(cmd), /未确认/);
	await f.answer(cmd);
	assert.deepEqual(f.calls, ["start"]);
	const off = controls(
		f.home,
		() => {
			throw Error();
		},
		false,
	);
	assert.match(await off("/同意 123456"), /未连接/);
});

test("plain language to draft, progress with one card, decision and replay", async (t) => {
	const f = fixture(t);
	const request = "帮我新建一个文件夹，叫面试资料";
	const draft = await f.answer(request);
	assert.ok(draft.includes(request));
	assert.deepEqual(f.calls, []);
	const confirm = draft.match(/确认执行 \d{6}/u)[0];
	await f.answer(confirm);
	await f.answer(confirm);
	assert.deepEqual(f.calls, [request]);
	f.item.body = f.item.title;
	const progress = await f.answer("任务怎么样了？");
	assert.equal(progress.split(f.item.title).length, 2);
	assert.doesNotMatch(progress, /不公开/);
	const code = progress.match(/同意 \d{6}/u)[0];
	await f.answer(code);
	assert.match(await f.answer(code), /无效/);
	assert.deepEqual(f.calls, [request, ["item", "allow"]]);
	assert.match(await f.answer("查找任务 测试"), /测试/);
	assert.doesNotMatch(await f.answer("查找任务 不公开"), /不公开/);
	assert.match(await f.answer("第1号任务怎么样了"), /等待确认/);
});

test("model can suggest a preview, never change the prompt or approve", async (t) => {
	const f = fixture(t);
	const { supervisor } = await import("./supervisor.mjs");
	let name = "session_start";
	f.host.weixinTurn = async () => ({
		action: name,
		requests: 1,
		prompt: "other",
	});
	const ask = supervisor(f.home, f.options);
	const answer = controls(f.home, ask, true, f.options);
	const raw = "把面试准备计划整理成 Markdown 保存到电脑";
	const draft = await answer(raw);
	assert.ok(draft.includes(raw));
	assert.deepEqual(f.calls, []);
	name = "weixinStart";
	assert.match(await answer("你好"), /没有返回/);
	name = "allow";
	assert.match(await answer("可以"), /没有返回/);
	assert.deepEqual(f.calls, []);
	await answer(draft.match(/确认执行 \d{6}/u)[0]);
	assert.deepEqual(f.calls, [raw]);
	name = "session_list";
	assert.match(await answer("之前那件事办得如何了"), /等待确认/);
	assert.equal(f.calls.length, 1);
});

test("no plain language mutation when disconnected, stale or ambiguous", async (t) => {
	const f = fixture(t);
	assert.match(
		await controls(f.home, () => assert.fail(), false)("/电脑任务 建文件夹"),
		/未连接/,
	);
	const draft = await f.answer("请在桌面新建一个文件夹，叫资料");
	f.advance();
	assert.match(await f.answer(draft.match(/确认执行 \d{6}/u)[0]), /过期/);
	assert.deepEqual(f.calls, []);
	const answer = controls(f.home, async () => "聊天", true, f.options);
	assert.equal(await answer("怎么创建文件夹？"), "聊天");
	assert.equal(await answer("可以"), "聊天");
	assert.deepEqual(f.calls, []);
});

test("shortened desktop paths stay private and malformed codes stay local", async (t) => {
	const f = fixture(t);
	await f.answer(await f.start());
	const { tasks } = await f.host.tasks();
	tasks[1].lastReport = "已报告：文件建好，test.txt 就在 `" + f.home + "/we…";
	const result = await f.answer("任务怎么样了");
	assert.ok(!result.includes(f.home));
	assert.match(result, /文件建好/);
	assert.match(await f.answer("同意 12345"), /无效/);
	assert.deepEqual(f.calls, ["写入 hello"]);
});

test("direct replies bind to the last delivered unique unchanged card only", async (t) => {
	const f = fixture(t);
	const preview = await f.answer("/电脑任务 创建测试目录");
	f.answer.delivered(preview);
	assert.match(await f.answer("确认执行", f.tick()), /已提交/);
	assert.match(await f.answer("确认执行", f.tick()), /没有对应/);
	const show = async () => f.answer.delivered(await f.answer("任务怎么样了"));
	await show();
	f.item.body = "changed";
	assert.match(await f.answer("同意这一步", f.tick()), /变化/);
	await show();
	const view = await f.host.tasks();
	f.host.tasks = async () => ({
		...view,
		items: [f.item, { ...f.item, id: "another" }],
	});
	assert.match(await f.answer("同意这一步", f.tick()), /变化/);
	f.host.tasks = async () => view;
	await show();
	await f.answer("电脑状态");
	assert.match(await f.answer("同意这一步", f.tick()), /没有对应/);
	await show();
	assert.match(await f.answer("拒绝这一步", f.tick()), /已提交拒绝/);
	assert.match(await f.answer("同意这一步", f.tick()), /没有对应/);
	assert.deepEqual(f.calls, ["创建测试目录", ["item", "deny"]]);
});
test("missing delivery, old messages, expiry and high risk cannot use quick approval", async (t) => {
	const f = fixture(t);
	await f.answer("/电脑任务 test");
	assert.match(await f.answer("确认执行", f.tick()), /没有对应/);
	f.answer.delivered(await f.answer("/电脑任务 test"));
	assert.match(await f.answer("确认执行", 0), /没有对应/);
	await f.answer(await f.start());
	f.answer.delivered(await f.answer("待审批"));
	f.advance();
	assert.match(await f.answer("同意这一步", f.tick()), /没有对应/);
	f.item.risk = "high";
	f.answer.delivered(await f.answer("待审批"));
	assert.match(await f.answer("同意这一步", f.tick()), /没有对应/);
	assert.deepEqual(f.calls, ["写入 hello"]);
});

function watching(t, updateMs = 250) {
	const f = fixture(t);
	const listeners = new Set();
	const send = controls(
		f.home,
		() => assert.fail("unexpected model call"),
		true,
		{
			...f.options,
			updateMs,
			connect: async () => ({
				host: f.host,
				onEvent(listener) {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				close() {
					assert.equal(listeners.size, 0);
				},
			}),
		},
	);
	async function start() {
		send.delivered(await send("/电脑任务 创建测试目录"));
		return send("确认执行", f.tick());
	}
	const emit = (topic) => {
		for (const listener of listeners)
			listener({ topic, data: "desktop-secret" });
	};
	t.after(() => assert.equal(listeners.size, 0));
	return { ...f, listeners, send, start, emit };
}

test("immediate approval and final state are attached to the same bound task once", async (t) => {
	const f = watching(t);
	const view = await f.host.tasks();
	view.tasks[1].stage = "working";
	const submitted = f.start();
	setImmediate(() => {
		assert.equal(f.listeners.size, 1);
		view.tasks[1].stage = "needs-owner";
		f.emit("tasks");
		f.emit("pet");
		f.emit("tasks");
	});
	const card = await submitted;
	assert.match(card, /已提交电脑任务 #1.*\n任务 #1 需要你确认/);
	assert.doesNotMatch(card, /不公开|desktop-secret/);
	assert.equal(card.match(/\/同意 /g)?.length, 1);
	f.send.delivered(card);
	f.host.petPress = async (...args) => {
		f.calls.push(args);
		view.tasks[1].stage = "done";
		view.tasks[1].lastReport = "已报告：写入完成";
	};
	assert.match(
		await f.send("同意这一步", f.tick()),
		/已提交同意.*\n任务 #1 已完成\n｜写入完成/,
	);
	assert.match(await f.send("同意这一步", f.tick()), /没有对应/);
	assert.deepEqual(f.calls, ["创建测试目录", ["item", "allow"]]);
});

test("a changed card is re-read before issuing an approval", async (t) => {
	const f = watching(t);
	const view = await f.host.tasks();
	let reads = 0;
	f.host.tasks = async () => {
		assert.equal(f.listeners.size, 1);
		if (++reads === 2) {
			view.tasks[1].stage = "done";
			view.tasks[1].lastReport = "桌面已处理";
			view.items = [];
		}
		return view;
	};
	const reply = await f.start();
	assert.match(reply, /桌面已处理/);
	assert.doesNotMatch(reply, /\/同意/);
});

test("unrelated events and stalled snapshots fall back without replay or stale tickets", async (t) => {
	const f = watching(t, 35);
	const view = await f.host.tasks();
	view.tasks[1].stage = "working";
	view.tasks[0].stage = "done";
	view.tasks[0].lastReport = "desktop-secret";
	const submitted = f.start();
	setImmediate(() => f.emit("tasks"));
	const result = await submitted;
	assert.match(result, /已提交电脑任务 #1。问我/);
	assert.doesNotMatch(result, /desktop-secret|同意/);
	f.host.weixinStart = async (prompt) => {
		f.calls.push(prompt);
		return "wx2";
	};
	f.host.tasks = () => new Promise(() => {});
	assert.match(await f.start(), /已提交电脑任务/);
	assert.deepEqual(f.calls, ["创建测试目录", "创建测试目录"]);
});

test("a just-denied item cannot become a new offer while the board catches up", async (t) => {
	const f = watching(t, 35);
	f.send.delivered(await f.start());
	const result = await f.send("拒绝这一步", f.tick());
	assert.match(result, /已提交拒绝。问我/);
	assert.doesNotMatch(result, /\/同意/);
	f.send.delivered(result);
	assert.match(await f.send("同意这一步", f.tick()), /没有对应/);
	assert.deepEqual(f.calls, ["创建测试目录", ["item", "deny"]]);
});

test("a disconnected binding loses its pending update, without repeating the start", async (t) => {
	const f = watching(t);
	const original = f.host.pet;
	f.host.pet = async () => {
		f.status.channel.bound = false;
		return original();
	};
	const response = await f.start();
	assert.match(response, /已提交电脑任务/);
	assert.doesNotMatch(response, /审批|同意|hello.txt/);
	assert.equal(f.calls.length, 1);
});

test("approval notes keep compound commands intact and ambiguous tools unclassified", async (t) => {
	const f = fixture(t);
	await f.answer(await f.start());
	f.item.operation = "command";
	f.item.title = "创建目录";
	f.item.body = "mkdir practice && mkdir another";
	const command = await f.answer("待审批");
	assert.match(command, /可能包含多个操作/);
	assert.ok(command.includes("｜" + f.item.body));
	f.item.operation = "file-edit";
	f.item.cwd = join(f.home, "weixin-workspace");
	f.item.body = "practice.txt";
	const edit = await f.answer("待审批");
	assert.match(edit, /可能覆盖原内容.*微信工作目录/);
	assert.ok(!edit.includes(f.home));
	delete f.item.operation;
	assert.doesNotMatch(await f.answer("待审批"), /可能覆盖原内容|运行命令/);
	for (const unsafe of ["x".repeat(1200), "a\u202eb", "a\u200bb"]) {
		f.item.body = unsafe;
		const preview = await f.answer("待审批");
		assert.match(preview, /电脑查看完整审批详情/);
		assert.doesNotMatch(preview, /\/同意 |同意这一步/);
		const code = preview.match(/\/拒绝 (\d{6})/)[1];
		assert.match(await f.answer("同意 " + code), /电脑核对/);
	}
	assert.deepEqual(f.calls, ["写入 hello"]);
});

async function historyFixture(t) {
	const f = fixture(t);
	const view = await f.host.tasks();
	view.items = [];
	Object.assign(view.tasks[1], {
		stage: "done",
		updatedAt: "v1",
		lastReport: "第一项完成",
	});
	view.tasks.push({
		id: "wx2",
		title: "第二项",
		stage: "done",
		updatedAt: "v2",
		lastReport: "第二项完成",
	});
	f.store.rememberTask(f.home, "wx1");
	f.store.rememberTask(f.home, "wx2");
	f.host.tasks = async () => view;
	f.host.weixinContinue = async (...args) => {
		f.calls.push(args);
		return "queued";
	};
	const ask = controls(
		f.home,
		async () => ({
			intent: "continue_preview",
			taskId: "private",
			prompt: "wrong",
		}),
		true,
		f.options,
	);
	return { ...f, ask, view };
}

test("ambiguous status asks once and re-reads the chosen task without dispatch", async (t) => {
	const { ask, view, calls, advance } = await historyFixture(t);
	const list = await ask("刚才那个任务怎么样了？");
	assert.match(list, /你指的是哪一项/);
	assert.doesNotMatch(list, /不公开|第一项完成|第二项完成/);
	view.tasks[1].lastReport = "桌面刚更新";
	assert.match(await ask("选 #1"), /桌面刚更新/);
	assert.match(await ask("选 #1"), /没有对应/);
	await ask("刚才那个任务怎么样了");
	advance();
	assert.match(await ask("选 #2"), /没有对应/);
	await ask("刚才那个任务怎么样了");
	await ask("/帮助");
	assert.match(await ask("选 #2"), /没有对应/);
	assert.deepEqual(calls, []);
});

test("continuation uses the selected original id and verbatim text, never model arguments", async (t) => {
	const { ask, calls, tick, store, home } = await historyFixture(t);
	const text = "接着刚才的工作补上第2段";
	assert.match(await ask(text), /你指的是哪一项/);
	const draft = await ask("选 #1");
	assert.match(draft, /原任务 #1/);
	assert.ok(draft.includes(text));
	assert.doesNotMatch(draft, /wrong|private/);
	assert.deepEqual(calls, []);
	ask.delivered(draft);
	assert.match(await ask("确认执行", tick()), /原任务 #1/);
	assert.match(await ask(draft.match(/\/确认执行 \d{6}/)[0]), /无效/);
	assert.deepEqual(calls, [["wx1", "v1", text]]);
	assert.deepEqual(store.taskIds(home), ["wx1", "wx2"]);
});

test("missing, changed, or unavailable sessions never start a replacement", async (t) => {
	const { ask, host, calls, view, store, tick } = await historyFixture(t);
	assert.match(await ask("继续第9号任务，补充结论"), /没有找到/);
	for (const result of ["changed", "unavailable"]) {
		host.weixinContinue = async (id) => {
			assert.equal(id, "wx2");
			return result;
		};
		const draft = await ask("继续第2号任务，补充结论");
		ask.delivered(draft);
		assert.match(
			await ask("确认执行", tick()),
			result === "changed" ? /状态已变化/ : /无法恢复.*另建/,
		);
	}
	view.tasks[2].stage = "needs-owner";
	assert.match(await ask("继续第2号任务，补充结论"), /等待确认/);
	const draft = await ask("继续第1号任务，补充结论");
	ask.delivered(draft);
	store.bind({ owner: "other", bot: "changed" }, 2);
	assert.match(await ask("确认执行", tick()), /绑定已变化/);
	assert.deepEqual(calls, []);
});

test("addressed instructions belong to the original worker, not the chat model", async (t) => {
	const f = fixture(t);
	const view = await f.host.tasks();
	view.tasks[1].stage = "done";
	view.tasks[1].updatedAt = "v1";
	view.items = [];
	f.host.tasks = async () => view;
	f.store.rememberTask(f.home, "wx1");
	const ask = controls(
		f.home,
		() => assert.fail("worker text leaked into chat"),
		true,
		f.options,
	);
	const text =
		"接着刚才那个任务继续做，直接回复「接续成功」，不要操作文件或调用工具。";
	const draft = await ask(text);
	assert.match(draft, /续做草稿.*原任务 #1/);
	assert.ok(draft.includes(text));
	assert.deepEqual(f.calls, []);
});

test("a lost denial receipt and connection recovery cannot decide the same item twice", async (t) => {
	const f = fixture(t);
	await f.answer(await f.start());
	const deny = "/拒绝 " + (await f.code());
	f.host.petPress = async (...args) => {
		f.calls.push(args);
		f.host.pet = async () => ({ pending: [] });
	};
	await checkOffline(f.store, f.answer, deny, async () => {
		assert.deepEqual(f.calls, ["写入 hello", ["item", "deny"]]);
		assert.match(
			await f.answer(deny.replace("拒绝", "同意")),
			/无效|已使用|过期/,
		);
	});
	assert.deepEqual(f.calls, ["写入 hello", ["item", "deny"]]);
});
test("empty and long task reports do not imply verified deliverables", async (t) => {
	const f = fixture(t);
	f.store.rememberTask(f.home, "wx1");
	const ask = remote(f.home, f.options);
	const task = (await f.host.tasks()).tasks[1];
	task.stage = "done";
	task.lastReport = "已报告：  ";
	const empty = await ask("/任务 1");
	assert.match(empty, /尚无结果报告/);
	assert.doesNotMatch(empty, /｜\s*$/);
	task.lastReport = "输出".repeat(1200);
	assert.match(await ask("/任务 1"), /完整报告见电脑.*\n.*尚未独立核验/);
	task.stage = "failed";
	assert.match(await ask("/任务 1"), /避免重复操作.*继续第1号任务/);
	assert.deepEqual(f.calls, []);
});
test("attention comes before recent completions within the current binding", async (t) => {
	const f = fixture(t);
	const { tasks } = await f.host.tasks();
	tasks[0].stage = "needs-owner";
	tasks[1].stage = "stuck";
	f.store.rememberTask(f.home, "wx1");
	for (let i = 2; i <= 8; i++) {
		const id = "wx" + i;
		tasks.push({ id, title: id, stage: "done", lastReport: "完成" });
		f.store.rememberTask(f.home, id);
	}
	const ask = remote(f.home, f.options);
	const list = await ask("/任务");
	assert.match(list, /^有 1 项需要关注.*\n#1 受阻/);
	assert.match(list, /#8 已完成/);
	assert.doesNotMatch(list, /不公开|#2 已完成/);
	assert.deepEqual(f.calls, []);
});

test("a changed owner binding invalidates an offered action on the old router", async (t) => {
	const f = fixture(t);
	f.store.rememberTask(f.home, "wx1");
	const ask = remote(f.home, f.options);
	const code = (await ask("/待审批")).match(/\/同意 \d{6}/u)[0];
	f.store.bind({ owner: "new", bot: "y" }, 2);
	assert.match(await ask(code), /已变化/);
	assert.doesNotMatch(await ask("/待审批"), /hello/);
	assert.deepEqual(f.calls, []);
});

test("plain Chinese and compact fallback approve only the displayed step", async (t) => {
	const f = fixture(t);
	f.answer.delivered(await f.answer("/电脑任务 写入 hello"));
	assert.match(await f.answer("好的。", f.tick()), /已提交/);
	f.answer.delivered(await f.answer("待审批"));
	assert.match(await f.answer("可以！", f.tick()), /已提交同意/);
	const code = await f.code();
	assert.match(await f.answer("/同意000000"), /不匹配/);
	assert.match(await f.answer("/拒绝" + code), /已提交拒绝/);
	assert.deepEqual(f.calls, [
		"写入 hello",
		["item", "allow"],
		["item", "deny"],
	]);
});

test("new tasks automatically emit minimal delayed status once per approval and terminal state", async (t) => {
	const f = fixture(t);
	const ask = controls(f.home, () => assert.fail(), true, {
		...f.options,
		valid: async () => true,
	});
	const view = await f.host.tasks();
	view.tasks[1].stage = "working";
	assert.match(await ask("完成后通知我"), /还没有/);
	ask.delivered(await ask("/电脑任务 报告"));
	assert.match(await ask("好的", f.tick()), /通知你/);
	assert.equal(await ask.notice(), undefined);
	assert.match(await ask("任务完成后通知我"), /已关注/);
	assert.equal(await ask.notice(), undefined);
	view.tasks[1].stage = "needs-owner";
	f.advance();
	const card = await ask.notice();
	assert.match(card, /任务 #1 等待确认/);
	assert.doesNotMatch(card, /不公开|hello|同意|报告/);
	f.advance();
	assert.equal(await ask.notice(), undefined);
	f.item.id = "another";
	f.advance();
	assert.match(await ask.notice(), /等待确认/);
	view.tasks[1].stage = "done";
	view.tasks[1].lastReport = "private";
	f.advance();
	const done = await ask.notice();
	assert.match(done, /已结束/);
	assert.doesNotMatch(done, /private/);
	assert.match(await ask("第1号任务完成后通知我"), /已尝试/);
	f.advance();
	assert.equal(await ask.notice(), undefined);
	assert.equal(f.calls.length, 1);
});

test("cancellation, expiry, interrupted binding and a pending confirmation silence watches", async (t) => {
	const f = fixture(t);
	let valid = true;
	const ask = controls(f.home, () => assert.fail(), true, {
		...f.options,
		valid: async () => valid,
	});
	ask.delivered(await ask("/电脑任务 报告"));
	await ask("好的", f.tick());
	await ask("完成后通知我");
	await ask("取消任务通知");
	assert.equal(await ask.notice(), undefined);
	await ask("完成后通知我");
	ask.delivered(await ask("/待审批"));
	assert.equal(await ask.notice(), undefined);
	f.advance();
	valid = false;
	assert.equal(await ask.notice(), undefined);
	valid = true;
	for (let i = 0; i < 73; i++) f.advance();
	assert.equal(await ask.notice(), undefined);
	await ask("完成后通知我");
	f.store.clear();
	f.advance();
	assert.equal(await ask.notice(), undefined);
});

test("a silent host after dispatch releases the listener without repeating the task", async (t) => {
	const f = fixture(t);
	const route = remote(f.home, { ...f.options, timeoutMs: 20 });
	const draft = await route("/电脑任务 测试");
	const code = draft.match(/\/确认执行 \d{6}/u)[0];
	let calls = 0;
	f.host.weixinStart = () => {
		calls++;
		return new Promise(() => {});
	};
	assert.match(await route(code), /未确认/);
	assert.match(await route(code), /无效/);
	assert.match(await route("/电脑状态"), /已连接/);
	assert.equal(calls, 1);
});

test("a continuation ignores the previous completed turn until fresh approval", async (t) => {
	const f = watching(t);
	const view = await f.host.tasks();
	const task = view.tasks[1];
	const item = view.items[0];
	task.stage = "done";
	task.updatedAt = "before";
	task.lastReport = "stale report";
	view.items = [];
	f.host.tasks = async () => view;
	f.host.weixinContinue = async () => "queued";
	await f.start();
	f.send.delivered(await f.send("继续第1号任务，另存新版"));
	const result = f.send("好的", f.tick());
	setImmediate(() => {
		task.stage = "needs-owner";
		task.updatedAt = "after";
		view.items = [item];
		f.emit("tasks");
	});
	const reply = await result;
	assert.doesNotMatch(reply, /stale report/);
	assert.match(reply, /原任务 #1[\s\S]*直接回复/);
});

test("subscribed follow-up never reports a previous terminal snapshot", async (t) => {
	const { taskWatch } = await import("./task-watch.mjs");
	const f = fixture(t);
	f.store.rememberTask(f.home, "wx1");
	const view = await f.host.tasks();
	const task = view.tasks[1];
	task.stage = "done";
	task.updatedAt = "old";
	let now = 1;
	const watch = taskWatch(f.home, {
		...f.options,
		now: () => now,
		valid: async () => true,
	});
	watch.startedTask("wx1", 1, "old");
	watch.command("第1号任务完成后通知我");
	assert.equal(await watch.take(), undefined);
	now += 11000;
	task.updatedAt = "new";
	assert.match(await watch.take(), /已结束/);
});

test("live phone wording accepts conversational decisions without displaying tickets", async (t) => {
	const f = fixture(t);
	const ask = controls(f.home, async () => "普通对话", true, {
		...f.options,
		conversational: true,
	});
	async function send(text) {
		const out = await ask(text, f.tick());
		assert.doesNotMatch(
			out,
			/备用指令|确认码|回复「|\/(确认执行|拒绝|同意|确认操作)/,
		);
		ask.delivered(out);
		return out;
	}
	await send("/电脑任务 写入 hello");
	await send("可以，但先别发");
	await send("好的");
	assert.deepEqual(f.calls, []);
	await send("/电脑任务 写入 hello");
	assert.match(await send("行，就按你说的做吧！"), /已提交/);
	assert.match(await send("待审批"), /我可以继续/);
	await send("这样做可以吗？");
	assert.equal(f.calls.length, 1);
	await send("待审批");
	assert.match(await send("没问题，你直接执行吧"), /已提交同意/);
	assert.equal(f.calls.length, 2);
});

test("speech request to a new task, restart, bound owner receives only that task's files once", async (t) => {
	const f = fixture(t);
	const { poll } = await import("./bridge.mjs");
	const { workFiles } = await import(
		"../../../apps/agentherd/packages/host/src/lulu-workspace.ts"
	);
	const files = workFiles(f.home);
	const opts = { ...f.options, valid: async () => true, conversational: true };
	const ask = controls(
		f.home,
		async (text) => {
			assert.match(text, /AdBid/);
			return {
				intent: "session_start",
				deliver: true,
				goal: "找到 AdBid 发给本人",
			};
		},
		true,
		opts,
	);
	const result = await ask.media(
		{ type: 3, voice_item: { text: "去下载目录找 AdBid 文档发给我" } },
		f.tick(),
	);
	assert.match(result, /已提交/);
	assert.equal(f.calls.length, 1);
	const prefix = f.calls[0].match(/Lulu_[0-9a-f]{12}_/)[0];
	files.save("无关.md", Buffer.from("private"));
	files.save("Lulu_abcdef123456_old.md", Buffer.from("old"));
	for (const n of [1, 2])
		files.save(prefix + n + "-AdBid.md", Buffer.from("doc"));
	const resumed = controls(f.home, assert.fail, true, opts);
	const view = await f.host.tasks();
	view.tasks[1].stage = "done";
	const sent = [];
	const api = {
		getUpdates: async () => ({ msgs: [] }),
		upload: async ({ toUserId, filePath }) => {
			assert.equal(toUserId, "x");
			assert.equal(
				(await import("node:fs")).readFileSync(filePath, "utf8"),
				"doc",
			);
			return {
				downloadEncryptedQueryParam: "test",
				aeskey: "test",
				fileSize: 3,
			};
		},
		sendMessage: async ({ body }) => {
			assert.equal(body.msg.to_user_id, "x");
			sent.push(body.msg.item_list[0]);
			return { ret: 0 };
		},
	};
	for (let i = 0; i < 2; i++) await poll(f.store, api, resumed, () => {});
	assert.deepEqual(
		sent.map((x) => x.file_item?.file_name),
		["1-AdBid.md", "2-AdBid.md", undefined],
	);
	assert.match(sent[2].text_item.text, /2 份/);
	assert.deepEqual(f.store.pendingWatches(f.home), []);
});

test("delivered task permission follows matching steps only and can be revoked", async (t) => {
	const { DatabaseSync } = await import("node:sqlite");
	const { mkdirSync, realpathSync } = await import("node:fs");
	const f = fixture(t);
	const home = realpathSync(f.home),
		cwd = join(home, "weixin-workspace");
	mkdirSync(cwd);
	f.status.home = home;
	f.store.rememberTask(home, "wx1");
	const db = new DatabaseSync(join(home, "herd.db"));
	t.after(() => db.close());
	db.exec(`create table items(id,session_id,state,profile_id,cwd,risk,tool_call_json);
 create table tasks(id,stage,ended_at,profile_id,cwd);
 create table owner_cards(view_json);`);
	db.prepare("insert into tasks values('wx1','needs-owner',null,'pi',?)").run(cwd);
	function step(id, command) {
		Object.assign(f.item, {
			id,
			cwd,
			title: command,
			body: command,
			operation: "command",
		});
		f.card.target = id;
		db.prepare(
			"insert into items values(?,'wx1','open','pi',?,'medium',?)",
		).run(
			id,
			cwd,
			JSON.stringify({ kind: "execute", command, rawInput: { command } }),
		);
		db.prepare("insert into owner_cards values(?)").run(
			JSON.stringify({ itemId: id, reason: "weixin: review required" }),
		);
	}
	let port;
	const ask = controls(home, () => assert.fail(), true, {
		...f.options,
		onTaskPort: (value) => { port = value; },
		valid: async () => true,
		conversational: true,
	});
	step("a", "ls -la .");
	const msg = await ask("待审批");
	assert.match(msg, /授权本任务/);
	assert.match(await ask("授权本任务", f.tick()), /未执行|有效确认/);
	ask.delivered(await ask("待审批"));
	f.advance();
	assert.match(await ask("授权本任务", f.tick()), /有效确认/);
	ask.delivered(await ask("待审批"));
	assert.match(await ask("授权本任务", f.tick()), /超出范围/);
	step("b", "find . -iname '*.pdf'");
	const wait = (ms) => new Promise((r) => setTimeout(r, ms));
	await wait(800);
	assert.deepEqual(f.calls, [
		["a", "allow"],
		["b", "allow"],
	]);
	step("c", "ls /");
	await wait(1300);
	assert.equal(f.calls.length, 2);
	assert.match(await ask("待审批"), /单独确认/);
	await ask("撤销授权");
	step("d", "ls .");
	await wait(1300);
	assert.equal(f.calls.length, 2);
	// A late host acknowledgement cannot restore a revoked grant.
	ask.delivered(await ask("待审批"));
	const press = f.host.petPress;
	f.host.petPress = async (...args) => {
		port.revokeAll();
		return press(...args);
	};
	assert.match(await ask("授权本任务", f.tick()), /后续授权已撤销/);
	assert.match(await ask("查看授权"), /没有|暂无/);
	assert.deepEqual(f.calls.at(-1), ["d", "allow"]);
});

test("task scope excludes overwrite, symlinks, command chains and paths outside roots", async (t) => {
	const { inScope } = await import("./task-grant.mjs");
	const { mkdirSync, realpathSync, writeFileSync, symlinkSync } = await import(
		"node:fs"
	);
	const f = fixture(t),
		base = realpathSync(f.home),
		cwd = join(base, "work");
	mkdirSync(cwd);
	mkdirSync(join(base, "Desktop"));
	symlinkSync(base, join(cwd, "escape"));
	const ok = (command) =>
		inScope({ kind: "execute", command, rawInput: { command } }, cwd, base);
	assert.ok(ok('find ~/Desktop -maxdepth 4 -iname "*.pdf" -print'));
	for (const s of [
		"ls ~",
		"ls ../",
		"cat escape/channel.sqlite",
		"find . -delete",
		"find . -exec echo x",
		"ls . && date",
		"ls . >out",
		"cat $(pwd)",
		"ls /",
	])
		assert.equal(ok(s), false, s);
	const create = () =>
		inScope(
			{
				kind: "edit",
				paths: ["report.md"],
				rawInput: { path: "report.md", content: "hi" },
			},
			cwd,
			base,
		);
	assert.ok(create());
	writeFileSync(join(cwd, "report.md"), "old");
	assert.equal(create(), false);
});

test("paper search date upper bound stays read only within the three approved folders", async (t) => {
	const { inScope } = await import("./task-grant.mjs");
	const { mkdirSync, realpathSync } = await import("node:fs");
	const base = realpathSync(fixture(t).home);
	for (const name of ["Desktop", "Documents", "Downloads", "work"])
		mkdirSync(join(base, name));
	const check = (command) =>
		inScope(
			{ kind: "execute", command, rawInput: { command, timeout: 15 } },
			join(base, "work"),
			base,
		);
	const cmd =
		'find ~/Desktop ~/Documents ~/Downloads -maxdepth 3 -newermt "2026-12-15 12:00" ! -newermt "2026-12-17 00:00" -print';
	assert.equal(check(cmd), true);
	for (const bad of [
		cmd.replace("~/Desktop", "~"),
		cmd + " -delete",
		cmd + " ! -exec touch x",
		cmd + "; echo x",
		cmd + " >out",
	])
		assert.equal(check(bad), false);
});

test("paper preview accepts a bounded byte count but no extra command or outside file", async (t) => {
	const { inScope } = await import("./task-grant.mjs");
	const { realpathSync, writeFileSync } = await import("node:fs");
	const cwd = realpathSync(fixture(t).home);
	writeFileSync(join(cwd, "paper"), "text");
	const check = (command) =>
		inScope({ kind: "execute", command, rawInput: { command } }, cwd, cwd);
	assert.equal(check("head -c 1200 paper"), true);
	assert.ok(
		check(
			"mdls -name kMDItemTitle -name kMDItemNumberOfPages -name kMDItemCreator paper",
		),
	);
	for (const cmd of [
		"mdls -name kMDItemTitle /etc/hosts",
		"mdls -name kMDItemTitle -plist out paper",
		"mdls -name kMDItemTextContent paper",
		"mdls paper",
	])
		assert.equal(check(cmd), false);
	for (const cmd of [
		"head -c 1200 /etc/hosts",
		"head -c 1200 paper; date",
		"head -c 1200 paper >copy",
		"head -c 1200 paper /etc/hosts",
	])
		assert.equal(check(cmd), false);
});
test("an explicitly selected waiting task can be handled without touching another", async t=>{
 const f=fixture(t)
 for(const id of ["wx1","wx2"]) f.store.rememberTask(f.home,id)
 const items=[f.item,{...f.item,id:"next",sessionId:"wx2",title:"second"}]
 f.host.tasks=async()=>({tasks:items.map(i=>({id:i.sessionId,stage:"needs-owner",title:i.title})),items})
 f.host.pet=async()=>({pending:items.map(i=>({...f.card,target:i.id}))})
 let port
 controls(f.home,async()=>"",true,{...f.options,valid:async()=>true,conversational:true,onTaskPort:r=>port=r})
 const show=async()=>{const msg=await port("/待审批",false,"wx2");assert.match(msg,/#2/);port.delivered(msg)}
 await show()
 items[1].body="changed"
 await port.follow("同意这一步",f.tick())
 assert.deepEqual(f.calls,[])
 await show()
 await port.follow("拒绝这一步",f.tick())
 assert.deepEqual(f.calls,[["next","deny"]])
})

test("continuation is rechecked after host connection before dispatch", async (t) => {
	const f = await historyFixture(t);
	let port;
	const ask = controls(f.home, async () => "", true, {
		...f.options,
		valid: async () => true,
		onTaskPort: (value) => { port = value; },
	});
	let checked = false;
	const result = await port.submitConfirmed({
		id: "wx2",
		updatedAt: "v2",
		prompt: "核对统计",
		managed: true,
		guard: () => { checked = true; return false; },
	});
	assert.equal(checked, true);
	assert.match(result, /未自动提交/);
	assert.deepEqual(f.calls, []);
	await ask.close?.();
});

for (const pause of ["valid", "status"]) {
	test("revocation during " + pause + " prevents a new host dispatch", async (t) => {
		const f = fixture(t);
		const entered = Promise.withResolvers();
		const release = Promise.withResolvers();
		const barrier = async () => {
			entered.resolve();
			await release.promise;
		};
		let port;
		const status = f.host.status;
		if (pause === "status") f.host.status = async () => {
			await barrier();
			return status();
		};
		const ask = controls(f.home, async () => "", true, {
			...f.options,
			valid: async () => {
				if (pause === "valid") await barrier();
				return true;
			},
			onTaskPort: (value) => { port = value; },
		});
		const pending = port.submitConfirmed({prompt:"检查进度",managed:true});
		await entered.promise;
		port.revokeAll();
		release.resolve();
		assert.match(await pending, /未自动提交/);
		assert.deepEqual(f.calls, []);
		await ask.close?.();
	});
}

test("structured routing never falls back to legacy start; read-only recovery indexes once", async (t) => {
	const { home, options, host, calls, store } = fixture(t);
	const route = {
		session: "s",
		profile: "pi",
		model: "demo",
		requestId: "id",
		ownerRequest: "demo",
	};
	const port = remote(home, {
		...options,
		valid: async () => true,
		watch: { startedTask() {} },
	});
	let sends = 0;
	host.weixinDispatch = async (prompt, r) => {
		sends++;
		assert.deepEqual(r, route);
		throw Error("lost");
	};
	host.weixinLookup = async (s, id) =>
		s === "s" && id === "id" ? "wx1" : undefined;
	assert.match(
		await port.submitConfirmed({ route, prompt: "demo", managed: true }),
		/未确认/,
	);
	for (let i = 0; i < 2; i++)
		assert.deepEqual(await port.reconcile("s", "id"), { id: "wx1", number: 1 });
	assert.deepEqual(store.taskIds(home), ["wx1"]);
	assert.equal(sends, 1);
	assert.deepEqual(calls, []);
});
