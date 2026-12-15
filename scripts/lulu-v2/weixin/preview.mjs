// A standalone development profile. Never switch the old pet's launcher or import its data.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
	connectHost,
	socketPath,
} from "../../../apps/agentherd/packages/host/src/server.ts";
import { setupModel } from "../model-setup.mjs";
export function previewHome(account) {
	if (!account?.owner || !account.bot) throw Error("未绑定");
	const key = createHash("sha256")
		.update(JSON.stringify([account.owner, account.bot]))
		.digest("hex")
		.slice(0, 24);
	return join(homedir(), ".lulu-wx-" + key);
}
export async function desktopReady(home) {
	let client;
	try {
		client = await connectHost(socketPath(home));
		const s = await client.host.status();
		return (
			s.home === home &&
			s.channel.local === true &&
			s.channel.connected &&
			s.mode === "observe" &&
			s.profiles.includes("pi")
		);
	} catch {
		return false;
	} finally {
		client?.close();
	}
}
export async function startPreview(home, signal) {
	if (await desktopReady(home)) return;
	const desktop = join(
		import.meta.dirname,
		"../../../apps/agentherd/apps/desktop",
	);
	if (!existsSync(join(desktop, "out/main/index.js")))
		throw Error("请先构建开发版桌宠");
	const electron = createRequire(join(desktop, "package.json"))("electron");
	mkdirSync(home, { recursive: true, mode: 0o700 });
	const dir = lstatSync(home);
	if (!dir.isDirectory() || (dir.mode & 0o077) !== 0)
		throw Error("预览目录权限不正确");
	if (
		!existsSync(join(home, "config.json")) &&
		!existsSync(join(home, "secrets.json"))
	)
		setupModel(home);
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
	const app = spawn(electron, ["."], {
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
	for (let i = 0; i < 60 && !failed; i++) {
		signal.throwIfAborted();
		if (await desktopReady(home)) return;
		await sleep(500);
	}
	throw Error("请检查开发版桌宠的本地通道、观察模式和 Pi 配置");
}
