import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Files are outside agent workspaces. A partial marker is always inconclusive.
// Keep the request key independent of runner, socket session and control generation.
export function dispatchRecord(home: string, binding: string, requestId: string) {
  if (typeof requestId !== "string" || !/^[a-f0-9]{64}$/u.test(requestId))
    throw Error("无效的请求编号");
  const key = createHash("sha256")
    .update(JSON.stringify([binding, requestId]))
    .digest("hex");
  const path = join(home, ".wx-dispatch-" + key);
  const exclusive = { mode: 0o600, flag: "wx", flush: true } as const;
  function reserve(id: string, folder: string) {
    writeFileSync(path + ".reserved", JSON.stringify({ key, id, folder }), exclusive);
  }
  function lookup(saved?: (id: string, folder: string) => boolean): string | undefined {
    try {
      const result = JSON.parse(readFileSync(path + ".result", "utf8"));
      if (result.key === key && typeof result.id === "string" && result.id) return result.id;
    } catch {
      /* Uncertain. Never authorize a retry on a read failure. */
    }
    if (saved) {
      try {
        const pending = JSON.parse(readFileSync(path + ".reserved", "utf8"));
        if (
          pending.key === key &&
          typeof pending.id === "string" &&
          typeof pending.folder === "string" &&
          /^weixin-task-[a-f0-9]{24}$/u.test(pending.folder) &&
          saved(pending.id, pending.folder)
        )
          return pending.id;
      } catch {
        /* A reserved ID alone cannot prove the task exists. */
      }
    }
    return undefined;
  }
  return {
    lookup,
    reserve,
    async submit(start: () => Promise<string>) {
      try {
        writeFileSync(path, key, exclusive);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const id = lookup();
        if (id) return id;
        throw Error("任务提交待核对，未重复执行");
      }
      const id = await start();
      writeFileSync(path + ".result", JSON.stringify({ key, id }), exclusive);
      return id;
    },
  };
}
