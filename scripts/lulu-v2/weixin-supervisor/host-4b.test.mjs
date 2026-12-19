import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { Host } from "../../../apps/agentherd/packages/host/src/host.ts";
import {
	serveApi,
	socketPath,
} from "../../../apps/agentherd/packages/host/src/server.ts";
import { writeConfig } from "../../../apps/agentherd/packages/host/src/config.ts";
import { withLocalBinding } from "../../../apps/agentherd/packages/host/src/local-channel.ts";
import {
	attachShared,
	previewName,
} from "../../../apps/agentherd/packages/herder/src/lulu-link.ts";
import { openState } from "../weixin/bridge.mjs";
import { linkDesktop } from "../weixin/controls.mjs";
import { p2 } from "./p2.mjs";
import { hostAgent } from "./task-access.mjs";

test("temporary Host, real socket and P2 isolate desktop reports and reject stale sessions", async (t) => {
	const root = mkdtempSync("/tmp/wx-4b-");
	const dir = join(root, "Library/Application Support/MiniHarness-Lulu-Weixin");
	const store = openState(dir);
	store.bind({ owner: "test-owner", bot: "test-bot" }, Date.now());
	const saved = store.get(),
		home = join(root, previewName(saved));
	writeConfig(home, withLocalBinding({}));
	assert(linkDesktop(dir, home, saved, true));
	const sharedSession = attachShared(dir, home, saved);
	const host = new Host({
		home,
		userHome: root,
		env: {},
		secrets: { get: () => undefined, set() {}, delete() {} },
		profiles: () => [],
		createChannel: () => assert.fail(),
	});
	let server, answer;
	const controller = new AbortController();
	t.after(async () => {
		controller.abort();
		await answer?.close();
		await server?.close();
		await host.stop();
		store.close();
		rmSync(root, { recursive: true, force: true });
	});
	await host.start();
	server = await serveApi(host, socketPath(home));
	const id = randomUUID(),
		stamp = new Date().toISOString();
	for (const [key, text] of [
		[id, "report-A"],
		[randomUUID(), "report-B"],
	]) {
		host.herd.store.saveTask({
			task: {
				id: key,
				stage: "done",
				startedAt: stamp,
				updatedAt: stamp,
				agent: "Pi",
				lastReport: text,
				title: "secret-" + text,
				project: "fixture",
				automaticDecisions: [],
			},
			cwd: root,
			profileId: "pi",
			failed: false,
			agentSessionId: randomUUID(),
		});
		host.herd.store.addTranscript(key, "agent", text);
	}
	let now = Date.now(),
		online = true;
	const valid = async () => true;
	const call = hostAgent(home, sharedSession, valid, controller.signal);
	const synced = Promise.withResolvers();
	assert.deepEqual((await call({ op: "executors" })).executors, []);
	answer = p2(async () => assert.fail(), {
		lab: root,
		home,
		store,
		saved,
		sharedSession,
		capabilities: () => ({
			tasks: online ? "ready" : "offline",
			reason: online ? "ready" : "absent",
		}),
		agentCall: async (args) => {
			const result = await call(args);
			if (args.op === "style" && args.edit?.value === "详细")
				synced.resolve(result);
			return result;
		},
		valid,
		now: () => now,
		signal: controller.signal,
		port: { submitConfirmed: () => assert.fail() },
		complete: () => assert.fail(),
	});
	async function ask(text) {
		const reply = await answer(text, ++now);
		answer.delivered(reply);
		return reply;
	}
	assert.match(await ask("电脑任务"), /没有/);
	assert.equal(host.weixinOpen(id, "read"), true);
	assert.deepEqual((await call({ op: "discover", scope: "text" })).tasks, []);
	const list = await ask("电脑任务");
	assert.equal(list.split(" · ").length, 2);
	assert.ok(list.includes(id.slice(0, 8)));
	assert.doesNotMatch(list, /secret|report/);
	const offer = await ask("接入 " + id.slice(0, 8));
	assert.doesNotMatch(offer, /secret|report/);
	assert.match(await ask(offer.match(/授权 \d{6}/u)[0]), /只读/);
	const report = await ask("转接进度");
	assert.match(report, /report-A/);
	assert.doesNotMatch(report, /report-B/);
	assert.deepEqual(store.taskIds(home), []);
	assert.match(await ask("以后回答分点"), /记住/);
	assert.equal(host.ownerProfile()["回答方式"], "分点");
	assert.match(await ask("核对回答方式"), /跨端回答方式：分点，更新于/);
	const beforeDelete = await call({ op: "style" });
	assert.equal(beforeDelete.value, "分点");
	assert.match(await ask("忘掉回答方式"), /清空/);
	assert.equal(
		(
			await call({
				op: "style",
				edit: { revision: beforeDelete.revision, value: "详细" },
			})
		).state,
		"conflict",
	);
	assert.equal(host.ownerProfile()["回答方式"], undefined);
	assert.match(await ask("核对回答方式"), /跨端回答方式未设置/);
	online = false;
	assert.match(await ask("以后回答详细"), /暂存/);
	assert.match(await ask("待核对"), /回答偏好待同步/);
	assert.equal(host.ownerProfile()["回答方式"], undefined);
	online = true;
	await answer.notice();
	const timeout = AbortSignal.timeout(3000);
	const applied = await Promise.race([
		synced.promise,
		new Promise((_, reject) =>
			timeout.addEventListener("abort", () => reject(timeout.reason), {
				once: true,
			}),
		),
	]);
	assert.equal(applied.state, "applied");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(host.ownerProfile()["回答方式"], "详细");
	assert.doesNotMatch(await ask("待核对"), /回答偏好/);
	attachShared(dir, home, saved);
	assert.doesNotMatch(await ask("转接进度"), /report-A/);
	await assert.rejects(call({ op: "executors" }));
	await assert.rejects(call({ op: "style" }));
});

