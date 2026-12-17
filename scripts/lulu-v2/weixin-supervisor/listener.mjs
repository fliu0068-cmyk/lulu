import { interpret } from "./dialogue.mjs";
// Separate entry point. Reuse the existing owner-only transport and its exclusive lock.
import { wx, root } from "./engine.mjs";
import { outbox } from "./outbox.mjs";
import { channel, version } from "./channel.mjs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	appendFileSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
	renameSync,
} from "node:fs";
process.umask(0o077);
const { openState, listen, startupGuard, poll, inbound } = await import(
	wx + "/bridge.mjs"
);
const { transport } = await import(wx + "/transport.mjs");
const { previewHome, desktopReady, startPreview } = await import(
	wx + "/preview.mjs"
);
const { controls, linkDesktop } = await import(wx + "/controls.mjs");
const { supervisor } = await import(wx + "/supervisor.mjs");
const { attachShared, detachShared, readSharedLink } = await import(
	root + "/apps/agentherd/packages/herder/src/lulu-link.ts"
);
const dir = join(
	homedir(),
	"Library/Application Support/MiniHarness-Lulu-Weixin",
);
const lab = join(homedir(), "Library/Application Support/Lulu-Harness-Lab");
const stop = new AbortController(),
	signal = stop.signal;
for (const event of ["SIGINT", "SIGTERM"])
	process.once(event, () => stop.abort());
async function main() {
	const store = openState(dir);
	let sharedSession, answer, shutdown, taskPort;
	try {
		const saved = store.get(),
			home = previewHome(saved);
		if (!linkDesktop(dir, home, saved, false)) throw Error("binding");
		await startPreview(home, signal);
		sharedSession = attachShared(dir, home, saved);
		const valid = async () =>
			!signal.aborted &&
			readSharedLink(homedir(), home)?.session === sharedSession &&
			(await desktopReady(home, { signal }));
		const base = controls(
			home,
			supervisor(home, { sharedSession, signal }),
			true,
			{
				valid,
				store,
				signal,
				conversational: true,
				updateMs: 5000,
				onTaskPort: (port) => {
					taskPort = port;
				},
				lookupLog: console.log,
			},
		);
		mkdirSync(lab, { recursive: true, mode: 0o700 });
		const binding = async () => {
			if (
				signal.aborted ||
				readSharedLink(homedir(), home)?.session !== sharedSession
			)
				return false;
			const live = store.get();
			return (
				live?.owner === saved.owner &&
				live.bot === saved.bot &&
				live.since === saved.since &&
				linkDesktop(dir, home, live, false)
			);
		};
		const checkpoint = join(
			lab,
			"last-" + home.split("/").pop() + "-" + saved.since + ".json",
		);
		let previous;
		try {
			previous = JSON.parse(readFileSync(checkpoint, "utf8"));
			if (["运行中", "停止中", "提交中", "等待回传"].includes(previous.status))
				previous.status = "服务中断，执行或发送结果未确认";
		} catch {}
		answer = channel(base, {
			interpret,
			signal,
			previous,
			save(data) {
				writeFileSync(checkpoint + ".tmp", JSON.stringify(data), {
					mode: 0o600,
				});
				renameSync(checkpoint + ".tmp", checkpoint);
			},
			cwd: join(lab, "workspace"),
			valid: binding,
			record: (m) => {
				try {
					appendFileSync(
						join(lab, "metrics.jsonl"),
						JSON.stringify({ time: new Date(), ...m }) + "\n",
						{ mode: 0o600 },
					);
				} catch {
					console.warn("计量未保存");
				}
			},
		});
		if (process.env.LULU_P2_DISABLED !== "1") {
			// Pin this installation to its verified, authorized release at startup.
			process.env.LULU_COMPUTER_RELEASE ??= "plus";
			const { computerStatus } = await import("./computer-use.mjs");
			const status = await computerStatus();
			console.log(
				"Desktop helper",
				status.release ?? "unknown",
				status.trusted ? "trusted" : "unavailable",
			);
			const { p2 } = await import("./p2.mjs");
			answer = p2(answer, {
				lab,
				home,
				saved,
				store,
				signal,
				port: taskPort,
				valid: binding,
			});
			console.log(
				"Lulu supervisor ready · Computer Use + task-scoped delegation + independent review",
			);
		}
		let first = true;
		const api = {
			...transport,
			async getUpdates(o) {
				const r = await transport.getUpdates(o);
				if (first && !r.ret && !r.errcode) {
					first = false;
					console.log(
						process.env.LULU_P2_DISABLED === "1"
							? "微信轮询已连通，Lulu 直连实验版 " + version
							: "微信轮询已连通，Lulu · DeepSeek Flash 工具主管",
					);
				}
				return r;
			},
		};
		console.log("微信监听已启动", process.env.LULU_BUILD ?? "local");
		shutdown = outbox({
			answer,
			poll,
			state: store,
			api,
			signal,
			expired: () => stop.abort(),
		});
		const guarded = startupGuard(answer, Date.now());
		if (process.env.LULU_P2_DISABLED === "1")
			await listen(store, api, guarded, signal);
		else {
			const { supervise } = await import("./inbox.mjs");
			await supervise(store, api, guarded, signal, { poll, inbound });
		}
	} finally {
		stop.abort();
		await answer?.close();
		await shutdown?.();
		if (sharedSession) detachShared(dir);
		store.close();
	}
}
main().catch(() => {
	console.error("启动失败，请检查原监听是否占用、桌宠或微信绑定。");
	process.exitCode = 1;
});
