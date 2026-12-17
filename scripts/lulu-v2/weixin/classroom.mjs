import {
	findLessons,
	saveLesson,
} from "../../../apps/agentherd/packages/host/src/lulu-class.ts";
import { extract, download, imageExt } from "./media.mjs";
import { extname } from "node:path";
export function classroom(home, { valid, now = Date.now, fetcher = fetch }) {
	let course,
		last,
		until = 0;
	const active = () => course && now() < until;
	async function command(text) {
		const line = text.trim().replace(/[。！!]+$/u, "");
		const start =
			line.match(
				/^(?:现在|今天|开始|我在|我正在|现在开始)上\s*([\p{L}\p{N}_-][\p{L}\p{N}_ -]{0,39}?)\s*课$/u,
			) ??
			line.match(
				/^(?:开始记录|开始上课|课堂记录)[，,：: ]+([\p{L}\p{N}_-][\p{L}\p{N}_ -]{0,39})$/u,
			);
		const stop = /^(?:下课了?|结束上课|结束课堂记录|停止课堂记录)$/u.test(line);
		const status = /^(?:正在上什么课|课堂记录状态|现在是什么课)[？?]?$/u.test(
			line,
		);
		const memo =
			active() &&
			line.match(
				/^(?:记一下|记笔记|课堂重点|老师划重点)[，,：: ]*(.{2,2000})$/u,
			);
		if (stop) {
			course = undefined;
			last = undefined;
			return "已结束课堂记录，之后的附件不会归入这节课。";
		}
		if (
			!start &&
			!memo &&
			!status &&
			!/课堂|上课|老师|课上|课里|课的|课讲|笔记|那节课|课件|板书/u.test(line)
		)
			return;
		if (!(await valid())) return "请先连接本人微信和桌宠。";
		if (start && !/什么|哪个|哪门|不是|不要|不想/.test(start[1])) {
			course = start[1].trim();
			last = undefined;
			until = now() + 3 * 3600000;
			return (
				"开始记录「" +
				course +
				"」。接下来收到的照片、微信语音和支持的录音文件会按课程和日期存在电脑上。说下课就结束，最长三小时。请先确认允许录音拍照。"
			);
		}
		if (status)
			return active() ? "正在记录「" + course + "」。" : "当前没有在记录课堂。";
		if (memo) {
			const linked = last && now() - last.at < 300000 && last.file;
			saveLesson(
				home,
				course,
				linked ? last.at : now(),
				linked ? "原件补注" : "文字",
				".txt",
				undefined,
				memo[1],
				linked || undefined,
			);
			last = undefined;
			if (linked) return "已把这条重点和刚才的原件关联起来。";
			return "已记到「" + course + "」。";
		}
		return findLessons(home, line);
	}
	async function archive(item) {
		if (!active()) return;
		last = undefined;
		const name = course,
			at = now();
		const voice = item.type === 3;
		const source = voice
			? item.voice_item
			: item.type === 2
				? item.image_item
				: item.file_item;
		let ext =
			item.type === 4
				? extname(source?.file_name ?? "").toLowerCase()
				: voice
					? ".silk"
					: ".jpg";
		if (!/^(?:\.(?:jpg|jpeg|png|webp|silk|wav|m4a|mp3))$/u.test(ext)) return;
		const photo = /^\.(jpg|jpeg|png|webp)$/u.test(ext);
		let body =
				voice && typeof source?.text === "string" ? source.text.trim() : "",
			data;
		if (!(await valid())) return "桌宠连接已变化，未归档。";
		try {
			if (source?.media) {
				data = await download(source, fetcher);
				if (!data.length || data.length > 8 * 1024 * 1024) throw Error();
				if (photo) ext = imageExt(data);
			}
		} catch {
			data = undefined;
		}
		if (!data && !body)
			return "没有取得可保存的课堂资料，请检查附件和网络，单个文件最多 8 MB。";
		if (photo && data) body = await extract(data, ext).catch(() => "");
		if (!(await valid())) return "连接已变化，未归档。";
		try {
			const file = saveLesson(
				home,
				name,
				at,
				photo ? "照片" : "录音",
				ext,
				data,
				body,
			);
			if (!body.trim()) last = { file, at };
			return (
				"「" +
				name +
				"」" +
				(data
					? "已备份" + (photo ? "照片" : "录音") + "原件。"
					: "只收到转写，未备份录音。") +
				(body.trim()
					? "文字已可检索。"
					: "暂无文字。五分钟内说“记一下”加知识点，就能用它找到这份原件。")
			);
		} catch {
			return "课堂归档未完成，请检查电脑存储。";
		}
	}
	return { command, archive };
}
