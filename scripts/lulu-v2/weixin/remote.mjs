import { immediateUpdate } from "./task-update.mjs";
import { searchTasks } from "../../../apps/agentherd/packages/herder/src/tools.ts";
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
	"直接说想让电脑做什么，确认草稿后启动。问「任务怎么样了」查结果，问「待审批」看授权。";
export const isRemote = (text) =>
	/^\/(续做|查找任务|电脑任务|确认执行|任务|待审批|同意|拒绝|停止任务|电脑状态)/u.test(
		text,
	);
function quoted(value) {
	return String(value ?? "")
		.replace(/[\u202A-\u202E\u2066-\u2069]/gu, "")
		.split(/[\r\n]+/u)
		.map((s) => "｜" + s)
		.join("\n");
}
function report(text, home) {
	return (text ?? "")
		.replaceAll(home + "/weixin-workspace/", "")
		.replaceAll(home, "预览目录")
		.replace(/^已报告[：:]\s*/u, "")
		.replace(/ 就在 `预览目录\/[^`]*…$/u, "。");
}
function priority(stage) {
	return ["needs-owner", "stuck", "failed"].indexOf(stage) + 1 || 4;
}
function taskResult(task, home, number, detail) {
	const raw = report(task.lastReport, home).trim();
	const text = raw ? quoted(raw) : "";
	const limit = detail ? 1250 : 125;
	const lines = [];
	if (text)
		lines.push(
			text.length > limit
				? text.slice(0, limit) + (detail ? "…（完整报告见电脑）" : "…")
				: text,
		);
	if (task.stage === "done") {
		if (!text) lines.push("尚无结果报告，请在电脑核对产物。");
		else if (detail) lines.push("以上是执行器报告，产物尚未独立核验。");
	} else if (["failed", "stuck"].includes(task.stage)) {
		lines.push(
			detail
				? "请先核对已执行的步骤和已有文件，避免重复操作。如需继续可发「继续第" +
						number +
						"号任务，先核对进度并说明阻塞原因」，确认草稿后才会续做。"
				: "先核对进度，再决定是否续做。",
		);
	}
	return lines.length ? "\n" + lines.join("\n") : "";
}
function operationNote(item, home) {
	if (item.operation === "command")
		return "运行命令，可能包含多个操作。请核对完整原文，无法保证撤销。";
	if (!["file-read", "file-edit"].includes(item.operation)) return "";
	const base =
		item.cwd === resolve(home, "weixin-workspace")
			? "工作目录为微信工作目录。"
			: "请在电脑核对工作目录。";
	return item.operation === "file-read"
		? "读取文件。" + base
		: "写入或修改文件，可能覆盖原内容，无法保证撤销。" + base;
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
					!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u.test(
						item.title + item.body,
					) &&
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
	{ connect = connectHost, now = Date.now, store, signal, updateMs = 0 } = {},
) {
	let ids = store?.taskIds(home) ?? [];
	let draft, approval, offered, choice;
	let busy = false;
	const ticket = () => ({
		code: String(randomInt(100000, 1000000)),
		until: now() + 120000,
	});
	function offer(target, message) {
		offered = { target, message };
		return message;
	}
	function present(current, unique) {
		const { item, canAllow } = current;
		approval = { ...ticket(), snapshot: JSON.stringify(current) };
		const title = quoted(item.title).slice(0, 250);
		const body =
			item.title === item.body ? "" : "\n" + quoted(item.body).slice(0, 1050);
		const level = { low: "低", medium: "中", high: "高" }[item.risk] ?? "未知";
		const note = operationNote(item, home);
		const details = canAllow ? "" : "\n请到电脑查看完整审批详情。";
		const message = `任务 #${ids.indexOf(item.sessionId) + 1} 需要你确认（风险${level}）\n${note ? note + "\n" : ""}${title}${body}${details}\n${unique && canAllow ? "两分钟内直接回复「同意这一步」或「拒绝这一步」。也可用下面的指令。" : "两分钟内选择一次，斜杠可省略。"}\n${canAllow ? "/同意 " + approval.code : "此操作仅可在电脑同意"}\n/拒绝 ${approval.code}`;
		return unique && canAllow ? offer(approval, message) : message;
	}
	async function receipt(client, id, previousItem, signal, prefix) {
		const fallback = prefix + "问我「任务怎么样了」查看后续结果。";
		if (!ids.includes(id) || !updateMs) return fallback;
		try {
			const next = await immediateUpdate(
				client,
				home,
				id,
				previousItem,
				signal,
				updateMs,
			);
			if (
				!next ||
				signal.aborted ||
				(store && !store.taskIds(home).includes(id))
			)
				return fallback;
			if (next.view) {
				const cards = openItems(next.view, next.pet, [id]);
				if (cards.length !== 1) return fallback;
				return prefix + "\n" + present(cards[0], next.view.items.length === 1);
			}
			const result = taskResult(next.task, home, ids.indexOf(id) + 1, true);
			return (
				prefix +
				"\n任务 #" +
				(ids.indexOf(id) + 1) +
				" " +
				stages[next.task.stage] +
				result
			);
		} catch {
			// The mutation already succeeded. Failure to read its status must not invite replay.
			return fallback;
		}
	}
	const route = async (text, quick = false, selectedId) => {
		if (!isRemote(text)) return;
		if (signal?.aborted) return "连接已停止。";
		if (busy) return "上一条指令还在处理，请稍后查询。";
		const match = /^\/(\S+)(?:\s+([\s\S]+))?$/u.exec(text.trim());
		if (!match) return help;
		const [, op, arg] = match;
		if (op === "续做") {
			draft = undefined;
			if (!arg || arg.length > 800 || arg.startsWith("/"))
				return "请发「继续第1号任务，补充结论」这样的要求，不超过 800 字。";
		}
		if (op === "电脑任务") {
			draft = undefined;
			if (!arg || arg.startsWith("/")) return help;
			if (arg.length > 800) return "任务超过 800 字，请精简后再发。尚未启动。";
			draft = { ...ticket(), prompt: arg };
			return offer(
				draft,
				`电脑任务草稿（默认在微信工作目录运行，可能产生模型费用。按兼容性选择 Pi、Codex 或 Claude，后两者需在电脑审批。可在任务开头写“用Pi：”指定执行器）\n${quoted(arg)}\n两分钟内直接回复「确认执行」，也可发送 /确认执行 ${draft.code}`,
			);
		}
		if (
			![
				"续做",
				"任务追问",
				"确认执行",
				"任务",
				"待审批",
				"同意",
				"拒绝",
				"停止任务",
				"电脑状态",
				"查找任务",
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
				if (intent.taskId) {
					const number = ids.indexOf(intent.taskId) + 1;
					if (!number || !store?.taskIds(home).includes(intent.taskId))
						return "绑定已变化，未续做。";
					const result = await host.weixinContinue(
						intent.taskId,
						intent.updatedAt,
						intent.prompt,
					);
					if (result === "changed")
						return "任务状态已变化，请重新查看进度后再续做。";
					if (result === "unavailable")
						return "原会话无法恢复，未新建任务。要另建吗？请发送 /电脑任务 和完整要求。";
					if (result !== "queued") throw Error();
					return `已把补充要求交给原任务 #${number}，没有新建任务。发「第${number}号任务进度」查看。`;
				}
				const id = await host.weixinStart(intent.prompt);
				if (typeof id !== "string" || !id) throw Error();
				store?.rememberTask(home, id);
				ids = [...ids, id];
				return await receipt(
					client,
					id,
					undefined,
					cancelled,
					`已提交电脑任务 #${ids.length}。`,
				);
			}
			const view = await host.tasks();
			const currentIds = store?.taskIds(home) ?? ids;
			const owned = view.tasks.filter(
				(t) => ids.includes(t.id) && currentIds.includes(t.id),
			);
			let reference;
			if (op === "续做" || op === "任务追问") {
				const number = arg?.match(
					/(?:^|任务\s*|继续\s*)#(\d+)|(?:第\s*)?(\d+)\s*号?任务/u,
				);
				const target =
					selectedId ??
					(number ? ids[Number(number[1] ?? number[2]) - 1] : undefined);
				if (!target && !number && owned.length > 1) {
					const recent = owned
						.sort((a, b) => ids.indexOf(b.id) - ids.indexOf(a.id))
						.slice(0, 5);
					choice = {
						op,
						arg,
						until: now() + 120000,
						ids: recent.map((t) => t.id),
					};
					return (
						`你指的是哪一项？请回复「选 #编号」，例如选 #${ids.indexOf(recent[0].id) + 1}。\n` +
						recent
							.map(
								(t) =>
									`#${ids.indexOf(t.id) + 1} ${stages[t.stage] ?? "未知"} ${quoted(report(t.title, home)).slice(0, 70)}`,
							)
							.join("\n")
					);
				}
				reference = target
					? owned.find((t) => t.id === target)
					: number
						? undefined
						: owned[0];
				if (!reference) return "没有找到当前微信绑定发起的任务。";
				if (op === "续做") {
					if (
						!reference.updatedAt ||
						!["done", "failed", "stuck"].includes(reference.stage) ||
						view.items.some((i) => i.sessionId === reference.id)
					)
						return "这项任务还在处理或等待确认，请先查看任务进度。";
					draft = {
						...ticket(),
						prompt: arg,
						taskId: reference.id,
						updatedAt: reference.updatedAt,
					};
					return offer(
						draft,
						`续做草稿 · 原任务 #${ids.indexOf(reference.id) + 1}（可能产生模型费用）\n${quoted(report(reference.title, home)).slice(0, 130)}\n补充要求\n${quoted(arg)}\n两分钟内回复「确认执行」，也可发送 /确认执行 ${draft.code}`,
					);
				}
			}
			if (
				op === "任务" ||
				op === "任务追问" ||
				op === "停止任务" ||
				op === "查找任务"
			) {
				const n = Number(arg?.replace(/^#/u, ""));
				const selected = reference
					? [reference]
					: op === "查找任务"
						? searchTasks(owned, arg ?? "").slice(0, 5)
						: arg
							? owned.filter((t) => t.id === ids[n - 1])
							: owned
									.sort(
										(a, b) =>
											priority(a.stage) - priority(b.stage) ||
											ids.indexOf(b.id) - ids.indexOf(a.id),
									)
									.slice(0, 5);
				if (op === "停止任务") {
					if (!arg || selected.length !== 1) return "请发 /停止任务 编号。";
					cancelled.throwIfAborted();
					await host.stopTask(selected[0].id);
					return "已提交停止请求，请用 /任务 查询。";
				}
				if (!selected.length) return "没有找到当前微信绑定发起的任务。";
				const detailed = selected.length === 1;
				const attention = owned.filter(
					(task) => priority(task.stage) < 4,
				).length;
				const reminder =
					op === "任务" && !arg && attention
						? "有 " +
							attention +
							" 项需要关注，优先显示待确认、受阻和失败的任务。\n"
						: "";
				const summary =
					reminder +
					selected
						.map(
							(t) =>
								`#${ids.indexOf(t.id) + 1} ${stages[t.stage] ?? "未知"}\n${quoted(report(t.title, home)).slice(0, 130)}${taskResult(t, home, ids.indexOf(t.id) + 1, detailed)}`,
						)
						.join("\n")
						.slice(0, 1800);
				if (!selected.some((t) => t.stage === "needs-owner")) return summary;
				const waiting = openItems(
					view,
					await host.pet(),
					selected.map((t) => t.id),
				);
				if (waiting.length !== 1)
					return (
						summary + "\n可问「待审批」查看单项操作，其他卡片请到电脑查看。"
					);
				return (
					summary.slice(0, 370) +
					"\n\n" +
					present(waiting[0], view.items.length === 1)
				);
			}
			const items = openItems(
				view,
				await host.pet(),
				owned.map((task) => task.id),
			);
			if (op === "待审批") {
				approval = undefined;
				const current = items[0];
				if (!current)
					return "没有可在微信处理的单项审批。其他卡片请到电脑查看。";
				return present(current, view.items.length === 1);
			}
			const current = items.find((x) => JSON.stringify(x) === intent.snapshot);
			if (
				(quick && view.items.length !== 1) ||
				!current ||
				intent.until <= now()
			)
				return "审批已处理、已变化或过期，请重新查询。";
			if (op === "同意" && !current.canAllow)
				return "该操作请在电脑核对后处理。";
			cancelled.throwIfAborted();
			await host.petPress(current.item.id, op === "同意" ? "allow" : "deny");
			return await receipt(
				client,
				current.item.sessionId,
				current.item.id,
				cancelled,
				`已提交${op}。`,
			);
		} catch {
			return "电脑未连接或操作结果未确认。请先查看桌宠或发 /任务 核对，不自动重试。";
		} finally {
			cancelled.removeEventListener("abort", abort);
			client?.close();
			busy = false;
		}
	};

	// Only the very next fresh message after a confirmed delivery may omit the ticket.
	route.delivered = (reply) => {
		if (offered && reply.endsWith(offered.message)) offered.sent = now();
	};
	route.follow = (text, at) => {
		const previous = offered;
		offered = undefined;
		const pending = choice;
		choice = undefined;
		if (
			/^(?:我?拒绝(?:覆盖|写入|修改|删除)[^，,。！!]*[，, ]+)?请?(?:不要|别)执行任何操作(?:[，, ]+只回复已取消)?[。！!]?$/u.test(
				text.trim(),
			)
		) {
			const cancelled = draft && draft.until > now();
			draft = undefined;
			approval = undefined;
			return (
				(cancelled
					? "已取消未提交的电脑任务草稿。"
					: "本条未执行任何电脑操作。") +
				"已运行的任务和待审批项未改变。如需拒绝审批，请重新查看待审批。"
			);
		}
		const pick = text.match(/^选\s*#?(\d+)$/u);
		if (pick) {
			const id = ids[Number(pick[1]) - 1];
			if (!pending || pending.until <= now() || !pending.ids.includes(id))
				return "没有对应的有效选项，请重新查询。";
			return route(
				"/" + pending.op + (pending.arg ? " " + pending.arg : ""),
				false,
				id,
			);
		}
		if (!["确认执行", "同意这一步", "拒绝这一步"].includes(text)) return;
		const target = text === "确认执行" ? draft : approval;
		if (
			!target ||
			previous?.target !== target ||
			previous.sent === undefined ||
			!Number.isSafeInteger(at) ||
			at <= previous.sent ||
			at > now() ||
			target.until <= now()
		)
			return "没有对应的有效确认。请核对原消息里的六位码，或重新查询。";
		return route(
			"/" +
				(target === draft ? "确认执行" : text.slice(0, 2)) +
				" " +
				target.code,
			true,
		);
	};
	return route;
}
