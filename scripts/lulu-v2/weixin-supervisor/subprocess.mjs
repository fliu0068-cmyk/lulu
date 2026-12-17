import { spawn } from "node:child_process";

// A task owns a new process group. Stop its children too, even if the CLI exits first.
export function collect(
	bin,
	args,
	input,
	{ cwd, env, signal, timeout = 180000 },
) {
	signal?.throwIfAborted();
	return new Promise((resolve, reject) => {
		const child = spawn(bin, args, {
			cwd,
			env,
			detached: true,
			stdio: ["pipe", "pipe", "ignore"],
		});
		let buf = "",
			failure = null,
			done = false,
			escalation;
		function kill(sig) {
			if (!child.pid) return;
			try {
				process.kill(-child.pid, sig);
			} catch (e) {
				if (e.code !== "ESRCH") child.kill(sig);
			}
		}
		function cancel(reason) {
			if (done || failure) return;
			failure = reason;
			kill("SIGTERM");
			escalation = setTimeout(() => {
				kill("SIGKILL");
				finish();
			}, 500);
		}
		const abort = () => cancel(new Error("cancelled"));
		const timer = setTimeout(() => cancel(new Error("timeout")), timeout);
		function finish(code) {
			if (done) return;
			done = true;
			clearTimeout(timer);
			clearTimeout(escalation);
			signal?.removeEventListener("abort", abort);
			if (failure) return reject(failure);
			if (code !== 0) return reject(new Error("runner_exit"));
			resolve(buf);
		}
		signal?.addEventListener("abort", abort, { once: true });
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (s) => {
			if (failure) return;
			buf += s;
			if (buf.length > 4000000) cancel(new Error("output_limit"));
		});
		child.once("error", () => {
			failure = new Error("spawn_failed");
			finish();
		});
		child.once("close", (code) => {
			if (!failure) finish(code);
		});
		child.stdin.on("error", () => {});
		child.stdin.end(input);
	});
}
