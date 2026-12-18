import { weixinDir } from "../../../apps/agentherd/packages/core/src/weixin-dir.ts";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { lstatSync, realpathSync, readdirSync } from "node:fs";

// Inspect the original tool input, never infer a capability from a rendered card.
export function inScope(call, cwd, base = homedir()) {
	try {
		const raw = call.rawInput;
		const roots = ["Desktop", "Documents", "Downloads"]
			.map((name) => join(base, name))
			.concat(cwd);
		function target(path) {
			if (!path || path.startsWith("-") || path.split("/").includes(".."))
				return false;
			const file = resolve(
				cwd,
				path.startsWith("~/") ? join(base, path.slice(2)) : path,
			);
			if (!roots.some((root) => file === root || file.startsWith(root + sep)))
				return false;
			if (realpathSync(file) !== file) return false;
			const st = lstatSync(file);
			return st.isDirectory() || (st.isFile() && st.nlink === 1);
		}
		if (call.kind === "read")
			return (
				!call.command &&
				call.paths.length === 1 &&
				raw.path === call.paths[0] &&
				target(raw.path)
			);
		if (
			call.kind === "edit" &&
			!call.command &&
			call.paths.length === 1 &&
			raw.path === call.paths[0] &&
			typeof raw.content === "string"
		) {
			const out = resolve(cwd, raw.path);
			return (
				Object.keys(raw).every((k) => ["path", "content"].includes(k)) &&
				realpathSync(cwd) === cwd &&
				/^[\p{L}\p{N}_ -]+\.(?:md|txt|csv|json|pptx|docx|pdf)$/iu.test(
					out.slice(cwd.length + 1),
				) &&
				out.startsWith(cwd + sep) &&
				!lstatSync(out, { throwIfNoEntry: false })
			);
		}
		if (
			call.kind !== "execute" ||
			raw.command !== call.command ||
			Object.keys(raw).some((k) => !["command", "timeout"].includes(k))
		)
			return false;
		let rest = call.command;
		if (!rest || rest.length > 1999 || /[\p{Cc}\p{Cf}]/u.test(rest))
			return false;
		const args = [];
		while (rest) {
			// BSD find date ranges use a standalone negation before the upper bound.
			if (args[0] === "find" && /^! +-newermt +/u.test(rest)) {
				args.push("!");
				rest = rest.slice(1).trimStart();
				continue;
			}
			const m =
				/^(?:"([\p{L}\p{N}_. /()+,@*?=:-]+)"|'([\p{L}\p{N}_. /()+,@*?=:-]+)'|((?:~\/)?[\p{L}\p{N}_./+,@=:-]+))(?: +|$)/u.exec(
					rest,
				);
			if (!m) return false;
			const token = m[1] ?? m[2] ?? m[3];
			if (token.startsWith("~") && !token.startsWith("~/")) return false;
			args.push(token);
			rest = rest.slice(m[0].length);
		}
		const op = args.shift();
		if (op === "mdls") {
			const fields = new Set([
				"kMDItemTitle",
				"kMDItemNumberOfPages",
				"kMDItemCreator",
			]);
			while (args.length > 1) {
				if (args.shift() !== "-name" || !fields.delete(args.shift()))
					return false;
			}
			return fields.size < 3 && args.length === 1 && target(args[0]);
		}
		if (op === "find") {
			let count = 0;
			while (args.length && args[0] !== "!" && target(args[0])) {
				args.shift();
				count++;
			}
			if (!count) return false;
			while (args.length) {
				if (args[0] === "!" && args[1] === "-newermt") args.shift();
				const flag = args.shift();
				if (["-print", "-o", "-a"].includes(flag)) continue;
				const v = args.shift();
				if (!v) return false;
				if (["-name", "-iname"].includes(flag)) continue;
				if (flag === "-type" && /^[df]$/.test(v)) continue;
				if (flag === "-maxdepth" && /^\d{1,2}$/.test(v)) continue;
				if (flag === "-newermt" && /^[\d :-]+$/.test(v)) continue;
				return false;
			}
			return true;
		}
		if (op === "ls" && /^-[alhtrS]+$/.test(args[0])) args.shift();
		if (
			op === "head" &&
			["-c", "-n"].includes(args[0]) &&
			/^\d{1,4}$/.test(args[1])
		)
			args.splice(0, 2);
		return (
			["ls", "head", "cat"].includes(op) && args.length === 1 && target(args[0])
		);
	} catch {
		return false;
	}
}

