// Create a new, private profile. Never migrate a pairing or read a personal-service database.
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, writeFileSync, mkdtempSync, renameSync, statfsSync, unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertPairable, checkWeixin, prepareWeixin, weixinChannelMatches } from "./weixin.mjs";
import { calendar, policy } from "../../apps/lulu-openclaw/core/policy.ts";
import { layer10Policy } from "../../apps/lulu-openclaw/src/config.ts";

export const hostVersion = "2026.12.23";
export const weixinVersion = "2.4.10";
export const mainSession = "agent:main:main";
const pluginRoot = fileURLToPath(new URL("../../apps/lulu-openclaw/", import.meta.url));
const channelRoot = fileURLToPath(new URL("../../apps/lulu-weixin/", import.meta.url));
const devicePattern = /^[a-f0-9]{64}$/u;
const textId = /^[a-zA-Z0-9_.@-]{1,128}$/u;
const privateFile = { flag: "wx", mode: 0o600, flush: true };
const save = (name, data) => writeFileSync(name, data, privateFile);
const json = (name, data) => save(name, JSON.stringify(data, null, 2) + "\n");
const mkdir = (name) => mkdirSync(name, { mode: 0o700 });

function check(value, message) {
  if (!value) throw Error(message);
}

function read(name, privateMode = true) {
  const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    check(s.isFile() && s.size <= 256 * 1024 && (!privateMode ||
      (s.uid === process.getuid() && (s.mode & 0o077) === 0 && s.nlink === 1)), "Unsafe profile file.");
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}
function directory(name) {
  const info = lstatSync(name);
  check(info.isDirectory() && info.uid === process.getuid() && (info.mode & 0o077) === 0,
    "Expected a private profile directory.");
  return realpathSync(name);
}
function ownFields(obj, names) {
  check(obj && Object.getPrototypeOf(obj) === Object.prototype &&
    Object.keys(obj).every(k => names.includes(k)), "Unexpected configuration field.");
}

// The operator installs trusted packages. A path supplied by chat never reaches this function.
function extension(dir, name, version, id) {
  check(typeof dir === "string" && isAbsolute(dir) && lstatSync(dir).isDirectory(),
    "Select the installed channel or search plugin directory.");
  const pkg = JSON.parse(read(join(dir, "package.json"), false));
  const plugin = JSON.parse(read(join(dir, "openclaw.plugin.json"), false));
  check(pkg.name === name && pkg.version === version && plugin.id === id,
    "Unexpected channel or search plugin version.");
}

function settings(input) {
  ownFields(input, ["ownerId", "deviceId", "macNodeId", "port", "model", "proactive",
    "policy", "publicSources", "intervalMinutes", "persona", "weixin", "deliver", "weixinPlugin", "searchPlugin",
    "layer10"]);
  check(typeof input.ownerId === "string" && textId.test(input.ownerId), "Choose a stable owner ID.");
  check(typeof input.deviceId === "string" && devicePattern.test(input.deviceId),
    "Choose the operator device ID from the pet.");
  if (input.macNodeId !== undefined) check(typeof input.macNodeId === "string" &&
    devicePattern.test(input.macNodeId) && input.macNodeId !== input.deviceId, "Use a separate node identity.");
  const port = input.port ?? 18789;
  check(Number.isInteger(port) && port >= 1024 && port <= 65535, "Invalid gateway port.");
  const m = input.model;
  ownFields(m, ["id", "baseUrl"]);
  check(typeof m.id === "string" && /^[a-zA-Z0-9._-]{1,100}$/u.test(m.id), "Invalid model ID.");
  const url = new URL(m.baseUrl);
  const loopback = url.protocol === "http:" && url.hostname === "127.0.0.1" &&
    url.port && url.pathname === "/v1" && Number(url.port) !== port;
  check(!url.search && !url.hash && !url.username && !url.password &&
    (url.href === "https://api.deepseek.com/" || url.href === "https://api.openai.com/v1" || loopback),
    "Use an approved model endpoint or the local fixture.");
  for (const k of ["proactive", "deliver"]) {
    if (input[k] !== undefined) check(typeof input[k] === "boolean", "Use explicit booleans.");
  }
  if (input.policy !== undefined) {
    check(input.policy && Object.getPrototypeOf(input.policy) === Object.prototype, "Invalid initiative policy.");
    calendar(policy(input.policy));
  }
  // The generator, manifest, parser and effective policy share one
  // validation path: new capabilities default off, the preview dailyLimit
  // must stay 0..10, and the planned model total (max 100) is separate.
  layer10Policy({ layer10: input.layer10, policy: input.policy });
  if (input.searchPlugin !== undefined) extension(input.searchPlugin, "@openclaw/duckduckgo-plugin", hostVersion, "duckduckgo");
  check(input.publicSources === undefined || (Array.isArray(input.publicSources) &&
    (input.publicSources.length === 0 || input.searchPlugin)), "Public research needs a configured search provider.");
  if (input.weixinPlugin !== undefined || input.weixin !== undefined) {
    extension(input.weixinPlugin, "@tencent-weixin/openclaw-weixin", weixinVersion, "openclaw-weixin");
  }
  if (input.weixin !== undefined) {
    const w = input.weixin;
    ownFields(w, ["accountId", "senderId"]);
    check(typeof w.accountId === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(w.accountId) &&
      typeof w.senderId === "string" && /^[a-zA-Z0-9._-]{1,128}@im\.wechat$/u.test(w.senderId),
      "Use one paired Weixin account and its exact sender.");
  }
  check(input.deliver !== true || (input.proactive === true && input.weixin),
    "Sending an opening needs a recipient and explicit initiative.");
  return { port, loopback: Boolean(loopback) };
}

