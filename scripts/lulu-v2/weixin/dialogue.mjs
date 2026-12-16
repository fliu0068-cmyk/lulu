export function commandFor(intent, text) {
	switch (intent) {
		case "session_start":
			return "/电脑任务 " + text;
		case "continue_preview":
			return "/续做 " + text;
		case "session_list":
			return "/任务追问 " + text;
		case "decisions_list":
			return "/待审批";
	}
}

export function localCommand(text) {
	if (
		/^刚才(?:那个|的|那项)(?:任务)?(?:怎么样了|完成了吗|进度如何|做好了吗)[？?]?$/u.test(
			text,
		)
	)
		return "/任务追问";
	// An explicit task address scopes the following instructions to the worker.
	// The listener only previews the request, even when the quoted work says “reply directly”.
	if (
		/^(?:请)?(?:接着|继续)(?:刚才|上次)(?:的|那个)(?:电脑)?任务(?:继续做)?[，,：: ]\S/u.test(
			text,
		)
	)
		return "/续做 " + text;
	if (
		/^继续(?:做|处理)?\s*(?:第\s*)?#?\d+\s*号?任务(?:[，,：: ]|$)/u.test(text)
	)
		return "/续做 " + text;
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
}
