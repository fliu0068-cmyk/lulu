// Pinned to @tencent-weixin/openclaw-weixin 2.4.10. This module never
// starts a receiver, calls a provider or reads outside the selected profile.
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

const channel = "openclaw-weixin";
const indexError = "Expected one existing account in the isolated Weixin profile.";
const allowError = "Expected exactly the selected owner in the Weixin allowlist.";
const accountError = "Check the isolated Weixin QR result and owner before activation.";

function requireValue(ok, message) {
  if (!ok) throw Error(message);
}

function stat(path) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function directory(path, privateOnly = false) {
  const entry = stat(path);
  requireValue(entry?.isDirectory() && entry.uid === process.getuid() &&
    (entry.mode & (privateOnly ? 0o077 : 0o022)) === 0, "Unsafe Weixin state directory.");
  return path;
}

function stateDirectory(root) {
  requireValue(typeof root === "string" && isAbsolute(root), "Use an absolute profile path.");
  directory(root, true);
  const state = directory(join(root, "state"), true);
  // The SDK also tries this single-account cursor if the selected one is absent.
  let legacy = state;
  for (const component of ["agents", "default", "sessions"]) {
    legacy = join(legacy, component);
    if (!stat(legacy)) return state;
    directory(legacy);
  }
  requireValue(!stat(join(legacy, ".openclaw-weixin-sync")), "Legacy Weixin state is not supported.");
  return state;
}

function readJson(path, message, privateOnly = true) {
  // SDK indexes may inherit umask 022. Credential and owner files must be private.
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const s = fstatSync(fd);
    requireValue(s.isFile() && s.size <= 64 * 1024 && s.nlink === 1 && s.uid === process.getuid() &&
      (s.mode & (privateOnly ? 0o077 : 0o022)) === 0, message);
    return JSON.parse(readFileSync(fd, "utf8"));
  } catch {
    // Invalid JSON must not echo the token or a private identifier in diagnostics.
    throw Error(message);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function accountIdOk(id) {
  return typeof id === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(id) &&
    !["default", "constructor", "prototype"].includes(id);
}

function validSelection(selected) {
  return selected && Object.getPrototypeOf(selected) === Object.prototype &&
    Object.keys(selected).length === 2 && accountIdOk(selected.accountId) &&
    typeof selected.senderId === "string" && /^[a-zA-Z0-9._-]{1,128}@im\.wechat$/u.test(selected.senderId);
}

function timestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
}

function provider(baseUrl) {
  if (baseUrl === undefined) return true; // Uses the channel's fixed Tencent default.
  if (typeof baseUrl !== "string") return false;
  try {
    const url = new URL(baseUrl);
    return url.protocol === "https:" && url.hostname.endsWith(".weixin.qq.com") &&
      !url.port && (baseUrl === url.origin || baseUrl === url.origin + "/");
  } catch {
    return false;
  }
}

function ownerList(state, selection) {
  const dir = join(state, "credentials");
  const file = selection && channel + "-" + selection.accountId + "-allowFrom.json";
  if (!stat(dir)) return { dir, file, present: false };
  const found = readdirSync(directory(dir)).filter(name => name.toLowerCase().startsWith(channel));
  requireValue(found.length === 0 || (found.length === 1 && found[0] === file), allowError);
  if (!found.length) return { dir, file, present: false };
  const row = readJson(join(dir, file), allowError);
  requireValue(row && (row.version === undefined || row.version === 1) &&
    isDeepStrictEqual(row.allowFrom, [selection.senderId]), allowError);
  return { dir, file, present: true };
}

// Call only after checking that the previous listener is off. A local
// directory check cannot establish that a remote receiver has stopped.
export function assertPairable(root, selected) {
  const state = stateDirectory(root);
  requireValue(selected === undefined && !stat(join(state, channel)),
    "Use a fresh, unbound Weixin profile. Do not re-pair an active profile.");
  ownerList(state);
}

function inspect(root, selected, activating) {
  if (selected !== undefined) requireValue(validSelection(selected), accountError);
  const state = stateDirectory(root);
  const base = directory(join(state, channel));
  const ids = readJson(join(base, "accounts.json"), indexError, false);
  requireValue(Array.isArray(ids) && ids.length === 1 && accountIdOk(ids[0]) &&
    (!selected || selected.accountId === ids[0]), indexError);
  const accountId = ids[0];
  const dir = directory(join(base, "accounts"));
  const name = accountId + ".json";
  const files = readdirSync(dir);
  // A just-scanned profile cannot already contain a poll cursor or reply tokens.
  const legal = activating ? [name] : [name, accountId + ".sync.json", accountId + ".context-tokens.json"];
  requireValue(files.every(f => legal.includes(f) && stat(join(dir, f))?.isFile()), indexError);
  const data = readJson(join(dir, name), accountError);
  const binding = { accountId, senderId: data?.userId };
  requireValue(validSelection(binding) && (!selected || selected.senderId === binding.senderId) &&
    typeof data.token === "string" && data.token.length > 0 && !/[\s\p{Cc}]/u.test(data.token) &&
    provider(data.baseUrl) && (data.savedAt === undefined || timestamp(data.savedAt)), accountError);
  return { binding, list: ownerList(state, binding) };
}

// The first pass is read-only. A second pass requires the independently
// selected account and sender. Never infer the owner from a first DM.
export function prepareWeixin(root, expected) {
  const { binding, list } = inspect(root, expected, true);
  if (expected !== undefined && !list.present) {
    if (!stat(list.dir)) mkdirSync(list.dir, { mode: 0o700 });
    directory(list.dir);
    const allow = { version: 1, allowFrom: [binding.senderId] };
    writeFileSync(join(list.dir, list.file), JSON.stringify(allow) + "\n",
      { flag: "wx", mode: 0o600, flush: true });
    checkWeixin(root, binding);
  }
  return binding;
}

export function checkWeixin(root, selected) {
  requireValue(validSelection(selected), accountError);
  const { list } = inspect(root, selected, false);
  requireValue(list.present, allowError);
}

// auth.login schedules triggerWeixinChannelReload after it stores the QR result.
// Accept just this SDK timestamp, never account overrides or a changed switch.
export function weixinChannelMatches(actual, expected) {
  if (isDeepStrictEqual(actual, expected)) return true;
  if (!actual?.[channel] || !expected?.[channel]) return false;
  const { channelConfigUpdatedAt, ...rest } = actual[channel];
  return timestamp(channelConfigUpdatedAt) && isDeepStrictEqual({ ...actual, [channel]: rest }, expected);
}
