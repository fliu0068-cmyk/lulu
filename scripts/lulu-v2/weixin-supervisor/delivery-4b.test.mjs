import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dispatchReply, openState, poll } from "../weixin/bridge.mjs";
import { journal, deliveryReport } from "./journal.mjs";
import { followup } from "./followup.mjs";

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "lulu-claims-"));
	let store = openState(dir);
	store.bind({ owner: "test", bot: "fixture" }, Date.now());
	const account = store.get();
	t.after(() => {
		store.close();
		rmSync(dir, { force: true, recursive: true });
	});
	return {
		store,
		account,
		reopen() {
			store.close();
			store = openState(dir);
			return store;
		},
	};
}

test("claimed inputs survive a crash; no blind replay after 24h; rebind hides previous reviews", (t) => {
	const f = fixture(t);
	assert.ok(f.store.claim("one", Date.now()));
	const store = f.reopen();
	store.advance("", Date.now() + 2 * 86400000);
	assert.equal(store.pendingClaims()[0].id, "one");
	assert.ok(!store.claim("one", Date.now()));
	store.bind({ owner: "other", bot: "fixture" }, Date.now() + 1);
	assert.deepEqual(store.pendingClaims(), []);
});

test("goal links survive restart and preserve two distinct tasks without accumulating duplicates", () => {
	const db = new DatabaseSync(":memory:");
	const open = () => journal(db, Date.now, (x) => x);
	let book = open();
	const id = book.write("goal", "planning", { goal: "sample" }, "input");
	assert.ok(book.link(id, "A"));
	assert.ok(!book.link(id, "A"));
	book.link(id, "B");
	const transfer = book.write("delivery", "attempting", { name: "a" }, id);
	book.evidence(transfer, "code_only");
	book = open();
	assert.deepEqual(book.forInput("input"), {
		goal: "sample",
		state: "interrupted",
		id,
		tasks: ["A", "B"],
	});
	assert.equal(book.pending().find((r) => r.id === transfer).parent, id);
	assert.equal(book.recent("delivery", 1)[0].evidence, "code_only");
	db.close();
});

test("expired or uncertain versions remain reviewable past pruning; never queue a second dispatch", () => {
	const db = new DatabaseSync(":memory:");
	let now = 1;
	const open = () => followup(db, () => now);
	let f = open();
	for (const n of [1, 2, 3]) f.capture({ completed: "t" + n, n, version: "v" });
	const row = f.next();
	f.transition(row, "pending", "sending");
	f.transition(row, "sending", "accepted", "server_id");
	f.transition(f.next(), "pending", "dispatch");
	now += 8 * 86400000;
	f = open();
	assert.deepEqual(
		f
			.pendingReview()
			.map((x) => x.phase)
			.sort(),
		["expired", "unknown"],
	);
	assert.equal(f.next(), undefined);
	db.close();
});

test("file callbacks separate evidence without treating an empty response as success", async (t) => {
	const { store, account } = fixture(t);
	const receipts = [];
	for (const result of [
		{ ret: 0, hasServerId: true },
		{ ret: 0 },
		{ ret: 0, acceptedOnly: true },
		{ ret: 1 },
		{},
	]) {
		await dispatchReply(
			store,
			{
				upload: async () => ({
					aeskey: "k",
					downloadEncryptedQueryParam: "x",
					fileSize: 1,
				}),
				sendMessage: async () => result,
			},
			{ valid: async () => true },
			{
				data: Buffer.from("a"),
				name: "a.txt",
				receipt: (...r) => receipts.push(r),
			},
			{ account, log: () => {} },
		);
	}
	assert.deepEqual(receipts, [
		["accepted", "server_id"],
		["accepted", "code_only"],
		["unknown", "empty"],
		["rejected", "rejected"],
		["unknown", "unknown"],
	]);
	assert.match(
		deliveryReport({ name: "a", status: "accepted", evidence: "code_only" }),
		/没有消息编号/,
	);
});

