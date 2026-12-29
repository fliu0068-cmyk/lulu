import { lstatSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { Config } from "./config.ts";

// Every launch has its own random marker. The channel waits for this
// process and this owner before handing control to Tencent's poller.
export function serviceReadiness(c: Config, path = process.env.LULU_SERVICE_READY) {
  const services = new Set<string>();
  let written = false;
  return (name: "conversation" | "reminders", ready: boolean) => {
    if (!path) return;
    if (ready) services.add(name);
    else services.delete(name);
    if (services.size !== 2) {
      if (written) {
        written = false;
        try { unlinkSync(path); } catch { /* The supervisor also watches this file. */ }
      }
      return;
    }
    if (written) return;
    const dir = lstatSync(dirname(path));
    if (!isAbsolute(path) || !dir.isDirectory() || dir.uid !== process.getuid?.()
      || (dir.mode & 0o077) || lstatSync(path, { throwIfNoEntry: false })) {
      throw Error("Invalid Lulu launch directory.");
    }
    const marker = { pid: process.pid, accountId: c.weixin?.accountId, senderId: c.weixin?.senderId };
    writeFileSync(path + ".new", JSON.stringify(marker) + "\n", { mode: 0o600, flag: "wx", flush: true });
    renameSync(path + ".new", path);
    written = true;
  };
}
