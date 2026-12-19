import { collect } from "./subprocess.mjs";
import { parseEnv } from "node:util";
import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
export const root = resolve(import.meta.dirname, "../../..");
export const wx = join(root, "scripts/lulu-v2/weixin");
export const dsh =
	"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";
export function modelKey() {
	if (process.env.DEEPSEEK_API_KEY?.trim()) return process.env.DEEPSEEK_API_KEY.trim();
	let local;
	try {
		local = parseEnv(readFileSync(join(root, ".env"), "utf8"));
	} catch (error) {
		if (error?.code !== "ENOENT") throw error;
		local = {};
	}
	const key =
		local.DEEPSEEK_API_KEY ||
		(local.ANTHROPIC_BASE_URL === "https://api.deepseek.com/anthropic" &&
			local.ANTHROPIC_API_KEY);
	if (!key) throw Error("请配置 DeepSeek 模型");
	return key.trim();
}
export async function run(text, cwd, { signal } = {}) {
	const mode = "read-only",
		key = modelKey();
	const env = {
		DEEPSEEK_API_KEY: key,
		NO_PROXY: "localhost,127.0.0.1,api.deepseek.com",
	};
	for (const k of ["HOME", "USER", "LANG", "PATH", "TMPDIR", "SHELL"])
		if (process.env[k]) env[k] = process.env[k];
	const start = Date.now();
	const raw = await collect(
		dsh,
		[
			"headless",
			"--json",
			"--permission-mode",
			mode,
			"--approval-policy",
			"never",
			"-",
		],
		text,
		{ cwd, env, signal },
	);
	const events = raw
		.trim()
		.split("\n")
		.map((s) => JSON.parse(s));
	const final = events.findLast((e) => e.type === "final");
	return {
		events: events
			.filter((e) => e.type === "tool_call" || e.phase === "step_end")
			.map(({ type, phase, usage }) => ({ type, phase, usage })),
		ms: Date.now() - start,
		final,
	};
}
export function metrics(r) {
	const steps = r.events.filter((e) => e.phase === "step_end" && e.usage);
	const sum = (k) => steps.reduce((a, x) => a + x.usage[k], 0);
	const input = sum("inputTokens"),
		cache = sum("cacheReadTokens"),
		output = sum("outputTokens");
	return {
		ms: r.ms,
		requests: steps.length,
		input,
		cache,
		output,
		usd: (input * 0.3 + cache * 0.006 + output * 1.2) / 1e6,
		tools: r.events.filter((e) => e.type === "tool_call").length,
	};
}