test("owner change while polling does not consume the new owner's cursor", async (t) => {
	const { store } = fixture(t);
	const status = await poll(
		store,
		{
			getUpdates: async () => {
				store.bind({ owner: "new", bot: "fixture" }, Date.now() + 1);
				return { get_updates_buf: "not-for-new", msgs: [] };
			},
		},
		() => assert.fail(),
	);
	assert.equal(status, "stop");
	assert.equal(store.get().cursor, "");
});

test("restart accounts for both sides of the claim / goal / reply gaps beyond seven days", (t) => {
	const f = fixture(t);
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	let now = 1;
	const book = journal(
		db,
		() => now,
		(s) => s,
	);
	f.store.claim("before-goal", now);
	for (const id of ["response", "proposed", "handled"]) {
		f.store.claim(id, now);
		const goal = book.write(
			"goal",
			id === "proposed" ? id : "response",
			{},
			id,
		);
		book.link(goal, "task-" + id);
		if (id === "handled") f.store.receipt(id, "handled");
	}
	for (let i = 0; i < 12; i++) {
		f.store.claim("unknown-" + i, ++now);
		f.store.receipt("unknown-" + i, "unknown", i ? "unknown" : "empty");
	}
	book.write("goal", "responded", {}, "complete");
	now += 8 * 86400000;
	const store = f.reopen();
	store.advance("", now);
	const unresolved = new Set(store.pendingClaims(-1).map((r) => r.id));
	const reopened = journal(
		db,
		() => now,
		(s) => s,
		unresolved,
	);
	assert.deepEqual(reopened.forInput("response").tasks, ["task-response"]);
	assert.equal(reopened.forInput("complete"), undefined);
	store.claim("query", now);
	store.claim("concurrent", now);
	store.receipt("concurrent", "handled");
	const report = reopened.reviewInputs(store.pendingClaims(-1)).join("\n");
	assert.match(report, /有 1 条中断消息未查到目标/);
	assert.match(report, /有 3 条消息在处理或回复时中断/);
	assert.match(report, /有 1 条回复的接口回执为空/);
	assert.match(report, /有 11 条回复的发送结果未知/);
	assert.equal(store.claim("before-goal", now), false);
});

