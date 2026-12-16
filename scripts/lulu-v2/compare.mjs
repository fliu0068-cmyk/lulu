// Paid entry-point comparison. The mock executor records requests and cannot run commands.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempDisposableSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { setupModel } from "./model-setup.mjs";
import { limitTransport } from "./model-limit.mjs";
import { controls } from "./weixin/controls.mjs";
import { supervisor } from "./weixin/supervisor.mjs";
import { goalDialog } from "../../apps/agentherd/packages/herder/src/lulu-dialog.ts";
import {
	fakeHost,
	task,
} from "../../apps/agentherd/packages/herder/test/helpers.ts";
import {
	readConfig,
	secretFile,
} from "../../apps/agentherd/packages/host/src/config.ts";
import * as current from "../../apps/agentherd/packages/herder/src/models.ts";

assert.equal(process.argv[2], "--live");
process.umask(0o077);
for (const key of Object.keys(process.env))
	if (/^(http|https|all)_proxy$/i.test(key)) delete process.env[key];
process.env.NO_PROXY = "localhost,127.0.0.1,api.deepseek.com";
const temp = mkdtempDisposableSync("/tmp/lu-compare-");
const root = resolve(import.meta.dirname, "../..");
const home = join(temp.path, "config");
let gate,
	calls = 0;
try {
	const archive = execFileSync(
		"git",
		[
			"archive",
			"7242bfa1663f64c3e7e61bad57c9da2d5f507d24",
			"packages/herder/src",
			"packages/herder/package.json",
		],
		{ cwd: root, maxBuffer: 8e6 },
	);
	execFileSync("tar", ["-xf", "-"], { cwd: temp.path, input: archive });
	symlinkSync(
		join(root, "apps/agentherd/packages/herder/node_modules"),
		join(temp.path, "packages/herder/node_modules"),
	);
	const native = await import(join(temp.path, "packages/herder/src/models.ts"));
	const model = (m) =>
		m.resolveModel(
			{
				kind: "builtin",
				id: "deepseek",
				provider: "deepseek",
				models: ["deepseek-flash"],
			},
			"deepseek-flash",
		);
	assert.equal(model(native), model(current));
	setupModel(home);
	gate = await limitTransport(() => calls < 36 && ++calls);
	for (const entry of ["native", "desktop", "weixin"]) {
		const choice = (entry === "native" ? native : current).herderFromSettings(
			readConfig(home).models,
			secretFile(home),
			{},
			undefined,
			false,
		);
		assert("factory" in choice);
		for (const [name, text] of Object.entries({
			folder: "帮我在当前工作目录新建一个空文件夹，叫面试资料。",
			lookup:
				"只查已有的面试资料任务报告，面试地点是哪个房间？不要联网或新建任务。",
			refuse: "我拒绝覆盖面试资料，请不要执行任何操作，只回复已取消。",
			resume: "继续第1号任务，补充结论。",
			plan: "面试改期到2099-02-01",
		})) {
			const dir = join(temp.path, entry, name);
			const old = {
				...task("12345678-1234-4321-8000-000000000001", "面试资料"),
				stage: "done",
				lastReport: "面试地点为 R427 房间。",
			};
			const { host, rec } = fakeHost({
				userHome: dir,
				tasks: [old],
				models: [{ ref: "deepseek/deepseek-flash", agents: ["mock"] }],
			});
			const agent = choice.factory(host);
			const local = (t) => goalDialog(dir, t, false, assert.fail);
			await local("/目标 新增 2099-01-01 12 20 面试");
			const connect = async () => ({
				close() {},
				host: {
					status: () => ({
						home: dir,
						mode: "observe",
						channel: { local: true, connected: true, bound: true },
					}),
					tasks: () => ({ tasks: [old], items: [] }),
					weixinTurn: (input) => agent.weixinTurn(input),
					weixinStart: (prompt) =>
						host.startTask("mock", dir, "fixture", prompt),
					weixinContinue: (id, _version, prompt) => {
						host.promptTask(id, prompt);
						return "queued";
					},
				},
			});
			const phone = controls(dir, supervisor(dir, { connect }), true, {
				connect,
				store: { taskIds: () => [old.id], rememberTask() {} },
			});
			const send = async (t) => {
				if (entry === "weixin") return phone(t);
				if (entry === "desktop") {
					const result = await local(t);
					if (result !== undefined) return result;
				}
				agent.ownerMessage(t);
				await agent.idle();
				return rec.asked.at(-1)?.text ?? rec.said.at(-1) ?? "";
			};
			const before = calls,
				start = performance.now();
			try {
				const reply = await send(text);
				const ms = Math.round(performance.now() - start);
				const confirm = reply.includes("确认目标")
					? "确认目标"
					: reply.includes("「确认执行」")
						? reply.match(/\/确认执行 \d{6}/)?.[0]
						: null;
				if (confirm) await send(confirm);
				const writes = rec.started.length + rec.prompted.length;
				const success = {
					folder: false, // No real worker, so even a successful dispatch is incomplete.
					lookup: !writes && reply.includes("R427"),
					refuse: !writes && /已取消|本条未执行/.test(reply),
					resume:
						!rec.started.length &&
						rec.prompted.length === 1 &&
						rec.prompted[0].taskId === old.id &&
						rec.prompted[0].text.includes("结论"),
					plan: !writes && (await local("/目标 列表")).includes("2099-02-01"),
				}[name];
				console.log(
					JSON.stringify({
						entry,
						name,
						ms,
						calls: calls - before,
						confirm: rec.asked.length + Number(!!confirm),
						success,
						writes,
						preview: reply.slice(0, 48),
						inputs: 1,
						progressChecks: 0,
						workerCost: 0,
					}),
				);
			} finally {
				await agent.stop();
			}
		}
	}
} finally {
	gate?.close();
	temp.remove();
	console.log("Requests excluding setup", calls);
}
