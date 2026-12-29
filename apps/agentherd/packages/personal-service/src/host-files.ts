import { X509Certificate } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { request } from "node:https";
import { dirname, isAbsolute, join } from "node:path";
import { pairDevice } from "./device-transport.ts";
import { modelName } from "./host-model.ts";

export const loopback = "127.0.0.1";

export function privateDirectory(path: string) {
  if (!isAbsolute(path)) throw Error("directory");
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    throw Error("directory");
  return realpathSync.native(path);
}

function checkFile(info: Stats) {
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.uid !== process.getuid?.() ||
    Number(info.mode) & 0o077
  )
    throw Error("private file");
}

export function checkDatabase(path: string) {
  checkFile(lstatSync(path));
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    const file = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (file) checkFile(file);
  }
}

export function readPrivate(path: string) {
  privateDirectory(dirname(path));
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    checkFile(info);
    if (info.size < 1 || info.size > 65536) throw Error("size");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export function createPrivate(path: string, content: string) {
  privateDirectory(dirname(path));
  writeFileSync(path, content, { mode: 0o600, flag: "wx" });
}

function certificate(pem: string) {
  const leaf = new X509Certificate(pem);
  const now = Date.now();
  if (
    !leaf.checkIP(loopback) ||
    !(leaf.validFromDate.getTime() <= now && now < leaf.validToDate.getTime())
  )
    throw Error("identity");
  return leaf;
}

export function hostFiles(input: string) {
  const root = privateDirectory(input);
  const hostPath = join(root, "host.json");
  const raw = readPrivate(hostPath);
  const config = JSON.parse(raw);
  const live = config?.mode === modelName;
  const allowed = live
    ? ["mode", "port", "maxRequests", "maxOutputTokens", "capabilities"]
    : ["mode", "port"];
  if (
    (!live && config?.mode !== "rehearsal") ||
    (config.capabilities !== undefined && config.capabilities !== 1) ||
    Object.keys(config).some((key) => !allowed.includes(key)) ||
    !Number.isSafeInteger(config.port) ||
    config.port < 1024 ||
    config.port > 65535 ||
    (live &&
      (!Number.isSafeInteger(config.maxRequests) ||
        config.maxRequests < 1 ||
        !Number.isSafeInteger(config.maxOutputTokens) ||
        config.maxOutputTokens < 1 ||
        config.maxOutputTokens > 2048))
  )
    throw Error("config");
  const cert = readPrivate(join(root, "tls.crt"));
  const key = readPrivate(join(root, "tls.key"));
  const port: number = config.port;
  const origin = `https://${loopback}:${port}`;
  const leaf = certificate(cert);
  return {
    root,
    capabilities: config.capabilities === 1,
    unchanged: () => readPrivate(hostPath) === raw,
    origin,
    port,
    tls: { key, cert },
    leaf: leaf.toString(),
    database: join(root, "service.sqlite"),
    mode: live ? modelName : "rehearsal",
    limits: live
      ? { requests: Number(config.maxRequests), output: Number(config.maxOutputTokens) }
      : undefined,
    owner: live ? "local-deepseek-flash" : "local-rehearsal",
  };
}

// A private invitation carries a pinned leaf. Do not change the process trust store,
// follow redirects, or send the bearer value to an authority chosen by the caller.
export async function redeemInvitation(input: string, output: string) {
  const { origin, invite, cert } = JSON.parse(readPrivate(input));
  if (
    typeof origin !== "string" ||
    typeof cert !== "string" ||
    typeof invite !== "string" ||
    !/^[\w-]{43}$/u.test(invite)
  )
    throw Error("invite");
  const url = new URL(origin);
  if (origin !== `https://${loopback}:${url.port}` || Number(url.port) < 1024)
    throw Error("origin");
  const leaf = certificate(cert);
  privateDirectory(dirname(output));
  if (lstatSync(output, { throwIfNoEntry: false })) throw Error("destination");
  const session = await pairDevice(origin, invite, async (req) => {
    const payload = await req.text();
    return new Promise<Response>((resolve, reject) => {
      const send = request(
        {
          host: loopback,
          port: Number(url.port),
          method: "POST",
          path: "/v1/pair",
          headers: Object.fromEntries(req.headers),
          agent: false,
          ca: leaf.toString(),
          signal: req.signal,
          checkServerIdentity: (_name, peer) =>
            peer.raw.equals(leaf.raw) ? undefined : Error("identity"),
        },
        (res) => {
          const chunks: Buffer[] = [];
          let bytes = 0;
          res.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 4096) res.destroy(Error("size"));
            else chunks.push(chunk);
          });
          res.on("error", reject);
          res.on("end", () =>
            resolve(new Response(Buffer.concat(chunks), { status: res.statusCode })),
          );
        },
      );
      send.on("error", reject);
      send.end(payload);
    });
  });
  if (!/^[\w-]{43}$/u.test(session?.token) || typeof session.deviceId !== "string")
    throw Error("session");
  createPrivate(
    output,
    JSON.stringify({ origin, token: session.token, deviceId: session.deviceId }),
  );
}
