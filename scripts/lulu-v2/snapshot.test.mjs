import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
	mkdtempSync,
	mkdirSync,
	existsSync,
	rmSync,
	appendFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshot } from "./snapshot.mjs";
test("backup and restore isolated WAL databases, exclude credentials and reject damaged snapshots", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "lulu-snapshot-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const src = join(root, "profile"),
		dest = join(root, "backup"),
		copy = join(root, "copy");
	const id = "b".repeat(64);
	mkdirSync(join(src, "shared-notes", id), { recursive: true });
	mkdirSync(join(src, "goals"));
	writeFileSync(join(src, "secrets.json"), "not included");
	for (const name of [
		"herd.db",
		"goals/goals.sqlite",
		"shared-notes/" + id + "/shared.sqlite",
	]) {
		const db = new DatabaseSync(join(src, name));
		t.after(() => db.close());
		db.exec(
			"PRAGMA journal_mode=WAL;CREATE TABLE test(n);INSERT INTO test VALUES(21)",
		);
	}
	assert.equal(await snapshot("backup", src, dest), 3);
	assert.equal(await snapshot("verify", dest), 3);
	assert.equal(existsSync(join(dest, "secrets.json")), false);
	await assert.rejects(snapshot("restore", dest, src));
	assert.equal(await snapshot("restore", dest, copy), 3);
	const db = new DatabaseSync(join(copy, "herd.db"));
	assert.equal(db.prepare("SELECT n FROM test").get().n, 21);
	db.close();
	appendFileSync(join(dest, "herd.db"), "changed");
	await assert.rejects(snapshot("restore", dest, join(root, "bad")), /摘要/);
	assert.equal(existsSync(join(root, "bad")), false);
});
