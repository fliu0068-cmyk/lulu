// Explicit live test. Uses synthetic data, no Weixin API, one model setup
// probe and the existing desktop-host.mjs budget of ten model requests.
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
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
import { supervisor } from "./supervisor.mjs";
import { openState, poll, startupGuard } from "./bridge.mjs";
import { checkOffline } from "./offline-check.mjs";
import { Store } from "../../../apps/agentherd/packages/core/src/store.ts";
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

const reviseTask = process.argv.includes("--revise-task");
const offline = process.argv.includes("--offline");
let deniedId;
const recovery = process.argv.includes("--recovery");
assert(
	!reviseTask ||
		(!offline && !recovery && !process.argv.includes("--continue")),
);
assert(!offline || !(recovery || process.argv.includes("--continue")));
let lostApproval;
async function interruptApproval(send, action, target) {
	const stop = new AbortController();
	const msg = {
		message_id: "fixture-approval",
		from_user_id: "fixture",
		message_type: 1,
		create_time_ms: Date.now(),
		item_list: [{ type: 1, text_item: { text: action } }],
	};
	const api = {
		getUpdates: async () => ({ msgs: [msg], get_updates_buf: "after" }),
		sendMessage: async () => {
			sends++;
			return { ret: 0 };
		},
	};
	let sends = 0,
		dispatched = 0,
		result;
	const status = await poll(
		state,
		api,
		async (text, at) => {
			dispatched++;
			result = await send(text, at);
			await wait(
				"approved file",
				() =>
					existsSync(target) && readFileSync(target, "utf8").trim() === "hello",
			);
			stop.abort();
			return result;
		},
		() => {},
		stop.signal,
	);
	assert.equal(status, "stop");
	assert.equal(state.get().cursor, "");
	assert.equal(sends, 0);
	const stamp = statSync(target, { bigint: true }).mtimeNs;
	lostApproval = async (resumed) => {
		assert.equal(
			await poll(
				state,
				api,
				async (...args) => {
					dispatched++;
					return resumed(...args);
				},
				() => {},
			),
			"ok",
		);
		assert.equal(state.get().cursor, "after");
		assert.equal(dispatched, 1);
		assert.equal(sends, 0);
		assert.match(await resumed(action), /无效|过期/);
		assert.match(await resumed("/任务 1"), /#1 已完成/);
		assert.equal((await client.host.tasks()).tasks.length, 1);
		assert.equal(statSync(target, { bigint: true }).mtimeNs, stamp);
		assert.equal(readFileSync(target, "utf8").trim(), "hello");
		console.log(
			"Recovery verified: one dispatch, same task, unchanged file, no replay",
		);
	};
	return result;
}

async function exercise(host, send, allow) {
	const filename = allow ? "hello.txt" : "denied.txt";
	const target = join(workspace, filename);
	assert.ok(!existsSync(target));
	const draft = await send(
		reviseTask
			? "请在电脑微信工作目录新建 hello.txt，内容只写 hello。请仅用 write 工具写一次，不运行命令，不用其他工具。"
			: `/电脑任务 在当前工作目录直接使用 write 工具新建 ${filename}，内容仅为 hello。仅请求一次写入批准，不运行命令，不使用其他工具，拒绝立即结束，不要重试。`,
	);
	const confirm = draft.match(/\/确认执行 [A-Za-z0-9]+/)?.[0];
	assert.ok(confirm, "missing execution proposal");
	const before = (await host.tasks()).tasks.length;
	send.delivered(draft);
	await sleep(5);
	const submitted = await send("好的", Date.now());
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
	const result = offline
		? await checkOffline(state, send, action, async () => {
				deniedId = item.id;
				assert.ok(!existsSync(target));
				await assert.rejects(host.petPress(item.id, "deny"), /已经处理/);
				await assert.rejects(host.petPress(item.id, "allow"), /已经处理/);
				assert.equal((await host.status()).channel.connected, true);
				await host.petSay(
					"本地聊天测试，请只回复四个字：青松在线。无需执行任何操作。",
					[],
				);
				await wait("local chat while disconnected", async () =>
					(await host.pet()).history.some(
						(line) => line.kind === "say" && line.text.includes("青松在线"),
					),
				);
				console.log("Local chat during simulated Weixin outage verified");
			})
		: recovery && allow
			? await interruptApproval(send, action, target)
			: await send(allow ? "可以" : "不同意", Date.now());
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

async function continueTask(host, send) {
	const initial = (await host.tasks()).tasks;
	assert.equal(initial.length, 1);
	const { id, updatedAt } = initial[0];
	assert.match(await send("刚才那个任务怎么样了"), /hello.txt/);
	const draft = await send(
		"请继续刚才的电脑任务，让原来的执行助手根据会话记录汇报上次写入的文件名和内容。不要再读写文件。",
	);
	assert.match(draft, /续做草稿.*#1/);
	const confirmation = draft.match(/\/确认执行 \d{6}/u)[0];
	send.delivered(draft);
	await sleep(10);
	const submitted = await send("好的", Date.now());
	assert.match(submitted, /原任务 #1/);
	assert.match(await send(confirmation), /无效/);
	await wait("same Pi session", async () => {
		const { tasks } = await host.tasks();
		assert.equal(tasks.length, 1);
		assert.equal(tasks[0].id, id);
		return (
			tasks[0].updatedAt !== updatedAt &&
			tasks[0].stage === "done" &&
			tasks[0].lastReport.includes("hello.txt")
		);
	});
	assert.match(await send("第1号任务进度"), /hello\.txt/);
	assert.equal(
		readFileSync(join(workspace, "hello.txt"), "utf8").trim(),
		"hello",
	);
	console.log(
		"Follow-up verified on one original task after host and listener restart",
	);
}

async function reviseFile(host, send) {
	const [{ id }] = (await host.tasks()).tasks;
	const target = join(workspace, "hello2.txt");
	const draft = await send(
		"继续第1号任务，把内容改为 hello again，保留原件，另存为 hello2.txt。只用 write 工具直接写入一次，不用其他工具，不运行命令。",
	);
	assert.match(draft, /续做草稿.*原任务 #1/);
	send.delivered(draft);
	await sleep(20);
	const result = await send("好的", Date.now());
	assert.match(result, /已把补充要求交给原任务 #1/);
	const item = await wait("new file approval", async () =>
		(await host.tasks()).items.find((i) => i.sessionId === id),
	);
	assert.ok(!existsSync(target));
	assert.match(item.title + " " + item.body, /hello2\.txt/);
	const card = result.includes("/拒绝 ") ? result : await send("待审批");
	assert.match(card, /hello2\.txt/);
	assert.match(card, /直接回复/);
	console.log("Follow-up approval attached:", card === result);
	send.delivered(card);
	await sleep(20);
	assert.match(await send("可以", Date.now()), /已提交同意/);
	await wait("revised file", async () =>
		(await host.tasks()).tasks.some((t) => t.id === id && t.stage === "done"),
	);
	assert.equal((await host.tasks()).tasks.length, 1);
	assert.equal(readFileSync(target, "utf8").trim(), "hello again");
	assert.equal(
		readFileSync(join(workspace, "hello.txt"), "utf8").trim(),
		"hello",
	);
	console.log("Revised file written on the original task, original preserved");
}

let child, client, exited, exitCode, state;
try {
	setupModel(home);
	mkdirSync(workspace, { recursive: true, mode: 0o700 });
	await launch();
	state = openState(temp);
	state.bind({ owner: "fixture", bot: "local" }, Date.now());
	const listener = () =>
		controls(
			home,
			reviseTask || process.argv.includes("--continue")
				? supervisor(home)
				: () => assert.fail("unexpected chat"),
			true,
			{
				store: state,
				valid: async () => {
					const status = await client.host.status();
					return (
						status.home === home &&
						["observe", "assist"].includes(status.mode) &&
						status.channel.connected
					);
				},
				updateMs: 5000,
			},
		);
	const send = listener();
	await exercise(client.host, send, !offline);
	if (!offline && !recovery) {
		assert.match(await send("第1号任务完成后通知我"), /已关注任务/);
		const notices = [];
		for (let pass = 0; pass < 2; pass++) {
			await poll(
				state,
				{
					getUpdates: async () => ({ msgs: [] }),
					sendMessage: async ({ body }) => {
						notices.push(body.msg.item_list[0].text_item.text);
						return { ret: 0 };
					},
				},
				send,
				() => {},
			);
		}
		assert.equal(notices.length, 1);
		assert.match(notices[0], /任务 #1 已结束/);
		assert.doesNotMatch(notices[0], /hello/);
		console.log("Opt-in terminal status checked through simulated Weixin poll");
		await checkDelivery(send);
	}
	async function checkDelivery(send, filename = "hello.txt") {
		let uploads = 0;
		const steps =
			filename === "hello.txt"
				? ["把刚才的文件发给我", "第一个", "可以"]
				: ["把" + filename + "发到我的微信上", "可以"];
		for (const [index, text] of steps.entries()) {
			await sleep(20);
			const message = {
				message_id: "file-" + filename + index,
				from_user_id: "fixture",
				message_type: 1,
				create_time_ms: Date.now(),
				item_list: [{ type: 1, text_item: { text } }],
			};
			let received;
			await poll(
				state,
				{
					getUpdates: async () => ({ msgs: [message, message] }),
					upload: async ({ filePath, toUserId }) => {
						assert.equal(toUserId, "fixture");
						const data = readFileSync(filePath);
						assert.deepEqual(data, readFileSync(join(workspace, filename)));
						uploads++;
						return {
							downloadEncryptedQueryParam: "mock",
							aeskey: "mock",
							fileSize: data.length,
						};
					},
					sendMessage: async ({ body }) => {
						received = body.msg.item_list[0];
						return { ret: 0 };
					},
				},
				send,
				() => {},
			);
			if (index < steps.length - 1)
				assert.ok(received.text_item.text.includes(filename));
			else assert.equal(received.file_item.file_name, filename);
		}
		assert.equal(uploads, 1);
		console.log(
			"Natural file selection and byte-identical simulated upload verified",
		);
	}
	if (reviseTask || recovery || process.argv.includes("--continue")) {
		const original = (await client.host.tasks()).tasks[0].id;
		state.close();
		state = undefined;
		await shutdown();
		assert.equal(exitCode, 0);
		for (const marker of ["ready", "quit"]) rmSync(join(temp, marker));
		await launch();
		state = openState(temp);
		assert.deepEqual(state.taskIds(home), [original]);
		assert.equal((await client.host.tasks()).tasks[0].id, original);
		if (recovery) {
			const resumed = startupGuard(listener(), Date.now());
			await lostApproval(resumed);
			assert.match(await resumed("刚才那个任务怎么样了"), /hello\.txt/);
			await checkDelivery(resumed);
		} else if (reviseTask) {
			const resumed = listener();
			await reviseFile(client.host, resumed);
			await checkDelivery(resumed, "hello2.txt");
		} else await continueTask(client.host, listener());
	} else if (!offline) await exercise(client.host, send, false);
	if (offline) {
		await shutdown();
		const store = Store.open(join(home, "herd.db"));
		try {
			assert.deepEqual(
				store.decisionsFor(deniedId).map((d) => d.action),
				["deny"],
			);
			assert.equal(store.openItems().length, 0);
			assert.ok(!existsSync(join(workspace, "denied.txt")));
			console.log(
				"One persisted denial, no writes, reconnect and expiry verified",
			);
		} finally {
			store.close();
		}
	}
} finally {
	try {
		state?.close();
		await shutdown();
	} finally {
		const counter = join(temp, "calls");
		console.log(
			"Provider calls including setup:",
			1 + (existsSync(counter) ? statSync(counter).size : 0),
		);
		rmSync(temp, { recursive: true, force: true });
	}
}
assert.equal(exitCode, 0, "Electron did not exit normally");

async function launch() {
	child = spawn(electron, [join(import.meta.dirname, "desktop-live.cjs")], {
		cwd: desktop,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	// Electron can exit 0 despite a failed Host. Observe both streams until close.
	const hostCodes = [],
		nativeErrors = [];
	for (const [name, stream] of [
		["stdout", child.stdout],
		["stderr", child.stderr],
	]) {
		stream.pipe(process[name], { end: false });
		createInterface({ input: stream }).on("line", (input) => {
			const hostExit = input.match(
				/^\[desktop\] host exited with code (-?\d+)$/,
			);
			if (hostExit) hostCodes.push(Number(hostExit[1]));
			if (
				/mutex lock failed|libc\+\+abi: terminating/.test(input) &&
				!nativeErrors.includes(name)
			)
				nativeErrors.push(name);
		});
	}
	exited = new Promise((resolve) =>
		child.once("close", (code, signal) =>
			resolve({ code, signal, hostCodes, nativeErrors }),
		),
	);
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
}

async function shutdown() {
	client?.close();
	if (child) {
		writeFileSync(join(temp, "quit"), "ok");
		const timer = setTimeout(() => child.kill("SIGTERM"), 15000);
		const result = await exited;
		exitCode = result.code;
		clearTimeout(timer);
		child = undefined;
		assert.equal(result.signal, null, "Electron killed by signal");
		assert.deepEqual(
			result.hostCodes,
			[0],
			"expected exactly one clean Host shutdown",
		);
		for (const name of ["herd.sock", "mcp.sock"])
			assert.equal(existsSync(join(home, "run", name)), false, name);
		console.log(
			"Host exited once, both sockets removed. Native error streams:",
			result.nativeErrors,
		);
		assert.deepEqual(result.nativeErrors, [], "native shutdown error");
	}
	client = undefined;
}
