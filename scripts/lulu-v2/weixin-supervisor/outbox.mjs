// Flush only the original bridge's notice path, never poll the network twice.
// Reuse its owner check, in-memory reply context, upload and receipt handling.
export async function flush({
	answer,
	poll,
	state,
	api,
	signal,
	log = console.log,
}) {
	if (signal.aborted || !answer.hasNotice()) return;
	const channel = {
		notice: answer.outbox,
		valid: answer.canSend,
		delivered: answer.delivered,
	};
	const transport = {
		async getUpdates() {
			return { msgs: [] };
		},
		async upload(o) {
			if (!(await answer.canSend())) throw Error("withdrawn");
			return api.upload(o);
		},
		async sendMessage(o) {
			if (!(await answer.canSend())) throw Error("withdrawn");
			return api.sendMessage(o);
		},
	};
	try {
		return await poll(state, transport, channel, log, signal);
	} finally {
		answer.settle();
	}
}
export function outbox(options) {
	let active;
	const tick = () => {
		if (active || options.signal.aborted || !options.answer.hasNotice()) return;
		active = flush(options)
			.then((status) => {
				if (status === "expired") options.expired?.();
			})
			.catch(() => console.warn("直连通知未确认，未重发。"))
			.finally(() => {
				active = undefined;
			});
	};
	const timer = setInterval(tick, 350);
	timer.unref();
	return async () => {
		clearInterval(timer);
		await active;
	};
}
