import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join, basename, relative } from "node:path";
import { lstat, readdir, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const skip =
	/^(?:node_modules|dist|release|build|vendor|target|__pycache__|coverage|venv|DerivedData)$|\.(?:app|framework|bundle)$/i;
export const isPortrait = (t) =>
	/证件照|证件相|寸照|登记照|报名照|证件用的照片|证件照片/u.test(t);
export const asksAbility = (t) =>
	/为什么|为啥|只能|能不能|可以.*吗|会不会|哪些|能力|怎么找|怎么搜|能看|能搜|能查|能识别|能辨认|范围|支持|能.*吗|找不到|没找到|不准确/u.test(
		t,
	);
export const ability =
	"下载文件夹也能查。找证件照时，我可以在 Mac 上看图片缩略图，按竖版比例、单人居中和背景色筛选，不需要知道文件名。我不能确认照片里的人就是你，也看不到没下载到本机的原图。";
export function place(t) {
	if (/downloads?|下载(?:目录|文件夹|里|中|下)?/iu.test(t)) return "下载";
	if (/桌面|desktop/iu.test(t)) return "桌面";
	if (/文稿|documents/iu.test(t)) return "文稿";
	return "";
}
export async function portraits(home, where = "", root = homedir()) {
	const dirs = {
		下载: join(root, "Downloads"),
		桌面: join(root, "Desktop"),
		文稿: join(root, "Documents"),
		微信工作目录: join(home, "weixin-workspace"),
	};
	const queue = where ? [dirs[where]] : Object.values(dirs);
	const paths = [];
	let failed = 0,
		n = 0;
	const until = Date.now() + 6000;
	while (
		queue.length &&
		n < 12000 &&
		paths.length < 12000 &&
		Date.now() < until
	) {
		await Promise.all(
			queue.splice(0, 16).map(async (dir) => {
				n++;
				if ((await realpath(dir).catch(() => null)) !== dir) {
					failed++;
					return;
				}
				const entries = await readdir(dir, { withFileTypes: true }).catch(
					() => {
						failed++;
						return [];
					},
				);
				for (const e of entries) {
					if (e.name.startsWith(".") || /[\p{Cc}\p{Cf}]/u.test(e.name))
						continue;
					const path = join(dir, e.name);
					if (
						e.isDirectory() &&
						!skip.test(e.name) &&
						relative(root, path).split("/").length < 10
					)
						queue.push(path);
					if (
						e.isFile() &&
						/\.(?:jpe?g|png|heic|webp|tiff?|bmp|avif)$/i.test(e.name)
					)
						paths.push(path);
				}
			}),
		);
	}
	const weight = (p) =>
		(/证件|寸照|报名照|登记照|headshot|passport/i.test(p) ? 100 : 0) +
		(/\.jpe?g$/i.test(p) ? 10 : 0) -
		p.split("/").length;
	paths.sort((a, b) => weight(b) - weight(a));
	const rows = [];
	for (let i = 0; i < Math.min(paths.length, 6000); i += 64) {
		const batch = await Promise.all(
			paths.slice(i, i + 64).map(async (path) => {
				const st = await lstat(path).catch(() => null);
				if (
					!st?.isFile() ||
					st.nlink !== 1 ||
					!st.size ||
					st.size > 64 * 1024 * 1024
				)
					return;
				return { path, st, info: { name: basename(path) } };
			}),
		);
		rows.push(...batch.filter(Boolean));
	}
	const result = await new Promise((resolve, reject) => {
		const child = execFile(
			"/usr/bin/swift",
			[fileURLToPath(new URL("./portrait.swift", import.meta.url))],
			{ timeout: 40000, maxBuffer: 2000000 },
			(err, out) => {
				if (err) return reject(err);
				try {
					resolve(JSON.parse(out));
				} catch (e) {
					reject(e);
				}
			},
		);
		child.stdin.on("error", () => {});
		child.stdin.end(JSON.stringify(rows.map((r) => r.path)));
	});
	const hits = result.hits
		.map((hit) => ({ ...rows[hit.index], ...hit }))
		.sort((a, b) => b.score - a.score || weight(b.path) - weight(a.path));
	return {
		hits,
		single: result.single,
		centered: result.centered,
		tested: result.tested,
		checked: result.checked,
		partial: !!(
			failed ||
			queue.length ||
			result.checked < paths.length ||
			result.unreadable
		),
		unreadable: result.unreadable,
	};
}

export function photoDialog(home, opts, read) {
	const { now = Date.now, valid } = opts;
	let state;
	function clear() {
		state = undefined;
	}
	function show(s, lead = "") {
		const rows = s.result.hits.filter((h) => !s.color || h.color === s.color);
		s.sent = undefined;
		s.listed = false;
		s.visible = rows.slice(s.offset, s.offset + 3);
		const { checked, partial, unreadable } = s.result;
		const start =
			lead +
			"我在" +
			(s.where || "四个目录") +
			"检查了 " +
			checked +
			" 张图片。" +
			(partial ? "有些图片未检查完或无法读取。" : "");
		if (!s.visible.length)
			return (
				start +
				(s.color
					? "没筛到符合" + s.color + "底条件的图片。"
					: "没找到能判断为证件照的单人正面照片。") +
				(unreadable ? "有 " + unreadable + " 张无法识别。" : "") +
				"如果是拼版或扫描件，单人筛选可能会漏掉。"
			);
		if (rows.every((h) => !h.face && h.score <= 2) && !s.color && !s.expand)
			return (
				start +
				"有 " +
				rows.length +
				" 张比例和背景相近，但没检测到符合条件的单人像。仅凭这些特征容易把白底文档当成证件照，所以我没发图。你可以说「看看候选」或告诉我背景色。"
			);
		s.listed = true;
		const list = s.visible
			.map(
				(h, i) =>
					i +
					1 +
					"．" +
					h.info.name +
					" · " +
					h.size +
					(h.color ? " · 疑似" + h.color + "底" : "") +
					(h.face ? " · 单人居中" : " · 未确认人像"),
			)
			.join("\n");
		const why = rows.some((h) => h.face)
			? "这些照片的构图比较接近，无法核实人物身份。"
			: "只匹配到尺寸或背景相近的图片，没检测到符合条件的单人像，不能确定是证件照。";
		return (
			start +
			why +
			"\n" +
			list +
			"\n可以说「发第二张给我」或补充背景色。" +
			(rows.length > s.offset + 3 ? "还可以说「下一组」。" : "")
		);
	}
	async function search(s, lead = "") {
		if (!(await valid())) return "连接已变化，未搜索。";
		state = undefined;
		try {
			const result = await (opts.photoSearch ?? portraits)(home, s.where);
			if (!(await valid())) return "连接已变化，未返回照片。";
			opts.lookupLog?.(
				"证件照筛选完成，检查 " +
					result.checked +
					"，候选 " +
					result.hits.length +
					"。",
			);
			state = { ...s, result, offset: 0, until: now() + 300000 };
			const eligible = result.hits.filter(
				(h) => (!s.color || h.color === s.color) && h.face && h.score >= 11,
			);
			if (
				s.send &&
				eligible.length === 1 &&
				result.hits.filter((h) => h.face).length === 1 &&
				!result.partial
			) {
				const file = await read(eligible[0], 64 * 1024 * 1024);
				if (!(await valid())) return "连接已变化，没有发送。";
				state = undefined;
				return {
					...file,
					lookupResult: "找到一张符合条件的图片，文件名是 " + file.name,
				};
			}
			return show(state, lead);
		} catch {
			clear();
			return "这次没能完成本机图片检查，不能判断照片是否存在。我没有发送任何图片。";
		}
	}
	async function follow(t, at) {
		t = t.trim();
		if (state && now() >= state.until) clear();
		const s = state;
		if (/^(?:取消|算了|停止查找|不用了|撤销授权|清空|\/清空)$/u.test(t)) {
			clear();
			return;
		}
		const where = place(t);
		const color = t.match(/([白蓝红])(?:色)?底/u)?.[1];
		const question = asksAbility(t);
		if (!s) {
			if (
				/^(你)?(到底)?(能|可以|会)(在哪|去哪里|在哪里|搜索哪些|查哪些|搜哪些|找哪些)/.test(
					t,
				) &&
				/文件|目录|位置|查找/.test(t)
			)
				return (
					"我可以搜索桌面、文稿、下载和微信工作目录。普通文档按文件名、日期和 PDF 标题筛选。" +
					ability
				);

			if (
				(isPortrait(t) || /找文件|搜索文件|只能在这里找|只能在哪/.test(t)) &&
				question &&
				!/^(?:帮我|请帮我)/.test(t)
			)
				return (
					"我能查桌面、文稿、下载和微信工作目录。" +
					ability +
					"如果文件在别处，需要你告诉我具体位置。"
				);
			return;
		}
		const pick = t.match(
			/^(?:请|帮我)?(?:把)?(?:发给我|发我|发|发送)?第?([123一二三])(?:个|张|份)(?:发给我|发我|给我|发过来|发到微信)?[。！!]?$/u,
		);
		if (pick) {
			const h =
				s.visible[Number(pick[1]) - 1] ?? s.visible["一二三".indexOf(pick[1])];
			if (!h || !s.listed) return "这一组没有这张图片。";
			if (!/发/.test(t))
				return (
					h.info.name +
					" 在 " +
					h.path +
					"。想看原图可以说「发第" +
					pick[1] +
					"张给我」。"
				);
			if (
				!s.listed ||
				!s.sent ||
				!Number.isSafeInteger(at) ||
				at <= s.sent ||
				at > now() ||
				!(await valid())
			)
				return "这组候选已失效，没有发送。";
			clear();
			try {
				const file = await read(h, 64 * 1024 * 1024);
				if (await valid()) return { ...file, lookupResult: h.info.name };
			} catch {}
			return "文件或连接有变化，没有发送。";
		}
		if (/^(看看候选|查看候选|看看图片|列出来|给我看看候选)[。！!]?$/u.test(t)) {
			s.expand = true;
			return show(s);
		}
		if (/^(下一组|换一组|再看三张)[。！!]?$/u.test(t)) {
			if (
				s.result.hits.filter((h) => !s.color || h.color === s.color).length <=
				s.offset + 3
			)
				return "已经看完这组候选了。";
			s.offset += 3;
			return show(s);
		}
		if (
			!isPortrait(t) &&
			/论文|简历|文档|合同|表格|报告|视频|发票|\.pdf|\.docx/i.test(t)
		) {
			clear();
			return;
		}
		if (
			(where ||
				color ||
				(question &&
					/找|搜|查|照片|图|文件|目录|能力|范围|这里|为什么|为啥/.test(t)) ||
				isPortrait(t)) &&
			!/删除|修改|移动|复制|联网/.test(t)
		) {
			if (!(await valid())) {
				clear();
				return "连接发生了变化。";
			}
			const lead = question ? ability + "\n" : "";
			if (color) {
				s.color = color;
				s.offset = 0;
			}
			if (where && where !== s.where) {
				if (s.initial && where !== s.initial) {
					clear();
					return;
				}
				return search({ ...s, where, send: false }, lead);
			}
			if (question)
				return (
					lead +
					"这次检查了 " +
					s.result.checked +
					" 张图片。" +
					(s.result.hits.some((h) => h.face)
						? "有单人照片，但我不能判断哪张是你。"
						: "没有识别到符合条件的单人像，所以没有直接发送。")
				);
			if (color) return show(s);
			return (
				"刚才查过" +
				(s.where || "四个目录") +
				"了。" +
				(s.result.hits.length
					? "可以按编号选图，或者告诉我背景色。"
					: "没有明确匹配，可能是多人排版、扫描件或裁剪比例不同。")
			);
		}
		clear();
	}
	return {
		clear,
		follow,
		search,
		delivered(msg) {
			if (
				state &&
				typeof msg === "string" &&
				msg.includes("我在" + (state.where || "四个目录") + "检查了")
			)
				state.sent = now();
		},
	};
}
