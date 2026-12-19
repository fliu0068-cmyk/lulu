import { portraits, isPortrait, place } from "../weixin/portrait.mjs";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readdir, lstat, realpath, mkdir, writeFile } from "node:fs/promises";
import { join, dirname, basename, extname } from "node:path";
import { filesHome as homedir, bundled } from "../weixin/native.mjs";
import { execFile } from "node:child_process";
import { wx } from "./engine.mjs";
const { discover, readMatch } = await import(wx + "/local-search.mjs");
const { receive, extract: extractMedia } = await import(wx + "/media.mjs");
const max = 8 * 1024 * 1024;
const fileExtension =
	/\.(pdf|docx?|pptx?|xlsx?|md|txt|csv|rtf|png|jpe?g|webp|json)(?![a-z0-9])/iu;
const safeName = (n) =>
	typeof n === "string" &&
	n.length <= 160 &&
	/^[^./\\\p{C}][^/\\\p{C}]*$/u.test(n) &&
	fileExtension.exec(extname(n))?.[0] === extname(n);

export function changesDelivery(text) {
	const command = text.replace(/^(?:请|麻烦)/u, "");
	return (
		/^(?:把)?(?:附件|文件)(?:改发|改成|换成|换一份)|^换个文件/u.test(command) ||
		(/^(?:改发|改成|换成|换一份)/u.test(command) && fileExtension.test(command))
	);
}

