import { basename, join } from "node:path";

// Only host-created sibling directories participate in the Weixin policy.
export function weixinDir(home: string, cwd: string): boolean {
  const name = basename(cwd);
  return cwd === join(home, name) &&
    (name === "weixin-workspace" || /^weixin-task-[a-f0-9]{24}$/u.test(name));
}
