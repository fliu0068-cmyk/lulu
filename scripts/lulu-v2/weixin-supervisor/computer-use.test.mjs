import { test } from "node:test";
import assert from "node:assert/strict";
import { computerUse } from "./computer-use.mjs";
function scenario(options = {}) {
	const signal = new AbortController().signal;
	const app = {
		name: "Test",
		id: "test.id",
		path: "/Applications/Test.app",
		stamp: "first",
	};
	let at = 0,
		ok = true;
	const jobs = [],
		checked = [];
	const rows = [
		{ role: "AXWindow", label: "Sample", key: "win", actions: [] },
		{ role: "AXButton", label: "展開工作档案", key: "one", actions: ["press"] },
		{
			role: "AXTextField",
			label: "Write",
			key: "two",
			actions: ["fill", "focus"],
		},
	];
	const invoke = computerUse({
		resolve: async () => app,
		check: async (name, scope) => {
			checked.push(scope);
			return ok;
		},
		live: async () => true,
		now: () => at,
		clean: (s) => (s === "secret" ? "«redacted»" : s),
		verify: async () => {},
		read: async (req) => {
			jobs.push(req);
			return {
				pid: "45",
				rows: req.action
					? [...rows, { role: "AXStaticText", label: "More", actions: [] }]
					: rows,
				performed: !!req.action,
				verified: req.action !== "press",
			};
		},
		...options,
	});
	return {
		app,
		rows,
		jobs,
		checked,
		observe: (page) =>
			invoke("computer_observe", { name: "Test", page }, signal),
		act: (control, action = "press", text, page) =>
			invoke("computer_act", { control, action, text, page }, signal),
		deny: () => (ok = false),
		expire: () => (at += 46000),
	};
}
test("preserves opaque identity and checks each action against actual labels", async () => {
	const s = scenario();
	const row = (await s.observe()).entries[1];
	assert.ok(row.control);
	assert.equal(row.key, undefined);
	const after = await s.act(row.control);
	assert.equal(after.changed, true);
	assert.equal(after.verified, false);
	assert.equal(after.entries.at(-1).label, "More");
	assert.ok(after.entries[1].control);
	assert.deepEqual(s.jobs[1], {
		id: s.app.id,
		path: s.app.path,
		pid: "45",
		key: "one",
		action: "press",
		expiry: "8",
	});
	assert.equal(s.checked[1].label, row.label);
	assert.equal(s.checked[1].window, "Sample");
	assert.equal((await s.act(row.control)).error, "stale");
	assert.equal(s.jobs.length, 2);
});
test("expiry, changed bundle, unsupported action and independent denial never dispatch", async () => {
	for (const variation of ["expire", "change", "deny", "invalid", "turn"]) {
		const s = scenario();
		const { control } = (await s.observe()).entries[1];
		if (variation === "expire") s.expire();
		if (variation === "deny") s.deny();
		if (variation === "change") s.app.stamp = "new";
		const actual = variation === "turn" ? scenario() : s;
		assert.ok(
			(await actual.act(control, variation === "invalid" ? "fill" : "press"))
				.error,
		);
		assert.equal(s.jobs.length, 1);
	}
});
test("secrets and empty inputs are rejected before the scope verifier", async () => {
	const s = scenario();
	s.rows.push({
		role: "AXSecureTextField",
		label: "password",
		key: "three",
		actions: ["fill"],
	});
	for (const text of ["", "secret", "a\0b"]) {
		const { entries } = await s.observe();
		assert.equal(entries.length, 3);
		assert.equal(
			(await s.act(entries[2].control, "fill", text)).error,
			"unsafe_input",
		);
	}
	assert.equal(s.checked.length, 3);
	const { control } = (await s.observe()).entries[2];
	assert.equal((await s.act(control, "fill", "普通文字")).verified, true);
	assert.equal(s.jobs.at(-1).text, "普通文字");
});
test("no press progress or uncertain reply leaves observation only", async () => {
	for (const ack of [
		{ performed: true, verified: false },
		{ error: "timeout" },
		{ pid: "46", performed: true },
	]) {
		const s = scenario({
			read: async (req) => ({
				pid: "45",
				rows: s.rows,
				...(req.action ? ack : {}),
			}),
		});
		const { control } = (await s.observe()).entries[1];
		assert.equal((await s.act(control)).uncertain, true);
		assert.equal((await s.observe()).entries[1].control, undefined);
		assert.equal((await s.act(control)).uncertain, true);
	}
});
test("a simultaneous second invocation cannot race first observation", async () => {
	const s = scenario(),
		pending = s.observe();
	assert.equal((await scenario().observe()).error, "busy");
	assert.ok((await pending).entries);
});
test("page changes re-observe and invalidate old handles", async () => {
	const s = scenario();
	for (let n = 0; n < 121; n++)
		s.rows.push({
			key: "key" + n,
			role: "AXButton",
			actions: ["press"],
			label: "new" + n,
		});
	const a = await s.observe();
	assert.equal(a.nextPage, 2);
	const b = await s.observe(a.nextPage);
	assert.equal(b.page, 2);
	assert.ok(b.entries[0].control);
	assert.notEqual(a.entries.at(-1).label, b.entries[0].label);
	assert.equal((await s.act(a.entries[1].control)).error, "stale");
	const c = await s.observe(2);
	await s.act(c.entries[0].control);
	assert.equal(s.jobs.at(-1).key, "key" + c.entries[0].label.slice(3));
});

