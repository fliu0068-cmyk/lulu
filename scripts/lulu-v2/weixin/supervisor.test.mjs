import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { Host } from "../../../apps/agentherd/packages/host/src/host.ts";
import {
	serveApi,
	socketPath,
} from "../../../apps/agentherd/packages/host/src/server.ts";
import { writeConfig } from "../../../apps/agentherd/packages/host/src/config.ts";
import { withLocalBinding } from "../../../apps/agentherd/packages/host/src/local-channel.ts";
import { Herder } from "../../../apps/agentherd/packages/herder/src/herder.ts";
import {
	registerFauxProvider,
	fauxAssistantMessage,
	fauxToolCall,
	streamSimple,
} from "../../../apps/agentherd/packages/herder/node_modules/@earendil-works/pi-ai/dist/compat.js";
import { supervisor } from "./supervisor.mjs";
import { controls } from "./controls.mjs";
import { openState, poll } from "./bridge.mjs";

test("Weixin poll and pet share a live host socket and one Herder without mixing replies", async () => {
	const home = mkdtempSync("/tmp/wx-herder-");
	const provider = registerFauxProvider();
	const state = openState(home);
	state.bind({ owner: "owner", bot: "bot" }, Date.now());
	writeConfig(home, withLocalBinding({}));
	const host = new Host({
		home,
		userHome: home,
		env: {},
		secrets: { get: () => undefined, set() {}, delete() {} },
		profiles: () => [],
		createChannel: () => assert.fail(),
	});
	let server;
	try {
		await host.start();
		server = await serveApi(host, socketPath(home));
		let herder;
		await host.herd.setHerder(
			(h) =>
				(herder = new Herder({
					host: h,
					model: provider.getModel(),
					streamFn: streamSimple,
				})),
		);
		const seen = [];
		provider.setResponses(
			["desktop-private", "phone-reply", "phone-next"]
				.map((s) => (ctx) => {
					seen.push(JSON.stringify(ctx.messages));
					return fauxAssistantMessage(s);
				})
				.concat([
					() =>
						fauxAssistantMessage(
							[
								fauxToolCall("session_start", {
									name: "demo",
									ownerText: "wrong prompt",
								}),
							],
							{ stopReason: "toolUse" },
						),
				]),
		);
		await host.petSay("desktop-only");
		await herder.idle();
		const answer = controls(home, supervisor(home), true, { store: state });
		const sent = [];
		let id = 0;
		const send = async (text) =>
			poll(
				state,
				{
					getUpdates: async () => ({
						msgs: [
							{
								message_id: String(++id),
								message_type: 1,
								from_user_id: "owner",
								create_time_ms: Date.now(),
								item_list: [{ type: 1, text_item: { text } }],
							},
						],
					}),
					sendMessage: async ({ body }) => {
						sent.push(body.msg.item_list[0].text_item.text);
						return { ret: 0 };
					},
				},
				answer,
				() => {},
			);
		await send("phone-only");
		await send("follow up");
		await send("帮我创建一个文件夹，叫资料");
		assert.deepEqual(sent.slice(0, 2), ["phone-reply", "phone-next"]);
		assert.doesNotMatch(seen[1], /desktop-only|desktop-private/);
		assert.match(seen[2], /phone-only/);
		assert.match(sent[2], /草稿.*\n.*叫资料/);
		assert.doesNotMatch(sent[2], /wrong prompt/);
		assert.equal(host.tasks().tasks.length, 0);
		assert.doesNotMatch(JSON.stringify(host.pet()), /phone-only|phone-reply/);
		assert.match(await answer("/清空"), /清空/);
		await assert.rejects(
			host.weixinTurn({ text: "test", budget: 31, history: [] }),
		);
	} finally {
		await server?.close();
		await host.stop();
		state.close();
		provider.unregister();
		rmSync(home, { force: true, recursive: true });
	}
});

function mockSupervisor(turn, options = {}) {
	const home = "/tmp/wx-test";
	const calls = [];
	const status = {
		home,
		mode: "observe",
		channel: { local: true, bound: true, connected: true },
	};
	const host = {
		status: async () => status,
		weixinTurn: async (input) => {
			calls.push(input);
			return turn(input);
		},
	};
	const ask = supervisor(home, {
		...options,
		connect: async () => ({ host, close() {} }),
	});
	return { ask, calls, status };
}

test("offline and lost responses do not retry or contaminate the next conversation", async () => {
	const { ask, calls, status } = mockSupervisor(({ text }) => {
		if (text === "lost") throw Error("private host detail");
		return { requests: 1, reply: "ok" };
	});
	status.channel.connected = false;
	assert.match(await ask("offline"), /联系不上/);
	assert.equal(calls.length, 0);
	status.channel.connected = true;
	assert.equal(await ask("first"), "ok");
	assert.match(await ask("lost"), /没有自动重试/);
	assert.equal(await ask("next"), "ok");
	assert.deepEqual(
		calls.map((c) => c.text),
		["first", "lost", "next"],
	);
	assert.deepEqual(calls.at(-1).history, ["first", "ok"]);
});

test("the request budget includes tool rounds and is not renewed by clearing chat", async () => {
	const { ask, calls } = mockSupervisor(({ budget }) => ({
		requests: budget,
		reply: "ok",
	}));
	for (let i = 0; i < 8; i++) assert.equal(await ask("test"), "ok");
	await ask("/清空");
	assert.match(await ask("again"), /30/);
	assert.deepEqual(
		calls.map((c) => c.budget),
		[4, 4, 4, 4, 4, 4, 4, 2],
	);
});

test("a stalled host cannot hold the listener open past the deadline", async () => {
	const { ask, calls } = mockSupervisor(() => new Promise(() => {}), {
		timeoutMs: 15,
	});
	const result = await Promise.race([
		ask("test"),
		new Promise((resolve) => setTimeout(() => resolve("stuck"), 200)),
	]);
	assert.match(result, /超时/);
	assert.equal(calls.length, 1);
});

test("a host timeout overrides a late proposal and leaves history unchanged", async () => {
	const { ask, calls } = mockSupervisor(() => ({
		requests: 4,
		timedOut: true,
		action: "session_start",
	}));
	assert.match(await ask("late"), /超时.*没有启动新任务/);
	await ask("next");
	assert.equal(calls.length, 2);
	assert.deepEqual(calls[1].history, []);
});
