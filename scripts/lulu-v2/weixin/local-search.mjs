import { filesHome } from "./native.mjs";
// Bounded read-only discovery. Paths come from the filesystem, never from model output.
import { homedir } from "node:os";
import { join, relative, basename, extname } from "node:path";
import { readdir, realpath, lstat, open } from "node:fs/promises";
import { constants } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const run = promisify(execFile);
const normalized = (s) =>
	s
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]/gu, "");
const skip = new Set([
	"node_modules",
	"dist",
	"release",
	"build",
	"vendor",
	"target",
	"__pycache__",
	"coverage",
	"venv",
	"DerivedData",
]);
const extensions =
	/\.(pdf|docx?|pptx?|xlsx?|md|txt|csv|rtf|pages|key|png|jpe?g|webp|heic|mov|mp4|m4a|mp3|wav|zip|rar|7z|numbers|epub|odt|ods|odp|tex|html)$/i;
export function day(date = new Date()) {
	return [
		date.getFullYear(),
		String(date.getMonth() + 1).padStart(2, "0"),
		String(date.getDate()).padStart(2, "0"),
	].join("-");
}
async function title(path) {
	if (process.platform !== "darwin" || extname(path).toLowerCase() !== ".pdf")
		return "";
	try {
		const { stdout } = await run(
			"/usr/bin/mdls",
			["-raw", "-name", "kMDItemTitle", path],
			{ timeout: 1500, maxBuffer: 4096 },
		);
		return stdout.includes("(null)") ? "" : stdout.trim().slice(0, 230);
	} catch {
		return "";
	}
}
export async function discover(
	home,
	{ terms = "", date = "", extension = "" },
	root = filesHome(),
	locations,
	nameFilter,
	{ list = readdir, now = Date.now } = {},
) {
	const keys = [
		...new Set(
			terms
				.split(/[,，;；|\s]+/u)
				.map(normalized)
				.filter((x) => x.length >= 2),
		),
	].slice(0, 16);
	const ext = normalized(extension);
	const files = [],
		queue = locations
			? [...locations]
			: [
					join(home, "weixin-workspace"),
					...["Desktop", "Documents", "Downloads"].map((n) => join(root, n)),
				];
	const scoped = locations?.length === 1;
	// The first directory listing can block on a macOS consent dialog.
	let stop = scoped ? Infinity : now() + 7000;
	let incomplete = false;
	let visited = 0;
	while (queue.length && visited < 10000 && now() < stop) {
		const dirs = queue.splice(0, 12);
		await Promise.all(
			dirs.map(async (dir) => {
				const first = scoped && dir === locations[0];
				if ((await realpath(dir).catch(() => null)) !== dir) {
					if (first) throw Error("目录不可用");
					incomplete = true;
					return;
				}
				visited++;
				const entries = await list(dir, { withFileTypes: true }).catch(error => {
					if (first) throw error;
					incomplete = true;
					return [];
				});
				if (first) stop = now() + 7000;
				for (const ent of entries) {
					const n = ent.name;
					if (
						n.startsWith(".") ||
						n.startsWith("~$") ||
						/[\p{Cc}\p{Cf}]/u.test(n)
					)
						continue;
					const path = join(dir, n);
					if (
						ent.isDirectory() &&
						!skip.has(n) &&
						!n.endsWith(".app") &&
						relative(root, path).split("/").length < 10
					)
						queue.push(path);
					if (ent.isFile() && extensions.test(n) && (!nameFilter || nameFilter(normalized(n),extname(n).slice(1).toLowerCase())) && files.length < 20000)
						files.push(path);
				}
			}),
		);
	}
	const rows = [];
	for (let i = 0; i < files.length && now() < stop; i += 64) {
		await Promise.all(
			files.slice(i, i + 64).map(async (path) => {
				const st = await lstat(path).catch(() => null);
				if (!st?.isFile() || st.nlink !== 1 || !st.size) return;
				const name = basename(path),
					kind = extname(name).slice(1).toLowerCase();
				const modified = day(st.mtime),
					created = day(st.birthtime);
				const dated = date === modified || date === created;
				const match = (s) =>
					keys.filter((k) => normalized(s).includes(k)).length;
				const score =
					match(name) * 9 +
					match(basename(join(path, ".."))) * 3 +
					(dated ? 12 : 0) +
					(ext === kind ? 4 : 0);
				rows.push({
					path,
					name,
					kind,
					modified,
					created,
					score,
					dated,
					st,
					match,
				});
			}),
		);
	}
	if (nameFilter && !rows.length && (incomplete || queue.length || now() >= stop))
		throw Object.assign(Error("检索未完成"), { code: "INCOMPLETE_SEARCH" });
	const sort = () =>
		rows.sort((a, b) => b.score - a.score || b.st.mtimeMs - a.st.mtimeMs);
	sort();
	const pdfs = nameFilter ? [] : rows.filter((r) => r.kind === "pdf").slice(0, 60);
	for (let i = 0; i < pdfs.length && now() < stop + 2400; i += 10) {
		await Promise.all(
			pdfs.slice(i, i + 10).map(async (r) => {
				r.title = await title(r.path);
				r.score += r.match(r.title) * 10;
			}),
		);
	}
	sort();
	return rows
		.filter((r) => r.score > (r.kind === ext ? 4 : 0))
		.slice(0, 14)
		.map(({ path, name, modified, created, title, st }) => ({
			path,
			st,
			info: {
				name,
				folder: basename(join(path, "..")),
				modified,
				created,
				title,
			},
		}));
}
export async function readMatch(
	{ path, st, info },
	maxBytes = 8 * 1024 * 1024,
) {
	if ((await realpath(path)) !== path || st.size > maxBytes)
		throw Error("unavailable");
	const fd = await open(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const check = async () => {
			const fresh = await fd.stat();
			if (
				!fresh.isFile() ||
				fresh.nlink !== 1 ||
				fresh.dev !== st.dev ||
				fresh.ino !== st.ino ||
				fresh.size !== st.size ||
				fresh.mtimeMs !== st.mtimeMs
			)
				throw Error("changed");
		};
		await check();
		const data = await fd.readFile();
		await check();
		return { name: info.name, data };
	} finally {
		await fd.close();
	}
}
