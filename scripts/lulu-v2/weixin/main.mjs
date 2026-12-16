import {
	attachShared,
	readSharedLink,
	detachShared,
} from "../../../apps/agentherd/packages/herder/src/lulu-link.ts";
import { controls, linkDesktop } from "./controls.mjs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { openState, listen } from "./bridge.mjs";
import { transport, login } from "./transport.mjs";

process.umask(0o077);
const dir = join(
	homedir(),
	"Library",
	"Application Support",
	"MiniHarness-Lulu-Weixin",
);
const command = process.argv[2] || "status";
const stop = new AbortController();
for (const event of ["SIGINT", "SIGTERM"])
	process.on(event, () => {
		if (command === "login") process.exit(1);
		stop.abort();
	});
async function run() {
	const state = openState(dir);
	let sharedSession;
	try {
		const saved = state.get();
		if (command === "status") {
			console.log(
				saved ? "本机已有绑定，在线有效性需启动后验证。" : "尚未绑定微信。",
			);
			return;
		}
		if (command === "forget") {
			state.clear();
			console.log("本地绑定已清除，微信端解绑请在手机操作。");
			return;
		}
		if (command === "login") {
			const since = Date.now();
			const auth = await login(dir);
			if (saved && saved.owner !== auth.owner) {
				console.log("扫码人不匹配，保留原绑定。");
				return;
			}
			state.bind(auth, since);
			console.log("本人绑定已保存在本机，可重新启动。");
			return;
		}
		if (!saved) {
			console.log("请先运行 login 扫码。");
			process.exitCode = 1;
			return;
		}
		if (command === "chat" || command === "control" || command === "preview") {
			let home = resolve(
				process.env.AGENTHERD_HOME || join(homedir(), ".lulu-v2"),
			);
			if (command === "preview") {
				const { previewHome, startPreview } = await import("./preview.mjs");
				home = previewHome(saved);
				try {
					if (!linkDesktop(dir, home, saved, true)) throw Error();
					sharedSession = attachShared(dir, home, saved);
					await startPreview(home, stop.signal);
				} catch {
					console.error(
						"预览桌宠未就绪，请检查构建、模型和观察模式。启动候选版前须先退出已运行的桌宠。未启用手机控制。",
					);
					process.exitCode = 1;
					return;
				}
			}
			const enabled =
				!!sharedSession ||
				(command !== "chat" && linkDesktop(dir, home, saved, true));
			console.log(
				enabled
					? "已连接本机目标库。微信本人可提交和查询任务，非 Pi 任务请在电脑审批。按 Ctrl+C 停止接收。"
					: "仅聊天模式。",
			);
			const chat = enabled
				? (await import("./supervisor.mjs")).supervisor(home, {
						sharedSession,
						signal: stop.signal,
					})
				: (await import("./chat.mjs")).configuredChat(stop.signal);
			const ready = sharedSession
				? (await import("./preview.mjs")).desktopReady
				: undefined;
			const valid = ready
				? async () =>
						!stop.signal.aborted &&
						readSharedLink(homedir(), home)?.session === sharedSession &&
						(await ready(home))
				: undefined;
			const answer = controls(home, chat, enabled, {
				valid,
				// Preview only. Keep ordinary launches unchanged until phone acceptance.
				updateMs:
					command === "preview" && process.argv.includes("--wait-for-task")
						? 5000
						: 0,
				store: state,
				signal: stop.signal,
			});
			const since = Date.now();
			console.log(
				"噜噜微信监听已启动。本次聊天最多 30 次请求。按 Ctrl+C 停止。",
			);
			let first = true;
			const api = {
				...transport,
				async getUpdates(options) {
					const result = await transport.getUpdates(options);
					if (first && !result.ret && !result.errcode && !stop.signal.aborted) {
						console.log("微信轮询已连通。");
						first = false;
					}
					return result;
				},
			};
			await listen(
				state,
				api,
				Object.assign(
					(text, at) => (at >= since - 2000 ? answer(text, at) : null),
					{
						delivered: answer.delivered,
						valid,
						media: answer.media
							? (item, at) => (at >= since - 2000 ? answer.media(item) : null)
							: undefined,
					},
				),
				stop.signal,
			);
			return;
		}
		if (command !== "echo") throw Error();
		console.log(
			"微信测试已启动。仅对本人发来的「你好」回复「我在」。按 Ctrl+C 停止。",
		);
		await listen(
			state,
			transport,
			(text) => (text === "你好" ? "我在" : null),
			stop.signal,
		);
	} finally {
		if (sharedSession) detachShared(dir);
		state.close();
	}
}
run().catch((e) => {
	console.error(
		e.errcode === 5 ? "微信连接已在运行。" : "未完成，请检查连接和绑定状态。",
	);
	process.exitCode = 1;
});
