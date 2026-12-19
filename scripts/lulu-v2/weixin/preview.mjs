import { hostDeadline } from "./host-deadline.mjs";
import { previewName } from "../../../apps/agentherd/packages/herder/src/lulu-link.ts";
// A standalone development profile. Never switch the old pet's launcher or import its data.
import { execFile, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
	connectHost,
	socketPath,
} from "../../../apps/agentherd/packages/host/src/server.ts";
import { promisify } from "node:util";
const run = promisify(execFile);
export function previewHome(account) {
	return join(homedir(), previewName(account));
}
export async function desktopStatus(
	home,
	{ connect = connectHost, timeoutMs = 5000, signal } = {},
) {
	const rpc = hostDeadline(timeoutMs, signal);
	try {
		await rpc.open(connect, socketPath(home));
		const s = await rpc.call("status");
		if (s.home !== home || s.channel?.local !== true || !s.channel.bound ||
			!["observe", "assist"].includes(s.mode)) return "configuration";
		if (!s.channel.connected) return "disconnected";
		return s.profiles?.includes("pi") ? "ready" : "no-pi";
	} catch (error) {
		return ["ENOENT", "ECONNREFUSED"].includes(error?.code) ? "absent" : "unreachable";
	} finally {
		rpc.close();
	}
}
export async function desktopReady(home, options) {
	return (await desktopStatus(home, options)) === "ready";
}
export function previewBinary(build, arch = process.arch) {
	if (build !== "independent" && build !== "packaged" && build !== "candidate") return;
	return join(
		import.meta.dirname,
		"../../../apps/agentherd/apps/desktop",
		"release",
		"mac-" + arch + "-preview-independent",
		"噜噜预览.app",
		"Contents",
		"MacOS",
		"噜噜预览",
	);
}
export async function startPreview(home, signal, { authorized = async () => true } = {}) {
	const build = process.env.LULU_PREVIEW_BUILD;
	const status = await desktopStatus(home, { signal });
	if (status === "ready") return;
	if (status !== "absent" || !(await authorized())) throw Error("请检查已有桌面连接");
	signal.throwIfAborted();
	const desktop = join(
		import.meta.dirname,
		"../../../apps/agentherd/apps/desktop",
	);
	const binary = previewBinary(build);
	const packaged = !!binary;
	if (binary && !existsSync(binary))
		throw Error("找不到本机预览应用，请先打包");
	if (packaged)
		await run(
			"/usr/bin/codesign",
			["--verify", "--deep", "--strict", join(binary, "../../..")],
			{ signal, timeout: 20000 },
		);
	if (!packaged && !existsSync(join(desktop, "out/main/index.js")))
		throw Error("请先构建开发版桌宠");
	const electron = packaged
		? binary
		: createRequire(join(desktop, "package.json"))("electron");
	mkdirSync(home, { recursive: true, mode: 0o700 });
	const dir = lstatSync(home);
	if (!dir.isDirectory() || (dir.mode & 0o077) !== 0)
		throw Error("预览目录权限不正确");
	if (
		!existsSync(join(home, "config.json")) &&
		!existsSync(join(home, "secrets.json"))
	)
		await run(process.execPath, [join(import.meta.dirname, "../model-setup.mjs"), home],
			{ signal, timeout: 260000 });
	if (!(await authorized())) throw Error("绑定已变化");
	signal.throwIfAborted();
	const env = {
		AGENTHERD_HOME: home,
		NO_PROXY: "localhost,127.0.0.1,api.deepseek.com",
	};
	for (const key of [
		"HOME",
		"USER",
		"LANG",
		"PATH",
		"TMPDIR",
		"SHELL",
		"__CF_USER_TEXT_ENCODING",
	])
		if (process.env[key]) env[key] = process.env[key];
	const app = spawn(electron, packaged ? [] : ["."], {
		cwd: desktop,
		env,
		stdio: "ignore",
		detached: true,
	});
	let failed = false;
	app.once("error", () => {
		failed = true;
	});
	app.unref();
	const deadline = Date.now() + 30000;
	while (!failed && Date.now() < deadline) {
		signal.throwIfAborted();
		if (
			await desktopReady(home, {
				signal,
				timeoutMs: Math.max(1, Math.min(5000, deadline - Date.now())),
			})
		)
			return;
		await sleep(500, undefined, { signal });
	}
	throw Error("请检查开发版桌宠的本地通道、观察模式和 Pi 配置");
}