test("unknown text replies surface immediately and accepted receipts survive local callback failure", async (t) => {
	const { store, account } = fixture(t);
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	const book = journal(db, Date.now, (s) => s);
	for (const id of ["accepted", "empty"]) {
		const at = Date.now();
		store.claim(id, at);
		store.receipt(id, "handled");
		book.write("goal", "response", {}, id);
		await dispatchReply(
			store,
			{ sendMessage: async () => ({ ret: 0, acceptedOnly: id === "empty" }) },
			{
				delivered() {
					throw Error("local failure");
				},
			},
			"reply",
			{ input: { id, at }, account, received: at, log: () => {} },
		);
	}
	assert.deepEqual(
		store.pendingClaims().map((r) => r.id),
		["empty"],
	);
	assert.match(book.reviewInputs(store.pendingClaims())[0], /回执为空/);
});
test("restart keeps the last upload or message boundary and never upgrades a failure notice to delivery", () => {
	for (const stages of [
		["attempting"],
		["attempting", "uploaded"],
		["attempting", "uploaded", "sending"],
		["attempting", "fallback"],
	]) {
		const db = new DatabaseSync(":memory:");
		const open = () => journal(db, Date.now, (x) => x);
		const book = open();
		const id = book.write("delivery", "prepared", { name: "a.txt" });
		let phase = "prepared";
		for (const next of stages) {
			assert.ok(book.deliveryStep(id, phase, next));
			assert.ok(!book.deliveryStep(id, phase, next));
			phase = next;
		}
		if (phase === "fallback") book.fallbackReceipt(id, "server_id");
		const [record] = open().recent("delivery");
		assert.equal(record.state, "interrupted");
		assert.equal(record.lastPhase, phase);
		if (phase === "fallback") {
			assert.equal(record.noticeEvidence, "server_id");
			assert.equal(record.evidence, undefined);
			assert.match(deliveryReport(record), /上传失败/);
		}
		db.close();
	}
});
test("delivery identity outlives the recent window and delayed feedback cannot supersede newer confirmation", () => {
	const db = new DatabaseSync(":memory:");
	try {
		let now = 100;
		const book = journal(
			db,
			() => now,
			(x) => x,
		);
		const original = { actionId: "a".repeat(64), ref: "a", digest: "bytes" };
		const id = book.prepareDelivery(original, null, false);
		assert.ok(id);
		book.move(id, "accepted", "prepared");
		for (let i = 0; i < 65; i++)
			book.write("delivery", "accepted", { ref: String(i), digest: String(i) });
		assert.equal(book.delivery("a", "bytes").id, id);
		assert.equal(
			book.prepareDelivery(
				{ ...original, actionId: "b".repeat(64) },
				null,
				true,
			),
			undefined,
		);
		assert.equal(
			book.prepareDelivery({ ...original, ref: "b" }, null, false),
			undefined,
		);
		now = 200;
		assert.ok(book.feedback(original.actionId, "opened", 150));
		assert.ok(book.feedback(original.actionId, "opened", 170));
		assert.equal(book.feedback(original.actionId, "missing", 160), false);
		assert.equal(book.delivery("a", "bytes").feedback, "opened");
		const retry = {
			...original,
			actionId: "b".repeat(64),
			retryOf: original.actionId,
			retryFeedbackVersion: 150,
		};
		assert.equal(book.prepareDelivery(retry, null, true), undefined);
		retry.retryFeedbackVersion = 170;
		assert.ok(book.prepareDelivery(retry, null, true));
		assert.equal(book.prepareDelivery(retry, null, true), undefined);
	} finally {
		db.close();
	}
});
test("restart reconciles both original and confirmation goals without restoring proposals", () => {
	const db = new DatabaseSync(":memory:");
	try {
		const open = () => journal(db, Date.now, (x) => x);
		let book = open();
		const parent = book.write("goal", "proposed", { goal: "draft" }, "a");
		const confirmationGoal = book.write("goal", "planning", { goal: "" }, "b");
		const id = book.write(
			"dispatch",
			"attempting",
			{ confirmationGoal },
			parent,
		);
		book = open();
		assert.ok(book.resolveDispatch(id, "interrupted", "verified"));
		assert.equal(book.resolveDispatch(id, "interrupted", "wrong"), false);
		for (const input of ["a", "b"])
			assert.deepEqual(book.forInput(input).tasks, ["verified"]);
		assert.deepEqual(book.list(), []);
	} finally {
		db.close();
	}
});
test("proposal cancellation uses the delivered nonce and resend invalidation is scoped to one version", () => {
	const db = new DatabaseSync(":memory:");
	try {
		const book = journal(
			db,
			() => 100,
			(x) => x,
		);
		const base = {
			op: "delivery",
			natural: true,
			ref: "a",
			digest: "v1",
			ticket: "123456",
			sent: 90,
			expires: 110,
		};
		const old = book.offer(base);
		const current = book.offer({ ...base, digest: "v2" });
		const other = book.offer({ ...base, ref: "b" });
		assert.equal(book.take({ ...base, nonce: old }), false);
		book.clearDelivery("a", "v1");
		assert.deepEqual(
			book.list().map((x) => x.nonce),
			[other, current],
		);
		book.clearDelivery("a", "v2");
		assert.deepEqual(
			book.list().map((x) => x.nonce),
			[other],
		);
		assert.ok(book.take({ nonce: other }));
		assert.deepEqual(book.list(), []);
	} finally {
		db.close();
	}
});
test("a file correction consumes one preview and persists lineage without inheriting authority", () => {
	const db = new DatabaseSync(":memory:");
	try {
		const open = () =>
			journal(
				db,
				() => 100,
				(x) => x,
			);
		let book = open();
		const origin = book.write("goal", "proposed", { goal: "old" }, "first");
		const goal = book.write("goal", "planning", { goal: "change" }, "second");
		book.offer({
			op: "delivery",
			natural: true,
			ref: "first",
			digest: "bytes",
			origin,
			sent: 90,
			expires: 150,
		});
		const [proposal] = book.list();
		assert.equal(
			book.reviseDelivery({ ...proposal, ref: "wrong" }, goal),
			false,
		);
		assert.ok(book.reviseDelivery(proposal, goal));
		assert.equal(book.take(proposal), false);
		book = open();
		assert.equal(book.forInput("first").state, "superseded");
		assert.equal(book.forInput("second").version, 2);
		assert.equal(book.forInput("second").previousGoal, origin);
		assert.deepEqual(book.list(), []);
		assert.deepEqual(book.recent("delivery"), []);
	} finally {
		db.close();
	}
});

