import { bridge } from "./ui-bridge.mjs";
import { defaultBrowser } from "./native-app.mjs";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
const run = promisify(execFile);
export async function capabilities(signal) {
	const probe = async (web) => {
		try {
			const r = await bridge({}, signal, web);
			return r.trusted ? "已授权" : r.error || "状态未知";
		} catch {
			return "组件不可用";
		}
	};
	const [app, ui, web] = await Promise.all([
		defaultBrowser().catch(() => null),
		probe(false),
		probe(true),
	]);
	return { defaultBrowser: app?.name, applicationUI: ui, webReader: web };
}
export function validDomain(host) {
	return (
		typeof host === "string" &&
		host.length < 200 &&
		/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(host) &&
		!/(?:^|\.)(?:internal|local|localhost|lan|home|invalid|onion)$/.test(host)
	);
}
export function webTools({
	check,
	live,
	read = bridge,
	browser = defaultBrowser,
	navigate = (app, url, signal) =>
		run("/usr/bin/open", ["-a", app.path, url], { signal, timeout: 5000 }),
}) {
	const links = new Map();
	return async function web(name, args, signal) {
		try {
			const follow = name === "follow_web_link",
				open = name === "open_website";
			const target = follow ? links.get(args.ref) : null;
			links.clear();
			if (follow && (!target || target.until <= Date.now()))
				return { status: "stale", detail: "链接失效，请重新观察" };
			const host = target?.host ?? args.host;
			if (!validDomain(host))
				return {
					status: "invalid_host",
					detail: "只接受准确的公开域名，不含路径或参数",
				};
			const app = await browser();
			if (!app || (follow && target.path !== app.path))
				return { status: "browser_changed" };
			const terms = args.terms ?? [];
			if (
				!Array.isArray(terms) ||
				terms.length > 6 ||
				terms.some((t) => typeof t !== "string" || !t.trim() || t.length > 20)
			)
				return { status: "invalid_terms" };
			const scope = {
				host,
				browser: app.name,
				terms,
				...(target
					? {
							link: target.label,
							pathPattern: new URL(target.destination).pathname
								.split("/")
								.map((s) => (/^[a-z-]{1,24}$/i.test(s) ? s : "*"))
								.join("/"),
						}
					: {}),
			};
			if (!(await check(name, scope, signal)))
				return {
					status: "scope_denied",
					detail: "无法确认本次请求覆盖该站点和操作，不是系统权限问题",
				};
			await run("/usr/bin/codesign", ["--verify", "--strict", app.path], {
				timeout: 6500,
				signal,
			});
			const ready = async () => !signal.aborted && (await live());
			if (!(await ready())) return { status: "binding_changed" };
			const base = { id: app.id, path: app.path, host };
			if (open) await navigate(app, "https://" + host + "/", signal);
			if (target) {
				const { key, label, destination, pid, source, until } = target;
				const fresh = await read(base, signal, true);
				if (
					fresh.pid !== pid ||
					fresh.source !== source ||
					Date.now() >= until ||
					!fresh.rows?.some(
						(r) =>
							r.key === key &&
							r.label === label &&
							r.destination === destination,
					) ||
					!(await ready())
				)
					return { status: "stale", detail: "网页变化，请重新观察" };
				await navigate(app, destination, signal);
			}
			if (open || follow) await wait(1100, undefined, { signal });
			if (!(await ready())) return { status: "binding_changed" };
			const page = await read(base, signal, true);
			if (!(await ready())) return { status: "binding_changed" };
			if (page.error)
				return {
					status: "observation_failed",
					detail: page.error,
					attempted: open || follow,
				};
			if (target && page.source !== target.destination)
				return {
					status: "unchanged",
					detail: "未到达预期页面，尚未核实目标。可重新读取，不要重复打开。",
				};
			const entries = [],
				rows = page.rows;
			const relevant = new Set();
			for (const [i, r] of rows.entries()) {
				if (terms.some((t) => r.label.toLowerCase().includes(t.toLowerCase())))
					for (let n = i - 2; n <= i + 3; n++) relevant.add(n);
			}
			const safe = (t) =>
				typeof t === "string" &&
				t.length <= 48 &&
				!/[\p{C}@]|https?:|\d{6}|[a-z\d_-]{22}|密钥|密码|验证码|token|secret|cookie|password|私信|邮箱/iu.test(
					t,
				);
			for (const [i, r] of rows.entries()) {
				if (!safe(r.label)) continue;
				if (r.destination && r.role === "AXLink" && r.label.length <= 22) {
					const url = new URL(r.destination);
					if (
						r.destination === page.source ||
						url.port ||
						/%|[;=]|sign[-_]?out|log[-_]?out|delete|remove|unsubscribe|checkout|auth|reset|submit|confirm|buy|pay|redeem|activate|disable|enable|callback|invite|accept|cancel|revoke|join|subscribe|transfer/i.test(
							url.pathname,
						) ||
						url.origin !== "https://" + host ||
						url.search ||
						url.hash ||
						url.username ||
						url.password
					)
						continue;
					const ref = randomUUID().slice(0, 12);
					links.set(ref, {
						...r,
						host,
						pid: page.pid,
						source: page.source,
						path: app.path,
						until: Date.now() + 45000,
					});
					entries.push({ link: r.label, ref, match: relevant.has(i) });
				} else if (
					relevant.has(i) ||
					r.role === "AXHeading" ||
					r.role === "AXTab" ||
					(r.role === "AXButton" && r.label.length <= 14)
				)
					entries.push({ text: r.label, match: relevant.has(i) });
			}
			return {
				status: "observed",
				host,
				matched: relevant.size > 0,
				partial: true,
				entries: entries
					.sort((a, b) => Number(b.match) - Number(a.match))
					.slice(0, 54),
			};
		} catch {
			return {
				status: "unavailable",
				detail: "网页读取组件未返回结果，原因未确定",
			};
		}
	};
}