// A continuation may create new documents only. Snapshot the previous turn
// before the host accepts the versioned continuation, never after the RPC.
export function continuationScope(home, id, version, boundary) {
	let db;
	try {
		if (
			boundary?.automatic !== true ||
			boundary.entries.length ||
			!boundary.create.length
		)
			return;
		db = new DatabaseSync(join(home, "herd.db"), { readOnly: true });
		const saved = db
			.prepare(`SELECT t.cwd,e.id AS previous FROM tasks t JOIN transcript e ON e.task_id=t.id
 WHERE t.id=? AND t.updated_at=? AND t.profile_id='pi' AND t.stage='done' AND e.role='prompt'
 ORDER BY e.id DESC LIMIT 1`)
			.get(id, version);
		if (
			!saved ||
			!Number.isSafeInteger(saved.previous) ||
			!weixinDir(home, saved.cwd) ||
			saved.cwd === join(home, "weixin-workspace") ||
			realpathSync(saved.cwd) !== saved.cwd ||
			boundary.turn !== saved.previous
		)
			return;
		return { ...boundary, continuation: { id, ...saved } };
	} catch {
		return;
	} finally {
		db?.close();
	}
}
function original(home, item, prompt, continuation) {
	let db;
	try {
		const cwd = item.cwd;
		if (
			!cwd ||
			!weixinDir(home, cwd) ||
			item.profileId !== "pi" ||
			item.risk !== "medium"
		)
			return false;
		db = new DatabaseSync(join(home, "herd.db"), { readOnly: true });
		db.exec("BEGIN");
		const row = db
			.prepare(
				`SELECT i.tool_call_json AS tool${continuation ? ",i.created_at AS created" : ""} FROM items i JOIN tasks t ON t.id=i.session_id
			WHERE i.id=? AND i.session_id=? AND i.state='open' AND i.profile_id='pi' AND i.cwd=? AND i.risk='medium'
			AND t.cwd=i.cwd AND t.profile_id=i.profile_id AND t.stage='needs-owner' AND t.ended_at IS NULL AND EXISTS
			(SELECT 1 FROM owner_cards WHERE
             (json_extract(view_json,'$.itemId')=i.id AND json_extract(view_json,'$.reason')='weixin: review required')
             OR (json_extract(view_json,'$.kind')='item' AND json_extract(view_json,'$.final') IS NULL AND EXISTS
             (SELECT 1 FROM json_each(view_json,'$.lines') AS line WHERE json_extract(line.value,'$.itemId')=i.id
              AND json_extract(line.value,'$.final') IS NULL AND json_extract(line.value,'$.reason')='weixin: review required')))`,
			)
			.get(item.id, item.sessionId, cwd);
		if (
			continuation &&
			(!row ||
				continuation.id !== item.sessionId ||
				continuation.cwd !== cwd ||
				!prompt)
		)
			return false;
		if (prompt !== undefined) {
			const turns = db
				.prepare(
					"SELECT id,text,at FROM transcript WHERE task_id=? AND role='prompt' ORDER BY id DESC LIMIT 2",
				)
				.all(item.sessionId);
			if (turns[0]?.text !== prompt) return false;
			if (continuation) {
				if (
					turns[1]?.id !== continuation.previous ||
					!(Date.parse(row.created) >= Date.parse(turns[0].at))
				)
					return false;
			} else if (turns.length !== 1) return false;
		}
		return row && JSON.parse(row.tool);
	} catch {
		return false;
	} finally {
		db?.close();
	}
}

