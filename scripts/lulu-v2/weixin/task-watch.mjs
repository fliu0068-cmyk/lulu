// Follow only tasks registered by this binding. Never push arbitrary agent output.
import { workFiles } from "../../../apps/agentherd/packages/host/src/lulu-workspace.ts";
import { socketPath } from "../../../apps/agentherd/packages/host/src/server.ts";
const outcomes = { done: "已结束", failed: "执行失败", stuck: "受阻" };
export function taskWatch(
	home,
	{ store, valid, now = Date.now, connect, signal },
) {
	const watching = new Map(store?.pendingWatches?.(home) ?? []);
	const started = new Map(watching);
	function save(n, state) {
		if (state) watching.set(n, state);
		else watching.delete(n);
		store?.saveWatch?.(home, n, state);
	}
	const finished = new Set();
	let nextCheck = 0;
	function startedTask(id, n, previousUpdate, prefix) {
		if (!valid || !store) return;
		started.set(n, { id, previousUpdate, prefix });
		finished.delete(n);
		save(n, { ...started.get(n), until: now() + 6 * 3600000 });
	}
	function command(text) {
		const input = text.trim().replace(/[。！!]$/u, "");
		const cancel = input.match(/^(?:取消|关闭)(?:第?(\d+)号?)?任务通知$/u);
		if (cancel) {
			if (cancel[1]) save(Number(cancel[1]));
			else for (const n of watching.keys()) save(n);
			return "已取消相应的微信任务通知，电脑任务仍按原计划执行。";
		}
		if (input === "查看任务通知")
			return watching.size
				? "正在关注任务 " +
						[...watching.keys()].map((n) => "#" + n).join("、") +
						"。说「取消任务通知」可关闭。"
				: "当前没有启用微信任务通知。";
		const m = input.match(
			/^(?:(?:第?\s*#?(\d+)\s*号?|这个|该)?任务[，, ]*)?(?:完成|做好|做完|结束)(?:后|了|时)?(?:就)?(?:通知我|提醒我|告诉我|跟我说一声)$/u,
		);
		if (!m) return;
		const n = m[1]
			? Number(m[1])
			: started.size === 1
				? [...started.keys()][0]
				: undefined;
		if (!started.size)
			return "这次连接还没有新提交的电脑任务。请说「任务怎么样了」查看已有任务。";
		if (!started.has(n))
			return (
				"请指定本次连接提交的任务编号，例如「第" +
				[...started.keys()].at(-1) +
				"号任务完成后通知我」。"
			);
		if (finished.has(n))
			return "已尝试通知此任务的最终状态。请说「第" + n + "号任务结果」核对。";
		if (!watching.has(n))
			save(n, { ...started.get(n), until: now() + 6 * 3600000 });
		return (
			"已关注任务 #" +
			n +
			"。最多六小时，待审批、受阻或结束时会尝试通知你，按原要求回传附件。可说「取消任务通知」。"
		);
	}
	async function take(present, managing) {
		for (const [n, w] of watching) if (w.until <= now()) save(n);
		if (!watching.size || signal?.aborted || now() < nextCheck) return;
		nextCheck = now() + 10000;
		let client,
			closed = false;
		const timeout = AbortSignal.timeout(5000);
		const stop = signal ? AbortSignal.any([timeout, signal]) : timeout;
		const end = Promise.withResolvers();
		const abort = () => end.resolve();
		stop.addEventListener("abort", abort, { once: true });
		async function inspect() {
			if (!(await valid()) || closed) return;
			const c = await connect(socketPath(home));
			if (closed) {
				c.close();
				return;
			}
			client = c;
			const status = await client.host.status();
			if (
				closed ||
				status.home !== home ||
				!["observe", "assist"].includes(status.mode) ||
				!status.channel.local ||
				!status.channel.bound ||
				!status.channel.connected
			)
				return;
			const view = await client.host.tasks();
			if (closed || !(await valid()) || closed || stop.aborted) return;
			const ids = store.taskIds(home);
			// Snapshot the queue so moving an inspected task cannot revisit it.
			for (const [n, w] of [...watching]) {
				if (closed || stop.aborted) return;
				if (watching.get(n) !== w) continue;
				watching.delete(n);
				watching.set(n, w);
				if (ids[n - 1] !== w.id || now() >= w.until) {
					save(n);
					continue;
				}
				const t = view.tasks.find((row) => row.id === w.id);
				if (
					!t ||
					(w.previousUpdate &&
						(!t.updatedAt || w.previousUpdate === t.updatedAt))
				)
					continue;
				const label = "任务 #" + n;
				if (t.stage === "needs-owner") {
					const key = view.items
						.filter((row) => row.sessionId === w.id)
						.map((row) => row.id)
						.sort()
						.join(",");
					if (!key || key === w.notified) continue;
					const proposal = await present?.(view, client.host, w.id);
					if (
						closed ||
						stop.aborted ||
						watching.get(n) !== w ||
						proposal === ""
					)
						continue;
					w.notified = key;
					save(n, w);
					if (proposal) return proposal;
					return (
						label +
						" 等待确认。请说「第" +
						n +
						"号任务进度」核对操作，或到电脑查看。此消息不能直接批准操作。"
					);
				}
				if (!Object.hasOwn(outcomes, t.stage)) {
					if (
						!w.prefix &&
						managing?.progress &&
						managing(w.id) &&
						["working", "queued"].includes(t.stage) &&
						!view.items.some((i) => i.sessionId === w.id)
					) {
						const progress = managing.progress(t, n);
						if (progress) return progress;
					}
					continue;
				}
				const event =
					!w.prefix && managing?.(w.id)
						? { completed: w.id, version: t.updatedAt, n }
						: undefined;
				// A durable consumer must claim this version before we forget it.
				if (event && managing.capture && !managing.capture(event)) continue;
				save(n);
				finished.add(n);
				if (event) return event;
				if (w.prefix && t.stage === "done") {
					try {
						const workspace = workFiles(home);
						const names = workspace
							.list()
							.filter((name) => name.startsWith(w.prefix));
						if (!names.length || names.length > 5) throw Error();
						const files = names.map((name) => ({
							name: name.slice(w.prefix.length),
							data: workspace.read(name),
						}));
						if (
							files.some(
								(f) => !f.data.length || !/^[\p{L}\p{N}_-]/u.test(f.name),
							)
						)
							throw Error();
						return {
							text:
								label +
								" 已结束，找到 " +
								files.length +
								" 份文件，请在微信核对附件。",
							files,
						};
					} catch {
						return (
							label +
							" 已结束，但没能核实要回传的文件。请说「查看工作文件」核对。"
						);
					}
				}
				return (
					label +
					" " +
					outcomes[t.stage] +
					"。说「第" +
					n +
					"号任务结果」查看报告。" +
					(t.stage === "done" ? "需要取回文件时说「查看工作文件」。" : "")
				);
			}
		}
		try {
			return await Promise.race([inspect(), end.promise]);
		} catch {
			return undefined;
		} finally {
			closed = true;
			stop.removeEventListener("abort", abort);
			client?.close();
		}
	}
	return {
		startedTask,
		reported(id, version) {
			for (const [n, w] of watching)
				if (
					w.id === id &&
					!w.prefix &&
					version &&
					w.previousUpdate !== version
				) {
					save(n);
					finished.add(n);
				}
		},
		command,
		take,
		delivering: (id) =>
			[...watching.values()].some((w) => w.id === id && w.prefix),
		has: (id) => [...started.values()].some((v) => v.id === id),
	};
}
