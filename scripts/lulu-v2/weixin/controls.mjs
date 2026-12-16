import {
	workspace,
	isWorkCommand,
} from "../../../apps/agentherd/packages/host/src/lulu-workspace.ts";
import { material, receive } from "./media.mjs";
import { desktopLink } from "../../../apps/agentherd/packages/herder/src/lulu-link.ts";
import { isTopic } from "../../../apps/agentherd/packages/herder/src/lulu-topic.ts";
import { isSharedCommand } from "../../../apps/agentherd/packages/herder/src/lulu-shared.ts";
import { localCommand, commandFor } from "./dialogue.mjs";
import { remote, isRemote } from "./remote.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { goalDialog } from "../../../apps/agentherd/packages/herder/src/lulu-dialog.ts";

// A new QR binding never inherits desktop control from an earlier binding.
export function linkDesktop(dir, home, account, enable = false) {
	if (!account?.owner || !account.bot || !Number.isSafeInteger(account.since))
		return false;
	const file = join(dir, "desktop.link");
	const key = desktopLink(home, account);
	if (enable) writeFileSync(file, key, { mode: 0o600 });
	try {
		return readFileSync(file, "utf8") === key;
	} catch {
		return false;
	}
}

export function controls(home, chat, enabled, options) {
	const route = enabled ? remote(home, options) : undefined;
	const now = options?.now ?? Date.now;
	const valid = enabled ? options?.valid : undefined;
	const work = workspace(home, true, options?.open, now);
	let pendingLocation;
	const answer = async (text, at) => {
		const previous = pendingLocation;
		pendingLocation = undefined;
		const fileCommand = /^[/／](提取文件|分析文件|流程文件)(?:\s|$)/u.test(text.trim());
		if (isWorkCommand(text) || fileCommand) {
			if (!(await valid?.())) return "请连接本人微信预览桌宠并使用观察模式。";
			return fileCommand ? material(home, text, chat, valid, work.previewDocument) : work(text);
		}
		const follow = route?.follow(text, at);
		if (follow) return follow;
		if (isSharedCommand(text) || isTopic(text))
			return enabled ? chat(text) : "共享记忆未启用，内容未发送给模型。";
		const command = localCommand(text) ?? text.replace(/^／/u, "/");
		if (isRemote(command)) return route ? route(command) : "此绑定未连接电脑。";
		if (
			/^(?:\/帮助|你是谁[，, ]*能帮我做什么|你能做什么|你现在能做什么|有什么功能)[？?]?$/u.test(
				command,
			)
		) {
			if (!enabled)
				return "我是噜噜，目前可以陪你聊天。电脑控制未连接。发 /清空 可以清除聊天上下文。";
			const intro =
				"我是噜噜，可以陪你聊、安排目标和设置电脑提醒。直接说「帮我新建一个文件夹，叫面试资料」，我会先给你看电脑任务草稿，确认后交给电脑。问「任务怎么样了」就能查进度。要接着做，可以说「继续第1号任务，补充结论」。";
			return command.startsWith("/帮助")
				? intro +
						"\n快捷指令：/目标 列表 · /简报 · /目标 简报 09:00 · /进度 · /提醒 19:30 · /电脑任务 加内容 · /任务 · /续做 #编号 内容 · /待审批 · /电脑状态 · /共享 · /工作记忆列表 · /话题列表 · /流程列表 · /技能列表 · /电脑操作 · /提取文件 · /分析文件 · /流程文件 · /清空\n保存回复示例：/流程文件 剧本.txt 剧评 1 导出 报告.docx，核对后确认。\n双端续聊：/话题 名称 材料，然后说「接着聊，问题」。用「按上次的方法，新材料」复用流程。请勿输入敏感信息。"
				: intro;
		}
		const normalized =
			command === "/进度" || command === "查看进度" || command === "我的进度"
				? "/目标 列表"
				: command === "/提醒" || command === "查看提醒"
					? "/目标 陪伴"
					: command.replace(/^\/提醒\s+/u, "/目标 提醒 ");
		const explicit = normalized.startsWith("/目标");
		if (/^\/进度\s+#?\d+$/u.test(command) && enabled) {
			const n = Number(command.match(/\d+$/u)[0]);
			try {
				const list = await goalDialog(home, "/目标 列表", false);
				return (
					list.split("\n").find((line) => line.startsWith("#" + n + " ")) ??
					"未找到该编号的目标。"
				);
			} catch {
				return "暂时无法查询目标。";
			}
		}
		if (/^\/(提醒|进度)/u.test(normalized))
			return "请发 /进度、/进度 编号、/提醒 19:30 或 /提醒 关闭。";
		if (explicit && enabled && /^\/目标(?:\s*帮助)?$/u.test(normalized))
			return "发送 /目标 列表 查询编号和版本。用 /简报 查看截止和进度，/目标 简报 09:00 开启电脑通知，/目标 简报 关闭 停用。\n/目标 新增 2030-01-20 12 15 面试练习\n/目标 记录 编号 版本 本次完成份数\n/目标 暂停 编号 版本\n/目标 恢复 编号 版本\n/目标 改期 编号 版本 新日期\n/目标 取消 编号 版本\n/目标 计划 · /目标 阶段 编号\n也可以说「面试练习今天完成了两份」，再确认草稿。";
		if (!enabled) return explicit ? "此绑定未连接电脑。" : chat(text);
		if (
			/^\/目标\s*(拆解|复盘)|^(?:请)?(?:帮我|给我)?(?:拆解|复盘)/u.test(
				normalized,
			)
		)
			return "AI 拆解与复盘请在桌宠中发起。微信可用 /目标 阶段 编号 查看结果。";
		try {
			const result = await goalDialog(home, normalized, false, async () => {
				throw Error("local only");
			});
			if (result !== undefined) {
				const prefix = result.includes("目标提醒 ·")
					? "电脑端设置（通知显示在电脑上）\n"
					: "";
				return (
					prefix +
					result.slice(0, 1800) +
					(result.length > 1800 ? "\n其余内容请在电脑查看。" : "")
				);
			}
		} catch (e) {
			const msg = e instanceof Error ? e.message : "";
			return /^(目标不存在或版本已变化|目标已存在|目标已结束|目标暂停或进度超出|目标状态不允许|日期应为|请检查截止日|新日期不能早于|请输入 )/u.test(
				msg,
			)
				? msg
				: "目标操作未确认，请先发 /进度 核对。";
		}
		const prompt =
			previous && now() < previous.expires ? previous.text : undefined;
		const response = await chat(text, !!prompt);
		if (typeof response === "string") return response;
		if (response?.askLocation) {
			pendingLocation = { text, expires: now() + 120000 };
			return response.reply;
		}
		if (response?.usePrevious && !prompt) return "请把任务和位置一起发给我。";
		const request = commandFor(
			response?.intent,
			response?.usePrevious ? prompt + "\n" + text : text,
		);
		return request ? route(request) : "我没弄清楚你的意思，能再具体一点吗？";
	};
	if (valid) {
		answer.valid = valid;
		answer.media = async (item) =>
			(await valid())
				? receive(home, item, valid, options?.fetcher)
				: "请检查桌宠连接和观察模式。";
	}
	answer.delivered = route?.delivered;
	return answer;
}