test("owner message through P2 and real host socket reaches only the granted original Pi fixture", async (t) => {
	const { mkdirSync, writeFileSync, readFileSync } = await import("node:fs");
	const { Store } = await import(
		"../../../apps/agentherd/packages/core/src/store.ts"
	);
	const { poll } = await import("../weixin/bridge.mjs");
	const root = mkdtempSync("/tmp/wx-write-");
	const dir = join(root, "Library/Application Support/MiniHarness-Lulu-Weixin");
	const store = openState(dir);
	store.bind({ owner: "test-owner", bot: "test-bot" }, Date.now() - 100);
	const saved = store.get(),
		home = join(root, previewName(saved));
	writeConfig(home, withLocalBinding({ mode: "assist" }));
	assert(linkDesktop(dir, home, saved, true));
	const sharedSession = attachShared(dir, home, saved);
	const ids = [randomUUID(), randomUUID()],
		stamp = new Date().toISOString();
	const sessions = join(home, "pi-sessions");
	mkdirSync(sessions);
	const seed = Store.open(join(home, "herd.db"));
	const sid = ids.map(() => "pi-" + randomUUID());
	for (const [index, id] of ids.entries()) {
		writeFileSync(
			join(sessions, sid[index] + ".json"),
			JSON.stringify({ turn: 0 }),
		);
		seed.saveTask({
			task: {
				id,
				stage: "done",
				startedAt: stamp,
				updatedAt: stamp,
				agent: "Pi",
				lastReport: "prior",
				title: "private",
				project: "fixture",
				model: "deepseek/deepseek-flash",
				automaticDecisions: [],
			},
			cwd: root,
			profileId: "pi",
			failed: false,
			endedAt: stamp,
			agentSessionId: sid[index],
		});
	}
	seed.close();
	const host = new Host({
		home,
		userHome: root,
		env: {},
		secrets: { get: () => undefined, set() {}, delete() {} },
		createChannel: () => assert.fail(),
	});
	let server, answer;
	const controller = new AbortController();
	t.after(async () => {
		controller.abort();
		await answer?.close();
		await server?.close();
		await host.stop();
		store.close();
		rmSync(root, { recursive: true, force: true });
	});
	// Only the synthetic CLI is visible. No provider, credentials or desktop account is used.
	const fake = join(
		import.meta.dirname,
		"../../../apps/agentherd/packages/pi-acp/test/fake-pi.ts",
	);
	host.agentList.find = (id) =>
		id === "pi"
			? { path: fake, source: "bundled", version: "fixture" }
			: undefined;
	await host.start();
	host.settings = () => ({
		services: [
			{
				id: "deepseek",
				kind: "builtin",
				provider: "deepseek",
				models: ["deepseek-flash"],
			},
		],
		roles: {},
	});
	host.opts.secrets.get = () => "fixture";
	const profile = host.herdProfiles().find((p) => p.id === "pi");
	assert.equal(profile.command.at(-1), fake);
	const log = join(root, "calls");
	profile.env.FAKE_PI = JSON.stringify({
		calls: [],
		reply: "isolated-report",
		log,
	});
	assert.equal(host.herd.canRelayText(ids[0]), true);
	server = await serveApi(host, socketPath(home));
	let now = Date.now(),
		count = 0;
	const boot = (connected = true) =>
		p2(async () => assert.fail(), {
			lab: root,
			home,
			store,
			saved,
			sharedSession: connected ? sharedSession : undefined,
			valid: async () => true,
			now: () => now,
			signal: controller.signal,
			port: { submitConfirmed: () => assert.fail() },
			complete: () => assert.fail(),
		});
	answer = boot();
	async function ask(text) {
		let result;
		await poll(
			store,
			{
				getUpdates: async () => ({
					msgs: [
						{
							from_user_id: saved.owner,
							message_id: String(++count),
							message_type: 1,
							create_time_ms: ++now,
							item_list: [{ type: 1, text_item: { text } }],
						},
					],
				}),
				sendMessage: async ({ body }) => {
					result = body.msg.item_list[0].text_item.text;
					return { ret: 0 };
				},
			},
			answer,
			() => {},
			controller.signal,
		);
		return result;
	}
	assert.equal(host.weixinOpen(ids[0], "text"), true);
	assert.equal(host.weixinOpen(ids[1], "text"), false);
	const preview = await ask("接管 " + ids[0].slice(0, 8));
	assert.match(preview, /原会话/);
	const granted = await ask(preview.match(/授权 \d{6}/u)[0]);
	assert.match(granted, /已授权/);
	assert.equal(host.tasks().weixinAccess.id, ids[0]);
	assert.match(await ask("同意这一步"), /不转发/);
	const message = "  仅总结之前的讨论\n保留第二行。  ";
	assert.match(await ask(message), /已登记/);
	assert.match(await ask("不要提前加入第二轮"), /未转发/);
	let report;
	for (let i = 0; i < 120; i++) {
		report = await ask("转接进度");
		if (!report.includes("等待原会话")) break;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	assert.match(report, /isolated-report/);
	assert.deepEqual(
		host.herd.store.transcript(ids[0]).map((e) => e.text),
		[message, "isolated-report"],
	);
	assert.equal(host.herd.store.task(ids[0]).agentSessionId, sid[0]);
	assert.deepEqual(host.herd.store.transcript(ids[1]), []);
	assert.deepEqual(store.taskIds(home), []);
	assert.equal(host.weixinReclaim(ids[1]), false);
	assert.equal(host.weixinReclaim(ids[0]), true);
	assert.match(await ask("桌面收回后"), /未转发/);
	assert.equal(host.tasks().weixinAccess, undefined);
	await answer.close();
	answer = boot(false);
	assert.match(await ask("重启后不确定的消息"), /没有转发/);
	assert.match(await ask("返回噜噜"), /退出/);
	assert.equal(readFileSync(log, "utf8").match(/^prompt$/gm)?.length, 1);
	await answer.close();
	answer = boot();
	const finish = join(root, "finish");
	profile.env.FAKE_PI = JSON.stringify({
		log,
		waitForFile: finish,
		reply: "live-report",
		calls: [],
	});
	host.checkModel = () => assert.fail("online check");
	host.nextModel = () => assert.fail("no fallback");
	host.memoryComplete = () => assert.fail("no summarizer");
	const { taskId, turn } = await host.herd.startTask(
		"pi",
		root,
		"desktop",
		"desktop",
		"deepseek/deepseek-flash",
	);
	turn.catch(() => {});
	t.after(() => {
		if (!controller.signal.aborted) writeFileSync(finish, "done");
	});
	for (let i = 0; i < 100 && !host.herd.textHandoff(taskId); i++)
		await new Promise((resolve) => setTimeout(resolve, 20));
	const original = host.herd.store.task(taskId).agentSessionId;
	assert.equal(host.herd.textHandoff(taskId)?.waiting, true);
	assert.equal(host.weixinOpen(taskId, "text"), true);
	const invite = await ask("接管 " + taskId.slice(0, 8));
	const waiting = await ask(invite.match(/授权 \d{6}/u)[0]);
	assert.match(waiting, /等待电脑本轮结束/);
	assert.equal(host.tasks().weixinAccess.waiting, true);
	assert.match(await ask("过早的正文"), /未排队/);
	assert.match(await ask("转接进度"), /仍在等待/);
	writeFileSync(finish, "ok");
	await turn;
	assert.match(await ask("尚未取得回执"), /未排队/);
	assert.match(await ask("转接进度"), /电脑本轮已结束/);
	assert.equal(host.tasks().weixinAccess.waiting, false);
	assert.match(await ask("新的原话"), /已登记/);
	for (let i = 0; i < 140; i++) {
		report = await ask("转接进度");
		if (!report.includes("等待原会话")) break;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	assert.match(report, /live-report/);
	const transcript = host.herd.store.transcript(taskId).map((x) => x.text);
	assert.deepEqual(transcript.slice(-2), ["新的原话", "live-report"]);
	assert.doesNotMatch(transcript.join(" "), /过早的正文|尚未取得回执/);
	assert.equal(host.herd.store.task(taskId).agentSessionId, original);
	assert.match(readFileSync(log, "utf8"), /desktop-exit\nget_state\nprompt/);
	assert.match(await ask("返回噜噜"), /已撤销/);
});
