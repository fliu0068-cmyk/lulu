// Set up only a fresh Lulu profile. The CLI receives the key on stdin, never argv.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, mkdirSync, chmodSync, statSync } from "node:fs";
import { resolve, join } from "node:path";
import { parseEnv } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const upstream = join(root, "apps/agentherd");
const ref = "deepseek/deepseek-flash";

export function setupModel(home) {
  if (!home) throw Error("需要指定一个新建的噜噜数据目录");
  const dir = resolve(home);
  const config = join(dir, "config.json");
  const secrets = join(dir, "secrets.json");
  if (existsSync(config) || existsSync(secrets)) {
    throw Error("该目录已有配置。请在应用内选择模型，不会覆盖已有配置。");
  }
  const envFile = join(root, ".env");
  const local = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
  const key = process.env.DEEPSEEK_API_KEY || local.DEEPSEEK_API_KEY ||
    (local.ANTHROPIC_BASE_URL === "https://api.deepseek.com/anthropic" && local.ANTHROPIC_API_KEY);
  if (!key || !key.trim()) throw Error("请先配置 DEEPSEEK_API_KEY");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if ((statSync(dir).mode & 0o077) !== 0) throw Error("请使用仅当前用户可读的独立目录");
  const env = { AGENTHERD_HOME: dir };
  for (const n of ["HOME","USER","PATH","LANG","TMPDIR","HTTP_PROXY","HTTPS_PROXY","NO_PROXY","http_proxy","https_proxy","no_proxy"]) {
    if (process.env[n]) env[n] = process.env[n];
  }
  // Match the local preview routing and retain existing direct hosts.
  env.NO_PROXY = [env.NO_PROXY, "localhost", "127.0.0.1", "api.deepseek.com"].filter(Boolean).join(",");
  const cli = (args, input = "") => {
    const res = spawnSync(process.execPath, ["packages/cli/bin/agentherd.ts", "model", ...args], {
      cwd: upstream, encoding: "utf8", env, input, timeout: 60000,
    });
    if (res.status !== 0) {
      const code = res.stdout?.match(/\b(?:400|401|403|404|429|5\d\d)\b/)?.[0] ?? res.error?.code;
      throw Error("模型配置未完成 · " + args[0] + " · " + (code || "请检查连接、模型权限及运行依赖"));
    }
  };
  cli(["add", "deepseek", "--models", "deepseek-flash"], key.trim());
  chmodSync(secrets, 0o600);
  cli(["test", ref]);
  for (const role of ["herder", "pi"]) cli(["use", role, ref]);
  console.log("DeepSeek Flash 连接通过，已配置主管与 Pi。");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    setupModel(process.argv[2]);
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
