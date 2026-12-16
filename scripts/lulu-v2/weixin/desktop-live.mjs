// Explicit live test. Uses synthetic data, no Weixin API, one model setup
// probe and the existing desktop-host.mjs budget of ten model requests.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { setupModel } from "../model-setup.mjs";
import {
	connectHost,
	socketPath,
} from "../../../apps/agentherd/packages/host/src/server.ts";
import { controls } from "./controls.mjs";

assert.ok(
	process.argv.includes("--live"),
	"Use --live to enable paid synthetic model calls",
);
process.umask(0o077);
for (const key of Object.keys(process.env)) {
	if (/^(http|https|all)_proxy$/i.test(key)) delete process.env[key];
}
const desktop = join(
	import.meta.dirname,
	"../../../apps/agentherd/apps/desktop",
);
const electron = createRequire(join(desktop, "package.json"))("electron");
const temp = mkdtempSync("/tmp/lu-wx-ui-");
const home = join(temp, "profile");
const workspace = join(home, "weixin-workspace");
const env = {
	HOME: temp,
	AGENTHERD_HOME: home,
	NO_PROXY: "localhost,127.0.0.1",
	AGENTHERD_HOST_ENTRY: join(import.meta.dirname, "../desktop-host.mjs"),
};
for (const key of [
	"USER",
	"LANG",
	"PATH",
	"TMPDIR",
	"SHELL",
	"__CF_USER_TEXT_ENCODING",
])
	if (process.env[key]) env[key] = process.env[key];

async function wait(label, fn, ms = 45000) {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		const result = await fn();
		if (result) return result;
		await sleep(400);
	}
	throw Error("Timed out: " + label);
}

async function exercise(host, send, allow) {
	const filename = allow ? "hello.txt" : "denied.txt";
	const target = join(workspace, filename);
	assert.ok(!existsSync(target));
	const draft = await send(
		`/电脑任务 在当前工作目录直接使用 write 工具新建 ${filename}，内容仅为 hello。仅请求一次写入批准，不运行命令，不使用其他工具，拒绝立即结束，不要重试。`,
	);
	const confirm = draft.match(/\/确认执行 [A-Za-z0-9]+/)?.[0];
	assert.ok(confirm, "missing execution proposal");
	const before = (await host.tasks()).tasks.length;
	send.delivered(draft);
	await sleep(5);
	const submitted = await send("确认执行", Date.now());
	assert.match(submitted, /已提交电脑任务/);

	console.log("Approval attached:", submitted.includes("/拒绝 "));
	const task = await wait(
		"Pi task",
		async () => {
			const { tasks } = await host.tasks();
			return (
				tasks.length === before + 1 &&
				tasks.find((t) => t.title.includes(filename))
			);
		},
		10000,
	);
	assert.match(task.agent, /^Pi/);

	const item = await wait("approval item", async () => {
		const view = await host.tasks();
		if (existsSync(target)) throw Error("write before approval");
		return view.items.find((i) => i.sessionId === task.id);
	});
	assert.ok(
		item.title.includes(filename) || item.body.includes(filename),
		"unexpected approval",
	);
	const options = submitted.includes("/拒绝 ")
		? submitted
		: await send("/待审批");
	assert.ok(options.includes(filename), "phone card missing target");
	const action = options.match(
		allow ? /\/同意 [A-Za-z0-9]+/ : /\/拒绝 [A-Za-z0-9]+/,
	)?.[0];
	assert.ok(action, "missing matching action");
	assert.ok(!existsSync(target));
	send.delivered(options);
	await sleep(5);
	const result = await send(allow ? "同意这一步" : "拒绝这一步", Date.now());
	assert.match(result, allow ? /已提交同意/ : /已提交拒绝/);
	console.log("Final state attached:", /已完成|失败|受阻/.test(result));
	await wait(
		"decision applied",
		async () => !(await host.tasks()).items.some((i) => i.id === item.id),
	);
	assert.match(await send(confirm), /无效|已使用/);
	const replay = await send(action);
	assert.notEqual(replay, result);
	assert.match(replay, /失效|过期|无效|已处理|不存在|已使用|重新|已过|没有/);
	await wait("Pi finished", async () =>
		(await host.tasks()).tasks.some(
			(t) => t.id === task.id && ["done", "failed", "stuck"].includes(t.stage),
		),
	);
	if (allow) assert.equal(readFileSync(target, "utf8").trim(), "hello");
	else assert.ok(!existsSync(target));
	assert.equal((await host.tasks()).tasks.length, before + 1);
	console.log(
		allow ? "Approved write verified" : "Denied write verified",
		"and duplicate decision rejected",
	);
}

let child, client, exited, exitCode;
try {
	setupModel(home);
	mkdirSync(workspace, { recursive: true, mode: 0o700 });
	child = spawn(electron, [join(import.meta.dirname, "desktop-live.cjs")], {
		cwd: desktop,
		env,
		stdio: "inherit",
	});
	exited = new Promise((resolve) => child.once("close", resolve));
	await wait(
		"pet ready",
		() => {
			if (child.exitCode !== null) throw Error("desktop exited");
			return existsSync(join(temp, "ready"));
		},
		30000,
	);
	client = await connectHost(socketPath(home));
	assert.equal((await client.host.status()).home, home);
	await client.host.updateSettings({ pet: { notify: false, suggest: false } });
	const send = controls(home, () => assert.fail("unexpected chat"), true, {
		updateMs: 5000,
	});
	await exercise(client.host, send, true);
	await exercise(client.host, send, false);
} finally {
	client?.close();
	if (child) {
		writeFileSync(join(temp, "quit"), "ok");
		const timer = setTimeout(() => child.kill("SIGTERM"), 15000);
		exitCode = await exited;
		clearTimeout(timer);
	}
	const counter = join(temp, "calls");
	console.log(
		"Provider calls including setup:",
		1 + (existsSync(counter) ? statSync(counter).size : 0),
	);
	rmSync(temp, { recursive: true, force: true });
}
assert.equal(exitCode, 0, "Electron did not exit normally");
