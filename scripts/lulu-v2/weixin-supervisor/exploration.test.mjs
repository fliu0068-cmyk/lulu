import test from "node:test";
import assert from "node:assert/strict";
import { converse } from "./supervisor-chat.mjs";

test("plans never enter the authorization or evidence channels, changed views remain observable", async () => {
	let step = 0;
	let checks = 0;
	const result = await converse({
		history: [],
		text: "Explore a local view",
		context: { 本机可用能力: { computerUse: { trusted: true } } },
		clean: (s) => s,
		valid: async () => true,
		signal: new AbortController().signal,
		call: async (messages, signal, final) => {
			if (final) return { content: '["prediction-only"]' };
			if (step === 8) return { content: "observed" };
			const act = ++step === 8;
			return {
				tool_calls: [
					{
						id: String(step),
						type: "function",
						function: {
							name: act ? "computer_act" : "computer_observe",
							arguments: JSON.stringify(
								act
									? {
											action: "press",
											control: "c7",
											expected: "prediction-only",
										}
									: { name: "sample" },
							),
						},
					},
				],
			};
		},
		invoke: async (name, args) => {
			assert.equal(Object.hasOwn(args, "expected"), false);
			checks++;
			return {
				entries: [
					{ role: "AXButton", label: String(step), control: "c" + step },
				],
			};
		},
		review: async (text, facts) => {
			assert.equal(facts.length, 8);
			assert.doesNotMatch(JSON.stringify(facts), /prediction-only|"control"/);
			return { text };
		},
	});
	assert.equal(result, "observed");
	assert.equal(checks, 8);
});

function step(name, args = {}) {
	return {
		tool_calls: [
			{
				id: crypto.randomUUID(),
				type: "function",
				function: { name, arguments: JSON.stringify(args) },
			},
		],
	};
}
function run(plan, invoke, review, inspect = () => {}) {
	return converse({
		history: [],
		text: "核对样例",
		context: { 本机可用能力: { computerUse: { trusted: true } } },
		signal: new AbortController().signal,
		valid: async () => true,
		clean: (s) => s,
		call: async (messages, signal, final, allowed) => {
			if (final) return { content: "[]" };
			inspect(allowed);
			return plan.shift() ?? { content: "结果" };
		},
		invoke,
		review,
	});
}
test("after an attempted side effect, review can only observe even with fresh controls", async () => {
	const calls = [];
	let repairs = 0;
	await run(
		[
			step("computer_observe"),
			step("computer_act", { control: "first" }),
			{ content: "草稿" },
			step("computer_act", { control: "next" }),
			step("prepare_tasks"),
			step("deliver_file"),
			step("read_task"),
		],
		async (name, args, deadline, group, readOnly) => {
			calls.push(name);
			if (name === "read_task") assert.equal(readOnly, true);
			return name === "computer_act"
				? { changed: true, entries: [{ control: "next", label: "next" }] }
				: {};
		},
		async () =>
			++repairs === 1
				? { retry: true, reason: "conflict" }
				: { text: "核对完成" },
		(allowed) => {
			if (repairs) {
				assert.ok(allowed.includes("computer_observe"));
				for (const op of [
					"computer_act",
					"navigate_window",
					"follow_web_link",
					"review_operation",
					"deliver_file",
					"prepare_tasks",
					"continue_investigation",
				])
					assert.ok(!allowed.includes(op));
			}
		},
	);
	assert.deepEqual(calls, ["computer_observe", "computer_act", "read_task"]);
});

test("live reads see newly available and changed results without replaying writes", async () => {
	let reads = 0,
		writes = 0;
	await run(
		[
			step("find_files"),
			step("find_files"),
			step("find_files"),
			step("find_files"),
			step("make_document"),
			step("make_document"),
		],
		async (name) =>
			name === "find_files"
				? ++reads === 1
					? []
					: [{ ref: "v" + reads }]
				: { written: ++writes },
		async (text, facts) => {
			assert.match(facts[3].result, /v4/);
			assert.match(facts[5].result, /already_attempted/);
			return { text };
		},
	);
	assert.equal(reads, 4);
	assert.equal(writes, 1);
});
test("changing link handles alone cannot reset the observation limit", async () => {
	let reads = 0;
	await run(
		Array.from({ length: 5 }, () => step("read_website")),
		async () => ({ entries: [{ link: "Home", ref: String(++reads) }] }),
		async (text, facts) => {
			assert.match(facts.at(-1).result, /no_progress/);
			return { text };
		},
	);
	assert.equal(reads, 3);
});
