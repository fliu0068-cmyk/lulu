import { execFile } from "node:child_process";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const directories = ["Documents", "Desktop", "Downloads"];
const actions = new Map(directories.flatMap((folder) => [
  [folder, ["list", folder]],
  [folder + ":write", ["write-probe", folder]],
]));

export async function probe(key, home, helper, signal) {
  const action = actions.get(key);
  if (!action) throw Error("Unknown permission check");
  if (typeof home !== "string" || typeof helper !== "string" || !isAbsolute(home) || resolve(home) !== home || home === "/" || !isAbsolute(helper))
    return "error";
  const [verb, folder] = action;
  try {
    const { stdout } = await run(helper, [verb, join(home, folder)], {
      signal, timeout: 90000, maxBuffer: 128, env: { PATH: "/usr/bin:/bin" },
    });
    const value = stdout.trim();
    const valid = verb === "list" ? ["listed"] : ["writable", "cleanup"];
    if ([...valid, "denied", "missing", "unsupported"].includes(value)) return value;
  } catch {
    // A missing helper, timeout or unreadable result proves no capability.
  }
  return "error";
}
