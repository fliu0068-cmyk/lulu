import { randomInt } from "node:crypto";
import { resolve } from "node:path";
import {
	connectHost,
	socketPath,
} from "../../../apps/agentherd/packages/host/src/server.ts";

const stages = {
	queued: "排队中",
	working: "执行中",
	"needs-owner": "等待确认",
	stuck: "受阻",
	done: "已完成",
	failed: "失败",
};
const help =
	"发送 /电脑任务 加任务内容，确认后在电脑的 weixin-workspace 中运行 Pi。\n/任务 查结果 · /待审批 查单项授权 · /停止任务 编号";
export const isRemote = (text) =>
	/^\/(电脑任务|确认执行|任务|待审批|同意|拒绝|停止任务|电脑状态)/u.test(text);
function quoted(value) {
	return String(value ?? "")
		.replace(/[\u202A-\u202E\u2066-\u2069]/gu, "")
		.split(/[\r\n]+/u)
		.map((s) => "｜" + s)
		.join("\n");
}
function openItems(view, pet, ids) {
	return view.items.flatMap((item) => {
		const card = pet.pending.find(
			(p) => p.target === item.id && p.count === undefined,
		);
		if (!card || !ids.includes(item.sessionId) || item.profileId !== "pi")
			return [];
		const actions = card.options.map((o) => o.action);
		if (!actions.includes("deny")) return [];
		return [
			{
				item,
				card,
				canAllow:
					actions.includes("allow") &&
					["low", "medium"].includes(item.risk) &&
					quoted(item.title).length <= 250 &&
					quoted(item.body).length <= 1050,
			},
		];
	});
}

// Actor and binding checks run in the listener before this per-binding router.
// Only task ids survive restart. A confirmation never outlives its displayed proposal.
export function remote(
	home,
	{ connect = connectHost, now = Date.now, store, signal } = {},
) {
	let ids = store?.taskIds(home) ?? [];
	let draft, approval;
	let busy = false;
	const ticket = () => ({
		code: String(randomInt(100000, 1000000)),
		until: now() + 120000,
	});
	return async (text) => {
		if (!isRemote(text)) return;
		if (signal?.aborted) return "连接已停止。";
		if (busy) return "上一条指令还在处理，请稍后查询。";
		const match = /^\/(\S+)(?:\s+([\s\S]+))?$/u.exec(text.trim());
		if (!match) return help;
		const [, op, arg] = match;
		if (op === "电脑任务") {
			draft = undefined;
			if (!arg || arg.length > 800 || arg.startsWith("/")) return help;
			draft = { ...ticket(), prompt: arg };
			return `电脑任务草稿（Pi，可能产生模型费用）\n${quoted(arg)}\n两分钟内发送 /确认执行 ${draft.code}`;
		}
		if (
			![
				"确认执行",
				"任务",
				"待审批",
				"同意",
				"拒绝",
				"停止任务",
				"电脑状态",
			].includes(op)
		)
			return help;
		const starting = op === "确认执行",
			deciding = op === "同意" || op === "拒绝";
		const intent = starting ? draft : approval;
		if (starting || deciding) {
			if (!intent || intent.code !== arg || intent.until <= now())
				return "确认码无效、已使用或已过期，请重新查询。";
			if (starting) draft = undefined;
			else approval = undefined;
		}
		busy = true;
		let client;
		const timeout = AbortSignal.timeout(30000);
		const cancelled = signal ? AbortSignal.any([signal, timeout]) : timeout;
		const abort = () => client?.close();
		cancelled.addEventListener("abort", abort, { once: true });
		try {
			client = await connect(socketPath(home));
			const host = client.host;
			const status = await host.status();
			if (
				!status.channel.local ||
				!status.channel.connected ||
				!status.channel.bound ||
				status.mode !== "observe" ||
				resolve(status.home) !== resolve(home)
			)
				return "请检查电脑的本地通道和档案，并切换到观察模式（observe）。";
			cancelled.throwIfAborted();
			if (op === "电脑状态") return "电脑已连接，本地通道正常。" + help;
			if (starting) {
				if (intent.until <= now()) return "确认码过期，请重新提交任务。";
				const id = await host.weixinStart(intent.prompt);
				if (typeof id !== "string" || !id) throw Error();
				store?.rememberTask(home, id);
				ids = [...ids, id];
				return `已提交电脑任务 #${ids.length}。发送 /任务 查询进度，/待审批 查看授权。`;
			}
			const view = await host.tasks();
			const owned = view.tasks.filter((t) => ids.includes(t.id));
			if (op === "任务" || op === "停止任务") {
				const n = Number(arg?.replace(/^#/u, ""));
				const selected = arg
					? owned.filter((t) => t.id === ids[n - 1])
					: owned
							.sort((a, b) => ids.indexOf(b.id) - ids.indexOf(a.id))
							.slice(0, 5);
				if (op === "停止任务") {
					if (!arg || selected.length !== 1) return "请发 /停止任务 编号。";
					cancelled.throwIfAborted();
					await host.stopTask(selected[0].id);
					return "已提交停止请求，请用 /任务 查询。";
				}
				if (!selected.length) return "没有找到当前微信绑定发起的任务。";
				return selected
					.map(
						(t) =>
							`#${ids.indexOf(t.id) + 1} ${stages[t.stage] ?? "未知"}\n${quoted(t.title)}\n${quoted(t.lastReport).slice(0, arg ? 1400 : 200)}`,
					)
					.join("\n")
					.slice(0, 1800);
			}
			const items = openItems(view, await host.pet(), ids);
			if (op === "待审批") {
				approval = undefined;
				const current = items[0];
				if (!current)
					return "没有可在微信处理的单项审批。其他卡片请到电脑查看。";
				const { item, canAllow } = current;
				approval = { ...ticket(), snapshot: JSON.stringify(current) };
				return `任务 #${ids.indexOf(item.sessionId) + 1} · 风险 ${item.risk}\n${quoted(item.title).slice(0, 250)}\n${quoted(item.body).slice(0, 1050)}\n两分钟内选择一次：\n${canAllow ? "/同意 " + approval.code : "此操作仅可在电脑同意"}\n/拒绝 ${approval.code}`;
			}
			const current = items.find((x) => JSON.stringify(x) === intent.snapshot);
			if (!current || intent.until <= now())
				return "审批已处理、已变化或过期，请重新查询。";
			if (op === "同意" && !current.canAllow)
				return "该操作请在电脑核对后处理。";
			cancelled.throwIfAborted();
			await host.petPress(current.item.id, op === "同意" ? "allow" : "deny");
			return `已提交${op}，请发 /任务 查看后续结果。`;
		} catch {
			return "电脑未连接或操作结果未确认。请先查看桌宠或发 /任务 核对，不自动重试。";
		} finally {
			cancelled.removeEventListener("abort", abort);
			client?.close();
			busy = false;
		}
	};
}
