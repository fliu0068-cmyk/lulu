// Build the desktop first. --live uses DeepSeek (1 setup probe + at most 10 requests).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { setupModel } from "./model-setup.mjs";

const desktop = join(import.meta.dirname, "../../apps/agentherd/apps/desktop");
const electron = createRequire(join(desktop, "package.json"))("electron");
const motion = process.argv.includes("--motion");
const daily = process.argv.includes("--daily");
const goalLive = process.argv.includes("--goals-live");
const live = goalLive || process.argv.includes("--live");
process.umask(0o077);
const temp = mkdtempSync("/tmp/lu-gui-");
const home = join(temp, "profile");
const project = join(temp, "addition");
const env = { HOME: temp, AGENTHERD_HOME: home, NO_PROXY: "localhost,127.0.0.1" };
// Empty Git options must survive Electron utilityProcess.fork, or git init fails.
Object.assign(env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "lulu.test", GIT_CONFIG_VALUE_0: "" });
for (const key of ["USER", "LANG", "PATH", "TMPDIR", "SHELL", "__CF_USER_TEXT_ENCODING"])
  if (process.env[key]) env[key] = process.env[key];
const git = (...args) => execFileSync("git", args, { cwd: project, env, encoding: "utf8" }).trim();
try {
  mkdirSync(project);
  git("init", "-q");
  writeFileSync(join(project, "add.js"), "module.exports = (a,b) => a - b;\n");
  git("add", ".");
  git("-c", "user.name=Lulu", "-c", "user.email=lulu@example.invalid", "commit", "-qm", "fixture");
  if (process.argv.includes("--switch")) env.LULU_SWITCH = "1";
  if (motion) env.LULU_MOTION = "1";
  if (daily) env.LULU_DAILY = "1";
  if (live) {
    setupModel(home);
    if (goalLive) env.LULU_GOAL_LIVE = "1";
    if (process.env.LULU_CHAT_CAPTURE) env.LULU_CHAT_CAPTURE = process.env.LULU_CHAT_CAPTURE;
    env.AGENTHERD_HOST_ENTRY = join(import.meta.dirname, "desktop-host.mjs");
  }
  let owner;
  for (let i = 0; i < (daily || motion ? 1 : 3); i++) {
    execFileSync(electron, ["test/lulu-desktop.cjs"], {
      cwd: desktop,
      env: { ...env, LULU_ROUND: String(i) },
      stdio: "inherit",
      timeout: 190000,
    });
    assert.ok(existsSync(join(temp, "passed-" + i)), "desktop assertions failed");
    const config = JSON.parse(readFileSync(join(home, "config.json")));
    owner ??= config.localOwnerId;
    assert.ok(owner);
    assert.equal(config.channel.ownerId, owner);
    assert.equal(git("status", "--porcelain"), "");
    for (const name of ["herd.sock", "mcp.sock"])
      assert.equal(existsSync(join(home, "run", name)), false, name);
    console.log("Verified round", i + 1);
  }
} finally {
  const counter = join(temp, "calls");
  if (live)
    console.log(
      "Provider calls including setup:",
      1 + (existsSync(counter) ? readFileSync(counter).length : 0),
    );
  rmSync(temp, { recursive: true, force: true });
}
