// Database snapshots only. Never copy credentials, login records or executable files.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	readFile,
	readdir,
	rm,
	writeFile,
} from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
const allowed =
	/^(?:herd\.db|goals\/goals\.sqlite|shared-notes\/[0-9a-f]{64}\/shared\.sqlite)$/u;
async function fileAt(root, relative) {
	if (!allowed.test(relative)) throw Error("不支持的数据库路径");
	let path = root;
	for (const part of relative.split("/")) {
		path = join(path, part);
		const info = await lstat(path);
		if (info.isSymbolicLink()) throw Error("不接受链接");
	}
	const info = await lstat(path);
	if (!info.isFile() || info.nlink !== 1) throw Error("需要独立数据库文件");
	return path;
}
async function digest(path) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}
function check(path) {
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		const rows = db.prepare("PRAGMA integrity_check").all();
		if (rows.length !== 1 || rows[0].integrity_check !== "ok")
			throw Error("数据库未通过完整性校验");
	} finally {
		db.close();
	}
}
async function exists(path) {
	try {
		return await lstat(path);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
}
async function databases(root) {
	const names = ["herd.db"];
	for (const dir of ["goals", "shared-notes"]) {
		const info = await exists(join(root, dir));
		if (!info) continue;
		if (!info.isDirectory()) throw Error("目录无效");
		if (dir === "goals") {
			if (await exists(join(root, dir, "goals.sqlite")))
				names.push("goals/goals.sqlite");
		} else
			for (const id of await readdir(join(root, dir))) {
				if (/^[0-9a-f]{64}$/u.test(id))
					names.push("shared-notes/" + id + "/shared.sqlite");
			}
	}
	return names;
}
export async function snapshot(mode, source, dest) {
	if (
		!["backup", "restore", "verify"].includes(mode) ||
		!source ||
		(mode !== "verify" && !dest)
	)
		throw Error(
			"用法：snapshot.mjs backup|restore 来源目录 新目录，或 verify 备份目录",
		);
	if (!(await lstat(source)).isDirectory()) throw Error("需要来源目录");
	const root = resolve(source);
	let names, manifest;
	if (mode === "backup") names = await databases(root);
	else {
		const path = join(root, "snapshot.json");
		if (!(await lstat(path)).isFile()) throw Error("清单无效");
		manifest = JSON.parse(await readFile(path, "utf8"));
		if (manifest.version !== 1 || !manifest.files?.["herd.db"])
			throw Error("清单无效");
		names = Object.keys(manifest.files);
		for (const name of names) {
			const src = await fileAt(root, name);
			if ((await digest(src)) !== manifest.files[name])
				throw Error("备份摘要不一致");
			check(src);
		}
		if (mode === "verify") return names.length;
	}
	const out = resolve(dest);
	await mkdir(out, { mode: 0o700 });
	try {
		const files = {};
		for (const name of names) {
			const src = await fileAt(root, name),
				target = join(out, name);
			await mkdir(dirname(target), { recursive: true, mode: 0o700 });
			if (mode === "backup") {
				const db = new DatabaseSync(src, { readOnly: true });
				try {
					await backup(db, target);
				} finally {
					db.close();
				}
			} else await copyFile(src, target);
			await chmod(target, 0o600);
			check(target);
			files[name] = await digest(target);
			if (manifest && files[name] !== manifest.files[name])
				throw Error("恢复校验失败");
		}
		if (mode === "backup")
			await writeFile(
				join(out, "snapshot.json"),
				JSON.stringify({ version: 1, files }, null, 2),
				{ mode: 0o600, flag: "wx" },
			);
		return names.length;
	} catch (error) {
		await rm(out, { recursive: true, force: true });
		throw error;
	}
}
if (import.meta.main)
	console.log("已校验数据库", await snapshot(...process.argv.slice(2)));
