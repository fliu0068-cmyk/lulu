import { localDate } from "../../../apps/agentherd/packages/host/src/api.ts";

export function usageIntent(text) {
	const q = text.trim().replace(/[？?。！!]+$/u, "");
	if (
		/^[/／]每日预算\s+.+/u.test(q) ||
		/^(?:请|帮我)?(?:设置|关闭|调整|修改|取消)(?:今天的?|每日的?)?预算(?:为|到|限制|上限|[ 0-9.美元$])*$/u.test(
			q,
		)
	)
		return "settings";
	if (
		/^(?:[/／]|请|帮我)?(?:查一下|查查|查看|看看)?(?:今天|今日|每日|本日)?(?:的)?(?:用量|模型用量|费用|模型费用|预算|剩余预算|预算还剩多少|预算剩多少|花了多少钱|用了多少钱|还剩多少预算)$/u.test(
			q,
		)
	)
		return "today";
	if (
		/^(?:[/／]|请|帮我)?(?:查一下|查看|看看)?(?:近|过去|最近)(?:7|七)天的?(?:用量|费用)$/u.test(
			q,
		)
	)
		return "week";
}
export const settingsHint =
	"请在电脑桌宠设置每日预算，微信不会更改。说「今日用量」可免费查询当前额度。";
export function usageSummary(meter, at, week = false) {
	const missing = "暂时读不到本机用量，未调用模型。请检查桌宠版本与连接。";
	if (
		!Array.isArray(meter?.rows) ||
		!Number.isFinite(meter.dailyUSD) ||
		meter.dailyUSD < 0
	)
		return missing;
	const day = localDate(at);
	const start = new Date(at);
	start.setDate(start.getDate() - 6);
	const from = week ? localDate(start.getTime()) : day;
	let cost = 0,
		requests = 0,
		unknown = 0,
		today = 0;
	for (const row of meter.rows) {
		if (
			typeof row?.day !== "string" ||
			![row.requests, row.cost, row.unknown].every(
				(n) => Number.isFinite(n) && n >= 0,
			)
		)
			return missing;
		if (row.day < from || row.day > day) continue;
		cost += row.cost;
		requests += row.requests;
		unknown += row.unknown;
		if (row.day === day) today += row.cost;
	}
	const cap = meter.dailyUSD;
	const balance = !cap
		? "未设每日预算。"
		: today >= cap
			? "已达每日预算，普通对话和分析暂停。"
			: "今日预算还剩 " + (cap - today).toFixed(4) + " 美元。";
	return (
		(week ? "近七天" : "今天") +
		" " +
		requests +
		" 次请求，已报 " +
		cost.toFixed(4) +
		" 美元，" +
		unknown +
		" 次费用未知或为零。\n" +
		balance +
		"\n桌宠与绑定微信合计，不含外部执行器。实际费用以服务商账单为准。"
	);
}

// The existing Host returns human-readable failure notices as replies. Do not
// parse those notices as slide rows, save them as reports or claim success.
export function modelProblem(value) {
	if (typeof value !== "string" || !value.trim())
		return "模型没有返回可用文字。";
	if (/^今日(?:已报)?费用达到预算|^已达每日预算/u.test(value))
		return "今日已报费用达到预算，暂停分析。可说「今日用量」核对，或在电脑调整预算。";
	if (
		/^(?:等待)?电脑主管回复超时|^暂时联系不上电脑主管|^本轮模型请求次数已用完|^主管这次没有返回完整答复|^共享记忆未连接/u.test(
			value,
		)
	)
		return value;
}
export class ModelNotice extends Error {}
