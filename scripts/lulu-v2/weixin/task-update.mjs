// Events only wake the reader. Never forward a desktop event payload to Weixin.
export async function immediateUpdate(
	client,
	home,
	id,
	previousItem,
	signal,
	ms,
	previousUpdate,
) {
	if (!ms || !client.onEvent || signal.aborted) return;
	const { host } = client;
	let revision = 0;
	let wake;
	let stopped = false;
	const end = Promise.withResolvers();
	const stop = () => {
		stopped = true;
		end.resolve();
		wake?.();
	};
	const off = client.onEvent(({ topic }) => {
		if (topic !== "tasks" && topic !== "pet") return;
		revision++;
		wake?.();
	});
	const timer = setTimeout(stop, ms);
	signal.addEventListener("abort", stop, { once: true });
	async function snapshot() {
		const view = await host.tasks();
		const task = view.tasks.find((row) => row.id === id);
		if (stopped || !task) return;
		// The previous completed turn may still be visible immediately after queueing.
		if (
			previousUpdate &&
			(!task.updatedAt || task.updatedAt === previousUpdate)
		)
			return;
		if (["done", "failed", "stuck"].includes(task.stage)) return { task };
		if (task.stage !== "needs-owner") return;
		const items = view.items.filter((row) => row.sessionId === id);
		if (items.length !== 1 || items[0].id === previousItem) return;
		const pet = await host.pet();
		if (!pet.pending.some((card) => card.target === items[0].id)) return;
		return { task, view, pet };
	}
	async function read() {
		while (!stopped) {
			const seen = revision;
			const candidate = await snapshot();
			if (stopped) return;
			if (candidate) {
				// Re-read after the board and pet have caught up. A card may already be gone.
				const latest = await snapshot();
				if (stopped) return;
				if (latest && revision === seen) {
					const status = await host.status();
					if (
						stopped ||
						!status.channel.local ||
						!status.channel.bound ||
						!status.channel.connected ||
						!["observe", "assist"].includes(status.mode) ||
						status.home !== home
					)
						return;
					if (revision === seen) return latest;
				}
			}
			if (seen === revision)
				await new Promise((resolve) => {
					wake = resolve;
				});
		}
	}
	try {
		return await Promise.race([read(), end.promise]);
	} finally {
		stop();
		clearTimeout(timer);
		off();
		signal.removeEventListener("abort", stop);
	}
}