test("an unresolved dispatch keeps both goals and earlier revisions until reconciliation ages out", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "lulu-revisions-"));
	const path = join(dir, "journal.db");
	let now = 100,
		db = new DatabaseSync(path);
	t.after(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const open = () =>
		journal(
			db,
			() => now,
			(x) => x,
		);
	const restart = () => {
		db.close();
		db = new DatabaseSync(path);
		return open();
	};
	let book = open();
	const first = book.write("goal", "superseded", { goal: "original" }, "first");
	book.link(first, "prior-task");
	const second = book.write(
		"goal",
		"superseded",
		{ previousGoal: first, version: 2 },
		"second",
	);
	const third = book.write(
		"goal",
		"proposed",
		{ previousGoal: second, version: 3 },
		"third",
	);
	const confirmation = book.write("goal", "responded", {}, "confirm");
	const attempt = book.write(
		"dispatch",
		"attempting",
		{ confirmationGoal: confirmation },
		third,
	);
	book.write("goal", "responded", {}, "unrelated");
	book.offer({
		natural: true,
		op: "delivery",
		ref: "file",
		origin: third,
		sent: now,
		expires: now + 9 * 86400000,
	});
	now += 8 * 86400000;
	book = restart();
	assert.equal(book.forInput("unrelated"), undefined);
	assert.deepEqual(book.list(), []);
	assert.deepEqual(book.forInput("first").tasks, ["prior-task"]);
	assert.equal(book.forInput("second").previousGoal, first);
	assert.equal(book.forInput("third").previousGoal, second);
	assert.ok(book.resolveDispatch(attempt, "interrupted", "verified-task"));
	book = restart();
	assert.deepEqual(book.forInput("confirm").tasks, ["verified-task"]);
	assert.deepEqual(book.forInput("third").tasks, ["verified-task"]);
	assert.deepEqual(book.forInput("second").tasks, []);
	assert.equal(book.resolveDispatch(attempt, "interrupted", "other"), false);
	now += 8 * 86400000;
	book = restart();
	for (const id of ["first", "second", "third", "confirm"])
		assert.equal(book.forInput(id), undefined);
	assert.deepEqual(book.tasks(first), []);
});

test("an interrupted delivery retains confirmation evidence without reviving old permission", (t) => {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	let now = 100;
	const open = () =>
		journal(
			db,
			() => now,
			(x) => x,
		);
	let book = open();
	const origin = book.write("goal", "attachment", {}, "original");
	const confirm = book.write("goal", "responded", {}, "confirmation");
	book.link(confirm, "confirmed-task");
	book.write(
		"delivery",
		"sending",
		{ ref: "file", digest: "v1", confirmationGoal: confirm },
		origin,
	);
	book.offer({
		natural: true,
		op: "delivery",
		ref: "file",
		origin,
		sent: now,
		expires: now + 10 * 86400000,
	});
	now += 8 * 86400000;
	book = open();
	assert.equal(book.delivery("file", "v1").state, "interrupted");
	assert.equal(book.forInput("original").id, origin);
	assert.deepEqual(book.forInput("confirmation").tasks, ["confirmed-task"]);
	assert.deepEqual(book.list(), []);
	assert.equal(
		book.prepareDelivery({ ref: "file", digest: "v1" }, origin, false),
		undefined,
	);
});
