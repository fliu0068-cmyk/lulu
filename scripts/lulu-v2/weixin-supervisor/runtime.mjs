// AH is a capability, never a prerequisite for an authenticated Weixin turn.
// One monitor per listener. Only probe (never submit or replay) on reconnect.
const advice = {
	configuration: "检查桌面本机模式、绑定及任务权限设置",
	disconnected: "等待本机通道重新连接",
	absent: "桌面任务服务未启动，可手动打开桌宠",
	unreachable: "暂时无法确认任务状态，稍后自动复查",
	starting: "正在连接本机任务服务",
	unbound: "核对微信绑定及本机授权",
	"no-pi": "未检测到 Pi，委派前核对可用的执行器",
};

export function runtime({ probe, launch, valid, signal, now = Date.now }) {
	let timer, running, attempted = false, failures = 0;
	let state = { tasks: "starting", reason: "starting", checkedAt: null };
	const capabilities = () => ({
		...state,
		operations: state.tasks === "ready" ? ["inspect", "check_executor"] : [],
		recovery: advice[state.reason],
	});
	function update(reason) {
		const ready = reason === "ready" || reason === "no-pi";
		state = { tasks: ready ? "ready" : "offline", reason, checkedAt: now() };
		if (ready) failures = 0;
		else failures++;
	}
	async function inspect() {
		if (!(await valid())) return update("unbound");
		const result = await probe();
		if (signal.aborted || !(await valid())) return update("unbound");
		update(result);
		// Preserve the existing desktop launch on cold boot. Never relaunch an
		// app closed by the owner, or start a second host after an RPC timeout.
		if (!attempted && result === "absent") {
			attempted = true;
			state = { ...state, tasks: "starting", reason: "starting" };
			try {
				await launch();
			} catch {
				// Startup failure is not an auth failure. Re-probe before use.
			}
			if (!signal.aborted && (await valid())) update(await probe());
		}
		attempted = true;
	}
	function refresh() {
		if (signal.aborted || running) return running;
		clearTimeout(timer);
		running = inspect().catch(() => update("unreachable")).finally(() => {
			running = undefined;
			if (signal.aborted || state.reason === "unbound") return;
			const delay = state.reason === "configuration" ? 60000 :
				failures ? 1000 * 2 ** Math.min(failures, 5) : 10000;
			timer = setTimeout(refresh, delay);
			timer.unref();
		});
		return running;
	}
	signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
	return { capabilities, refresh };
}
