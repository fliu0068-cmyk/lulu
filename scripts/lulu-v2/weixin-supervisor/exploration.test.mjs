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
