import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
export function buildVoice(dest: string) {
  const native = join(import.meta.dirname, "..", "native");
  mkdirSync(dirname(dest), { recursive: true });
  execFileSync(
    "/usr/bin/swiftc",
    [
      "-swift-version",
      "5",
      "-O",
      join(native, "LuluVoice.swift"),
      "-Xlinker",
      "-sectcreate",
      "-Xlinker",
      "__TEXT",
      "-Xlinker",
      "__info_plist",
      "-Xlinker",
      join(native, "LuluVoice.plist"),
      "-o",
      dest,
    ],
    { stdio: "inherit" },
  );
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", dest], { stdio: "inherit" });
}
if (import.meta.main && process.platform === "darwin")
  buildVoice(join(import.meta.dirname, "..", "out", "voice", "lulu-voice"));
