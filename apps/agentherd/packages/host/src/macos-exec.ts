// The operating system enforces the restricted process boundary. The Node
// hooks below only let a CommonJS test import explicitly opened source files.
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface TestRuntime {
  launcher: string;
  node: string;
  npm?: string;
  home: string;
}

export interface TestSpec {
  project: string;
  action: "restricted" | "install" | "test";
  /** The entry stays local. Only a one-run revision may include absolute module paths. */
  names: string[];
  cache?: string;
}

export interface TestExit {
  started: boolean;
  code: number | null;
  stop?: "revoked" | "expired" | "policy" | "shutdown";
}

export function packagedRuntime(): TestRuntime {
  const bin = fileURLToPath(new URL("../../../../trial/", import.meta.url));
  const runtime: TestRuntime = {
    launcher: join(bin, "LuluTasks"),
    node: join(bin, "node"),
    home: homedir(),
  };
  // Ignore PATH, user shims, project dependencies and shell startup files.
  for (const prefix of ["/opt/homebrew", "/usr/local"]) {
    try {
      const npm = realpathSync(join(prefix, "bin/npm"));
      if (!npm.startsWith(prefix + "/") || !npm.endsWith("/lib/node_modules/npm/bin/npm-cli.js"))
        continue;
      runtime.npm = npm;
      break;
    } catch {
      // The installation option is unavailable without a verified npm.
    }
  }
  return runtime;
}

function request(runtime: TestRuntime, spec: TestSpec) {
  if (process.platform !== "darwin" || (spec.action !== "restricted" && !runtime.npm))
    throw Error("Missing test runtime");
  return {
    ...spec,
    node: runtime.node,
    ...(spec.action !== "restricted" ? { npm: runtime.npm } : {}),
  };
}

// Only the launcher's identity vector is read, before any project code runs.
export async function inspectTest(runtime: TestRuntime, spec: TestSpec): Promise<string[]> {
  const input = JSON.stringify(request(runtime, spec));
  const data = await new Promise<string>((resolve, reject) => {
    const p = spawn(runtime.launcher, ["inspect"], {
      env: { PATH: "/usr/bin:/bin" },
      timeout: 10_000,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let result = "";
    p.stdout.on("data", (chunk) => {
      if (result.length > 4096) p.kill();
      else result += chunk;
    });
    p.once("error", reject);
    p.once("close", (code) => (code === 0 ? resolve(result) : reject(Error("Unverified project"))));
    p.stdin.on("error", () => {}).end(input);
  });
  const ids: unknown = JSON.parse(data);
  if (
    !Array.isArray(ids) ||
    ids.length !==
      (spec.action === "restricted"
        ? 4 + spec.names.length + spec.names.filter((name) => name.startsWith("/")).length
        : 7) ||
    !ids.every(
      (id, index) =>
        typeof id === "string" &&
        ((index >= 4 && spec.action !== "restricted" && id === "-") ||
          /^-?\d+(?::\d+){3,8}$/.test(id)),
    )
  )
    throw Error("Invalid test snapshot");
  return ids;
}

// A fixed bootstrap reports start over a separate pipe, closed before owner
// code runs. Neither a test's output nor its arguments are interpreted as status.
const ready = 'fs.writeSync(3, "S"); fs.closeSync(3);';
const machine = `const fs = require("node:fs"); ${ready} require(process.argv[1]);`;
const restricted = `
const fs = require("node:fs");
const { registerHooks, isBuiltin } = require("node:module");
const { fileURLToPath, pathToFileURL } = require("node:url");
const path = require("node:path");
const entries = JSON.parse(process.env.LULU_TEST_INPUTS);
delete process.env.LULU_TEST_INPUTS;
const sources = new Map();
for (const { name, fd } of entries) {
  const file = path.resolve(process.cwd(), name);
  let blocked = false;
  try { const handle = fs.openSync(file, "r"); fs.closeSync(handle); }
  catch (error) { blocked = error.code === "EPERM" || error.code === "EACCES"; }
  if (!blocked) process.exit(125);
  const bytes = fs.readFileSync(fd);
  fs.closeSync(fd);
  sources.set(pathToFileURL(file).href, new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}
registerHooks({
  resolve(specifier, context, next) {
    if (isBuiltin(specifier)) return next(specifier, context);
    const parent = context.parentURL?.startsWith("file:")
      ? path.dirname(fileURLToPath(context.parentURL)) : process.cwd();
    const url = pathToFileURL(path.resolve(parent, specifier)).href;
    if (!(specifier.startsWith("./") || specifier.startsWith("../")) || !sources.has(url))
      throw Error("Module not selected");
    return { url, shortCircuit: true };
  },
  load(url, context, next) {
    if (url.startsWith("node:")) return next(url, context);
    if (!sources.has(url)) throw Error("Module not selected");
    return { format: "commonjs", source: sources.get(url), shortCircuit: true };
  },
});
${ready}
require("./" + entries[0].name);`;

export function runTestStep(
  runtime: TestRuntime,
  spec: TestSpec,
  expected: string[],
  signal: AbortSignal,
  allowed: () => boolean,
): Promise<TestExit> {
  const limited = spec.action === "restricted";
  const details = JSON.stringify({
    ...request(runtime, spec),
    expected,
    bootstrap: limited ? restricted : machine,
  });
  const env = limited
    ? {
        HOME: "/var/empty",
        PATH: dirname(runtime.node),
        TMPDIR: "/var/empty",
        OPENSSL_CONF: "/dev/null",
      }
    : {
        HOME: runtime.home,
        PATH: [
          dirname(runtime.node),
          "/usr/bin",
          "/bin",
          "/usr/local/bin",
          "/opt/homebrew/bin",
        ].join(":"),
        npm_config_userconfig: "/dev/null",
        npm_config_update_notifier: "false",
      };
  const permitted = () => {
    try {
      return allowed();
    } catch {
      return false;
    }
  };
  if (signal.aborted || !permitted() || signal.aborted)
    return Promise.resolve({ started: false, code: null, stop: "policy" });
  return new Promise((resolve) => {
    const child = spawn(runtime.launcher, ["launch"], {
      env,
      // fd 3 carries the start marker. Only the native supervisor inherits
      // fd 4. Normal cancellation and a crashed Host both close that pipe.
      stdio: ["pipe", "ignore", "ignore", "pipe", "pipe"],
    });
    let started = false;
    let stop: TestExit["stop"];
    let ended = false;
    const cancel = () => {
      if (ended || stop) return;
      stop = signal.aborted
        ? signal.reason === "expired" || signal.reason === "shutdown"
          ? signal.reason
          : "revoked"
        : "policy";
      child.stdio[4]?.destroy();
    };
    const check = setInterval(() => {
      if (!permitted()) cancel();
    }, 250);
    check.unref();
    const finish = (code: number | null) => {
      if (ended) return;
      ended = true;
      clearInterval(check);
      signal.removeEventListener("abort", cancel);
      resolve({ started, code, ...(stop ? { stop } : {}) });
    };
    // The marker descriptor is closed before npm or the selected module runs.
    child.stdio[3]?.on("data", (bytes: Buffer) => {
      if (bytes.toString() === "S") started = true;
    });
    child.once("error", () => finish(null));
    child.once("close", (code) => finish(code));
    signal.addEventListener("abort", cancel, { once: true });
    child.stdin?.on("error", () => {}).end(details);
  });
}
