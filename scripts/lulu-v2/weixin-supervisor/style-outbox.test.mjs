import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { styleOutbox } from "./style-outbox.mjs";
import { sharedPreferences } from "./memory-share.mjs";

function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "lulu-styles-"));
	let db;
	t.after(() => {
		db?.close();
		rmSync(root, { recursive: true, force: true });
	});
	const state = {
		online: true,
		valid: true,
		ready: true,
		at: 100000,
		value: "简短",
		revision: "a".repeat(64),
		edits: [],
	};
	function open() {
		db?.close();
		db = new DatabaseSync(join(root, "owner.sqlite"));
		db.exec("CREATE TABLE IF NOT EXISTS prefs(k TEXT PRIMARY KEY,v TEXT)");
		const outbox = styleOutbox(db);
		const prefs = sharedPreferences({
			outbox,
			signal: new AbortController().signal,
			valid: async () => state.valid,
			now: () => state.at,
			capabilities: () => ({
				tasks: state.online ? "ready" : "offline",
				reason: state.reason,
			}),
			canSync: () => state.ready,
			request: async () => assert.fail("unversioned fallback"),
			styleCall: async (edit) => {
				if (!edit)
					return {
						state: "current",
						revision: state.revision,
						value: state.value,
					};
				assert.equal(outbox.load().state, "attempted");
				state.edits.push(edit);
				if (state.mode === "timeout") throw Error("timeout");
				if (state.mode === "conflict") return { state: "conflict" };
				assert.equal(edit.revision, state.revision);
				state.value = edit.value;
				state.revision = "b".repeat(64);
				if (state.mode === "lost") throw Error("reply lost");
				if (state.mode === "unbind") state.valid = false;
				return {
					state: "applied",
					revision: state.revision,
					value: state.value,
				};
			},
		});
		return { prefs, outbox };
	}
	return { state, open, ...open() };
}

test("an offline edit requires a verified version and a valid owner, then applies once after reopening", async (t) => {
	const { state, open, prefs, outbox } = fixture(t);
	state.online = false;
	assert.match(await prefs.handle("以后回答分点"), /未提交/);
	assert.equal(outbox.load(), undefined);
	state.online = true;
	await prefs.refresh();
	assert.equal(outbox.load().value, undefined);
	state.online = false;
	state.valid = false;
	assert.match(await prefs.handle("以后回答分点"), /未提交/);
	state.valid = true;
	state.reason = "unbound";
	assert.match(await prefs.handle("以后回答分点"), /未提交/);
	state.reason = "absent";
	assert.match(await prefs.handle("以后回答分点"), /暂存/);
	assert.match(prefs.status(), /待同步/);
	assert.deepEqual(prefs.visible(), []);
	assert.doesNotMatch(JSON.stringify(outbox.load()), /以后回答/);
	const reopened = open().prefs;
	state.online = true;
	state.ready = false;
	await reopened.refresh();
	assert.deepEqual(state.edits, []);
	state.ready = true;
	await Promise.all([reopened.refresh(), reopened.refresh()]);
	const verified = open().prefs;
	await verified.refresh();
	assert.deepEqual(state.edits, [{ value: "分点", revision: "a".repeat(64) }]);
	assert.equal(verified.status(), "");
	assert.deepEqual(verified.visible(), [
		{ source: "shared", content: "回答方式：分点" },
	]);
});

test("pending removal supersedes a queued edit and an out-of-order request cannot restore it", async (t) => {
	const { state, prefs, outbox } = fixture(t);
	await prefs.refresh();
	state.online = false;
	await prefs.handle("以后回答详细", 90000);
	await prefs.handle("忘掉回答方式", 94000);
	for (const at of [93000, 95000])
		assert.match(await prefs.handle("以后回答分点", at), /未提交/);
	assert.equal(outbox.load().value, null);
	state.online = true;
	await prefs.refresh();
	assert.deepEqual(state.edits, [{ revision: "a".repeat(64), value: null }]);
	assert.deepEqual(prefs.visible(), []);
});

test("a desktop deletion blocks a stale offline change until a fresh owner decision", async (t) => {
	const { state, prefs, outbox } = fixture(t);
	await prefs.refresh();
	state.online = false;
	await prefs.handle("以后回答详细");
	state.value = null;
	state.revision = "c".repeat(64);
	state.online = true;
	await prefs.refresh();
	assert.match(prefs.status(), /冲突/);
	assert.equal(outbox.load().value, undefined);
	assert.deepEqual(state.edits, []);
	assert.deepEqual(prefs.visible(), []);
	state.at++;
	assert.match(await prefs.handle("以后回答分点"), /已记住/);
	assert.deepEqual(state.edits, [{ revision: "c".repeat(64), value: "分点" }]);
	assert.equal(prefs.status(), "");
});

for (const mode of ["lost", "timeout", "conflict"])
	test(
		"reconnect never retries uncertain or rejected writes: " + mode,
		async (t) => {
			const { state, prefs, open } = fixture(t);
			await prefs.refresh();
			state.online = false;
			await prefs.handle("以后回答详细");
			state.mode = mode;
			state.online = true;
			if (mode === "conflict") await prefs.refresh();
			else await assert.rejects(prefs.refresh());
			const restarted = open().prefs;
			await restarted.refresh();
			assert.equal(state.edits.length, 1);
			if (mode === "lost") assert.equal(restarted.status(), "");
			else assert.match(restarted.status(), /冲突/);
		},
	);

test("a binding change during sync leaves the edit unconfirmed until an owner-bound read", async (t) => {
	const { state, prefs, outbox, open } = fixture(t);
	await prefs.refresh();
	state.online = false;
	await prefs.handle("以后回答详细");
	state.mode = "unbind";
	state.online = true;
	await prefs.refresh();
	assert.equal(outbox.load().state, "attempted");
	assert.deepEqual(prefs.visible(), []);
	const restarted = open().prefs;
	await restarted.refresh();
	assert.match(restarted.status(), /待核对/);
	assert.deepEqual(restarted.visible(), []);
	state.valid = true;
	await restarted.refresh();
	assert.equal(restarted.status(), "");
	assert.equal(state.edits.length, 1);
	assert.deepEqual(restarted.visible(), [
		{ source: "shared", content: "回答方式：详细" },
	]);
});
