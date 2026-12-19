// The model may request an offer. Only a fresh owner message can redeem it.
// Session/grant tokens never enter the prompt, journal or chat history.
import { isWeixinControl } from "../../../apps/agentherd/packages/host/src/weixin-controls.ts";
import { randomInt } from "node:crypto";
import {
	connectHost,
	socketPath,
} from "../../../apps/agentherd/packages/host/src/server.ts";
import { hostDeadline } from "../weixin/host-deadline.mjs";

export function hostAgent(home, session, valid, signal) {
	return async (args) => {
		const rpc = hostDeadline(7000, signal);
		try {
			if (!session || !(await valid())) throw Error("binding");
			await rpc.open(connectHost, socketPath(home));
			if (!(await valid())) throw Error("binding");
			const result =
				args.op === "style"
					? await rpc.call(
							"weixinStyle",
							session,
							...(args.edit === undefined ? [] : [args.edit]),
						)
					: args.op === "executors"
						? await rpc.call("weixinExecutors", session)
						: await rpc.call("weixinAgent", { ...args, session });
			if (!(await valid())) throw Error("binding");
			return result;
		} finally {
			rpc.close();
		}
	};
}

const offline = "无法核实电脑端状态，请稍后查询。不会自动重复提交。";
const end = new Set(["退出转接", "结束转接", "返回噜噜", "切回噜噜", "/end"]);
const revoke = new Set(["撤销查看", "撤销转接", "撤销接管", "撤销授权"]);
export function taskAccess({
	call,
	clean,
	now = Date.now,
	interrupted = false,
	fence = () => {},
}) {
	// A restart never restores write permission. Block ambiguous text until an explicit exit.
	let paused = interrupted;
	const writing = () => paused || link?.scope === "text";
	let pending,
		applying = false,
		cancelled = false,
		link,
		generation = 0;
	const ref = (id) => id.slice(0, 8);
	const summary = (r) => {
		const stage =
			{
				working: "运行中",
				done: "已结束",
				failed: "执行失败",
				stuck: "受阻",
				"needs-owner": "等待处理",
				queued: "排队中",
			}[r.stage] ?? "状态待查";
		return stage;
	};
	async function list() {
		const r = await call({ op: "discover" });
		if (r.state !== "ok" || !Array.isArray(r.tasks)) return offline;
		if (!r.tasks.length)
			return "当前没有可供申请的电脑任务。请先在电脑任务详情开放申请。";
		return (
			r.tasks.map((t) => ref(t.id) + " · " + summary(t)).join("\n") +
			"\n仅显示识别码和状态。回复「接入 识别码」申请只读查看。回复「接管 识别码」可申请向 Pi 原会话发文字，运行时需等本轮结束。"
		);
	}
	async function apply(request) {
		applying = true;
		try {
			return await call(request);
		} finally {
			applying = false;
		}
	}
	async function offer(code, scope = "read") {
		pending = undefined;
		if (link || paused || applying)
			return "请先退出当前申请或转接，再选择另一项。";
		const epoch = generation;
		const r = await apply({ op: "discover", scope });
		if (r.state !== "ok") return offline;
		const match = r.tasks?.filter((t) => t.id === code || ref(t.id) === code);
		if (scope === "text" && match?.length !== 1)
			return "未找到唯一且可隔离恢复的 Pi 会话。请先在电脑开放文字申请。待审批或未验证的会话不能接管。";
		if (match?.length !== 1) return "未唯一匹配，请查看「电脑任务」再选择。";
		const { id, version } = match[0];
		if (epoch !== generation || !version) return "任务状态变化，请重新选择。";
		const ticket = String(randomInt(100000, 1000000));
		pending = { id, version, ticket, scope, until: now() + 180000 };
		if (scope === "text") {
			pending.message =
				"允许本微信在 15 分钟内向任务 " +
				ref(id) +
				" 的 Pi 原会话发送后续文字并查看回复吗？首条文字会在本轮结束后关闭原桌面连接，隔离恢复原会话。使用原模型，可能产生费用。禁止工具、审批和文件外发。在电脑端开放的三分钟内回复「授权 " +
				ticket +
				"」，或发「取消」。";
			return pending.message;
		}
		pending.message =
			"要在本人微信查看电脑任务 " +
			ref(id) +
			"（" +
			summary(match[0]) +
			"）的报告吗？只读 15 分钟，不含写入、审批或文件外发。在电脑端开放的三分钟内回复「授权 " +
			ticket +
			"」，或直接取消。";
		return pending.message;
	}
	function clear() {
		generation++;
		pending = undefined;

		const old = link;
		link = undefined;
		return old;
	}
	// Retain only the fields required for an explicit revoke retry. Never restore
	// a forwarding link from this in-memory record, including after a lost receipt.
	let withdrawal, retry;
	const uncertain =
		"已停止本机转发，未核实电脑端撤权。请在电脑核对接管和在途消息。发「撤销转接」重试撤权，或发「返回噜噜」仅退出本机。";
	function startWithdrawal({ id, token, scope }) {
		paused = true;
		fence(true);
		retry = { id, token, scope };
		withdrawal = withdraw(retry);
		return withdrawal;
	}
	function leave(at) {
		fence(false, at);
		retry = undefined;
		paused = false;
	}
	const exiting = (text) =>
		end.has(text) ||
		revoke.has(text) ||
		(writing() &&
			["取消", "停止", "停止执行", "别发", "先别发"].includes(text));
	function interrupt(text) {
		// The reader sees cancellations before the ordered consumer reaches a queued grant.
		if (text === "取消" && (pending || applying) && !writing()) {
			cancelled = true;
			clear();
			return true;
		}
		if (!exiting(text)) return false;
		if (writing()) paused = true;
		const old = clear();
		if (old) startWithdrawal(old);
		return true;
	}
	async function release(text, at) {
		cancelled = false;
		const old = clear();
		if (old) startWithdrawal(old);
		if (!withdrawal && retry && !end.has(text)) startWithdrawal(retry);
		if (withdrawal) {
			const current = withdrawal;
			const result = await current;
			if (withdrawal === current) {
				withdrawal = undefined;
				if (result) leave(at);
			}
			return result ?? uncertain;
		}
		if (paused) {
			if (!end.has(text))
				return "转接已中断，未核实电脑端撤权。请在电脑核对，发「返回噜噜」仅退出本机。";
			leave(at);
			return "已退出本机转接，未核实电脑端撤权。请在电脑核对接管和在途消息。";
		}
		return "已退出转接。";
	}
	async function withdraw(old) {
		try {
			const r = await call({ op: "revoke", id: old.id, token: old.token });
			if (r?.state === "ok")
				return old.scope === "text"
					? "已撤销文字接管，回到噜噜。在途消息请核对原会话。"
					: "已撤销只读查看。";
		} catch {
			/* No receipt. Retry only on a new explicit request. */
		}
	}
	async function inspect(l) {
		const r = await call({ op: "inspect", id: l.id, token: l.token });
		if (link !== l || r.state !== (l.scope === "text" ? "text" : "readonly"))
			return;
		return r;
	}
	async function handle(text, at, requestId, verbatim, onReport) {
		if (exiting(text)) return release(text, at);
		if (text === "取消" && cancelled) {
			cancelled = false;
			return "已取消申请。";
		}
		if (paused && retry) return uncertain + "这条消息没有转发。";
		if (paused)
			return "上次转接已中断，这条消息没有转发。请先发「返回噜噜」，再重新选择任务。";
		const proposal = pending;
		pending = undefined;
		if (/^授权\s/u.test(text)) {
			if (
				!proposal?.sent ||
				!Number.isSafeInteger(at) ||
				at <= proposal.sent ||
				at > now() ||
				text !== "授权 " + proposal.ticket ||
				proposal.until <= now()
			)
				return "这次没有匹配的转接确认，未授权。";
			const { id, version, scope } = proposal;
			const epoch = generation;
			if (scope === "text") {
				paused = true;
				fence(true);
			}
			const r = await apply({ op: "grant", id, version, scope });
			if (
				!r.token ||
				r.state !== (scope === "text" ? "text" : "readonly") ||
				(scope === "text" && !r.version)
			)
				return paused
					? "未能确认文字授权。请发「返回噜噜」退出并在电脑核对。"
					: "任务已变化或无法授权。请重新查看电脑任务。";
			if (epoch !== generation) {
				return (
					(await startWithdrawal({ id, scope, token: r.token })) ?? uncertain
				);
			}
			if (scope === "text") {
				paused = false;
				if (r.waiting) {
					const message =
						ref(id) +
						" · 已登记接管意向，等待电脑本轮结束。没有排队文字。发「转接进度」核实可用状态，或发「返回噜噜」退出。";
					link = {
						id,
						token: r.token,
						scope,
						version: r.version,
						waiting: true,
						message,
					};
					return message;
				}
				const message =
					"已授权向 " +
					ref(id) +
					" 的 Pi 原会话发文字。下一条文字会直接交给它，恢复结果以「转接进度」为准。发「返回噜噜」退出。";
				link = { id, token: r.token, scope, version: r.version, message };
				return message;
			}
			link = { id, token: r.token, scope };
			return (
				"已获准只读查看 " +
				ref(id) +
				"。发「转接进度」查看报告，或「撤销查看」。"
			);
		}
		if (link && text === "转接进度") {
			const l = link;
			const r = await inspect(l);
			if (!r) {
				if (link === l) {
					clear();
					paused = l.scope === "text";
				}
				return paused
					? "文字接管已失效。请发「返回噜噜」退出。"
					: "查看授权已失效，请重新选择任务。";
			}
			if (l.scope === "text") {
				// A lost initial receipt leaves the phone fenced. Only a fresh owner query
				// may redisplay the verified grant. Never repeat grant or forward old text.
				if (
					!l.sent &&
					r.version === l.version &&
					r.outcome === (l.waiting ? "waiting" : "ready")
				) {
					onReport?.(async () => {
						const fresh = await inspect(l);
						return fresh?.outcome === r.outcome && fresh.version === r.version;
					});
					return l.message;
				}
				if (r.outcome === "waiting")
					return ref(l.id) + " · 仍在等待电脑本轮结束，未接管。";
				if (l.waiting) {
					if (r.outcome !== "ready" || !r.version || r.version === l.version)
						return "尚未核实接管回执，请发「返回噜噜」退出后重新申请。";
					l.readyVersion = r.version;
					l.readyMessage =
						ref(l.id) +
						" · 电脑本轮已结束。请现在发送新文字，收到后将切换到隔离连接。等待期间的文字没有保留。";
					onReport?.(async () => {
						const fresh = await inspect(l);
						return fresh?.outcome === "ready" && fresh.version === r.version;
					});
					return l.readyMessage;
				}
				if (r.outcome === "pending")
					return ref(l.id) + " · 正在恢复或等待原会话回复。";
				if (r.outcome === "unknown" || r.outcome === "denied") {
					l.blocked = true;
					return r.outcome === "unknown"
						? "上条消息结果未确认，已暂停转发。请核对电脑原会话，未自动重试。"
						: "原会话无法安全恢复，未转发。请发「返回噜噜」退出。";
				}
				if (!r.version || !["ready", "done"].includes(r.outcome))
					return offline;
				if (l.blocked && (r.outcome !== "done" || r.version === l.version))
					return offline;
				if (r.outcome === "ready")
					return ref(l.id) + " · 已授权，尚未发送新消息。";
			}
			onReport?.(async () => {
				const fresh = await inspect(l);
				return (
					!!fresh &&
					fresh.report === r.report &&
					fresh.stage === r.stage &&
					fresh.version === r.version &&
					fresh.outcome === r.outcome
				);
			});
			const report =
				ref(l.id) +
				" · " +
				summary(r) +
				"\n" +
				(clean(r.report).slice(0, 1600) || "暂无可核实的报告。");
			if (l.scope === "text" && r.version !== l.version) {
				l.readyMessage = report;
				l.readyVersion = r.version;
			}
			return report;
		}
		if (link?.scope === "text") {
			const l = link;
			if (l.waiting)
				return "接管尚未就绪，这条文字未转发、未排队。请发「转接进度」。";
			if (
				!l.sent ||
				!Number.isSafeInteger(at) ||
				at <= l.sent ||
				at > now() ||
				!/^[0-9a-f]{64}$/u.test(requestId ?? "")
			)
				return "未核实新消息或接管回执，未转发。可发「返回噜噜」退出。";
			if (l.blocked) return "上一条结果待核对，这条未转发。请发「转接进度」。";
			const body = verbatim ?? text;
			if (
				body.trim() !== text ||
				!text ||
				body.length > 800 ||
				clean(body) !== body ||
				isWeixinControl(text)
			)
				return "控制指令、敏感内容或超过 800 字的文字不转发。请先发「返回噜噜」再操作。";
			l.blocked = true;
			const result = await call({
				op: "send",
				id: l.id,
				token: l.token,
				version: l.version,
				requestId,
				text: body,
			}).catch(() => null);
			if (l !== link || !result) return offline;
			if (result.state === "queued")
				return (
					"已登记 " +
					ref(l.id) +
					" 的文字，尚未确认执行。发「转接进度」查回复。"
				);
			if (result.state === "busy") {
				l.blocked = false;
				return "原会话忙，这条没有排队或转发。请稍后核对进度。";
			}
			if (result.state === "denied")
				return "任务或权限已变化，未转发。请发「返回噜噜」退出。";
			return offline;
		}
		if (text.startsWith("接管 ")) return offer(text.slice(3).trim(), "text");
		if (text === "电脑任务") return list();
		if (text.startsWith("接入 ")) return offer(text.slice(3).trim());
		if (text === "转接进度") return "目前没有已授权查看的电脑任务。";
		if (proposal && text === "取消") return "已取消申请。";
	}
	return {
		list,
		offer,
		release,
		interrupt,
		writing,
		busy: () => !!pending || applying || cancelled || writing(),
		delivered(message) {
			if (link?.readyVersion && link.readyMessage === message) {
				link.waiting = false;
				link.blocked = false;
				link.version = link.readyVersion;
				delete link.readyMessage;
				delete link.readyVersion;
				link.sent = now();
			}
			if (link?.scope === "text" && !link.sent && link.message === message)
				link.sent = now();
			if (pending && pending.message === message && !pending.sent)
				pending.sent = now();
		},
		handle,
	};
}
