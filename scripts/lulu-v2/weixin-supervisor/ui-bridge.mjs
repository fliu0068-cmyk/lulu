import { filesHome, bundled, launchOnce } from "../weixin/native.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
const run = promisify(execFile);
export async function bridge(job, signal, web = false) {
	const id = randomUUID(),
		dir = join(filesHome(), "Library/Application Support/Lulu-UI", id);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	try {
		await writeFile(join(dir, "request"), JSON.stringify(job), {
			mode: 0o600,
			flag: "wx",
		});
		const helper = bundled(web ? "Lulu Web.app" : "Lulu UI.app") ??
      join(homedir(), web ? "Applications/Lulu Web.app" : "Applications/Lulu UI.app");
    await run("/usr/bin/codesign",["--verify","--strict",helper],{signal,timeout:8000});
		await launchOnce(run,helper,id,signal);
		return JSON.parse(await readFile(join(dir, "reply"), "utf8"));
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
}

// References are one-use and scoped to a single owner turn. Neither the
// planner nor the independent verifier chooses a PID, path or AX index.
export function desktop({
	resolve,
	check,
	live,
	read = bridge,
	now = Date.now,
}) {
	const refs = new Map();
	return async function interact(name, args, signal) {
		try {
			const press = name === "navigate_window";
			const target = press ? refs.get(args.control) : null;
			if (press && (!target || target.until <= now()))
				return "控件已失效，请重新观察";
			refs.clear();
			const requested = press ? target.requested : args.name;
			const app = await resolve(requested);
			if (!app || (press && JSON.stringify(app) !== target.identity))
				return "找不到唯一应用或应用已变更";
			const scope = {
				requested,
				name: app.name,
				bundle: app.id,
				...(press ? { control: target.label, role: target.role } : {}),
			};
			if (!(await check(name, scope, signal)))
				return "独立校验未允许本次界面访问，不要绕过";
			await run("/usr/bin/codesign", ["--verify", "--strict", app.path], {
				timeout: 10000,
				signal,
			});
			if (signal.aborted || !(await live()) || (press && target.until <= now()))
				return "连接或控件已失效";
			const result = await read(
				{
					id: app.id,
					path: app.path,
					...(press
						? {
								key: target.key,
								role: target.role,
								label: target.label,
								pid: target.pid,
								expiry: String(target.until / 1000),
							}
						: {}),
				},
				signal,
			);
			if (signal.aborted || !(await live())) return "连接已失效";
			if (result.error) return result.error;
			const entries = [];
			for (const row of result.rows) {
				const { role, key, label, navigation } = row;
				if (
					typeof label !== "string" ||
					label.length > 48 ||
					/\d+\.\d+\.|^[\d.,:： /·|()（）+-]+$|^\d+月\d+日|^\d+天$|\d{5}/u.test(
						label,
					)
				)
					continue;
				if (navigation === "yes") {
					const control = randomUUID().slice(0, 8);
					refs.set(control, {
						requested,
						identity: JSON.stringify(app),
						pid: result.pid,
						key,
						role,
						label,
						until: now() + 30000,
					});
					entries.push({ control, label });
				} else entries.push(label);
			}
			return {
				application: app.name,
				source: press ? "操作后重新观察" : "当前窗口",
				entries: entries.slice(-80),
				notice: entries.length
					? "仅显示部分控件和指标，注意区分不同字段"
					: "窗口没有可读的导航或状态信息",
			};
		} catch {
			return "界面读取或复查失败，无法确认结果";
		}
	};
}