test("late UI response is observed without repeating a press", async () => {
	const jobs = [];
	const s = scenario({
		read: async (req) => {
			jobs.push(req);
			return {
				pid: "45",
				rows:
					jobs.length < 3
						? s.rows
						: [
								...s.rows,
								{ role: "AXStaticText", label: "ready", actions: [] },
							],
				performed: !!req.action,
				verified: false,
			};
		},
	});
	const { control } = (await s.observe()).entries[1];
	const r = await s.act(control);
	assert.equal(r.changed, true);
	assert.equal(r.entries.at(-1).label, "ready");
	assert.equal(jobs.filter((j) => j.action).length, 1);
	assert.equal(jobs.length, 3);
});
test("empty after-action snapshot is never evidence of progress", async () => {
	const s = scenario({
		read: async (req) => ({
			pid: "45",
			rows: req.action ? [] : s.rows,
			performed: !!req.action,
		}),
	});
	const r = await s.act((await s.observe()).entries[1].control);
	assert.equal(r.uncertain, true);
	assert.ok(!r.changed);
});
test("same label cannot replay across views and returned effects identify the actual control", async () => {
	const s = scenario();
	const first = (await s.observe()).entries[1];
	const second = (await s.observe()).entries[1];
	assert.notEqual(first.control, second.control);
	assert.equal((await s.act(first.control)).error, "stale");
	const current = (await s.observe()).entries[1];
	const r = await s.act(current.control);
	assert.deepEqual(r.performed, { action: "press", label: current.label });
});

test("action policy sees the issued page even if the model specifies another page", async () => {
	const s = scenario();
	for (let i = 0; i < 120; i++)
		s.rows.push({
			key: "k" + i,
			role: "AXButton",
			label: "item " + i,
			actions: ["press"],
		});
	const second = await s.observe(2);
	const target = second.entries[2];
	const result = await s.act(target.control, "press", undefined, 1);
	assert.equal(s.checked.at(-1).page, 2);
	assert.equal(result.sourcePage, 2);
	assert.equal(result.page, 2);
	assert.ok(
		result.entries.some(
			(x) => x.label === target.label && x.control !== target.control,
		),
	);
});
test("page boundaries stay stable across generation changes", async () => {
	const s = scenario();
	for (let i = 0; i < 170; i++)
		s.rows.push({
			key: "k" + i,
			role: "AXButton",
			label: "item " + i,
			actions: ["press"],
		});
	const labels = async () => {
		let page = 1;
		const out = [];
		do {
			const r = await s.observe(page);
			out.push(...r.entries.map((e) => e.label));
			page = r.nextPage;
		} while (page);
		return out;
	};
	for (let n = 0; n < 4; n++)
		assert.deepEqual(
			await labels(),
			s.rows.map((r) => r.label),
		);
});
test("action readback follows a unique anchor, then falls back for a new window", async () => {
	const rows = Array.from({ length: 110 }, (_, i) => ({
		key: "id" + i,
		role: "AXButton",
		label: "row " + i,
		actions: ["press"],
	}));
	let calls = 0;
	const s = scenario({
		read: async (req) => {
			const result = { pid: "8", performed: !!req.action, verified: true };
			if (++calls === 1) return { ...result, rows };
			if (calls === 2)
				return {
					...result,
					rows: [
						rows.find((x) => x.key === req.key),
						...rows.filter((x) => x.key !== req.key),
					],
				};
			return { ...result, rows: [{ role: "AXWindow", label: "different" }] };
		},
	});
	const button = (await s.observe(2)).entries[1];
	const moved = await s.act(button.control);
	assert.equal(moved.sourcePage, 2);
	assert.equal(moved.page, 1);
	assert.equal(moved.entries[0].label, button.label);
	const next = await s.act(moved.entries[0].control);
	assert.equal(next.page, 1);
	assert.equal(next.entries[0].label, "different");
});
test("application tree never yields menu labels, controls or action evidence", async () => {
	const menu = {
		role: "AXApplication",
		label: "private menu",
		key: "menu",
		actions: ["press"],
	};
	const s = scenario();
	s.rows.unshift(menu);
	const hidden = await s.observe();
	assert.equal(hidden.error, "window_unavailable");
	assert.ok(!JSON.stringify(hidden).includes(menu.label));
	s.rows.shift();
	const button = (await s.observe()).entries[1];
	s.rows.unshift(menu);
	const result = await s.act(button.control);
	assert.equal(result.uncertain, true);
	assert.equal(result.entries, undefined);
});
