import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
	symlinkSync,
	realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	compileDelegation,
	continuationScope,
	withinBoundary,
	reserveDelegated,
} from "./task-grant.mjs";

function fixture(t) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "turn-grant-")));
	const cwd = join(home, "weixin-task-" + "a".repeat(24));
	mkdirSync(cwd);
	const db = new DatabaseSync(join(home, "herd.db"));
	t.after(() => {
		db.close();
		rmSync(home, { recursive: true, force: true });
	});
	db.exec(`CREATE TABLE tasks(id,cwd,profile_id,updated_at,stage,ended_at);
CREATE TABLE items(id,session_id,profile_id,cwd,state,risk,created_at,tool_call_json);
CREATE TABLE transcript(id INTEGER PRIMARY KEY,task_id,role,at,text);
CREATE TABLE owner_cards(view_json);
INSERT INTO transcript VALUES(7,'t','prompt','2026-01-01T10:00:00Z','first');
INSERT INTO owner_cards VALUES('{"itemId":"i","reason":"weixin: review required"}');`);
	db.prepare("INSERT INTO tasks VALUES('t',?,'pi','version','done',NULL)").run(
		cwd,
	);
	const file = "result.md",
		prompt = "next";
	const plan = compileDelegation("新建 result.md", {
		allow: true,
		names: [],
		create: [file],
	});
	const scope = (overrides = {}) =>
		continuationScope(home, "t", "version", { ...plan, turn: 7, ...overrides });
	const item = {
		id: "i",
		sessionId: "t",
		profileId: "pi",
		risk: "medium",
		cwd,
	};
	const start = () => {
		const b = { ...scope(), prompt, used: new Set() };
		db.exec(`UPDATE tasks SET stage='needs-owner';
 INSERT INTO transcript VALUES(8,'other','prompt','2026-01-01T10:00:01Z','unrelated');
 INSERT INTO transcript VALUES(9,'t','prompt','2026-01-01T10:00:02Z','next');`);
		db.prepare(
			"INSERT INTO items VALUES('i','t','pi',?,'open','medium','2026-01-01T10:00:03Z',?)",
		).run(
			cwd,
			JSON.stringify({
				kind: "edit",
				paths: [join(cwd, file)],
				rawInput: { path: file, content: "test" },
			}),
		);
		return b;
	};
	return {
		db,
		cwd,
		scope,
		start,
		check: (b) => withinBoundary(home, item, b),
		reserve: (b) => reserveDelegated(home, item, b),
	};
}

test("new continuation cannot inherit reads or target a different baseline", (t) => {
	const k = fixture(t);
	assert.equal(k.scope({ entries: [["old", "id"]] }), undefined);
	assert.equal(k.scope({ turn: undefined }), undefined);
	assert.equal(k.scope({ turn: 8 }), undefined);
	assert.equal(k.scope({ automatic: false }), undefined);
	k.db.exec("UPDATE tasks SET updated_at='other'");
	assert.equal(k.scope(), undefined);
});
test("new create grant matches exactly one successor despite interleaved tasks", (t) => {
	const k = fixture(t),
		b = k.start();
	assert.equal(k.check({ ...b, continuation: undefined }), false);
	assert.equal(k.check({ ...b, prompt: "first" }), false);
	assert.equal(k.check({ ...b, create: ["other.md"] }), false);
	assert.equal(k.check(b), true);
	assert.equal(k.reserve(b), true);
	assert.equal(k.reserve(b), false);
});
test("older item or later identical prompt cannot reuse a continuation grant", (t) => {
	const k = fixture(t),
		b = k.start();
	k.db.exec("UPDATE items SET created_at='2026-01-01T10:00:01Z'");
	assert.equal(k.check(b), false);
	k.db.exec(
		"UPDATE items SET created_at='2026-01-01T10:00:05Z'; INSERT INTO transcript VALUES(10,'t','prompt','2026-01-01T10:00:04Z','next')",
	);
	assert.equal(k.check(b), false);
});
for (const symlink of [true, false])
	test("refuse existing output, symlink=" + symlink, (t) => {
		const k = fixture(t),
			b = k.start(),
			path = join(k.cwd, "result.md");
		if (symlink) symlinkSync("absent", path);
		else writeFileSync(path, "prior");
		assert.equal(k.reserve(b), false);
	});
