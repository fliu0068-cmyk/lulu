import { isLuluMemoryRequest } from "../../../apps/agentherd/packages/herder/src/lulu-memory.ts";

// Keep phone-only aliases read-only. Never infer an edit from a question.
export function phoneMemory(text) {
	const line = text.trim().replace(/[。！!？?]$/u, "");
	if (
		/^(?:你|噜噜)?(?:还)?记住了什么$|^(?:查看|看看)(?:我的)?跨端记忆$/u.test(
			line,
		)
	)
		return { command: "查看跨端记忆" };
	if (/^(?:查看回答方式|我的回答方式是什么|你记得我的回答方式吗)$/u.test(line))
		return { command: "查看回答方式" };
	if (
		/^(?:以后叫我|记住我的(?:身份|称呼)是).+|^忘掉我的(?:称呼|身份)$/u.test(
			line,
		)
	)
		return {
			reply: "称呼和身份只能在电脑桌宠里修改。微信没有保存，也没有发给模型。",
		};
	if (isLuluMemoryRequest(text)) return { command: text };
}
