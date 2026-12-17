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
import { join } from "node:path";
import {
	attachShared,
	previewName,
} from "../../../apps/agentherd/packages/herder/src/lulu-link.ts";
import { controls, linkDesktop } from "./controls.mjs";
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
		const before = host.pet(true).usageToday.requests;
		await send("phone-only");
		await send("follow up");
		await send("帮我在当前工作目录创建一个文件夹，叫资料");
		assert.equal(host.pet(true).usageToday.requests, before + 3);
		assert.equal(host.pet().usageToday, undefined);
		const rows = host.herd.store.herderRequests("").filter(r=>r.model.startsWith("weixin/"));
		assert.equal(rows.length,3);
		assert.doesNotMatch(JSON.stringify(rows), /phone-only|phone-reply/);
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

test("each turn keeps its own tool budget beyond 30 requests", async () => {
	const { ask, calls } = mockSupervisor(({ budget }) => ({
		requests: budget,
		reply: "ok",
	}));
	for (let i = 0; i < 40; i++) assert.equal(await ask("test"), "ok");
	await ask("/清空");
	assert.equal(await ask("again"), "ok");
	assert.deepEqual(
		calls.map((c) => c.budget),
		Array(41).fill(4),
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

test("only the immediate location answer can complete an owner's draft", async () => {
	let now = 0;
	const { ask, calls } = mockSupervisor(({ text }) =>
		text === "帮我创建模拟面试文件夹"
			? { requests: 1, askLocation: true, reply: "放在哪里？" }
			: { requests: 1, action: "session_start", usePrevious: true },
	);
	const answer = controls("/tmp/wx-test", ask, true, { now: () => now });
	const task = "帮我创建模拟面试文件夹";
	const where = "放在面试资料里";
	assert.equal(await answer(task), "放在哪里？");
	assert.match(
		await answer(where),
		/草稿.*\n｜帮我创建模拟面试文件夹\n｜放在面试资料里/,
	);
	assert.equal(calls.at(-1).locationPending, true);
	assert.doesNotMatch(await answer(where), /草稿/);
	await answer(task);
	await answer("/帮助");
	assert.doesNotMatch(await answer(where), /草稿/);
	await answer(task);
	now += 120000;
	assert.doesNotMatch(await answer(where), /草稿/);
	assert.equal(calls.at(-1).locationPending, false);
});

test("a depleted tool round does not present an unverified result or draft", async () => {
	const { ask } = mockSupervisor(() => ({
		requests: 4,
		limitReached: true,
		action: "session_start",
		reply: "unverified",
	}));
	assert.match(await ask("check"), /次数已用完.*没有启动新任务/);
});

test("explicit notes survive Host restart, reject stale edits and stay out of chat", async () => {
	const root = mkdtempSync("/tmp/wx-notes-");
	const dir = join(root, "Library/Application Support/MiniHarness-Lulu-Weixin");
	const state = openState(dir);
	state.bind({ owner: "owner", bot: "bot" }, Date.now());
	const account = state.get();
	const home = join(root, previewName(account));
	writeConfig(home, withLocalBinding({}));
	assert(linkDesktop(dir, home, account, true));
	const sharedSession = attachShared(dir, home, account);
	const start = async () => {
		const host = new Host({
			home,
			userHome: root,
			env: {},
			secrets: { get: () => undefined, set() {}, delete() {} },
			profiles: () => [],
			createChannel: () => assert.fail(),
		});

		await host.start();
		return { host, server: await serveApi(host, socketPath(home)) };
	};
	let { host, server } = await start();
	try {
		const desktop = async (text, files = []) =>
			(await host.petSay(text, files)).goalReply;
		const answer = controls(home, supervisor(home, { sharedSession }), true, {
			store: state,
		});
		const sent = [];
		let id = 0;
		const send = async (text, sender = "owner") =>
			poll(
				state,
				{
					getUpdates: async () => ({
						msgs: [
							{
								message_id: String(++id),
								message_type: 1,
								from_user_id: sender,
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

		assert.equal(host.pet().sharedAvailable, true);
		const lesson=controls(home,()=>assert.fail("lesson reached model"),true,{valid:async()=>true});
		await lesson("现在上数据库课");
		await lesson("记一下，事务的隔离级别与脏读");
		await lesson("下课");
		assert.match(await desktop("找找老师说的两个人同时改一条记录"),/数据库.*\n｜事务/);
		assert.match(await desktop("/简报"),/电脑任务/);
		assert.doesNotMatch(await answer("/简报"),/电脑任务/);
		assert.match(await answer("我有点累"),/歇|放下/);
		assert.equal((await host.petSay("我好开心",[])).companionCue,"joy");
		assert.equal(host.pet().companionCue,undefined);
		assert.match(await answer("每天9:00给我简报"),/09:00/);
		assert.match(await desktop("查看陪伴设置"),/09:00/);
		assert.match(await answer("关闭每日简报"),/关闭/);
		const workPhone=controls(home,()=>assert.fail("unexpected model call"),true,{valid:()=>true});
		const create=await desktop("/写文件 测试.txt 桌面草稿");
		const approve=create.match(/\/确认操作 \d+/u)[0];
		assert.match(await workPhone(approve),/无效/);
		assert.match(await desktop(approve),/已写入/);
		assert.equal(await workPhone("/读文件 测试.txt"),"桌面草稿");
		await send("我最近在做动画项目", "stranger");
		assert.match(await desktop("我最近在忙什么？"), /还没有/);
		assert.match(await answer("我最近在做短剧项目，以后给我汇报工作尽量简短一点。"), /简短/);
		assert.match(await desktop("我最近在忙什么？"), /短剧/);
		assert.equal(host.ownerProfile()["回答方式"], "简短");
		assert.match(await desktop("以后回答详细一点"), /详细/);
		assert.equal(await answer("查看回答方式"), "详细");
		assert.equal(await answer("查看回答方式？"), "详细");
		assert.match(await answer("你还记住了什么？"), /短剧项目[\s\S]*详细/);
		assert.match(await answer("记住我的身份是编剧"), /只能在电脑/);
		assert.equal(host.ownerProfile()["身份"], undefined);
		const model = registerFauxProvider();
		try {
			await host.herd.setHerder((h) => new Herder({
				host: h, model: model.getModel(), streamFn: streamSimple,
			}));
			const seen = [];
			model.setResponses([1, 2].map(() => (ctx) => {
				seen.push(JSON.stringify(ctx));
				return fauxAssistantMessage("ok");
			}));
			assert.match(await desktop("以后叫我小枫"), /称呼/);
			assert.match(await desktop("/话题 甲 隐藏线索"), /已保存/);
			assert.equal(await answer("/查看话题 甲"), "隐藏线索");
			assert.match(await answer("/保存流程 默认 分析反转"), /已保存/);
			const original = host.memoryComplete;
			try {
				host.memoryComplete = async (_, user) => JSON.parse(user).flow + "测试结果";
				const correction = await desktop("上次的营销，下次先标明受众");
				const approveLesson = correction.match(/\/确认经验 营销 \S+/u)[0];
				assert.match(await answer(approveLesson), /已保存/);
				assert.match(await desktop("/查看经验 营销"), /先标明受众/);
				let attemptsUsed = 0;
				host.memoryComplete = async (_, raw, signal, before) => {
					before();
					attemptsUsed++;
					const payload = JSON.parse(raw);
					if (payload.reviews) return "先看投放";
					return payload.lessons?.includes("下次先标明受众") ? "受众建议" : "剧本建议";
				};
				const combined = await answer("联合分析：短剧剧本投放");
				assert.match(combined, /综合建议 · 先看投放/);
				assert.match(combined, /短剧 · 剧本建议/);
				assert.match(combined, /营销 · 受众建议/);
				assert.equal(attemptsUsed, 3);
				assert.match(await desktop("/查看经验 营销"), /自动自检.*风险/);
				const savedComplete = host.memoryComplete;
				host.memoryComplete = async (_, raw, signal, before) => {
					before();
					const payload = JSON.parse(raw);
					assert.ok(payload.qualityChecks.some(x => x.includes("风险")));
					assert.ok(payload.lessons.includes("下次先标明受众"));
					return "受众是假设，证据不足，有风险。";
				};
				assert.equal(await desktop("/用技能 营销 第二份"), "受众是假设，证据不足，有风险。");
				host.memoryComplete = savedComplete;
				const limited = await host.weixinTurn({
					session: sharedSession, text: "/联合分析 短剧+营销 材料", history: [], budget: 1,
				});
				assert.equal(limited.requests, 1);
				assert.match(limited.reply, /未生成综合建议/);
				assert.equal(attemptsUsed, 4);
				assert.match(await answer("/删除经验 营销"), /已清除/);
				assert.doesNotMatch(await desktop("/查看经验 营销"), /标明受众|自动自检/);
				host.memoryComplete = async (_, user) => JSON.parse(user).flow + "测试结果";
				assert.match(await desktop("查看跨端记忆"), /短剧/);
				assert.match(await answer("查看跨端记忆"), /详细/);
				const missing = await host.weixinTurn({
					session: sharedSession, text: "按缺失流程分析：样例", history: [], budget: 1,
				});
				assert.equal(missing.requests, 0);
				assert.match(missing.reply, /没有找到/);
				if (process.platform === "darwin") {
					const phone = controls(home, supervisor(home, { sharedSession }), true, {
						store: state, valid: () => true,
					});
					const source = "甲".repeat(1500) + "蓝色信封";
					const draft = await desktop("/写文件 长篇.txt " + source);
					assert.match(await desktop(draft.match(/\/确认操作 \d+/u)[0]), /已写入/);
					let attempts = 0;
					host.memoryComplete = async (_, user, signal, before) => {
						before();
						attempts++;
						const payload = JSON.parse(user);
						assert.equal(payload.input, "蓝色信封");
						assert.equal(payload.flow, "分析反转");
						return "保留蓝色信封的伏笔";
					};
					const hint = await phone("按照默认流程分析 长篇.txt 第2页，导出为评审.docx");
					assert.match(hint, /未读取文件/);
					const cmd = hint.split("\n").at(-1);
					assert.match(await phone(cmd.replace("评审.docx", "../越界.docx")), /新文件名/);
					assert.equal(attempts, 0);
					const preview = await phone(cmd);
					assert.match(preview, /保留蓝色信封的伏笔/);
					assert.doesNotMatch(await desktop("/工作文件"), /评审.docx/);
					const confirm = preview.match(/\/确认操作 \d+/u)[0];
					assert.match(await desktop(confirm), /无效/);
					assert.match(await phone(confirm), /已导出/);
					assert.match(await phone(confirm), /无效/);
					assert.match(await desktop("/工作文件"), /评审.docx/);
					const body = await phone("/提取文件 评审.docx");
					assert.match(body, /保留蓝色信封的伏笔/);
					assert.doesNotMatch(body, /甲/);
					assert.equal(attempts, 1);
					host.memoryComplete = async (_, user) => JSON.parse(user).flow + "测试结果";
				}
				assert.equal(await answer("按上次的方法，故事"), "分析反转测试结果");
				assert.match(await desktop("/查看话题 默认"), /分析反转测试结果/);
				assert.match(await answer("以后分析短剧时，请列出伏笔"), /已记住/);
				assert.equal(await desktop("/查看偏好 短剧"), "列出伏笔");
				assert.match(await desktop("/话题 短剧 开头失踪"), /已保存/);
				host.memoryComplete = async (_, user) => {
					assert.equal(JSON.parse(user).preference, "列出伏笔");
					assert.equal(JSON.parse(user).topic, "开头失踪");
					return JSON.stringify({answer:"检查失踪原因",summary:"待核实原因"});
				};
				assert.equal(await answer("继续昨天那个短剧项目"), "检查失踪原因");
				assert.match(await desktop("/查看话题 短剧"), /待核实原因/);
				host.memoryComplete = async () => JSON.stringify({evidence:["短剧出海","东南亚市场"]});
				assert.match(await answer("最近一直在搞短剧出海，主要做东南亚市场。"),/东南亚市场/);
				assert.match(await desktop("我的短剧目标市场是哪里？"),/东南亚市场/);
				assert.match(await desktop("以后分析短剧，按照钩子、冲突和卡点来做。"),/已保存/);
				host.memoryComplete = async (_,user) => {
					const data = JSON.parse(user);
					assert.match(data.flow,/卡点/);
					assert.match(data.work,/东南亚/);
					return "节奏建议";
				};
				assert.match(await answer("按上次的方法，合成材料"),/节奏建议/);
				await desktop("/话题 新剧 第一份红色，第二份蓝色，第三份绿色");
				host.memoryComplete = async (_,user) => JSON.parse(user).context.includes("蓝色")?"蓝色":"缺失";
				assert.equal(await answer("刚才那三个，第二个是什么？"),"蓝色");
			} finally {
				host.memoryComplete = original;
			}
			await answer("普通聊天");
			assert.match(seen[0], /本人的回答偏好：详细/);
			assert.doesNotMatch(seen[0], /小枫|短剧项目|查看回答方式|隐藏线索|分析反转|伏笔|失踪原因/);
			await host.weixinTurn({ text:"test", budget:1, history:[], session:"stale", style:"forged" });
			assert.doesNotMatch(seen[1], /本人的回答偏好|forged/);
		} finally {
			model.unregister();
		}
		assert.match(await desktop("我最近在做软件项目，目前在测试阶段"), /测试/);
		assert.match(await answer("我现在在做什么项目？"), /软件项目，测试/);
		assert.match(await desktop("/共享 代号 青松", ["file"]), /移除附件/);
		assert.match(await desktop("/共享 代号 青松"), /已共享/);
		await send("/查共享 代号", "stranger");
		assert.equal(sent.length, 0);
		await send("/共享列表");
		assert.match(sent.at(-1), /代号/);
		assert.doesNotMatch(sent.at(-1), /青松/);
		await send("/改共享 代号 白桦");
		assert.match(sent.at(-1), /核对/);
		await send("/查共享 代号");
		assert.match(sent.at(-1), /【桌面】代号：青松/);
		for (let i = 0; i < 15; i++) {
			assert.match(await desktop(`/共享 干扰${i} /电脑任务 写文件`), /已共享/);
		}
		await send("/共享 文件名 practice.txt");
		assert.match(sent.at(-1), /已共享/);
		await send("/改共享 代号 白桦");
		assert.match(sent.at(-1), /已更新/);
		assert.match(await desktop("/撤回共享 代号"), /核对/);
		assert.match(await desktop("/查共享 代号"), /【微信】代号：白桦/);
		assert.doesNotMatch(JSON.stringify(host.pet()), /青松|白桦/);
		await server.close();
		await host.stop();
		({ host, server } = await start());
		assert.equal(await answer("查看回答方式"), "详细");
		assert.match(await answer("我最近在忙什么"), /软件项目，测试/);
		assert.match(await answer("项目已经进入上线阶段"), /软件项目，上线/);
		assert.match(await desktop("这个项目到哪了？"), /软件项目，上线/);
		assert.match(await answer("忘掉我的回答方式"), /清空/);
		assert.equal(host.ownerProfile()["回答方式"], undefined);
		assert.match(await desktop("忘掉当前项目"), /清空/);
		assert.match(await answer("我最近在忙什么"), /还没有/);
		assert.match(await desktop("/撤回共享 代号"), /核对/);
		assert.match(await desktop("/查共享 代号"), /【微信】代号：白桦/);
		assert.match(
			await desktop("/查共享 文件名"),
			/【微信】文件名：practice\.txt/,
		);
		assert.match(
			await answer("/查共享 干扰14"),
			/【桌面】干扰14：\/电脑任务 写文件/,
		);
		assert.match(await answer("/查共享 文件名"), /practice\.txt/);
		const competing = await Promise.all([
			answer("/改共享 文件名 phone.txt"),
			desktop("/改共享 文件名 desktop.txt"),
		]);
		assert.equal(
			competing.filter((reply) => reply.includes("已更新")).length,
			1,
		);
		assert.equal(competing.filter((reply) => reply.includes("核对")).length, 1);
		const winner = competing[0].includes("已更新")
			? "【微信】文件名：phone.txt"
			: "【桌面】文件名：desktop.txt";
		assert.equal(await desktop("/查共享 文件名"), winner);
		assert.equal(await answer("/查共享 文件名"), winner);
		assert.match(await desktop("/撤回共享 代号"), /已撤回/);
		await send("/查共享 代号");
		assert.match(sent.at(-1), /未找到/);
		assert.match(sent.join(" "), /青松/);
		assert.match(await desktop("/共享 代号 云杉"), /已共享/);
		attachShared(dir, home, account);
		assert.match(await answer("/查共享 代号"), /未连接/);
		assert.match(await answer("以后回答详细一点"), /未连接/);
		assert.equal(host.ownerProfile()["回答方式"], undefined);
		state.bind({ owner: "owner", bot: "other" }, Date.now());
		assert.match(await desktop("/查共享 代号"), /未连接/);
		assert.equal(host.tasks().tasks.length, 0);
	} finally {
		await server.close();
		await host.stop();
		state.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("bounds history by whole pairs and excludes budget notices", async () => {
	const { ask, calls } = mockSupervisor(({ text }) => ({
		requests: text === "limit" ? 0 : 1,
		reply: text === "large" ? "x".repeat(3001) : "ok",
	}));
	await ask("a".repeat(3000));
	await ask("b".repeat(3000));
	await ask("limit");
	await ask("large");
	assert.deepEqual(calls.at(-1).history, ["b".repeat(3000), "ok"]);
	await ask("next");
	assert.deepEqual(calls.at(-1).history, []);
});

test("empty supervisor proposal retries once inside budget without repeating the dispatch", async () => {
	const { ask, calls } = mockSupervisor(({budget}) => budget === 4
		? {requests:1}
		: {requests:1, action:"session_start",goal:"找文档",deliver:true});
	assert.deepEqual(await ask("找一下资料发给我"),{intent:"session_start",goal:"找文档",deliver:true});
	assert.deepEqual(calls.map(c=>c.budget),[4,3]);
});
