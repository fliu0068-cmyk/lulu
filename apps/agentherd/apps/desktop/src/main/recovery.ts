import { appendFileSync, lstatSync, renameSync } from "node:fs";

export function retryDelay(failures: number) {
  return Math.min(30000, 1000 * 2 ** Math.min(5, Math.max(0, failures)));
}
export async function deadline<T>(operation: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("host handshake timed out")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
// Keep one prior generation. A full or unavailable disk must not crash the desktop.
export function appendHostLog(path: string, chunk: Buffer, max = 5 * 1024 * 1024) {
  try {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink !== 1)) return false;
    if (st && st.size + chunk.length > max) renameSync(path, path + ".1");
    appendFileSync(path, chunk.subarray(-max), { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}
