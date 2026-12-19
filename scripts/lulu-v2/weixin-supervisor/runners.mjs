import { restricted } from "./scoped.mjs";
import { run, metrics } from "./engine.mjs";
import { collect } from "./subprocess.mjs";
import { existsSync } from "node:fs";
const codex =
	"/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
async function codexRun(goal, cwd, { signal } = {}) {
	const env = {};
	for (const k of ["HOME", "USER", "LANG", "PATH", "TMPDIR", "SHELL"])
		if (process.env[k]) env[k] = process.env[k];
	const start = Date.now();
	const buf = await collect(
		codex,
		[
			"-a",
			"never",
			"exec",
			"--ephemeral",
			"--ignore-user-config",
			"--sandbox",
			"read-only",
			"--skip-git-repo-check",
			"--json",
			"-",
		],
		goal,
		{ env, cwd, signal },
	);
	const rows = buf
		.trim()
		.split("\n")
		.map((s) => JSON.parse(s));
	const text = rows.findLast(
		(e) => e.type === "item.completed" && e.item?.type === "agent_message",
	)?.item.text;
	const usage = rows.findLast((e) => e.type === "turn.completed")?.usage;
	return {
		events: [],
		ms: Date.now() - start,
		final: { reason: { kind: text && usage ? "completed" : "error" }, text },
		usage,
	};
}
export const runners = {
	scoped: restricted(),
	dsh: {
		label: "DeepSeek Harness · Flash",
		execute: run,
		measure: metrics,
		ready: !process.env.LULU_MODEL_HOME,
	},
	codex: {
		label: "Codex · 使用本机 Codex 账号，按其渠道计费",
		execute: codexRun,
		measure: (r) => ({ ms: r.ms, usage: r.usage, usd: null }),
		ready: existsSync(codex),
	},
};
