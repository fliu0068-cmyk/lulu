import { sharedPreferences } from "./memory-share.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { runtime } from "./runtime.mjs";
import { desktopStatus, desktopReady } from "../weixin/preview.mjs";
import { channel } from "./channel.mjs";
import { controls } from "../weixin/controls.mjs";

test("cold boot does not await AH; coalesces probes, no repeated launches", async (t) => {
	const stop = new AbortController();
	t.after(() => stop.abort());
	const app = Promise.withResolvers();
	let status = "absent",
		probes = 0,
		launches = 0;
	const r = runtime({
		probe: async () => {
			probes++;
			return status;
		},
		launch: () => {
			launches++;
			return app.promise;
		},
		valid: async () => true,
		signal: stop.signal,
	});
	const first = r.refresh();
	assert.equal(r.capabilities().tasks, "starting");
	assert.equal(first, r.refresh());
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(launches, 1);
	app.reject(Error("no packaged binary"));
	await first;
	assert.equal(probes, 2);
	assert.equal(r.capabilities().tasks, "offline");
	status = "ready";
	await r.refresh();
	assert.equal(r.capabilities().tasks, "ready");
	status = "absent";
	await r.refresh();
	assert.equal(launches, 1);
	assert.equal(r.capabilities().tasks, "offline");
});

test("a revoked link while probing cannot launch AH; config mismatch cannot trigger launch", async (t) => {
	for (const reason of ["configuration", "unreachable", "absent"]) {
		const stop = new AbortController();
		t.after(() => stop.abort());
		let live = true,
			launches = 0;
		const r = runtime({
			valid: async () => live,
			signal: stop.signal,
			probe: async () => {
				if (reason === "absent") live = false;
				return reason;
			},
			launch: () => {
				launches++;
			},
		});
		await r.refresh();
		assert.equal(launches, 0);
		assert.equal(r.capabilities().tasks, "offline");
	}
});

test("new task capability can inspect non-Pi host; legacy requires Pi", async () => {
	const s = {
		home: "x",
		channel: { local: true, connected: true, bound: true },
		mode: "assist",
		profiles: ["codex"],
	};
	const connect = async () => ({ host: { status: async () => s }, close() {} });
	assert.equal(await desktopStatus("x", { connect }), "no-pi");
	assert.equal(await desktopReady("x", { connect }), false);
	s.channel.local = false;
	assert.equal(await desktopStatus("x", { connect }), "configuration");
});

test("delivery keeps the binding guard when host goes down; old entry stays strict", async () => {
	let bound = true;
	for (const modern of [true, false]) {
		bound = true;
		const valid = async () => false,
			binding = async () => bound;
		const base = controls("x", () => {}, true, {
			valid,
			deliveryValid: modern ? binding : undefined,
		});
		const route = channel(base, { valid: binding });
		assert.equal(await route.valid(), modern);
		bound = false;
		assert.equal(await route.valid(), false);
		await route.close();
	}
});

test("an old style read cannot revive deleted preferences or cause offline writes", async () => {
	const r = Promise.withResolvers(),
		calls = [];
	let online = true;
	const prefs = sharedPreferences({
		valid: async () => true,
		signal: new AbortController().signal,
		capabilities: () => ({ tasks: online ? "ready" : "offline" }),
		request: async (cmd) => {
			calls.push(cmd);
			return cmd === "查看回答方式" ? r.promise : "已清空";
		},
	});
	const reading = prefs.refresh();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(await prefs.handle("忘掉我的回答方式"), "已清空");
	r.resolve("简短");
	await reading;
	assert.deepEqual(prefs.visible(), []);
	online = false;
	assert.match(await prefs.handle("以后回答分点"), /未提交/);
	assert.deepEqual(calls, ["查看回答方式", "忘掉我的回答方式"]);
});
test("style comparison is read-only, local, and cannot restore a removed setting", async () => {
	const notes = [
		{ content: "以后回答简短", stamp: 5000 },
		{ content: "回答方式：简短", stamp: 1000 },
		{ content: "private project", id: "a", stamp: 2000 },
	];
	let reply = "跨端回答方式：详细，更新于 2026-12-18T01:02:03.000Z";
	const calls = [];
	const prefs = sharedPreferences({
		signal: new AbortController().signal,
		valid: async () => true,
		localNotes: () => notes,
		request: async (command) => {
			calls.push(command);
			return command === "查看回答方式" ? "详细" : reply;
		},
	});
	await prefs.refresh();
	const result = await prefs.handle("核对回答方式");
	assert.match(result, /差异.*待你澄清/);
	assert.match(result, /00:00:05/);
	assert.doesNotMatch(result, /private|00:00:01/);
	assert.deepEqual(prefs.facts(), [
		{ id: "a", content: "private project" },
		{ content: "回答方式：详细", source: "shared" },
	]);
	reply = "已清空";
	await prefs.handle("忘掉回答方式");
	reply = "跨端回答方式未设置。";
	assert.match(await prefs.handle("核对回答方式"), /未恢复/);
	assert.deepEqual(prefs.facts(), [{ id: "a", content: "private project" }]);
	assert.deepEqual(calls, [
		"查看回答方式",
		"核对回答方式",
		"忘掉回答方式",
		"核对回答方式",
	]);
	assert.equal(notes.length, 3);
});
test("a read-only check observes desktop deletion even with an older refresh in flight", async () => {
	const old = Promise.withResolvers();
	const prefs = sharedPreferences({
		valid: async () => true,
		signal: new AbortController().signal,
		request: async (cmd) =>
			cmd === "查看回答方式" ? old.promise : "跨端回答方式未设置。",
	});
	const reading = prefs.refresh();
	await new Promise((resolve) => setImmediate(resolve));
	assert.match(await prefs.handle("核对回答方式"), /未设置/);
	old.resolve("详细");
	await reading;
	assert.deepEqual(prefs.visible(), []);
});
test("a concurrent desktop style edit blocks phone overwrite without fallback or prompt leakage", async () => {
	const edits = [];
	const prefs = sharedPreferences({
		signal: new AbortController().signal,
		valid: async () => true,
		request: async () =>
			assert.fail("must not fall back to unversioned mutation"),
		styleCall: async (edit) => {
			if (!edit)
				return { state: "current", value: "详细", revision: "a".repeat(64) };
			edits.push(edit);
			return { state: "conflict", value: null, revision: "b".repeat(64) };
		},
	});
	await prefs.refresh();
	assert.deepEqual(prefs.visible(), [
		{ source: "shared", content: "回答方式：详细" },
	]);
	assert.match(await prefs.handle("以后回复简洁"), /没有覆盖/);
	assert.deepEqual(edits, [{ revision: "a".repeat(64), value: "简短" }]);
	assert.deepEqual(prefs.visible(), []);
});
test("a revoked binding or an overlapping command cannot race a style write", async () => {
	let valid = true;
	const gate = Promise.withResolvers(),
		entered = Promise.withResolvers();
	const edits = [];
	const prefs = sharedPreferences({
		signal: new AbortController().signal,
		valid: async () => valid,
		request: async () => assert.fail(),
		styleCall: async (edit) => {
			if (edit) edits.push(edit);
			entered.resolve();
			return gate.promise;
		},
	});
	const writing = prefs.handle("以后回复详细");
	await entered.promise;
	assert.match(await prefs.handle("忘掉回答方式"), /未提交/);
	valid = false;
	gate.resolve({ state: "current", value: "简短", revision: "a".repeat(64) });
	assert.match(await writing, /未提交/);
	assert.deepEqual(edits, []);
});
