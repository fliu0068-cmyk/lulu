import {
  createHash, createPublicKey, generateKeyPairSync, randomUUID, sign,
} from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { GatewayClient } from "@openclaw/gateway-client";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "@openclaw/gateway-protocol/client-info";
import { PROTOCOL_VERSION } from "@openclaw/gateway-protocol/version";

export const command = "lulu.findPdf";
export const chatScopes = ["operator.read", "operator.write"];

export function parseRoute(rawUrl, sessionKey) {
  const url = new URL(rawUrl);
  const local = url.protocol === "ws:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  if (!(local || url.protocol === "wss:") || url.username || url.password ||
      url.search || url.hash || url.pathname !== "/") {
    throw Error("Use a credential-free WSS Gateway URL or loopback WS.");
  }
  if (typeof sessionKey !== "string" || !/^agent:[a-z0-9_-]+:[a-z0-9_.:@-]+$/.test(sessionKey) ||
      sessionKey.length > 240) throw Error("A canonical owner session key is required.");
  return { url: url.href, sessionKey };
}

function publicPart(pem) {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw Error("Unexpected device key.");
  return key.export({ format: "jwk" }).x;
}

function fingerprint(publicKeyPem) {
  return createHash("sha256").update(Buffer.from(publicPart(publicKeyPem), "base64url")).digest("hex");
}

function createIdentity() {
  const pair = generateKeyPairSync("ed25519");
  const publicKeyPem = pair.publicKey.export({ format: "pem", type: "spki" });
  const privateKeyPem = pair.privateKey.export({ format: "pem", type: "pkcs8" });
  return { publicKeyPem, privateKeyPem, deviceId: fingerprint(publicKeyPem) };
}

function ownerOnly(stat) {
  if (stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error("Private files required.");
}

function readPrivate(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    ownerOnly(stat);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32_768) throw Error("Invalid profile file.");
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

function writePrivate(file, value, init = false) {
  const temp = init ? file : file + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600, flush: true });
  if (!init) renameSync(temp, file);
}

// Each profile has a fixed Gateway and two unrelated device keys. Moving to a
// new server requires a new profile, so its token cannot follow a changed URL.
export function openProfile(env = process.env, init = false) {
  const root = env.LULU_PET_HOME || join(homedir(), "Library", "Application Support", "Lulu OpenClaw");
  if (!isAbsolute(root)) throw Error("Choose an absolute profile directory.");
  if (init) mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = lstatSync(root);
  ownerOnly(stat);
  if (!stat.isDirectory()) throw Error("Invalid profile directory.");
  const dir = realpathSync(root);
  const file = join(dir, "profile.json");
  let profile;
  try {
    profile = readPrivate(file);
  } catch (error) {
    if (!init || error.code !== "ENOENT") throw error;
    if (readdirSync(dir).length) throw Error("Choose an empty directory for a new profile.");
    const route = parseRoute(env.LULU_GATEWAY_URL || "ws://127.0.0.1:18789",
      env.LULU_PET_SESSION || "agent:main:main");
    profile = { version: 1, ...route, operator: createIdentity(), node: createIdentity() };
    writePrivate(file, profile, true);
  }
  const route = parseRoute(profile.url, profile.sessionKey);
  if (profile.version !== 1 || profile.operator.deviceId === profile.node.deviceId ||
      (env.LULU_GATEWAY_URL && new URL(env.LULU_GATEWAY_URL).href !== route.url) ||
      (env.LULU_PET_SESSION && env.LULU_PET_SESSION !== route.sessionKey)) {
    throw Error("Use a separate profile for another Gateway or session.");
  }
  for (const { deviceId, publicKeyPem, privateKeyPem } of [profile.operator, profile.node]) {
    if (deviceId !== fingerprint(publicKeyPem) || deviceId !== fingerprint(privateKeyPem)) {
      throw Error("Device identity mismatch.");
    }
  }
  return { ...profile, ...route, dir: resolve(dir) };
}

export function deviceStorage(profile, role) {
  if (role !== "operator" && role !== "node") throw Error("Unexpected device role.");
  const file = join(profile.dir, role + ".json");
  const check = (params) => {
    params.signal?.throwIfAborted();
    params.assertCurrent?.();
    if (params.deviceId !== profile[role].deviceId || params.role !== role) {
      throw Error("Wrong device or role.");
    }
  };
  const load = (params) => {
    check(params);
    let data;
    try {
      data = readPrivate(file);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    if (data.deviceId !== params.deviceId || data.url !== profile.url ||
        data.role !== role || data.sessionKey !== profile.sessionKey) throw Error("Different pairing.");
    return data.token ? { token: data.token, scopes: data.scopes } : null;
  };
  const persist = (params, token, scopes) => {
    const existing = load(params);
    if (params.expectedToken !== undefined && params.expectedToken !== (existing?.token ?? null)) {
      throw Error("Pairing changed during connection.");
    }
    check(params);
    writePrivate(file, {
      url: profile.url, sessionKey: profile.sessionKey, role, deviceId: params.deviceId, token, scopes,
    });
  };
  return {
    signDevicePayload: (pem, payload) => sign(null, Buffer.from(payload), pem).toString("base64url"),
    publicKeyRawBase64UrlFromPem: publicPart,
    loadDeviceAuthToken: load,
    storeDeviceAuthToken: (params) => persist(params, params.token, params.scopes),
    clearDeviceAuthToken: (params) => persist(params, null, []),
  };
}

export function isPaired(profile, role) {
  return !!deviceStorage(profile, role).loadDeviceAuthToken({ role, deviceId: profile[role].deviceId });
}

// Keep only submission references, never text. The host remains the sole
// transcript. A lost acknowledgment survives even a full pet restart.
export function openReceipts(profile) {
  const file = join(profile.dir, "inputs.json");
  const { sessionKey, url } = profile;
  let ids = [];
  try {
    const saved = readPrivate(file);
    if (saved.sessionKey !== sessionKey || saved.url !== url || !Array.isArray(saved.ids) ||
        saved.ids.length > 50 || saved.ids.some(id => typeof id !== "string" || !id || id.length > 256)) {
      throw Error("Invalid pending receipts.");
    }
    ids = saved.ids;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  function save(next) {
    if (next.length > 50) throw Error("Inspect outstanding submissions.");
    writePrivate(file, { sessionKey, url, ids: next });
    ids = next;
  }
  return {
    pending() { return [...ids]; },
    reserve(id) { save([...ids, id]); },
    settle(confirmed) {
      const remaining = ids.filter(id => !confirmed.includes(id));
      if (remaining.length < ids.length) save(remaining);
    },
  };
}

export function gateway(profile, role, callbacks, token) {
  const isNode = role === "node";
  return new GatewayClient({
    ...callbacks,
    url: profile.url,
    env: {},
    token,
    role,
    scopes: isNode ? [] : [...chatScopes],
    commands: isNode ? [command] : [],
    caps: isNode ? ["lulu"] : [],
    clientName: isNode ? GATEWAY_CLIENT_IDS.NODE_HOST : GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
    clientDisplayName: isNode ? "Lulu PDF lookup" : "Lulu pet",
    mode: isNode ? GATEWAY_CLIENT_MODES.NODE : GATEWAY_CLIENT_MODES.UI,
    clientVersion: "0.1.0",
    platform: "darwin",
    minProtocol: PROTOCOL_VERSION,
    maxProtocol: PROTOCOL_VERSION,
    requestTimeoutMs: 15_000,
    deviceIdentity: profile[role],
    hostDeps: deviceStorage(profile, role),
  });
}