// A model failure must not turn into a series of hidden provider attempts.
// OpenClaw reads this from the agent settings file before a session is prepared.
export const sessionSettings = { retry: { provider: { maxRetries: 0 } } };

export function buildConfig(root, input, plugin = pluginRoot) {
  const { port, loopback } = settings(input);
  const { model, port: _port, weixin, weixinPlugin, searchPlugin, ...features } = input;
  // W02 C01/C02: the restricted main-session tools belong to observation.v2
  // and are only allowlisted when that capability is explicitly enabled.
  // Every existing preview/default profile keeps its exact tool list.
  const observationTools = layer10Policy({ layer10: input.layer10, policy: input.policy }).observation.hostTools;
  const id = "lulu-model/" + model.id;
  const tools = ["session_status", "memory_search", "memory_get", "lulu_owner_note", "web_fetch", "automations",
    ...(searchPlugin ? ["web_search"] : []), ...(input.macNodeId ? ["lulu_find_pdf"] : []),
    ...observationTools.filter((name) => !["lulu_owner_note", "lulu_find_pdf"].includes(name))];
  const cfg = {
    // Fresh profiles must not inherit historical automatic plugin enrollment.
    meta: { migrations: { skillWorkshopPlugin: true } },
    gateway: {
      mode: "local", port, bind: "loopback", auth: { mode: "token", token: "${OPENCLAW_GATEWAY_TOKEN}" },
      controlUi: { enabled: false },
      ...(input.macNodeId ? { nodes: { commands: { allow: ["lulu.findPdf"] } } } : {}),
    },
    discovery: { mdns: { mode: "off" } }, update: { checkOnStart: false },
    logging: { level: "warn", consoleLevel: "info", file: join(root, "gateway.log") },
    models: { mode: "replace", providers: {
      "lulu-model": {
        api: "openai-completions", baseUrl: model.baseUrl, apiKey: loopback ? "local-synthetic" : "${LULU_MODEL_API_KEY}",
        models: [{ id: model.id, name: model.id, input: ["text"], contextWindow: 32000, maxTokens: 4096 }],
      },
    } },
    agents: {
      defaults: { workspace: join(root, "workspace"), model: { primary: id, fallbacks: [] },
        models: { [id]: {} }, modelPolicy: { allow: [id] },
        // A warm and a cold summarization can both run before one chat
        // request. Reserve compaction for explicit use on this profile.
        compaction: { enabled: false, idle: false, memoryFlush: { enabled: false } },
        timeoutSeconds: 60, skipBootstrap: true },
      entries: { main: { name: "Lulu" } },
    },
    session: { dmScope: "main" }, cron: { enabled: true },
    tools: { toolSearch: false, allow: tools, gatewayPolicy: {
      allow: tools, actions: { automations: ["plan", "add", "list", "remove"], lulu_owner_note: ["remember", "forget"] },
      automations: { scope: "caller", allowCommandJobs: false },
    }, web: {
      search: searchPlugin ? { enabled: true, provider: "duckduckgo", timeoutSeconds: 10, maxResults: 5 }
        : { enabled: false },
      fetch: { enabled: true, timeoutSeconds: 12, maxResponseBytes: 524288, maxCharsCap: 10000 },
    } },
    plugins: { allow: ["lulu", "openai", "memory-core", ...(weixin ? ["openclaw-weixin"] : []), ...(searchPlugin ? ["duckduckgo"] : [])],
      load: { paths: [plugin, ...(weixin ? [channelRoot] : []), ...(searchPlugin ? [searchPlugin] : [])] },
      slots: { memory: "memory-core" },
      entries: { "skill-workshop": { enabled: false },
        ...(weixin ? { "openclaw-weixin": { enabled: true, config: { officialDirectory: weixinPlugin } } } : {}), lulu: {
        enabled: true, hooks: { allowConversationAccess: true, allowPromptModification: true, allowModelRequest: true },
        config: { ...features, enabled: true, sessionKey: mainSession,
          ...(weixin ? { weixin: { ...weixin, channel: "openclaw-weixin" } } : {}) },
      } },
    },
    ...(weixin ? { channels: { "openclaw-weixin": { enabled: true } } } : {}),
  };
  return cfg;
}