export function scoped(home, item) {
	const call = original(home, item);
	return !!call && inScope(call, item.cwd);
}

// A task grant in the supervisor is an immutable snapshot, never a parent directory wildcard.
function identity(path) {
	if (realpathSync(path) !== path) return;
	const st = lstatSync(path);
	if (st.isDirectory()) return "dir:" + st.dev + ":" + st.ino;
	if (st.isFile() && st.nlink === 1)
		return [st.dev, st.ino, st.size, st.ctimeMs].join(":");
}
function access(home, item) {
	const c = original(home, item);
	if (!c || !inScope(c, item.cwd)) return;
	let path;
	if (
		c.kind === "read" &&
		Object.keys(c.rawInput).every((k) =>
			["path", "offset", "limit"].includes(k),
		)
	)
		path = c.rawInput.path;
	else if (c.kind === "execute") {
		const m =
			/^(ls|head|cat)(?: +-[alhtrS]+)? +(?:"([^"]+)"|'([^']+)'|([^ '"*?]+))$/u.exec(
				c.command,
			);
		if (!m) return;
		path = m[2] || m[3] || m[4];
	}
	if (!path || /[\p{C}*?]/u.test(path)) return;
	const file = resolve(
		item.cwd,
		path.startsWith("~/") ? join(homedir(), path.slice(2)) : path,
	);
	const stamp = identity(file);
	if (!stamp) return;
	if (stamp.startsWith("dir:") && !c.command?.startsWith("ls ")) return;
	return { file, stamp };
}
export function readBoundary(home, item) {
	try {
		const a = access(home, item);
		if (!a) return;
		const { file, stamp } = a;
		const entries = [[file, stamp]];
		if (stamp.startsWith("dir:")) {
			if (
				["Desktop", "Downloads", "Documents"].some(
					(x) => file === join(homedir(), x),
				)
			)
				return;
			const names = readdirSync(file);
			if (names.length > 24) return;
			for (const name of names) {
				if (
					name.startsWith(".") ||
					!/[.](md|txt|log|csv|ts|js|mjs|json|pdf|docx)$/iu.test(name) ||
					/[\p{C}、]/u.test(name)
				)
					continue;
				const child = join(file, name),
					s = identity(child);
				if (s && !s.startsWith("dir:")) entries.push([child, s]);
			}
		}
		const names = entries
			.slice(1)
			.map(([path]) => path.slice(file.length + 1))
			.join("、");
		if (!names && stamp.startsWith("dir:")) return;
		const description =
			"仅读取" +
			file +
			(names ? " 的目录列表和这几份现有文件（" + names + "）" : "") +
			"。不含写入或其他目录，任务结束、重启或满 6 小时失效。";
		if (description.length > 430) return;
		return { entries, description };
	} catch {
		return;
	}
}
export function withinBoundary(home, item, boundary) {
	try {
		if (boundary.automatic) return delegated(home, item, boundary);
		const a = access(home, item);
		return (
			!!a &&
			boundary.entries.some(([path, s]) => a.file === path && a.stamp === s)
		);
	} catch {
		return false;
	}
}