// The classifier can interpret consent, but a conflicting filename vetoes it.
export function matchesDelivery(text, chosen, options, adjacent, files) {
	const tokens = text.split(/[\s「」“”，。！、：]+/u);
	const named = options.filter((o) => {
		if (o.op !== "delivery" || !o.name) return false;
		if (tokens.includes(o.name)) return true;
		const index = text.indexOf(o.name);
		if (index < 0) return false;
		const boundary = /[a-z0-9_.-]/iu;
		return (
			!boundary.test(text[index - 1] ?? "") &&
			!boundary.test(text[index + o.name.length] ?? "")
		);
	});
	if (named.length)
		return (
			named.length === 1 &&
			named[0].nonce === chosen.nonce &&
			!fileExtension.test(text.replaceAll(chosen.name, ""))
		);
	if (fileExtension.test(text)) return false;
	if (adjacent) return true;
	if (options.length !== 1 || !chosen.name) return false;
	const stem = (name) => name.slice(0, -extname(name).length);
	const target = stem(chosen.name);
	return (
		target.length >= 2 &&
		tokens.includes(target) &&
		files.list().filter((f) => stem(f.name) === target).length === 1
	);
}
const hash = (b) => createHash("sha256").update(b).digest("hex");
async function extract(data, name) {
	const ext = extname(name).toLowerCase();
	if ([".txt", ".md", ".csv", ".json"].includes(ext))
		return new TextDecoder("utf-8", { fatal: true }).decode(data);
	if ([".docx", ".png", ".jpg", ".jpeg", ".webp"].includes(ext))
		return extractMedia(data, ext);
	if (ext !== ".pdf") throw Error("目前仅支持提取文本和 PDF 正文");
	return new Promise((ok, fail) => {
		const child = execFile(
			bundled("pdf") ?? "/opt/homebrew/bin/pdftotext",
			["-f", "1", "-l", "40", "-", "-"],
			{ timeout: 6500, maxBuffer: 2 * 1024 * 1024 },
			(e, s) => (e ? fail(Error("PDF 文字提取失败")) : ok(s)),
		);
		child.stdin.on("error", () => {});
		child.stdin.end(data);
	});
}
export function artifacts({
	db,
	home,
	lab,
	binding,
	now,
	root = homedir(),
	valid,
	snapshot,
	clean,
}) {
	const local = join(lab, "outputs-" + binding);
	const roots = {
		downloads: join(root, "Downloads"),
		documents: join(root, "Documents"),
		desktop: join(root, "Desktop"),
	};
	db.exec(
		"CREATE TABLE IF NOT EXISTS artifacts(ref TEXT PRIMARY KEY, expires INTEGER, record TEXT)",
	);
	function list() {
		db.prepare("DELETE FROM artifacts WHERE expires<=?").run(now());
		return db
			.prepare("SELECT ref, record FROM artifacts ORDER BY rowid DESC LIMIT 60")
			.all()
			.map((r) => ({ ...JSON.parse(r.record), ref: r.ref }));
	}
	function info(r) {
		return {
			ref: r.ref,
			name: r.name,
			location: r.folder,
			source: r.scope,
			bytes: r.st.size,
			modified: new Date(r.st.mtimeMs).toISOString(),
			task: r.number,
		};
	}
	async function taskFolder(t) {
		if (!t || t.stage !== "done" || t.waiting)
			throw Error("请等原任务完成后再取件");
		const d = new DatabaseSync(join(home, "herd.db"), { readOnly: true });
		try {
			const row = d
				.prepare(
					"SELECT cwd FROM tasks WHERE id=? AND stage=? AND updated_at=?",
				)
				.get(t.id, "done", t.updatedAt);
			if (
				!row ||
				dirname(row.cwd) !== home ||
				!/^weixin-task-[a-f0-9]{24}$/.test(basename(row.cwd)) ||
				(await realpath(row.cwd)) !== row.cwd
			)
				throw Error("没有可验证的独立任务目录");
			return row.cwd;
		} finally {
			d.close();
		}
	}
	async function register(path, scope, t, expected) {
		if (!safeName(basename(path)) || (await realpath(path)) !== path) return;
		const st = await lstat(path);
		if (!st.isFile() || st.nlink !== 1 || !st.size || st.size > max) return;
		const record = {
			path,
			scope,
			name: basename(path),
			folder:
				scope === "task"
					? "#" + t.n
					: scope === "generated"
						? "本次生成"
						: basename(dirname(path)),
			st: {
				size: st.size,
				dev: st.dev,
				ino: st.ino,
				mtimeMs: st.mtimeMs,
				ctimeMs: st.ctimeMs,
			},
			id: t?.id,
			version: t?.updatedAt,
			number: t?.n,
			expected,
		};
		const json = JSON.stringify(record),
			ref = hash(binding + json).slice(0, 20);
		db.prepare("INSERT OR REPLACE INTO artifacts VALUES(?,?,?)").run(
			ref,
			now() + 3600000,
			json,
		);
		return info({ ...record, ref });
	}
	async function browse({ scope, folder = "", page = 1 }) {
		if (
			!Object.hasOwn(roots, scope) ||
			typeof folder !== "string" ||
			folder.length > 400 ||
			folder.startsWith("/") ||
			folder.split("/").some((x) => x.startsWith(".") || x.includes("\\")) ||
			!Number.isSafeInteger(page) ||
			page < 1 ||
			page > 100
		)
			throw Error("scope");
		const path = join(roots[scope], folder);
		if ((await realpath(path)) !== path) throw Error("scope");
		const rows = (await readdir(path, { withFileTypes: true }))
			.filter(
				(d) =>
					!d.name.startsWith(".") &&
					!/[\p{C}]/u.test(d.name) &&
					clean(d.name) === d.name &&
					(d.isDirectory() || (safeName(d.name) && d.isFile())),
			)
			.sort((a, b) => a.name.localeCompare(b.name));
		if ((await realpath(path)) !== path || !(await valid()))
			throw Error("changed");
		return {
			page,
			partial: true,
			entries: rows
				.slice((page - 1) * 24, page * 24)
				.map((d) => ({ name: d.name, directory: d.isDirectory() })),
			more: rows.length > page * 24,
		};
	}
	async function search({
		scope,
		terms,
		date = "",
		extension = "",
		folder = "",
	}, portraitRequest = "", required) {
		if (
			!Object.hasOwn(roots, scope) ||
			typeof folder !== "string" ||
			folder.split("/").some((x) => x.startsWith(".") || x.includes("\\")) ||
			folder.startsWith("/")
		)
			throw Error("目录超出可检索范围");
		const dir = join(roots[scope], folder);
		if ((await realpath(dir)) !== dir) throw Error("目录不可用");
    if (portraitRequest && isPortrait(portraitRequest) && !folder && !date &&
        (!extension || /^(png|jpe?g|webp)$/i.test(extension))) {
      const where={downloads:"下载",documents:"文稿",desktop:"桌面"}[scope];
      const requestedPlace=place(portraitRequest);
      if (requestedPlace && requestedPlace!==where) throw Error("scope");
      const color=portraitRequest.match(/([白蓝红])色?底/u)?.[1];
      const result=await portraits(home,where,root);
      const hits=[];
      if(!(await valid())) throw Error("binding");
      for(const row of result.hits) {
        if(color && row.color!==color) continue;
        if(extension && extname(row.path).toLowerCase()!=="."+extension.toLowerCase()) continue;
        const item=await register(row.path,scope).catch(()=>null);
        if(item) hits.push({...item,background:row.color});
        if(hits.length>=8) break;
      }
      if(hits.length || color) return {scope,hits,coverage:"本机缩略图候选，不能确认身份或精确尺寸，可能遗漏。"};
    }
		const filter = required && ((name,ext) =>
      required.every(part=>name.includes(part)) && (!extension || extension===ext ||
        (["ppt","doc","xls"].includes(extension) && ext===extension+"x")));
    const rows = await discover(home, { terms, date, extension }, root, [dir], filter);
		const hits = [];
		for (const row of rows) {
			if (clean(row.info.name)!==row.info.name || clean(row.info.folder)!==row.info.folder) continue;
			const hit = await register(row.path, scope).catch(() => null);
			if (hit) hits.push(hit);
      else if (row.st.size > max && safeName(row.info.name) && (await realpath(row.path).catch(()=>null))===row.path)
        hits.push({name:row.info.name,bytes:row.st.size,modified:row.info.modified,location:row.info.folder,
          limitation:"超过 8 MiB，仅显示文件信息，无法通过微信回传。"});
		}
		return {
			scope,
			folder,
			hits,
			coverage: "限时检索，按相关性最多14个，不代表完整目录",
		};
	}
	async function outputs(t) {
		const dir = await taskFolder(t),
			files = [];
		for (const n of (await readdir(dir)).slice(0, 100)) {
			const hit = await register(join(dir, n), "task", t).catch(() => null);
			if (hit) files.push(hit);
		}
		return files;
	}
	async function create({ name, content }) {
		if (
			!safeName(name) ||
			![".txt", ".md", ".csv"].includes(extname(name).toLowerCase()) ||
			typeof content !== "string" ||
			!content.trim() ||
			content.length > 40000 ||
			clean(content) !== content
		)
			throw Error("文件名或内容不适合保存");
		await mkdir(local, { recursive: true, mode: 0o700 });
		if ((await realpath(local)) !== local) throw Error("目录变化");
		const dir = join(local, randomUUID());
		await mkdir(dir, { mode: 0o700 });
		const path = join(dir, name);
		await writeFile(path, content, { flag: "wx", mode: 0o600 });
		return register(path, "generated", null, hash(content));
	}
	async function file(ref, expected) {
		const r = list().find((x) => x.ref === ref);
		if (!r || !(await valid())) throw Error("文件引用已失效");
		if (r.id) {
			const t = (await snapshot()).find((x) => x.id === r.id);
			if (
				!t ||
				t.updatedAt !== r.version ||
				(await taskFolder(t)) !== dirname(r.path)
			)
				throw Error("原任务已变化");
		}
		if ((await lstat(r.path)).ctimeMs !== r.st.ctimeMs)
			throw Error("文件已变化");
		const f = await readMatch({ ...r, info: { name: r.name } });
		const digest = hash(f.data);
		if (
			(expected && digest !== expected) ||
			(r.expected && r.expected !== digest)
		)
			throw Error("文件内容已变化");
		return { ...f, digest, info: info(r) };
	}
	async function read(ref, page = 1) {
		const f = await file(ref);
		const body = await extract(f.data, f.name);
		if (!Number.isSafeInteger(page) || page < 1 || page > 500)
			throw Error("页码不合适");
		return {
			...f.info,
			page,
			excerpt: clean(body.slice((page - 1) * 4000, page * 4000)),
			more: body.length > page * 4000,
			limit: "PDF 仅提取前40页",
		};
	}
	async function ingest(item) {
		let name;
		const status = await receive(home, item, valid, fetch, (n) => {
			name = n;
		});
		if (!name) return status;
		const info = await register(
			join(home, "weixin-workspace", name),
			"received",
		);
		return info ? "收到附件了，已经保存在电脑上。你想怎么处理？" : status;
	}
	return {
		ingest,
		browse,
		list: () => list().map(info),
		create,
		search,
		outputs,
		file,
		read,
	};
}
