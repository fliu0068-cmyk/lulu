// Resolve only installed top-level bundles. Neither the model nor chat supplies a path or arguments.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, realpath } from "node:fs/promises";
import { dirname, basename } from "node:path";
const run = promisify(execFile);
const roots = [
	"/Applications",
	"/System/Applications",
	"/System/Applications/Utilities",
];
const enumerate = `ObjC.import("AppKit");
function run(roots){
 const out=[]
 for(const root of roots){
 const files=ObjC.deepUnwrap($.NSFileManager.defaultManager.contentsOfDirectoryAtPathError(root,null))||[]
 for(const f of files){
 if(!f.endsWith(".app"))continue
 const path=root+"/"+f
 const b=$.NSBundle.bundleWithPath(path)
 if(!b || !b.bundleIdentifier || !b.bundleIdentifier.js)continue
 out.push({path,id:b.bundleIdentifier.js,name:$.NSFileManager.defaultManager.displayNameAtPath(path).js})
 }}
 return JSON.stringify(out)
}`;
const running = `ObjC.import("AppKit");
function run(args){ const path=args[0]
 const apps=$.NSWorkspace.sharedWorkspace.runningApplications
 for(let i=0;i<apps.count;i++){
 const app=apps.objectAtIndex(i)
 if(app.bundleURL && app.bundleURL.path && app.bundleURL.path.js===path && app.finishedLaunching)return "yes"
 }
 return "no"
}`;
const script = async (code, args) =>
	(
		await run(
			"/usr/bin/osascript",
			["-l", "JavaScript", "-e", code, "--", ...args],
			{ timeout: 4500 },
		)
	).stdout.trim();
const norm = (x) =>
	x
		.normalize("NFKC")
		.toLowerCase()
		.replace(/\s+/gu, "")
		.replace(/\.app$/u, "");
// Only use a bundle-id suffix when no display/bundle name matches.
// Never treat it as a URL scheme or launch a model-supplied path.
export function matchBundle(apps, name) {
	const key = norm(name);
	const exact = apps.filter((a) =>
		[a.name, basename(a.path), a.id].some((x) => norm(x) === key),
	);
	if (exact.length) return exact.length === 1 ? exact[0] : undefined;
	if (key.length < 3) return;
	const matches = apps.filter((a) => norm(a.id.split(".").at(-1)) === key);
	return matches.length === 1 ? matches[0] : undefined;
}
export function mentionsApp(text, app) {
	const names = [
		app.name,
		basename(app.path),
		app.id,
		app.id.split(".").at(-1),
	];
	return names.some((s) => norm(s).length >= 2 && norm(text).includes(norm(s)));
}
export async function resolveApp(name) {
	if (typeof name !== "string" || !name.trim() || name.length > 100) return;
	const apps = JSON.parse(await script(enumerate, roots));
	const a = matchBundle(apps, name);
	if (!a) return;
	if (
		!roots.includes(dirname(a.path)) ||
		(await realpath(a.path)) !== a.path ||
		/[\p{C}]/u.test(a.name)
	)
		return;
	const st = await lstat(a.path);
	if (!st.isDirectory()) return;
	return { ...a, stamp: st.dev + ":" + st.ino + ":" + st.ctimeMs };
}
export async function launchApp(app, valid) {
	const current = await resolveApp(app.name);
	if (!current || JSON.stringify(current) !== JSON.stringify(app))
		return "应用信息变了，我先没打开。";
	await run("/usr/bin/codesign", ["--verify", "--strict", app.path], {
		timeout: 12000,
	});
	if (!(await valid())) return "连接或确认已失效，没打开应用。";
	await run("/usr/bin/open", ["-a", app.path], { timeout: 7000 });
	for (let i = 0; i < 4; i++) {
		if ((await script(running, [app.path])) === "yes")
			return app.name + "已经打开了。";
		await new Promise((r) => setTimeout(r, 450));
	}
	return "已经请求打开" + app.name + "，还没确认它启动成功。";
}
export async function isRunning(app) {
	return (await script(running, [app.path])) === "yes";
}

// Ask Launch Services for the HTTPS handler without opening a URL.
export async function defaultBrowser() {
	const path = await script(
		`ObjC.import("AppKit");function run(){return $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString("https://example.org")).path.js}`,
		[],
	);
	const a = await resolveApp(basename(path));
	if (a?.path === path) return a;
}

export async function findApplication(name) {
	if (typeof name !== "string" || name.length > 80) return [];
	const key = norm(name);
	if (key.length < 2 || !/[\p{L}\p{N}]/u.test(key)) return [];
	const apps = JSON.parse(await script(enumerate, roots));
	return apps
		.filter((a) =>
			[a.name, basename(a.path), a.id.split(".").at(-1)].some(
				(s) => norm(s).includes(key) || norm(s.replace(/[^A-Z]/g, "")) === key,
			),
		)
		.slice(0, 6)
		.map((a) => a.name);
}
