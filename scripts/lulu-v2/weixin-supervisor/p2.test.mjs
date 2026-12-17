import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { p2 } from "./p2.mjs";
const code = (s) => s.match(/确认 (\d{6})/u)[0];
function kit(t, policy = async () => false) {
	const lab = mkdtempSync(join(tmpdir(), "p2-check-")),
		ops = [],
		all = [
			{ id: "a", stage: "working", title: "one", updatedAt: "v1" },
			{ id: "b", stage: "done", title: "two", updatedAt: "v1" },
			{ id: "foreign", title: "private", stage: "done" },
		],
		ids = ["a", "b"];
	let now = 10000,
		bound = true;
	const port = async (s) => {
		ops.push(s);
		return s;
	};
	port.submitConfirmed = async ({guard, ...x}) => {
		assert.equal(guard(), true);
		ops.push(x);
		if (x.id) return "已把补充要求交给原任务";
		ids.push(String(ids.length + 1));
		return "已提交";
	};
	const saved = { owner: "self", bot: "bot", since: 1 };
	const boot = () =>
		p2(async (s) => "legacy " + s, {
			port,
			policy,
			home: lab,
			lab,
			saved,
			store: { taskIds: () => [...ids] },
			valid: async () => bound,
			now: () => now,
			signal: new AbortController().signal,
			view: async () => ({ tasks: all, items: [] }),
			readResult: async () => "",
			judge: async () => ({ verdict: "supported" }),
			resolveConsent: async ({ latest }) => ({
				decision: ["好", "对，打开并检查我的余额"].includes(latest)
					? "accept"
					: "decline",
				index: 0,
				more: latest.length > 1,
			}),
			complete: async () => ({
				tool_calls: [
					{
						id: "1",
						type: "function",
						function: { name: "stop_task", arguments: '{"number":1}' },
					},
				],
			}),
		});
	let r = boot();
	const ask = async (s, delivered = true) => {
		const reply = await r(s, ++now);
		if (delivered) r.delivered(reply);
		return reply;
	};
	t.after(async () => {
		await r.close();
		rmSync(lab, { recursive: true, force: true });
	});
	return {
		ask,
		ops,
		all,
		restart: async () => {
			await r.close();
			r = boot();
		},
		expire: () => (now += 310000),
		unbind: () => (bound = false),
	};
}
test("delivery, one use, expiration, ownership and independent authorization", async (t) => {
	const k = kit(t),
		{ ask, ops } = k;
	assert.doesNotMatch(await ask("任务列表"), /private/);
	await ask(code(await ask("新建 test", false)));
	let c = code(await ask("新建 test"));
	k.expire();
	await ask(c);
	c = code(await ask("新建 test"));
	await ask("同意");
	await ask(c);
	c = code(await ask("新建 test"));
	await ask("取消草稿");
	await ask(c);
	c = code(await ask("新建 test"));
	await k.restart();
	await ask(c);
	c = code(await ask("新建 test"));
	k.unbind();
	await ask(c);
	assert.equal(ops.length, 0);
});
test("batch commits once and checks exact lines", async (t) => {
	const { ask, ops } = kit(t);
	const c = code(await ask("批量新建\n任务甲\n任务乙"));
	await ask(c);
	await ask(c);
	assert.deepEqual(ops, [{ prompt: "任务甲" }, { prompt: "任务乙" }]);
});
test("save running supplement, restart and submit to matching ID only", async (t) => {
	const { ask, ops, restart, all } = kit(t);
	await ask(code(await ask("补充 #1 加日期")));
	await restart();
	assert.match(await ask("查询 #1"), /加日期/);
	assert.doesNotMatch(await ask("查询 #2"), /加日期/);
	all[0].stage = "done";
	all[0].updatedAt = "v2";
	await ask(code(await ask("提交补充 #1")));
	assert.deepEqual(ops, [{ id: "a", updatedAt: "v2", prompt: "加日期" }]);
	assert.doesNotMatch(await ask("查询 #1"), /加日期/);
});
test("stop requires confirmed current version; model cannot dispatch", async (t) => {
	const { ask, ops, all } = kit(t, async ({ operation, parameters }) =>
		operation === "stop_task" && parameters.number === 1,
	);
	const c = code(await ask("停止这项"));
	all[0].updatedAt = "v2";
	await ask(c);
	assert.deepEqual(ops, []);
	await ask(code(await ask("停止 #1")));
	assert.deepEqual(ops, ["/停止任务 1"]);
});
test("denied stop proposal cannot become a confirmable action", async (t) => {
	const { ask, ops } = kit(t);
	assert.doesNotMatch(await ask("暂停这项"), /确认 \d{6}/u);
	await ask("好");
	assert.deepEqual(ops, []);
});
test("rollback persists", async (t) => {
	const { ask, restart } = kit(t);
	await ask("旧版模式");
	await restart();
	assert.equal(await ask("任务列表"), "legacy 任务列表");
	await ask("新版模式");
	await restart();
	const status = await ask("主管版本");
	assert.match(status, /微信主管已接入/);
	assert.doesNotMatch(status, /当前为旧版或直连/);
});
test("native action only after fresh delivered consent; no background job, no replay", async (t) => {
	const lab = mkdtempSync(join(tmpdir(), "native-app-"));
	let now = 1000,
		launches = 0;
	const port = Object.assign(async () => assert.fail(), {
		submitConfirmed: async () => assert.fail(),
	});
	const r = p2(async () => "", {
		port,
		home: lab,
		lab,
		saved: { owner: "self", bot: "bot", since: 1 },
		store: { taskIds: () => [] },
		now: () => now,
		valid: async () => true,
		signal: new AbortController().signal,
		view: async () => ({ tasks: [], items: [] }),
		judge: async () => ({ verdict: "supported" }),
		resolveConsent: async ({ latest }) => ({
			decision: ["好", "对，打开并检查我的余额"].includes(latest)
				? "accept"
				: "decline",
			index: 0,
			more: latest.length > 1,
		}),
		complete: async () => ({
			tool_calls: [
				{
					id: "1",
					function: {
						name: "open_application",
						arguments: '{"name":"计算器"}',
					},
				},
			],
		}),
		policy: async () => false,
		resolveApplication: async (name) => ({ name }),
		openApplication: async (a, valid) => {
			assert(await valid());
			launches++;
			return a.name;
		},
	});
	t.after(async () => {
		await r.close();
		rmSync(lab, { recursive: true, force: true });
	});
	const ask = (text) => r(text, ++now);
	await ask("打开计算器");
	await ask("好");
	assert.equal(launches, 0);
	r.delivered(await ask("打开计算器"));
	await ask("取消");
	assert.equal(launches, 0);
	r.delivered(await ask("打开计算器"));
	assert.equal(await ask("好"), "计算器");
	await ask("好");
	assert.equal(launches, 1);
});
