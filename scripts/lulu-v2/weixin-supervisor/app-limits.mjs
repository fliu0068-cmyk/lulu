// An optional local App Server protocol adapter. No chat-supplied commands,
// methods, environment, paths or credentials. Only expose numeric limits.
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import { realpath } from "node:fs/promises";
const run = promisify(execFile);
const providers = new Map([
	[
		"com.openai.codex",
		"/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
	],
]);
export function projectLimits(data) {
	const limits = data?.rateLimits;
	if (!limits) return [];
	return [limits.primary, limits.secondary].flatMap((w) => {
		if (
			!w ||
			!Number.isFinite(w.usedPercent) ||
			w.usedPercent < 0 ||
			w.usedPercent > 100 ||
			!Number.isSafeInteger(w.windowDurationMins) ||
			w.windowDurationMins <= 0
		)
			return [];
		return [
			{
				minutes: w.windowDurationMins,
				remainingPercent: 100 - w.usedPercent,
				resetLocal: Number.isSafeInteger(w.resetsAt)
					? new Date(w.resetsAt * 1000).toLocaleString("zh-CN", {
							timeZone: "Asia/Shanghai",
						})
					: undefined,
			},
		];
	});
}
export async function readLimits(app, live, deadline) {
	const bin = providers.get(app?.id);
	if (!bin || !bin.startsWith(app.path + "/"))
		return "该应用没有已接入的只读用量接口，可观察窗口";
	const signal = AbortSignal.any([deadline, AbortSignal.timeout(12000)]);
	let proc;
	try {
		if ((await realpath(bin)) !== bin) return "接口路径已变化";
		await run("/usr/bin/codesign", ["--verify", "--strict", app.path], {
			timeout: 7000,
			signal,
		});
		if (!(await live()) || signal.aborted) return "连接失效";
		proc = spawn(bin, ["app-server"], {
			cwd: "/private/tmp",
			signal,
			stdio: ["pipe", "pipe", "ignore"],
			env: { HOME: process.env.HOME, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
		});
		proc.on("error", () => proc.stdout.destroy());
		proc.stdin.on("error", () => proc.stdout.destroy());
		const send = (method, params, id) =>
			proc.stdin.write(JSON.stringify({ method, params, id }) + "\n");
		send(
			"initialize",
			{ clientInfo: { name: "lulu", title: "Lulu", version: "1.0" } },
			1,
		);
		for await (const line of createInterface({ input: proc.stdout })) {
			const m = JSON.parse(line);
			if (m.id === 1 && m.result) {
				send("initialized", {});
				send("account/rateLimits/read", {}, 2);
			}
			if (m.id === 2) {
				const windows = projectLimits(m.result);
				if (windows.length && !signal.aborted && (await live()))
					return { source: "本机 App Server 当前账户", windows };
				break;
			}
		}
	} catch {
	} finally {
		proc?.kill();
	}
	return "该接口未能核实当前用量";
}