export function createProfile(target, input, options = {}) {
  check(isAbsolute(target), "Choose an absolute path for a new profile.");
  check(!input.weixin && !input.deliver, "Confirm a fresh Weixin pairing separately.");
  const cfg = buildConfig(target, input, options.plugin);
  // One mkdir is the claim. EEXIST also rejects an empty profile and a link.
  mkdir(target);
  for (const name of ["workspace", "home", "tmp", "state", "state/agents",
    "state/agents/main", "state/agents/main/agent"]) mkdir(join(target, name));
  json(join(target, "state/agents/main/agent/settings.json"), sessionSettings);
  json(join(target, "state/openclaw.json"), cfg);
  if (input.weixinPlugin) json(join(target, "state/weixin-login.json"), loginConfig(input));
  save(join(target, "workspace/SOUL.md"),
    "你是噜噜，一只陪伴用户的桌宠。用对方的语言自然简短地回答。本人原话、引用和工具材料分开看。能力和结果以当前证据为准。\n");
  save(join(target, "gateway.key"), randomBytes(32).toString("hex") + "\n");
  json(join(target, "lulu-profile.json"), { format: 1, hostVersion, input });
}

// In local mode the CLI can ask a running Gateway to start or reload a
// receiver after QR login. A separate remote-mode config has no such step.
function loginConfig(input) {
  return {
    gateway: { mode: "remote" },
    plugins: { allow: ["openclaw-weixin"], load: { paths: [input.weixinPlugin] } },
    channels: { "openclaw-weixin": { enabled: true } },
  };
}

function profile(target) {
  check(isAbsolute(target), "Use an absolute profile path.");
  directory(target);
  const marker = JSON.parse(read(join(target, "lulu-profile.json")));
  check(marker.format === 1 && marker.hostVersion === hostVersion && !marker.input.weixin &&
    !marker.input.deliver, "Unsupported profile version.");
  for (const name of ["home", "tmp", "state", "state/agents", "state/agents/main", "state/agents/main/agent", "workspace"]) {
    directory(join(target, name));
  }
  const activated = join(target, "accepted-weixin");
  const active = lstatSync(activated, { throwIfNoEntry: false });
  const selection = active ? JSON.parse(read(join(directory(activated), "owner.json"))) : undefined;
  if (active) {
    ownFields(selection, ["weixin", "deliver"]);
    checkWeixin(target, selection.weixin);
  }
  const input = { ...marker.input, ...selection };
  const path = join(active ? activated : join(target, "state"), "openclaw.json");
  const config = JSON.parse(read(path));
  const expected = buildConfig(target, input);
  check(config.meta?.migrations?.skillWorkshopPlugin === true, "Unexpected legacy migration state.");
  const retry = JSON.parse(read(join(target, "state/agents/main/agent/settings.json")));
  check(equivalent(retry, sessionSettings), "Restore the single-attempt setting before starting.");
  check(weixinChannelMatches(config.channels, expected.channels), "Unexpected channel configuration.");
  for (const key of new Set([...Object.keys(config), ...Object.keys(expected)])) {
    if (key === "meta" || key === "channels") continue;
    check(equivalent(config[key], expected[key]), "Unexpected host configuration in " + key + ".");
  }
  return { path, input };
}

