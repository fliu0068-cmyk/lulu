import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { goalDialog } from "../../../apps/agentherd/packages/herder/src/lulu-dialog.ts";

// A new QR binding never inherits desktop control from an earlier binding.
export function linkDesktop(dir, home, account, enable = false) {
	if (!account?.owner || !account.bot || !Number.isSafeInteger(account.since))
		return false;
	const file = join(dir, "desktop.link");
	const key = createHash("sha256")
		.update(
			JSON.stringify([
				resolve(home),
				account.owner,
				account.bot,
				account.since,
			]),
		)
		.digest("hex");
	if (enable) writeFileSync(file, key, { mode: 0o600 });
	try {
		return readFileSync(file, "utf8") === key;
	} catch {
		return false;
	}
}

export function controls(home, chat, enabled) {
	return async (text) => {
		const command = text.replace(/^／/u, "/");
		if (command === "/帮助")
			return (
				"我是噜噜。/清空 清除聊天上下文。" +
				(enabled
					? "\n/目标 列表 · /进度 · /目标 计划 · /提醒 19:30 · /提醒 关闭\n也可以说「我下个月要面试，帮我安排一下」。提醒显示在电脑上。"
					: "电脑控制未连接。")
			);
		const normalized =
			command === "/进度" || command === "查看进度" || command === "我的进度"
				? "/目标 列表"
				: command === "/提醒" || command === "查看提醒"
					? "/目标 陪伴"
					: command.replace(/^\/提醒\s+/u, "/目标 提醒 ");
		const explicit = normalized.startsWith("/目标");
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
		return chat(text);
	};
}
