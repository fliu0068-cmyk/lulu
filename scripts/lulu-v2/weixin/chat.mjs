import { configuredCompletion } from "../setup/models.mjs";
import { phoneMemory } from "./phone-memory.mjs";
import { isSharedCommand } from "../../../apps/agentherd/packages/herder/src/lulu-shared.ts";
import { readFileSync, existsSync } from "node:fs";
import { parseEnv } from "node:util";
import { stylePrompt } from "../../../apps/agentherd/packages/herder/src/style.ts";
import { resolveModel } from "../../../apps/agentherd/packages/herder/src/models.ts";

// Reuse the desktop model and voice, without the desktop tools, transcript or task authority.
export function configuredChat(signal) {
  if(process.env.LULU_MODEL_HOME) return chat(async messages=>
    (await configuredCompletion(messages,[],signal,600)).message.content);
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
	return chat(async (messages) => {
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
			}),
			signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]),
		});
		if (!res.ok) throw new ModelError("HTTP " + res.status);
		const result = await res.json();
		const choice = result.choices?.[0];
		if (choice?.finish_reason !== "stop")
			throw new ModelError(
				choice?.finish_reason === "length" ? "达到输出上限" : "生成未完成",
			);
		return choice.message?.content;
	}, console.log);
}

class ModelError extends Error {}

export function chat(complete, log = () => {}, shared) {
	const system = {
		role: "system",
		content: `你是噜噜（Lulu），通过个人微信和用户对话。默认用简体中文。上下文只保留本次连接的最近六轮，不能访问桌面聊天、屏幕和长期记忆。普通聊天不直接联网搜索。当前仅文字聊天，未连接电脑工具。每次回复最多 400 个汉字。\n${stylePrompt()}`,
	};
	const turns = [];
	return async (text) => {
		const memory = phoneMemory(text);
		if (memory)
			return memory.reply ?? "跨端记忆尚未启用，这条消息未发送给模型。";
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
		const user = { role: "user", content: text };
		try {
			const result = await complete([system, ...turns, user]);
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
