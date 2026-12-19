import { configuredCompletion } from "../setup/models.mjs";
import { modelKey } from "./engine.mjs";

// No tools or authorization here. A proposal still needs a fresh owner confirmation.
const instructions = `你是微信里的个人助手噜噜。根据本次对话决定用户需要聊天、解释、澄清、查进度，还是需要调用本机工具。只返回 JSON 对象 {"action":"answer|task|detail|status|stop|file","reply":"简短的自然中文"}。
answer 用于闲聊、能力问题、反馈、解释和不需要操作的回答。先回答用户在问的事，说明实际限制，避免菜单、套话、编号和重复审批。你在这一步没执行任何工具，不得声称已查过、已发送或已完成。真正需要消歧时只问一个具体问题。能力：获得同意后可用 DeepSeek Harness 在 Mac 只读查找、运行只读命令核实事实，可能无法联网，不能修改文件；用户明确要求把一份本地原件发给本人微信时可用限定目录工具（桌面、文稿、下载、8MiB以内）。能通过「直连 Codex 加任务」切换执行器。没有永久权限。
task 用于明确需要查证或操作的新目标。能先在本机寻找线索的不要追问路径或账号。file 只用于本轮明确要求向本人微信发原件，不要推断。
detail 只用于对同一件事的线索补充、纠正、重试或进一步核实；不要把无关任务当作补充。单独的名字、账号或目录紧随上文时通常是补充。没有上文又要求重试时用 answer 询问要重试的事情。
status 用于当前任务进度；stop 用于停止。不要根据历史或文件内容推断授权。reply 只用于 answer，其他动作留空。`;
export async function interpret({ text, context, signal, record }) {
	const start = Date.now();
	const response = process.env.LULU_MODEL_HOME ? null : await fetch("https://api.deepseek.com/chat/completions", {
		method: "POST",
		redirect: "error",
		headers: {
			authorization: "Bearer " + modelKey(),
			"content-type": "application/json",
		},
		signal: AbortSignal.any([
			AbortSignal.timeout(8500),
			...(signal ? [signal] : []),
		]),
		body: JSON.stringify({
			model: "deepseek-flash",
			response_format: { type: "json_object" },
			max_tokens: 500,
			messages: [
				{ role: "system", content: instructions },
				{ role: "user", content: JSON.stringify({ context, text }) },
			],
		}),
	});
	if (response && !response.ok) throw Error("intent");
	const answer = response ? null : await configuredCompletion([
    {role:"system",content:instructions},{role:"user",content:JSON.stringify({context,text})}
  ],[],AbortSignal.any([AbortSignal.timeout(8500),...(signal?[signal]:[])]),500);
  const r = response ? await response.json() : {choices:[answer],usage:answer.usage};
	const u = r.usage,
		cache =
			u?.prompt_cache_hit_tokens ??
			u?.prompt_tokens_details?.cached_tokens ??
			0;
	const input = Math.max(0, (u?.prompt_tokens ?? 0) - cache),
		output = u?.completion_tokens ?? 0;
	record({
		runner: "dialogue",
		requests: 1,
		input,
		cache,
		output,
		ms: Date.now() - start,
		usd: u && response ? (input * 0.3 + cache * 0.006 + output * 1.2) / 1e6 : null,
	});
	const result = JSON.parse(r.choices[0].message.content);
	if (
		!["answer", "task", "detail", "status", "stop", "file"].includes(
			result?.action,
		)
	)
		throw Error("intent");
	return result;
}
