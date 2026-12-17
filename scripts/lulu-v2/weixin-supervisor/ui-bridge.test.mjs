import test from "node:test";
import assert from "node:assert/strict";
import { desktop } from "./ui-bridge.mjs";
const app = {
	path: "/System/Applications/Calculator.app",
	name: "Calculator",
	id: "com.apple.calculator",
};
const signal = new AbortController().signal;
function setup() {
	const state = { calls: [], allow: true, time: 1, app, live: true };
	const ui = desktop({
		resolve: async () => state.app,
		check: async () => state.allow,
		live: async () => state.live,
		now: () => state.time,
		read: async (job) => {
			state.calls.push(job);
			return {
				pid: "10",
				rows: job.key
					? [{ label: "50%" }]
					: [
							{
								role: "AXButton",
								label: "状态",
								navigation: "yes",
								key: "w.0",
							},
						],
			};
		},
	});
	state.observe = async () => ui("observe_window", { name: app.name }, signal);
	state.go = async (control) =>
		ui("navigate_window", { control, key: "forged", pid: "1" }, signal);
	return state;
}
test("navigation uses local identity, returns fresh evidence and consumes reference", async () => {
	const s = setup(),
		{ control } = (await s.observe()).entries[0];
	assert.deepEqual((await s.go(control)).entries, ["50%"]);
	assert.equal(s.calls[1].key, "w.0");
	assert.equal(s.calls[1].pid, "10");
	await s.go(control);
	assert.equal(s.calls.length, 2);
});
test("binding, expiry, replacement, policy and other turns fail closed", async () => {
	for (const change of [
		{ live: false },
		{ time: 31000 },
		{ app: { ...app, stamp: 2 } },
		{ allow: false },
	]) {
		const s = setup(),
			{ control } = (await s.observe()).entries[0];
		Object.assign(s, change);
		await s.go(control);
		assert.equal(s.calls.length, 1);
		const other = setup();
		await other.go(control);
		assert.equal(other.calls.length, 0);
	}
});
import { projectLimits } from "./app-limits.mjs";
test("protocol projection drops unrelated account fields and invalid limits", () => {
	assert.deepEqual(
		projectLimits({
			rateLimits: {
				account: "private",
				primary: { usedPercent: 27, windowDurationMins: 300 },
				secondary: { usedPercent: 130, windowDurationMins: 90 },
			},
		}),
		[{ minutes: 300, remainingPercent: 73, resetLocal: undefined }],
	);
});
