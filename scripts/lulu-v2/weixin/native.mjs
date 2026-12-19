import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Only the signed launcher supplies these. Credentials and databases stay under HOME.
export const filesHome = () => process.env.LULU_FILES_HOME || homedir();
export const bundled = name => process.env.LULU_HELPERS
  ? join(process.env.LULU_HELPERS, name) : undefined;
export function vision(name, ...args) {
  const exe = bundled(name);
  return exe ? [exe,args] : ["/usr/bin/swift", [fileURLToPath(new URL("./"+name+".swift",import.meta.url)), ...args]];
}

// A short-lived helper can exit before open(1) installs its kevent watcher.
// Only consume the unique reply already written by that invocation. Never retry actions.
export async function launchOnce(run, helper, id, signal) {
  try {
    await run("/usr/bin/open", ["-gnW",helper,"--args",id], {signal,timeout:14000});
  } catch(error) {
    if (signal?.aborted || error.code!==1 || !error.stderr?.includes("kevent() failed: No such process")) throw error;
  }
}