export function acceptWeixin(target, choice) {
  const { input } = profile(target);
  check(input.weixinPlugin && !input.weixin, "Select an unbound Weixin profile.");
  ownFields(choice, ["accountId", "senderId", "deliver"]);
  const weixin = { accountId: choice.accountId, senderId: choice.senderId };
  const selection = { weixin, deliver: choice.deliver ?? false };
  const config = buildConfig(target, { ...input, ...selection });
  prepareWeixin(target, weixin);
  // Both files become visible in one rename. A partial activation leaves
  // the original channel disabled. A matching allowlist can be rechecked.
  const temp = mkdtempSync(join(target, ".accept-"));
  json(join(temp, "owner.json"), selection);
  json(join(temp, "openclaw.json"), config);
  renameSync(temp, join(target, "accepted-weixin"));
}

export function launchOptions(target, cli, env = process.env, mode = "run", previousStopped = false) {
  check(isAbsolute(cli), "CLI path must be absolute.");
  const { input, path } = profile(target);
  const { port, loopback } = settings(input);
  const actual = realpathSync(cli);
  const pkg = JSON.parse(read(join(dirname(actual), "package.json"), false));
  check(pkg.name === "openclaw" && pkg.version === hostVersion && actual.endsWith("/openclaw.mjs"),
    "The selected CLI does not match the tested OpenClaw version.");
  check(mode === "run" || mode === "pair-weixin" || mode === "check", "Unknown launch mode.");
  const isolated = {
    PATH: env.PATH, LANG: env.LANG || "en_US.UTF-8", HOME: join(target, "home"), TMPDIR: join(target, "tmp"),
    OPENCLAW_HOME: join(target, "home"), OPENCLAW_STATE_DIR: join(target, "state"),
    OPENCLAW_CONFIG_PATH: path, OPENCLAW_NO_RESPAWN: "1",
    OPENCLAW_DISABLE_BONJOUR: "1", OPENCLAW_SKIP_GMAIL_WATCHER: "1",
    OPENCLAW_DISABLE_CRON_HOST_EXECUTION: "1",
    OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1", OPENCLAW_SKIP_CANVAS_HOST: "1",
  };
  if (mode === "pair-weixin") {
    check(input.weixinPlugin, "Select the Weixin channel plugin first.");
    assertPairable(target, input.weixin);
    check(previousStopped === true, "Confirm that the previous receiver has stopped.");
    isolated.OPENCLAW_CONFIG_PATH = join(target, "state/weixin-login.json");
    check(equivalent(JSON.parse(read(isolated.OPENCLAW_CONFIG_PATH)), loginConfig(input)),
      "Unexpected login configuration.");
    return { cli: actual, args: ["channels", "login", "--channel", "openclaw-weixin", "--account", "lulu"],
      env: isolated };
  }
  if (mode === "run" && input.weixinPlugin && !input.weixin) {
    throw Error("Finish Weixin enrollment before the first run, or use a fresh pet-only profile.");
  }
  if (input.weixin && mode === "run") {
    check(previousStopped === true, "Confirm that the previous receiver has stopped.");
  } else isolated.OPENCLAW_SKIP_CHANNELS = "1";
  const token = read(join(target, "gateway.key")).trim();
  check(/^[a-f0-9]{64}$/u.test(token), "Invalid gateway credential.");
  isolated.OPENCLAW_GATEWAY_TOKEN = token;
  if (mode === "run") {
    isolated.LULU_SERVICE_READY = join(target, "tmp", "lulu-" + randomBytes(16).toString("hex") + ".ready");
  }
  if (!loopback) {
    check(env.LULU_MODEL_API_KEY?.trim(), "Set LULU_MODEL_API_KEY for the chosen provider.");
    isolated.LULU_MODEL_API_KEY = env.LULU_MODEL_API_KEY;
  }
  const args = mode === "check" ? ["config", "validate"] : ["gateway", "run", "--bind", "loopback", "--port", String(port)];
  return { cli: actual, args, env: isolated, binding: input.weixin };
}

export function requirePluginSpace({ bavail, bsize }) {
  if (!(bavail * bsize >= 512 * 1024 * 1024)) {
    throw Error("OpenClaw requires at least 512 MiB free to load plugins. Host not started.");
  }
}

