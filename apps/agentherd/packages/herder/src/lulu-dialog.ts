import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { goalHelp, openGoals } from "./lulu-goals.ts";

export function goalDialog(home: string, text: string, files: boolean): string | undefined {
  const match = /^[/／]目标(.*)$/su.exec(text.trim());
  if (!match) return undefined;
  if (files) return "目标指令不接收附件，请移除文件后再试。";
  const input = match[1].trim();
  if (!input || input === "帮助")
    return "每行单独发送，开头加 /目标。示例：/目标 列表\n" + goalHelp;
  const dir =
    resolve(home) === join(homedir(), ".lulu-v2")
      ? join(homedir(), "Library", "Application Support", "MiniHarness-Lulu-Goals")
      : join(home, "goals");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const goals = openGoals(join(dir, "goals.sqlite"));
  try {
    const now = new Date();
    const today = new Date(now.getTime() - now.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 10);
    const reply = goals.run(input, today);
    if (reply === goalHelp || /^(列表|计划)(\s|$)/u.test(input)) return reply;
    return reply + "\n" + goals.run("计划", today);
  } finally {
    goals.close();
  }
}