// Never deserialize an executor-supplied grant. Derive a finite snapshot in the listener.
export function compileDelegation(owner, p) {
	try {
		if (
			p?.allow !== true ||
			!Array.isArray(p.names) ||
			!Array.isArray(p.create)
		)
			return;
		const entries = [],
			create = [...new Set(p.create)];
		const literal = (name) =>
			typeof name === "string" &&
			/^[\p{L}\p{N}_ -][\p{L}\p{N}_. -]{0,120}$/u.test(name) &&
			name.trim() === name &&
			!/(?:secret|token|credential|password|private.key|密钥|密码|凭据)/iu.test(
				name,
			);
		const mentioned = (name) =>
			owner
				.split(name)
				.some(
					(part, i, all) =>
						i < all.length - 1 &&
						!/[a-zA-Z0-9_.-]$/.test(part) &&
						!/^[-a-zA-Z0-9_.]/.test(all[i + 1]),
				);
		if (
			create.length > 4 ||
			create.some(
				(n) => !literal(n) || !mentioned(n) || !/[.](md|txt|csv)$/i.test(n),
			)
		)
			return;
		if (p.directory) {
			const dir = p.directory;
			if (
				typeof dir !== "string" ||
				!owner.includes(dir) ||
				realpathSync(dir) !== dir ||
				/[\p{C}]/u.test(dir) ||
				dir.includes("/.") ||
				!["Documents", "Downloads", "Desktop"].some((r) =>
					dir.startsWith(join(homedir(), r) + sep),
				)
			)
				return;
			let names = p.names;
			if (names.length) {
				if (p.extension || names.some((n) => !literal(n) || !mentioned(n)))
					return;
			} else {
				const ext = p.extension;
				if (
					typeof ext !== "string" ||
					!/^[a-z0-9]{1,10}$/i.test(ext) ||
					!mentioned(ext) ||
					!Number.isInteger(p.count) ||
					p.count < 1 ||
					p.count > 16
				)
					return;
				names = readdirSync(dir).filter((n) => n.endsWith("." + ext));
				if (names.length !== p.count) return;
			}
			if (!names.length || names.length > 16) return;
			for (const n of names) {
				if (
					!literal(n) ||
					!/[.](?:md|txt|csv|log|ts|js|mjs|py|json|swift|rs|go|java|css|html)$/i.test(
						n,
					)
				)
					return;
				const f = join(dir, n),
					s = identity(f);
				if (!s || s.startsWith("dir:") || lstatSync(f).size > 2097152) return;
				entries.push([f, s]);
			}
		} else if (p.names.length || p.extension || !create.length) return;
		return {
			automatic: true,
			entries,
			create,
			description:
				"仅限本轮指定的 " +
				entries.length +
				" 份输入和 " +
				create.length +
				" 份新文档",
		};
	} catch {
		return;
	}
}
function delegated(home, item, b, reserve = false) {
	if (
		!/^weixin-task-[a-f0-9]{24}$/.test(item.cwd.slice(home.length + 1)) ||
		realpathSync(item.cwd) !== item.cwd
	)
		return false;
	if (!b.prompt) return false;
	const c = original(home, item, b.prompt, b.continuation);
	if (!c) return false;
	const raw = c.rawInput;
	if (c.kind === "read")
		return (
			inScope(c, item.cwd) &&
			Object.keys(raw).every((k) => ["path", "offset", "limit"].includes(k)) &&
			b.entries.some(([path, s]) => path === raw.path && identity(path) === s)
		);
	if (
		c.kind !== "edit" ||
		typeof raw.content !== "string" ||
		raw.content.length > 200000 ||
		// AgentHerd stores long strings as a prefix and original character count.
		Number(/… \((\d+) chars\)$/.exec(raw.content)?.[1] || 0) > 200000 ||
		c.paths?.length !== 1
	)
		return false;
	// Pi preserves the relative write argument, AgentHerd displays an absolute path.
	const n = b.create.find((n) =>
		[n, "./" + n, join(item.cwd, n)].includes(raw.path),
	);
	if (!n || b.used.has(n)) return false;
	const path = join(item.cwd, n);
	if (c.paths[0] !== path && c.paths[0] !== raw.path) return false;
	if (!inScope({ ...c, paths: [path], rawInput: { ...raw, path } }, item.cwd))
		return false;
	if (reserve) b.used.add(n);
	return true;
}
export function reserveDelegated(home, item, b) {
	try {
		return b.automatic === true && delegated(home, item, b, true);
	} catch {
		return false;
	}
}
