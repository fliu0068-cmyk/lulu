// The model can request a preview or a read, never provide arguments to an action.
const intents = {
	preview_task:
		"用户明确要求在电脑上做一件具体的事。仅展示本条原话的草稿，不执行。咨询、假设、否定或缺少必要信息时不要调用。",
	list_tasks: "查询本人通过微信发起的电脑任务进度和结果。",
	pending_actions: "查看电脑任务待审批的操作。",
	computer_status: "查询电脑连接情况。",
};
export const tools = Object.entries(intents).map(([name, description]) => ({
	type: "function",
	function: {
		name,
		description,
		parameters: { type: "object", properties: {}, additionalProperties: false },
	},
}));

export function proposal(choice) {
	const calls = choice?.message?.tool_calls;
	const fn = calls?.[0]?.function;
	if (
		calls?.length !== 1 ||
		calls[0].type !== "function" ||
		!Object.hasOwn(intents, fn?.name)
	)
		throw Error("unexpected tool");
	const args = JSON.parse(fn.arguments);
	if (
		!args ||
		Array.isArray(args) ||
		typeof args !== "object" ||
		Object.keys(args).length
	)
		throw Error("unexpected arguments");
	return { intent: fn.name };
}

export function commandFor(intent, text) {
	switch (intent) {
		case "preview_task":
			return "/电脑任务 " + text;
		case "list_tasks":
			return "/任务";
		case "pending_actions":
			return "/待审批";
		case "computer_status":
			return "/电脑状态";
	}
}

export function localCommand(text) {
	if (/^(确认执行|同意|拒绝)\s*\d{6}$/u.test(text))
		return "/" + text.replace(/\s*(\d{6})$/u, " $1");
	if (/^(确认执行|同意|拒绝)\s*\d/u.test(text))
		return "/" + text.match(/^(确认执行|同意|拒绝)/u)[1];
	if (/^(?:电脑状态|电脑连上了吗|电脑在线吗)[？?]?$/u.test(text))
		return "/电脑状态";
	if (
		/^(?:任务进度|查看任务|任务怎么样了|任务做完了吗|任务进展如何|搞定了吗|做好了吗)[？?]?$/u.test(
			text,
		)
	)
		return "/任务";
	if (
		/^(?:待审批|查看审批|有什么需要我确认的|有什么要我批准的)[？?]?$/u.test(
			text,
		)
	)
		return "/待审批";
	const task = text.match(
		/^(?:查看|看看|查一下)?(?:第)?\s*#?(\d+)\s*号?任务(?:的进度|怎么样了|进度|结果)?[？?]?$/u,
	);
	if (task) return "/任务 " + task[1];
	if (/^查找任务\s+\S/u.test(text)) return "/查找任务 " + text.slice(4).trim();
	if (
		/^(?:请)?(?:帮我|给我)?(?:在(?:电脑上|当前目录下?|桌面上?))?(?:新建|创建)(?:一个|个)?[^？?\n]{0,100}(?:文件夹|文件|目录)(?:[，,叫名为：:].*)?$/u.test(
			text,
		)
	)
		return "/电脑任务 " + text;
}
