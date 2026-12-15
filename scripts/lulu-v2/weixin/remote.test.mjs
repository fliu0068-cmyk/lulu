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
		async () => {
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
		advance: () => {
			at += 120001;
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
