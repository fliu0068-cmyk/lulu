import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

const require = createRequire(import.meta.url);
try {
  const binary = process.env.LULU_PET_ELECTRON ||
    require("../agentherd/apps/desktop/node_modules/electron");
  if (!isAbsolute(binary)) throw Error("Expected an absolute Electron binary path.");
  const env = {};
  for (const key of ["HOME", "PATH", "TMPDIR", "LANG", "LC_ALL", "LULU_PET_HOME", "LULU_PET_SESSION",
    "LULU_GATEWAY_URL", "__CF_USER_TEXT_ENCODING"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  let args = [import.meta.dirname];
  if (process.argv[2] === "--smoke") {
    const home = mkdtempSync(join(tmpdir(), "lulu-pet-electron-"));
    process.on("exit", () => rmSync(home, { recursive: true, force: true }));
    env.LULU_PET_HOME = join(home, "profile");
    delete env.LULU_PET_SESSION;
    delete env.LULU_GATEWAY_URL;
    args = ["--user-data-dir=" + join(home, "runtime"), join(import.meta.dirname, "test", "electron-smoke.mjs")];
  }
  const child = spawn(binary, args, { stdio: "inherit", env });
  child.on("error", () => {
    console.error("无法启动桌宠。请检查 Electron 运行环境。");
    process.exitCode = 1;
  });
  child.on("exit", code => { process.exitCode = code ?? 1; });
} catch {
  console.error("需要已有的 Electron 44.7.0，或设置 LULU_PET_ELECTRON 指向其可执行文件。");
  process.exitCode = 1;
}
