import { bundled, vision } from "./native.mjs";
import { modelProblem } from "./usage.mjs";
import { isTextSkill } from "../../../apps/agentherd/packages/herder/src/lulu-topic.ts";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import {
	workFiles,
	wordName,
	textPage,
	previewText,
	maxFile,
} from "../../../apps/agentherd/packages/host/src/lulu-workspace.ts";
import { decryptAesEcb } from "./node_modules/@tencent-weixin/openclaw-weixin/dist/src/cdn/aes-ecb.js";
import { buildCdnDownloadUrl } from "./node_modules/@tencent-weixin/openclaw-weixin/dist/src/cdn/cdn-url.js";

const cdn = "https://novac2c.cdn.weixin.qq.com/c2c";
const run = promisify(execFile);
async function temporary(bytes, ext, fn) {
	const dir = await mkdtemp(join(tmpdir(), "lulu-media-"));
	try {
		const path = join(dir, "material" + ext);
		await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
		return await fn(path);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
export async function download(item, fetcher) {
	const m = item.media;
	const url = new URL(
		m.full_url || buildCdnDownloadUrl(m.encrypt_query_param || "", cdn),
	);
	if (
		url.origin !== new URL(cdn).origin ||
		url.username ||
		url.password ||
		url.pathname !== "/c2c/download" ||
		(!m.full_url && !m.encrypt_query_param)
	)
		throw Error();
	const response = await fetcher(url, {
		redirect: "error",
		signal: AbortSignal.timeout(18000),
	});
	if (
		!response.ok ||
		Number(response.headers.get("content-length")) > maxFile + 16
	) {
		await response.body?.cancel();
		throw Error();
	}
	const chunks = [];
	let length = 0;
	for await (const chunk of response.body) {
		length += chunk.length;
		if (length > maxFile + 16) throw Error();
		chunks.push(chunk);
	}
	const buf = Buffer.concat(chunks);
	if (!item.aeskey && !m.aes_key) return buf;
	let key = item.aeskey
		? Buffer.from(item.aeskey, "hex")
		: Buffer.from(m.aes_key, "base64");
	if (key.length === 32 && /^[a-f0-9]{32}$/iu.test(key.toString()))
		key = Buffer.from(key.toString(), "hex");
	if (key.length !== 16) throw Error();
	return decryptAesEcb(buf, key);
}
export function imageExt(buf) {
	if (buf.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return ".png";
	if (buf.subarray(0, 3).toString("hex") === "ffd8ff") return ".jpg";
	if (
		buf.subarray(0, 4).toString() === "RIFF" &&
		buf.subarray(8, 12).toString() === "WEBP"
	)
		return ".webp";
	throw Error();
}
export async function extract(data, ext) {
	if (/^\.(txt|md|csv|json)$/u.test(ext))
		return new TextDecoder("utf-8", { fatal: true }).decode(data);
	return temporary(data, ext, async (path) => {
		const opts = {
			timeout: 30000,
			maxBuffer: 2 * 1024 * 1024,
			encoding: "utf8",
		};
		if (ext === ".pdf") {
			const tool = bundled("pdf") ?? [
				"/opt/homebrew/bin/pdftotext",
				"/usr/local/bin/pdftotext",
				"/usr/bin/pdftotext",
			].find((t) => existsSync(t));
			if (!tool) throw Error();
			return (
				await run(
					tool,
					["-f", "1", "-l", "50", "-enc", "UTF-8", path, "-"],
					opts,
				)
			).stdout;
		}
		if (ext === ".docx") {
			const { stdout } = await run(
				"/usr/bin/unzip",
				["-p", path, "word/document.xml"],
				opts,
			);
			return stdout
				.replace(/<\/w:p>/gu, "\n")
				.replace(/<w:tab\s*\/>/gu, "\t")
				.replace(/<[^>]*>/gu, "")
				.replaceAll("&lt;", "<")
				.replaceAll("&gt;", ">")
				.replaceAll("&amp;", "&");
		}
		imageExt(data);
		return (
			await run(
				...vision("recognize",path),
				opts,
			)
		).stdout;
	});
}
export async function receive(home, item, valid, fetcher = fetch, saved) {
	try {
		const files = workFiles(home);
		const base = "微信-" + randomUUID().replaceAll("-", "").slice(0, 12);
		let data, ext;
		if (item.type === 3) {
			const transcript = item.voice_item?.text;
			if (typeof transcript !== "string" || !transcript.trim())
				return "微信未提供语音转写，请转成文字后再发送。";
			data = Buffer.from(transcript.trim());
			ext = ".txt";
		} else {
			const source = item.type === 2 ? item.image_item : item.file_item;
			if (item.type === 4) {
				ext = extname(source.file_name).toLowerCase();
				if (!/^\.(pdf|docx|png|jpe?g|webp|md|txt|csv|json)$/u.test(ext))
					return "不支持该文件格式，请发 PDF、DOCX、图片或 UTF-8 文本。";
				if (Number(source.len) > maxFile) return "文件超过 8 MB。";
			}
			data = await download(source, fetcher);
			if (!ext || /^\.(png|jpe?g|webp)$/u.test(ext)) ext = imageExt(data);
			if (ext === ".pdf" && !data.subarray(0, 5).equals(Buffer.from("%PDF-")))
				throw Error();
			if (ext === ".docx" && data.subarray(0, 4).toString("hex") !== "504b0304")
				throw Error();
		}
		if (!(await valid())) return "连接已变化，未保存。";
		const name = base + ext;
		files.save(name, data);
		saved?.(name, data);
		return (
			"已保存" +
			(item.type === 3 ? "语音转写" : "附件") +
			" " +
			name +
			"，未发送给模型。\n发送 /提取文件 " +
			name +
			" 查看文字。"
		);
	} catch {
		return "附件未保存，请检查格式、网络和 8 MB 大小限制。";
	}
}
export async function material(home, text, chat, valid, previewDocument) {
	const [command, name, ...args] = text.trim().split(/ +/u);
	const op = command.slice(1);
	const skill = op === "提取文件" ? undefined : args.shift();
	const output = args.at(-2) === "导出" ? args.splice(-2)[1] : undefined;
	if (output && (op === "提取文件" || !previewDocument || !wordName(output)))
		return "请使用工作目录内的新文件名，例如 导出 报告.docx。";
	const [page] = args;
	if (
		!/^[/／](提取文件|分析文件|流程文件)$/u.test(command) ||
		!name ||
		/\s/u.test(name) ||
		args.length > 1 ||
		(page && !/^[1-9]\d{0,6}$/u.test(page)) ||
		(op === "流程文件" && !/^[\p{L}\p{N}_-]{1,24}$/u.test(skill ?? "")) ||
		(op === "分析文件" && !isTextSkill(skill))
	)
		return "用法：/提取文件 文件名 [页码]、/分析文件 文件名 营销 [页码] 或 /流程文件 文件名 流程名 [页码]。分析或调用流程会发送所选文字给模型。";
	try {
		const files = workFiles(home);
		const content = (
			await extract(files.read(name), extname(name).toLowerCase())
		).trim();
		if (!content) return "没有识别到文字。";
		if (!(await valid())) return "连接已变化。";
		if (op === "提取文件")
			return (
				"提取文字（仅供查看）\n" +
				previewText(content, Number(page || 1), "/提取文件 " + name)
			);
		const { part, count } = textPage(content, Number(page || 1));
		if (!part) return "页码无效，共 " + count + " 页。";
		if (!page && content.length > 2700)
			return (
				"全文过长，共 " +
				count +
				" 页。请先 /提取文件 " +
				name +
				" 1 查看，再指定页码，例如 " +
				text.trim() +
				" 1"
			);
		const selected = page ? part : content;
		if (!selected.trim()) return "本页没有可分析的文字。";
		const reply = await chat(
			(op === "分析文件" ? "/用技能 " : "/用流程 ") + skill + " " + selected,
		);
		if (!(await valid())) return "连接已变化。";
		const problem = modelProblem(reply);
		if (problem) return problem + (output ? "未生成文档。" : "");
		const result = page ? "第 " + page + "/" + count + " 页 · " + reply : reply;
		return output ? previewDocument(output, result) : result;
	} catch {
		return "读取或提取失败，请检查文件名、文档格式和本机识别工具。";
	}
}
export async function attachmentItem(file, toUserId, opts, upload) {
	const uploaded = await temporary(file.data, extname(file.name), (filePath) =>
		upload({ filePath, toUserId, opts, cdnBaseUrl: cdn }),
	);
	if (!uploaded.downloadEncryptedQueryParam || !uploaded.aeskey) throw Error();
	return {
		type: 4,
		file_item: {
			file_name: file.name,
			len: String(uploaded.fileSize),
			media: {
				encrypt_query_param: uploaded.downloadEncryptedQueryParam,
				aes_key: Buffer.from(uploaded.aeskey).toString("base64"),
				encrypt_type: 1,
			},
		},
	};
}
