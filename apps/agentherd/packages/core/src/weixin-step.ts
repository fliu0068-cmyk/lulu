import { lstatSync, realpathSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import type { Item } from "@agentherd/protocol";

// Deliberately small POSIX grammar. No expansion, substitutions, shell chains or find actions.
export function localWeixinStep(item: Item, home: string): boolean {
  const call = item.toolCall;
  if (process.platform === "win32" || item.profileId !== "pi" || !call) return false;
  const cwd = item.cwd;
  function target(input: string) {
    if (
      input.split("/").some((x) => x.startsWith(".") && x !== ".") &&
      !input.startsWith(cwd + "/") &&
      input !== cwd
    )
      return;
    const abs = resolve(cwd, input.startsWith("~/") ? join(home, input.slice(2)) : input);
    if (input.split("/").includes("..")) return;
    const root = [cwd, join(home, "Downloads")].find(
      (dir) => abs === dir || abs.startsWith(dir + sep),
    );
    if (
      !root ||
      abs
        .slice(root.length)
        .split("/")
        .some((x) => x.startsWith("."))
    )
      return;
    if (realpathSync(abs) !== abs) return;
    const st = lstatSync(abs);
    if (st.isDirectory() || (st.isFile() && st.nlink === 1)) return abs;
    return;
  }
  try {
    if (call.kind === "read" && !call.command && call.paths.length === 1)
      return !!target(call.paths[0]!);
    const raw = call.rawInput;
    if (
      call.kind !== "execute" ||
      !call.command ||
      !raw ||
      typeof raw !== "object" ||
      !("command" in raw) ||
      raw.command !== call.command ||
      call.command.length > 1999
    )
      return false;
    const cmd = call.command;
    if (/[\p{Cc}\p{Cf}]/u.test(cmd)) return false;
    const args: string[] = [];
    let tail = cmd.trim();
    if (/^(ls|find) /.test(tail))
      tail = tail.replace(/ \| head -\d{1,4}$/, "").replace(/ 2>\/dev\/null$/, "");
    while (tail) {
      const m =
        /^(?:"([\p{L}\p{N}_. /()+,@*?=-]+)"|'([\p{L}\p{N}_. /()+,@*?=-]+)'|((?:~\/)?[\p{L}\p{N}_./+,@=-]+))(?: +|$)/u.exec(
          tail,
        );
      if (!m) return false;
      args.push((m[1] ?? m[2] ?? m[3])!);
      tail = tail.slice(m[0].length);
    }
    const op = args.shift();
    if (op === "cp") {
      if (args.length !== 3 || args[0] !== "-n" || args[1]?.startsWith("-")) return false;
      const source = target(args[1]!);
      const out = args[2]!;
      return (
        !!source &&
        lstatSync(source).isFile() &&
        /^\.\/Lulu_[a-f0-9]{12}_/i.test(out) &&
        out.slice(20) === basename(source) &&
        !lstatSync(join(cwd, out), { throwIfNoEntry: false })
      );
    }
    if (op === "find") {
      const dir = args.shift();
      if (!dir || dir.startsWith("-") || !target(dir)) return false;
      let predicate = false;
      while (args.length) {
        if (predicate && (args[0] === "-o" || args[0] === "-a")) args.shift();
        predicate = true;
        const flag = args.shift(),
          value = args.shift();
        if (!value) return false;
        if (flag === "-maxdepth" && /^\d{1,2}$/.test(value)) continue;
        if (flag === "-type" && /^[df]$/.test(value)) continue;
        if (flag === "-iname" || flag === "-name") continue;
        return false;
      }
      return true;
    }
    if (op === "ls" && /^-[alhtrS]+$/.test(args[0] ?? "")) args.shift();
    if (op === "head" && args[0] === "-n" && /^\d{1,4}$/.test(args[1] ?? "")) args.splice(0, 2);
    else if (op === "head" && /^-\d{1,4}$/.test(args[0] ?? "")) args.shift();
    if (op === "ls" && !args.length) return true;
    return (
      ["ls", "head", "cat"].includes(op ?? "") &&
      args.length === 1 &&
      !args[0]!.startsWith("-") &&
      !!target(args[0]!)
    );
  } catch {
    return false;
  }
}
