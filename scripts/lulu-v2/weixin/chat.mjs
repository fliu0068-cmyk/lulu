import { tools, proposal } from "./dialogue.mjs";
import { isSharedCommand } from "../../../apps/agentherd/packages/herder/src/lulu-shared.ts";
import { readFileSync, existsSync } from "node:fs";
import { parseEnv } from "node:util";
import { stylePrompt } from "../../../apps/agentherd/packages/herder/src/style.ts";
import { resolveModel } from "../../../apps/agentherd/packages/herder/src/models.ts";

// Reuse the desktop model and voice, without the desktop tools, transcript or task authority.
export function configuredChat(signal, linked = false) {
	const file = new URL("../../../.env", import.meta.url);
	const env = existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
	const key =
		process.env.DEEPSEEK_API_KEY ||
		env.DEEPSEEK_API_KEY ||
		(env.ANTHROPIC_BASE_URL === "https://api.deepseek.com/anthropic" &&
			env.ANTHROPIC_API_KEY);
	if (!key) throw Error("model missing");
	const name = env.MODEL_ID || "deepseek-flash";
	const model = resolveModel(
		{ kind: "builtin", id: "deepseek", provider: "deepseek", models: [name] },
		name,
	);
	if (model.baseUrl !== "https://api.deepseek.com") throw Error("model host");
	return chat(
		async (messages) => {
			const res = await fetch(model.baseUrl + "/chat/completions", {
				method: "POST",
				redirect: "error",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer " + key.trim(),
				},
				body: JSON.stringify({
					model: model.id,
					messages,
					max_tokens: 600,
					stream: false,
					...(linked ? { tools } : {}),
				}),
				signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]),
			});
			if (!res.ok) throw new ModelError("HTTP " + res.status);
			const result = await res.json();
			const choice = result.choices?.[0];
			if (linked && choice?.finish_reason === "tool_calls")
				return proposal(choice);
			if (choice?.finish_reason !== "stop")
				throw new ModelError(
					choice?.finish_reason === "length" ? "达到输出上限" : "生成未完成",
				);
			return choice.message?.content;
		},
		console.log,
		undefined,
		linked,
	);
}

class ModelError extends Error {}

export function chat(complete, log = () => {}, shared, linked = false) {
	const system = {
		role: "system",
		content: `你是噜噜（Lulu），通过个人微信和用户对话。默认用简体中文。上下文只保留本次连接的最近六轮，不能访问桌面聊天、屏幕和长期记忆。普通聊天不直接联网搜索。${linked ? "你能帮本人管理目标、设置电脑提醒、查询电脑状态、查看微信任务和待审批事项。用户用自然语言提出完整电脑操作时调用 preview_task 生成草稿，确认后由电脑执行，可能需要审批。任务内容只取用户本条原话，缺信息先追问。只通过工具查询真实状态。不能代替用户确认、编造结果或确认码。" : "当前仅文字聊天，未连接电脑工具。"}每次回复最多 400 个汉字。\n${stylePrompt()}`,
	};
	const turns = [];
	let remaining = 30;
	return async (text) => {
		if (isSharedCommand(text)) {
			if (!shared) return "共享笔记尚未启用，这条命令未发送给模型。";
			try {
				return (await shared(text)) || "未识别共享命令。";
			} catch {
				return "共享笔记操作结果未确认，请先查询。";
			}
		}
		if (text === "/清空") {
			turns.length = 0;
			return "已清空本次微信对话上下文。";
		}
		if (text === "/帮助")
			return "我是噜噜，当前只支持文字聊天。发 /清空 可清除本次上下文。";
		if (remaining === 0)
			return "本次连接已用完 30 次模型请求，请在电脑上重新启动。";
		remaining--;
		const user = { role: "user", content: text };
		try {
			const result = await complete([system, ...turns, user]);
			if (linked && result?.intent) return result;
			if (typeof result !== "string" || !result.trim())
				throw new ModelError("空回复");
			const reply = Array.from(result.trim()).slice(0, 800).join("");
			turns.push(user, { role: "assistant", content: reply });
			if (turns.length > 12) turns.splice(0, 2);
			return reply;
		} catch (error) {
			log(
				"模型请求失败，" +
					(error instanceof ModelError
						? error.message
						: error?.name === "TimeoutError"
							? "超时"
							: "请求异常") +
					"，使用提示语。",
			);
			return "这次没能生成完整回复，请稍后再试。";
		}
	};
}
