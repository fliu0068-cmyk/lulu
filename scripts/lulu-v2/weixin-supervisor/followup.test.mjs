import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { followup, activity } from "./followup.mjs";
import { wx } from "./engine.mjs";
const { taskWatch } = await import(wx + "/task-watch.mjs");
test("watch persists result before consume, progress does not consume, failed capture cannot lose job", async () => {
	let at = 5000,
		watch,
		events = [],
		stage = "working",
		writable = false;
	const managing = () => true;
	managing.capture = () => {
		events.push("capture");
		return writable;
	};
	managing.progress = () => "working";
	const w = taskWatch("fake", {
		valid: async () => true,
		now: () => at,
		store: {
			taskIds: () => ["a"],
			saveWatch: (_, n, x) => {
				watch = x;
				if (!x) events.push("consume");
			},
		},
		connect: async () => ({
			close() {},
			host: {
				status: async () => ({
					home: "fake",
					mode: "assist",
					channel: { local: true, bound: true, connected: true },
				}),
				tasks: async () => ({
					tasks: [{ id: "a", stage, updatedAt: "v" }],
					items: [],
				}),
			},
		}),
	});
	w.startedTask("a", 1);
	assert.equal(await w.take(null, managing), "working");
	assert.ok(watch);
	stage = "done";
	at += 11000;
	assert.equal(await w.take(null, managing), undefined);
	assert.ok(watch);
	at += 11000;
	writable = true;
	assert.deepEqual(await w.take(null, managing), {
		completed: "a",
		version: "v",
		n: 1,
	});
	assert.deepEqual(events, ["capture", "capture", "consume"]);
});
test("on restart recover pending versions only and skip ambiguous dispatch or send", () => {
	const db = new DatabaseSync(":memory:");
	let clock = 1;
	const f = followup(db, () => clock);
	for (const task of ["x", "y", "z"])
		f.capture({ completed: task, version: "v", n: 1 });
	f.transition(f.next(), "pending", "sending");
	f.transition(f.next(), "pending", "dispatch");
	f.next();
	clock += 5000;
	const next = followup(db, () => clock);
	assert.equal(next.next().completed, "z");
	assert.equal(next.next(), undefined);
	assert.equal(
		db.prepare("SELECT count(*) AS n FROM followup WHERE phase='unknown'").get()
			.n,
		2,
	);
	db.close();
});
test("activity is scoped to last executor turn", () => {
	assert.deepEqual(
		activity([
			{ role: "tool", status: "completed" },
			{ role: "prompt" },
			{ role: "tool", status: "failed", text: "secret" },
			{ role: "agent", text: "ok" },
		]),
		{ attempts: 1, failed: 1, completed: 0, reported: true, last: "failed" },
	);
});
test("real bridge binds an independent workspace, preserves owner scope and resumes only its version", async () => {
	const { remote } = await import(wx + "/remote.mjs");
	let at = 1,
		calls = [],
		ids = [],
		record;
	const home = "/private/tmp/fake-bridge";
	const store = {
		taskIds: () => [...ids],
		rememberTask: (_, id) => ids.push(id),
		saveWatch: (_, n, v) => (record = v),
	};
	const host = {
		status: async () => ({
			home,
			channel: { bound: true, local: true, connected: true },
			mode: "observe",
		}),
		weixinStart: async (...a) => {
			calls.push(a);
			return "original";
		},
		weixinContinue: async (...a) => {
			calls.push(a);
			return "queued";
		},
	};
	const options = {
		valid: async () => true,
		store,
		now: () => at,
		connect: async () => ({ host, close() {} }),
	};
	const watch = taskWatch(home, options);
	const route = remote(home, { ...options, watch });
	const result = await route.submitConfirmed({
		prompt: "只查目录，不要修改",
		managed: true,
	});
	assert.equal(result.state, "queued");
	assert.equal(calls[0][1], true);
	assert.match(calls[0][0], /^只查目录，不要修改\n.*依据/u);
	assert.equal(record.id, "original");
	await route.submitConfirmed({
		prompt: "只读补查",
		id: "other",
		updatedAt: "v",
		managed: true,
	});
	assert.equal(calls.length, 1);
	const next = await route.submitConfirmed({
		prompt: "只读补查",
		id: "original",
		updatedAt: "v",
		managed: true,
	});
	assert.equal(next.state, "queued");
	assert.deepEqual(calls[1], ["original", "v", "只读补查"]);
	assert.equal(record.previousUpdate, "v");
});
test("a recurring progress notice cannot starve a second task after recovery", async () => {
	let at = 5000;
	const managing = () => true;
	managing.progress = () => "progress";
	managing.capture = () => true;
	const watch = taskWatch("home", {
		valid: async () => true,
		now: () => at,
		store: {
			taskIds: () => ["a", "b"],
			pendingWatches: () => [
				[1, { id: "a", until: 99999 }],
				[2, { id: "b", until: 99999 }],
			],
			saveWatch() {},
		},
		connect: async () => ({
			close() {},
			host: {
				status: async () => ({
					home: "home",
					mode: "assist",
					channel: { local: true, bound: true, connected: true },
				}),
				tasks: async () => ({
					tasks: [
						{ id: "a", stage: "working" },
						{ id: "b", stage: "done", updatedAt: "v" },
					],
					items: [],
				}),
			},
		}),
	});
	assert.equal(await watch.take(null, managing), "progress");
	at += 11000;
	assert.deepEqual(await watch.take(null, managing), {
		completed: "b",
		version: "v",
		n: 2,
	});
});