export function servicesReady(path, pid, binding) {
  if (!path || !lstatSync(path, { throwIfNoEntry: false })) return false;
  const marker = JSON.parse(read(path));
  check(Number.isSafeInteger(pid) && pid > 0 && marker.pid === pid &&
    marker.accountId === binding?.accountId && marker.senderId === binding?.senderId,
    "Unexpected service owner or process.");
  return true;
}

// A ready Gateway can still have failed plugins. Do not accept that as a
// running Lulu host. A later service shutdown also stops this launch.
async function supervise(target, cmd) {
  requirePluginSpace(statfsSync(join(target, "tmp")));
  const child = spawn(process.execPath, [cmd.cli, ...cmd.args], { env: cmd.env, stdio: "inherit", cwd: target });
  const ready = cmd.env.LULU_SERVICE_READY;
  let seen = false, stopping = false, failure, timer;
  const start = Date.now();
  function stop(signal) {
    stopping = true;
    child.kill(signal);
  }
  const interrupt = () => stop("SIGINT");
  const terminate = () => stop("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  if (ready) timer = setInterval(() => {
    if (stopping || child.exitCode !== null || child.signalCode !== null) return;
    try {
      if (servicesReady(ready, child.pid, cmd.binding)) { seen = true; return; }
      if (!seen && Date.now() - start < 60_000) return;
    } catch { /* A mismatched marker is never a signal to continue. */ }
    failure = Error("Lulu services unavailable. Stopping the isolated Gateway.");
    terminate();
  }, 250);
  try {
    const code = await new Promise((done, fail) => {
      child.once("error", fail);
      child.once("exit", value => done(value ?? 1));
    });
    if (failure) throw failure;
    if (ready && !seen && !stopping) throw Error("Gateway exited before Lulu was ready.");
    return code;
  } finally {
    clearInterval(timer);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    if (ready) for (const file of [ready, ready + ".new"]) {
      if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) unlinkSync(file);
    }
  }
}

function equivalent(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" ||
    Array.isArray(a) !== Array.isArray(b) || Object.keys(a).length !== Object.keys(b).length) return false;
  return Object.keys(a).every(key => Object.hasOwn(b, key) && equivalent(a[key], b[key]));
}

export async function exclusive(target, action) {
  check(isAbsolute(target), "Use an absolute profile path.");
  directory(target);
  const lock = join(target, "lulu.lock");
  save(lock, process.pid + "\n");
  try { return await action(); }
  finally { unlinkSync(lock); }
}

async function main() {
  const [mode, target, arg, ...extra] = process.argv.slice(2);
  const stopped = extra.length === 1 && extra[0] === "--previous-receiver-stopped";
  if (!target || (!arg && mode !== "show-weixin") ||
    (extra.length && !(stopped && ["pair-weixin", "run"].includes(mode)))) {
    throw Error("Use init, check, run, pair-weixin, show-weixin or accept-weixin. See the operator guide.");
  }
  if (mode === "init") {
    createProfile(target, JSON.parse(read(resolve(arg))));
    console.log("已建立独立档案。下一步运行 check 核对插件与配置。");
    return;
  }
  await exclusive(target, async () => {
    if (mode === "show-weixin" || mode === "pair-weixin") {
      check(process.stdout.isTTY && process.stdin.isTTY && process.stderr.isTTY, "Use a private terminal for QR pairing.");
    }
    if (mode === "show-weixin") {
      const { input } = profile(target);
      check(!arg && input.weixinPlugin && !input.weixin, "Select one pending profile.");
      console.log(JSON.stringify(prepareWeixin(target)));
      return;
    }
    if (mode === "accept-weixin") {
      acceptWeixin(target, JSON.parse(read(resolve(arg))));
      console.log("已核对唯一的微信身份。接收器尚未启动。");
      return;
    }
    const cmd = launchOptions(target, arg, process.env, mode, stopped);
    process.exitCode = await supervise(target, cmd);
    if (mode === "pair-weixin" && process.exitCode === 0) {
      prepareWeixin(target);
      console.log("扫码结果已保存。请用 show-weixin 查看并核对，接收器尚未启动。");
    }
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.code || (error instanceof SyntaxError ? "Invalid JSON." : error.message));
    process.exitCode = 1;
  });
}
