import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { goalHelp, openGoals } from "../../apps/agentherd/packages/herder/src/lulu-goals.ts";

process.umask(0o077);
const dir = join(homedir(), "Library", "Application Support", "MiniHarness-Lulu-Goals");
mkdirSync(dir, { recursive: true, mode: 0o700 });
const goals = openGoals(join(dir, "goals.sqlite"));
const input = createInterface({ input: process.stdin, output: process.stdout });
if (process.stdin.isTTY)
  console.log(goalHelp, "\n首次默认每天 60 分钟，计划可修改并保存预算，输入 退出 结束。");

try {
  for await (const line of input) {
    const cmd = line.trim();
    if (cmd === "退出") break;
    const now = new Date();
    const today = new Date(now.getTime() - now.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 10);
    try {
      const result = goals.run(cmd, today);
      console.log(result);
      if (result !== goalHelp && cmd !== "列表" && !/^计划(\s|$)/.test(cmd))
        console.log(goals.run("计划", today));
    } catch (error) {
      console.error(error.message);
      if (!process.stdin.isTTY) process.exitCode = 1;
    }
  }
} finally {
  input.close();
  goals.close();
}
