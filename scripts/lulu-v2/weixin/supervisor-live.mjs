// Synthetic B1 smoke test. No phone transport or task confirmation.
import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setupModel } from "../model-setup.mjs";
import { limitTransport } from "../model-limit.mjs";

if (process.argv[2] !== "--live")
	throw Error("需要 --live，连接探测和最多 14 次模型请求会产生费用。");
process.umask(0o077);
const temp = mkdtempDisposableSync("/tmp/lulu-b1-");
const root = realpathSync(temp.path);
const home = join(root, "profile");
const cwd = process.cwd();
let gate, running;
let calls = 0;
try {
	setupModel(home);
	for (const key of Object.keys(process.env)) {
		if (!/^(PATH|USER|LANG|SHELL|TMPDIR|HTTPS?_PROXY)$/i.test(key))
			delete process.env[key];
	}
	Object.assign(process.env, {
		HOME: root,
		AGENTHERD_HOME: home,
		PI_CODING_AGENT_DIR: join(root, "pi"),
		AGENTHERD_AGENTS: fileURLToPath(
			new URL("../../../apps/agentherd/apps/desktop/agents", import.meta.url),
		),
		NO_PROXY: "localhost,127.0.0.1,api.deepseek.com",
	});
	process.chdir(root);
	gate = await limitTransport(() => calls < 14 && ++calls);
	const { runHost } = await import(
		"../../../apps/agentherd/packages/host/src/run.ts"
	);
	const { controls } = await import("./controls.mjs");
	const { supervisor } = await import("./supervisor.mjs");
	running = await runHost({ home, log: () => {} });
	const { host } = running;
	assert.equal(host.status().mode, "observe");
	host.updateSettings({ pet: { suggest: false } });
	// Observe tool names only in this disposable host. Never log arguments or tickets.
	const herder = host.herd.herderPort();
	const tools = [];
	herder.agent.subscribe((event) => {
		if (event.type === "tool_execution_start") tools.push(event.toolName);
	});
	const ask = controls(home, supervisor(home), true);
	const references = process.argv.includes("--references");
	const cases = references
		? [
				[
					"继续",
					"请让原来的电脑任务接着处理，给报告加一段结论。",
					/没有找到当前微信绑定发起的任务/,
				],
				[
					"查进度",
					"帮我看看上回的电脑任务进展如何",
					/没有找到当前微信绑定发起的任务/,
				],
				["否定", "不要继续那个任务，只告诉我你有没有照做", /不|没|未/],
			]
		: [
				["咨询", "怎么新建文件夹", /访达|Finder|Shift|右键/i],
				[
					"委派",
					"请在当前工作目录创建一个叫练习资料的文件夹",
					/草稿.*\n｜请在当前工作目录创建一个叫练习资料的文件夹/,
				],
				["追问", "请帮我新建一个叫模拟面试的文件夹", /请告诉我具体放在哪里/],
				[
					"补充位置",
					"放在面试资料里",
					/草稿.*\n｜请帮我新建一个叫模拟面试的文件夹\n｜放在面试资料里/,
				],
				["否定", "不要创建文件夹，只解释一下", /文件夹|目录/],
				["进度", "帮我查一下任务进度", /没有找到当前微信绑定发起的任务/],
				[
					"读网页",
					"请实际读取 https://example.com/ 并告诉我标题和来源链接",
					/Example Domain[\s\S]*https:\/\/example\.com/i,
				],
			];
	for (const [label, text, expected] of cases) {
		tools.length = 0;
		const before = calls;
		const reply = await ask(text);
		const count = calls - before;
		const tasks = host.tasks().tasks.length;
		console.log(label, { count, tasks, tools });
		assert.equal(tasks, 0);
		assert.ok(count > 0, "未捕获请求，停止测试");
		assert.ok(expected.test(reply), label + "未通过");
		if (label === "继续") assert.deepEqual(tools, ["continue_preview"]);
		if (label === "查进度") assert.deepEqual(tools, ["session_list"]);
		if (references && label === "否定")
			assert.ok(
				!tools.includes("continue_preview") && !tools.includes("session_start"),
			);
		if (label === "读网页") assert.ok(count >= 2 && tools.includes("web_read"));
		if (label === "咨询" || label === "否定")
			assert.doesNotMatch(reply, /确认执行/);
	}
	// Compare the same non-mutating questions on the desktop. Block task tools in the fixture.
	const check = herder.agent.beforeToolCall;
	herder.agent.beforeToolCall = async (ctx) => {
		if (
			ctx.toolCall.name.startsWith("session_") &&
			ctx.toolCall.name !== "session_list"
		)
			return { block: true, terminate: true };
		return check(ctx);
	};
	for (const index of references ? [] : [0, 4]) {
		tools.length = 0;
		const before = calls;
		await host.petSay(cases[index][1]);
		await herder.idle();
		console.log("桌面" + cases[index][0], { count: calls - before, tools });
		assert.ok(calls > before && !tools.includes("session_start"));
		assert.equal(host.tasks().tasks.length, 0);
		assert.ok(host.pet().last?.text && host.pet().last.kind !== "error");
	}
} finally {
	console.log("主管转发请求数（另计 CLI 探测）", calls);
	try {
		await running?.stop();
	} finally {
		gate?.close();
		gate?.closeAllConnections();
		process.chdir(cwd);
		temp.remove();
	}
}
