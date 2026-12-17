import { decision } from "./consent.mjs";
import { modelProblem } from "./usage.mjs";
// Only files produced by Lulu and explicitly registered are revision candidates.
// Index references are local to one binding profile. Content stays in the PPTX.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { workFiles } from "../../../apps/agentherd/packages/host/src/lulu-workspace.ts";
const hash = (data) => createHash("sha256").update(data).digest("hex");
const index = (home) => join(home, "paper-versions.json");
function versions(home) {
	try {
		const list = JSON.parse(readFileSync(index(home), "utf8"));
		if (
			!Array.isArray(list) ||
			!list.every(
				(v) =>
					typeof v.name === "string" &&
					v.name.endsWith(".pptx") &&
					typeof v.source === "string" &&
					typeof v.digest === "string" &&
					Number.isInteger(v.version),
			)
		)
			throw Error("index");
		return list;
	} catch (e) {
		if (e.code === "ENOENT") return [];
		throw e;
	}
}
export function recordDeck(home, file, source, parent) {
	const list = versions(home);
	if (parent && parent.digest !== list[0]?.digest) throw Error("changed");
	const item = {
		name: file.name,
		source,
		series: parent?.series ?? randomUUID(),
		digest: hash(file.data),
		version: parent ? parent.version + 1 : 1,
	};
	const temp = index(home) + "." + randomUUID();
	writeFileSync(temp, JSON.stringify([item, ...list].slice(0, 20)), {
		flag: "wx",
		mode: 0o600,
	});
	renameSync(temp, index(home));
}
function load(home, item) {
	const data = workFiles(home).read(item.name);
	if (hash(data) !== item.digest) throw Error("changed");
	return { name: item.name, data };
}
export async function readRows(data) {
	const { default: JSZip } = await import("jszip");
	const zip = await JSZip.loadAsync(data, { checkCRC32: true });
	const rows = [];
	for (let i = 1; i <= 6; i++) {
		const xml = await zip.file("ppt/slides/slide" + i + ".xml").async("string");
		const texts = Array.from(xml.matchAll(/<a:t>([^<]*)<\/a:t>/gu), (m) =>
			m[1]
				.replaceAll("&lt;", "<")
				.replaceAll("&gt;", ">")
				.replaceAll("&quot;", '"')
				.replaceAll("&apos;", "'")
				.replaceAll("&amp;", "&"),
		);
		if (texts.length !== (i === 1 ? 3 : 4)) throw Error("format");
		rows.push(texts.slice(0, 3));
	}
	return rows;
}
// A named resend must resolve to one series, even when several papers share a keyword.
const versionPattern =
	/上一版|原版|最新版|第\s*([零一二三四五六七八九十两\d]+)\s*版|(?<![a-z\d])v(\d+)\b/giu;
