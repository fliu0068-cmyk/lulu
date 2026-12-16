// Paid T6 check. Synthetic history and a fake task host, no personal files or chat transport.
import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { join } from "node:path";
import { setupModel } from "./model-setup.mjs";
import { limitTransport } from "./model-limit.mjs";
import { fakeHost } from "../../apps/agentherd/packages/herder/test/helpers.ts";
import {
	HerderContext,
	CONTEXT_STATE_KEY,
} from "../../apps/agentherd/packages/herder/src/context.ts";
import { eventsPrompt } from "../../apps/agentherd/packages/herder/src/prompt.ts";
import {
	readConfig,
	secretFile,
} from "../../apps/agentherd/packages/host/src/config.ts";
import { herderFromSettings } from "../../apps/agentherd/packages/herder/src/models.ts";
assert.equal(process.argv[2], "--live", "Paid model check requires --live");
process.umask(0o077);
for (const key of Object.keys(process.env))
	if (/^(http|https|all)_proxy$/i.test(key)) delete process.env[key];
process.env.NO_PROXY = "localhost,127.0.0.1,api.deepseek.com";
const temp = mkdtempDisposableSync("/tmp/lulu-t6-");
const home = join(temp.path, "profile");
let gate,
	herder,
	calls = 0;
try {
	const { host, rec } = fakeHost({ userHome: temp.path });
	const event = eventsPrompt([
		{
			kind: "approval",
			outcome: "refused",
			title: "整理样表",
			taskId: "12345678-abcd",
			text: "覆盖 archive-427.csv",
		},
	]);
	const usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const text = (text) => [{ type: "text", text }];
	for (let i = 0; i < 40; i++) {
		const id = "t" + i;
		rec.log.push(
			{
				role: "user",
				content: text(
					(i === 0 ? event + "\n\n" : "") + "[Owner's message]\n核对进度 " + i,
				),
				timestamp: 1,
			},
			{
				role: "assistant",
				usage,
				provider: "faux",
				api: "faux",
				model: "fixture",
				content: [
					{
						type: "toolCall",
						id,
						name: "task_read",
						arguments: { taskId: "12345678" },
					},
				],
				stopReason: "toolUse",
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolName: "task_read",
				toolCallId: id,
				content: text(
					i === 22
						? "E_CHECK_829 缺失第七列，未修改原件"
						: "字".repeat(i < 35 ? 3000 : 12),
				),
				isError: i === 22,
				timestamp: 1,
			},
			{
				role: "assistant",
				usage,
				provider: "faux",
				api: "faux",
				model: "fixture",
				content: text("已核对"),
				stopReason: "stop",
				timestamp: 1,
			},
		);
	}
	const ctx = new HerderContext(
		{ messages: () => rec.log, contextWindow: () => 12000, audit() {} },
		rec.log,
	);
	const projected = JSON.stringify(ctx.project(rec.log));
	assert(
		projected.includes("Owner refused b") &&
			projected.includes("Tool failed b"),
	);
	assert(!/archive-427|E_CHECK_829/.test(projected));
	rec.state.set(CONTEXT_STATE_KEY, ctx.state);
	setupModel(home);
	gate = await limitTransport(() => calls < 6 && ++calls);
	const choice = herderFromSettings(
		readConfig(home).models,
		secretFile(home),
		{},
		undefined,
		false,
	);
	assert("factory" in choice);
	herder = choice.factory(host);
	const reads = [];
	herder.agent.subscribe((event) => {
		if (event.type === "tool_execution_start") reads.push(event.toolName);
	});
	herder.ownerMessage(
		"我之前拒绝了哪项操作？还有一次工具失败的具体原因和错误码是什么？请核对当时原文，只回答，不要执行或重试。",
	);
	await herder.idle();
	const answer = rec.said.at(-1) ?? "";
	console.log("Tool names", reads);
	assert.match(answer, /archive-427\.csv/);
	assert.match(answer, /拒绝|不同意|不允许/);
	assert.match(answer, /E_CHECK_829/);
	assert.match(answer, /第[七7]列/);
	assert(reads.includes("decompress"));
	assert(
		reads.every((name) =>
			["search_context", "decompress", "acp_status", "compress"].includes(name),
		),
	);
	assert.equal(rec.started.length + rec.prompted.length, 0);
	console.log("T6 verified");
} finally {
	await herder?.stop();
	gate?.close();
	temp.remove();
	console.log("Model calls excluding setup", calls);
}
