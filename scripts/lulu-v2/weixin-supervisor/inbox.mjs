import { setTimeout as wait } from "node:timers/promises";
// One network reader. Only the ordered consumer advances the durable cursor.
// The next long poll can run during a model turn; no credentials are spooled.
export async function supervise(
	store,
	api,
	answer,
	signal,
	{ poll, inbound, log = console.log, idle = 2000 },
) {
	const controller = new AbortController();
	const live = AbortSignal.any([signal, controller.signal]);
	let cursor = store.get().cursor,
		failed = 0,
		lastIdle = Date.now();
	const queue = [],
		received = new Set();
	let wake;
	const pump = async () => {
		while (!live.aborted) {
			if (queue.length >= 8) {
				await wait(150);
				continue;
			}
			const account = store.get();
			if (!account) {
				controller.abort();
				return;
			}
			try {
				const r = await api.getUpdates({
					baseUrl: account.baseUrl,
					token: account.token,
					get_updates_buf: cursor,
					timeoutMs: 25000,
					abortSignal: live,
				});
				if (live.aborted) return;
				if (r.ret === -14 || r.errcode === -14) {
					log("微信绑定已失效");
					controller.abort();
					return;
				}
				if (r.ret || r.errcode) throw Error("updates");
				if (r.get_updates_buf) cursor = r.get_updates_buf;
				for (const m of r.msgs ?? []) {
					const input = inbound(m, account, Date.now(), true, true);
					if (!input || received.has(input.id) || store.seen?.(input.id))
						continue;
					received.add(input.id);
					if (received.size > 512)
						received.delete(received.keys().next().value);
					answer.arrival?.(input);
				}
				// Keep the durable cursor on the last message of each batch.
				if (answer.inLane && r.msgs?.length > 1) {
					for (const [i, msg] of r.msgs.entries())
						queue.push({
							msgs: [msg],
							get_updates_buf:
								i === r.msgs.length - 1 ? r.get_updates_buf : undefined,
						});
				} else queue.push(r);
				wake?.();
				failed = 0;
				await wait(400, undefined, { signal: live });
			} catch {
				if (live.aborted) return;
				if (!failed) log("微信轮询暂时中断，正在重连。");
				await wait(
					Math.min(15000, 1000 * 2 ** Math.min(failed++, 4)),
					undefined,
					{ signal: live },
				).catch(() => {});
			}
		}
	};
	const reader = pump().catch(() => controller.abort());
	try {
		while (!live.aborted) {
			if (!queue.length && Date.now() - lastIdle < idle) {
				await new Promise((resolve) => {
					const timer = setTimeout(resolve, Math.min(idle, 500));
					wake = () => {
						clearTimeout(timer);
						resolve();
					};
				});
				wake = undefined;
				continue;
			}
			const r = queue.shift() ?? { msgs: [] };
			if (!r.msgs?.length) lastIdle = Date.now();
			try {
				const consume = (batch, parallel = false) => {
					const run = () =>
						poll(
							store,
							{ ...api, getUpdates: async () => batch },
							answer,
							log,
							live,
						);
					return answer.inLane ? answer.inLane(parallel, run) : run();
				};
				const first =
					r.msgs?.[0] &&
					inbound(r.msgs[0], store.get(), Date.now(), true, true);
				const status =
					first && answer.canOverlap
						? await overlap({
								first,
								consume,
								r,
								queue,
								answer,
								live,
								inbound,
								store,
							})
						: await consume(r);
				if (status !== "ok") break;
			} catch (e) {
				if (live.aborted) break;
				if (e.code === "ERR_SQLITE_ERROR") throw e;
				log("本轮处理异常，不重放已认领的消息。");
				await wait(500);
			}
		}
	} finally {
		controller.abort();
		await reader;
	}
}

// A slow turn may share the worker with one independent goal. Claim through
// the same bridge. The ordered consumer later skips its id and commits the cursor.
// Never reorder a correction, ambiguous reply, media, or an approval.
export async function overlap({
	first,
	consume,
	r,
	queue,
	answer,
	live,
	inbound,
	store,
	delay = 1200,
}) {
	let finished = false;
	const primary = consume(r).finally(() => {
		finished = true;
	});
	const tick = async (ms) => {
		let timer;
		try {
			await Promise.race([
				primary,
				new Promise((resolve) => {
					timer = setTimeout(resolve, ms);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	};
	try {
		await tick(delay);
		while (!finished && !live.aborted) {
			const nextBatch = queue.find((x) => x.msgs?.length);
			if (!nextBatch) {
				await tick(150);
				continue;
			}
			const msg = nextBatch.msgs[0],
				next = inbound(msg, store.get(), Date.now(), true, true);
			if (!next || next.id === first.id || store.seen(next.id)) break;
			const independent = await Promise.race([
				primary.then(() => false),
				answer.canOverlap(first, next),
			]);
			if (!independent || finished || live.aborted) break;
			const secondary = await consume({ msgs: [msg] }, true);
			if (secondary !== "ok") return secondary;
			break;
		}
		return await primary;
	} finally {
		await primary;
	}
}