function versionNumber(value) {
	if (/^\d+$/u.test(value)) return Number(value);
	const digit = (n) => "零一二三四五六七八九".indexOf(n.replace("两", "二"));
	const match = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/u.exec(
		value,
	);
	return match
		? 10 * (match[1] ? digit(match[1]) : 1) + (match[2] ? digit(match[2]) : 0)
		: value.length === 1
			? digit(value)
			: -1;
}
function resolveResend(list, input) {
	const tags = [...input.matchAll(versionPattern)];
	if (tags.length > 1)
		return { error: "请一次只指定一个版本。可说「查看PPT版本」。" };
	const key = input
		.replace(versionPattern, "")
		.replace(
			/(?:直接|请|麻烦|帮我|把|将|我的|我还|我没收到|没收到|再发给我|再发我|发给我|发我|发过来|传给我|给我发|重发|再发|一遍|一次|一份|一下|刚才|上次|之前|最近|最新|做完的|制作好的|做好的|生成的|那份|这份|论文|幻灯片|汇报|PPT|[「」“”"\s，,])/giu,
			"",
		)
		.replace(/^的+|的+$/gu, "")
		.toLowerCase();
	const hits = key
		? list.filter((v) => v.source.toLowerCase().includes(key))
		: [list[0]];
	if (!hits.length)
		return { error: "没找到匹配的汇报，请说「查看PPT版本」核对名称。" };
	if (new Set(hits.map((v) => v.series)).size !== 1)
		return { error: "匹配到多份汇报，请说「查看工作文件」选择具体文件。" };
	const head = hits[0],
		tag = tags[0];
	const number =
		!tag || tag[0] === "最新版"
			? head.version
			: tag[0] === "上一版"
				? head.version - 1
				: tag[0] === "原版"
					? 1
					: versionNumber(tag[1] ?? tag[2]);
	const position = list.findIndex(
		(v) => v.series === head.series && v.version === number,
	);
	return position < 0
		? { error: "未找到这份汇报的指定版本，请说「查看PPT版本」。" }
		: { position };
}
export function revisions(home, { valid, now, ask, save }) {
	let pending, lastDeck;
	async function handle(text, at) {
		const old = pending;
		pending = undefined;
		const input = text.trim().replace(/[。！!]+$/u, "");
		const intent = decision(input, old?.edit ? "edit" : "send");
		const yes = intent === "yes" || (old?.edit && input === "确认修改");
		const no = intent === "no";
		if (old && no) return "已取消，文件未改变。";
		const status =
			/^(?:查看|看看|列出|查一下)?(?:刚才的|最近的|上次的)?(?:PPT|幻灯片)(?:版本|历史|列表|在哪里|在哪|做好了吗)[?？]?$/iu.test(
				input,
			);
		const resend =
			!/\.pptx/i.test(input) &&
			/^(?=.*(?:发给我|再发|重发|发我|发过来|传给我|给我发|没收到))(?=.*(?:PPT|幻灯片|汇报|上一版|最新版|原版|第\s*[零一二三四五六七八九十两\d]+\s*版)).{2,65}$/iu.test(
				input,
			);
		const edit =
			/^(?=.*(?:修改|改成|改为|改一下|改下|改得|改短|换成|润色|优化|精简|翻译|缩短|调整|重写|加上|补充|写得|更简洁|更详细))(?=.*(?:PPT|幻灯片|这份汇报|封面|第\s*[一二三四五六七八九十\d]+\s*页)).{3,450}$/iu.test(
				input,
			);
		if (!valid || (!status && !resend && !edit && !(old && yes))) return;
		if (!(await valid())) return "桌宠连接已变化，未操作。";
		try {
			const list = versions(home);
			if (!list.length)
				return "还没有可修改的论文汇报。可以说「帮我把论文做成PPT」。";
			if (status)
				return (
					list
						.slice(0, 5)
						.map(
							(v, i) =>
								(i === 0 ? "最近生成" : "历史") +
								" · 第" +
								v.version +
								"版 " +
								v.name,
						)
						.join("\n") +
					"\n可以说「把第五页改得更简洁」或「把最新的PPT再发给我」。也可指定论文名和版本，如「把论文名的第2版PPT发给我」。"
				);
			if (old && yes) {
				if (
					old.sent === undefined ||
					!Number.isSafeInteger(at) ||
					at <= old.sent ||
					at > now() ||
					now() > old.until
				)
					return "确认已失效，请重新说一遍要求。";
				const current = list[old.position];
				if (
					!current ||
					current.name !== old.item.name ||
					current.series !== old.item.series ||
					current.digest !== old.item.digest
				)
					throw Error("changed");
				const file = load(home, current);
				if (!old.edit) return file;
				const rows = await readRows(file.data);
				if (old.title) {
					const target = rows[old.page - 1];
					if (target[0] === old.title)
						return "该页标题已经是这段文字，未生成重复文件。";
					target[0] = old.title;
					if (!(await valid()) || versions(home)[0]?.digest !== current.digest)
						throw Error("changed");
					load(home, current);
					return await save(rows, current);
				}
				const subset = old.page ? [rows[old.page - 1]] : rows;
				const reply = await ask(
					"只修改下面指定的幻灯片文字，不调用工具，不改变数字、单位或研究结论，不编造数据。严格返回" +
						subset.length +
						"行，无序号无说明，每行用 标题|正文第一句|正文第二句 格式，标题最多24字，每句最多70字。要求：" +
						old.edit +
						"。原文如下：\n" +
						subset.map((r) => r.join("|")).join("\n"),
				);
				const problem = modelProblem(reply);
				if (problem) return problem + "原版已保留，未生成新版。";
				const updates = reply
					.trim()
					.split(/\n+/)
					.filter((x) => /[|｜]/.test(x) && !/^[- :|｜]+$/.test(x))
					.map((x) =>
						x
							.trim()
							.replace(/\*\*/g, "")
							.replace(/^[|｜]|[|｜]$/g, "")
							.split(/[|｜]/)
							.map((s) => s.trim()),
					);
				if (
					updates.length !== subset.length ||
					updates.some(
						(r) =>
							r.length !== 3 ||
							r.some((x, i) => !x || x.length > (i ? 82 : 32)),
					)
				)
					return "修改结果格式异常，未写入。请换一种说法。";
				const figures = (r) =>
					[...new Set(r.join(" ").match(/\d+(?:\.\d+)?%?/g) ?? [])]
						.sort()
						.join(",");
				if (updates.some((row, i) => figures(row) !== figures(subset[i])))
					return "修改会改变原页数字，未保存。请核对数据，或只调整表达。";
				if (JSON.stringify(subset) === JSON.stringify(updates))
					return "模型没有改动文字，未生成重复文件。";
				if (old.page) rows[old.page - 1] = updates[0];
				else rows.splice(0, rows.length, ...updates);
				if (!(await valid()) || versions(home)[0]?.digest !== current.digest)
					throw Error("changed");
				load(home, current);
				return await save(rows, current);
			}
			if (/不要|不用|别发|先别|如何|怎么|能否|能不能|吗[?？]?$/.test(input))
				return;
			if (edit && lastDeck && lastDeck !== list[0].name && !/最新/.test(input))
				return (
					"上次尝试发回的PPT不是最近生成的最新版。当前只能编辑 " +
					list[0].name +
					"。要改它请说「把最新PPT的第五页改得更简洁」等。"
				);
			const named = input.match(
				/([a-z][\w-]{2,})(?:的)?\s*(?:PPT|幻灯片|汇报)/iu,
			)?.[1];
			if (
				edit &&
				named &&
				!list[0].source.toLowerCase().includes(named.toLowerCase())
			)
				return "现在只能修改最近生成的最新版，指定名称与它不符。请说「查看PPT版本」。";
			if (
				edit &&
				(/上一版|原版|第\s*[零一二三四五六七八九十两\d]+\s*版/iu.test(input) ||
					list.some(
						(v) =>
							v.series !== list[0].series &&
							input
								.toLowerCase()
								.includes(v.source.split(".")[0].toLowerCase()),
					))
			)
				return "现在只能接着修改最近生成的最新版。可以先说「查看PPT版本」。";
			const selection =
				resend && !edit ? resolveResend(list, input) : { position: 0 };
			if (selection.error) return selection.error;
			const position = selection.position;
			const item = list[position];
			const pages = [
				...input.matchAll(/第\s*([一二三四五六七八九十\d]+)\s*页/gu),
			];
			const page = pages.length
				? Number(pages[0][1]) || " 一二三四五六".indexOf(pages[0][1])
				: /封面/.test(input)
					? 1
					: 0;
			if (pages.length > 1 || (pages.length && !(page >= 1 && page <= 6)))
				return "这份汇报共有六页。请指定其中一页，或说明整份PPT要怎么改。";
			const exact =
				edit &&
				page &&
				input.match(
					/^(?:请|帮我|请帮我)?(?:只)?(?:把|将)?(?:第\s*[1-6一二三四五六]\s*页|封面)(?:的)?标题(?:改为|改成|换成)[：: ]*(?:[「“"]([^「」“”"]+)[」”"]|([^，,。！？?!、；;「」“”"]+))$/u,
				);
			const title = exact ? (exact[1] ?? exact[2]).trim() : "";
			if (exact && (!title || title.length > 32 || /[\x00-\x1f]/u.test(title)))
				return "请把新标题控制在32个字符以内，使用一行文字。";
			const message =
				"第" +
				item.version +
				"版 " +
				item.name +
				"\n" +
				(title
					? "只把第" +
						page +
						"页标题换成「" +
						title +
						"」，保留正文和原文件，直接发回新版，不调用模型。"
					: edit
						? "我会把" +
							(page ? "第" + page + "页" : "整份汇报") +
							"文字交给模型修改并发回新版，保留原文件。可能产生费用。\n" +
							input
						: "我会把这份文件发回本人微信。") +
				"\n五分钟内有效。这样可以吗？";
			pending = {
				message,
				item,
				position,
				edit: edit ? input : null,
				title,
				page,
				until: now() + 300000,
			};
			return message;
		} catch (e) {
			return e.message === "changed"
				? "文件或版本已变化，未继续。请查看PPT版本。"
				: "未能读取或修改这份汇报，原文件已保留。请查看PPT版本。";
		}
	}
	handle.attempted = ({ name }) => {
		if (/\.pptx$/iu.test(name)) lastDeck = name;
	};
	handle.clear = () => {
		pending = undefined;
	};
	handle.delivered = (reply) => {
		if (pending?.message === reply) pending.sent = now();
	};
	return handle;
}
