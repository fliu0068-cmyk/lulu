import { day } from "./local-search.mjs";
import {
	connectHost,
	socketPath,
} from "../../../apps/agentherd/packages/host/src/server.ts";
import { isLuluMemoryRequest } from "../../../apps/agentherd/packages/herder/src/lulu-memory.ts";
import {
	isTopic,
	topicUsesModel,
} from "../../../apps/agentherd/packages/herder/src/lulu-topic.ts";
import { isSharedCommand } from "../../../apps/agentherd/packages/herder/src/lulu-shared.ts";

// The listener keeps recent text pairs for its current owner. The resident
// Herder selects tools. No model keys, desktop transcript or fallback model here.
export function supervisor(
	home,
	{ sharedSession, connect = connectHost, signal, timeoutMs = 65000 } = {},
) {
	const history = [];

	function remember(text, reply) {
		if (reply.length > 3000) history.length = 0;
		else history.push(text, reply);
		// Keep complete pairs. The host accepts 3000 units per message.
		while (
			history.length > 12 ||
			history.reduce((sum, line) => sum + line.length, 0) > 6000
		)
			history.splice(0, 2);
	}
	const chat = async (text, locationPending = false) => {
		if (text === "/清空") {
			history.length = 0;

			return "已清空本次微信对话上下文。";
		}
		const sharing = isSharedCommand(text) || isLuluMemoryRequest(text);
		if ((sharing || isTopic(text)) && !sharedSession)
			return "共享笔记尚未启用，这条命令未发送给模型。";
		const localTopic = isTopic(text) && !topicUsesModel(text);
		const cancelled = AbortSignal.any([
			AbortSignal.timeout(timeoutMs),
			...(signal ? [signal] : []),
		]);
		let client;
		// Ending a socket does not guarantee that an outstanding RPC will settle.
		const deadline = Promise.withResolvers();
		const abort = () => deadline.reject(cancelled.reason);
		cancelled.addEventListener("abort", abort, { once: true });
		const wait = (operation) => Promise.race([operation, deadline.promise]);
		try {
			cancelled.throwIfAborted();
			client = await wait(
				Promise.resolve(connect(socketPath(home))).then((connection) => {
					if (cancelled.aborted) {
						connection.close();
						cancelled.throwIfAborted();
					}
					return connection;
				}),
			);
			cancelled.throwIfAborted();
			const s = await wait(client.host.status());
			if (
				s.home !== home ||
				!s.channel.local ||
				!s.channel.connected ||
				!s.channel.bound ||
				!["observe", "assist"].includes(s.mode)
			)
				throw Error();
			cancelled.throwIfAborted();
			if (sharing) {
				const reply = await wait(client.host.weixinShared(sharedSession, text));
				if (typeof reply !== "string" || !reply) throw Error();
				return reply;
			}
			const reserved = localTopic ? 0 : 4;
			const propose = (budget) =>
				wait(
					client.host.weixinTurn({
						...(sharedSession
							? { session: sharedSession, discoveryDate: day() }
							: {}),
						text,
						history: [...history],
						budget,
						locationPending,
					}),
				);
			let r = await propose(reserved || 1);
			// One empty read-only proposal can be retried inside this turn's budget.
			// Never retry a timeout, a tool decision, or a task dispatch.
			if (
				!cancelled.aborted &&
				!isTopic(text) &&
				!r.action &&
				!r.reply &&
				!r.timedOut &&
				!r.limitReached &&
				Number.isInteger(r.requests) &&
				r.requests > 0 &&
				r.requests < reserved
			) {
				const second = await propose(reserved - r.requests);
				r = { ...second, requests: r.requests + second.requests };
			}
			cancelled.throwIfAborted();
			if (
				!Number.isInteger(r.requests) ||
				r.requests < 0 ||
				r.requests > reserved
			)
				throw Error();
			if (r.timedOut)
				return "电脑主管回复超时，没有启动新任务，也没有自动重试。";
			if (r.limitReached)
				return "本轮模型请求次数已用完，没能完成核实。没有启动新任务。";
			if (sharedSession && r.search && r.action)
				return { intent: "session_start", lookup: true };
			if (r.action === "session_start" || r.action === "continue_preview") {
				const delivery = r.deliver === true ? { deliver: true } : {};
				if (r.goal) delivery.goal = r.goal;
				if (r.action === "continue_preview")
					return { intent: r.action, ...delivery };
				if (r.usePrevious && !locationPending)
					return "请把任务和位置一起发给我。";
				return r.usePrevious
					? { intent: "session_start", ...delivery, usePrevious: true }
					: { intent: "session_start", ...delivery };
			}
			if (r.action === "session_list" || r.action === "decisions_list")
				return { intent: r.action };
			if (r.action || typeof r.reply !== "string" || !r.reply.trim())
				return "主管这次没有返回完整答复，没有启动新任务。";
			if (isTopic(text) || !r.requests) return r.reply;
			remember(text, r.reply);
			return r.askLocation ? { askLocation: true, reply: r.reply } : r.reply;
		} catch {
			if (sharing)
				return "共享记忆操作未确认，请先用 /查共享 核对。没有自动重试。";
			if (cancelled.reason?.name === "TimeoutError")
				return "等待电脑主管回复超时，没有自动重试。请稍后再试。";
			return "暂时联系不上电脑主管，请检查预览桌宠是否已更新并启动。没有自动重试。";
		} finally {
			cancelled.removeEventListener("abort", abort);
			client?.close();
		}
	};
	// Keep the actual task outcome so a follow-up can refer to it.
	chat.taskResult = (question, answer) => {
		if (typeof answer !== "string" || question.length > 3000) return;
		const summary = answer.includes("风险")
			? "当前任务需要本人确认，未代为批准。"
			: answer.slice(0, 1200);
		remember(question, summary);
	};
	return chat;
}
