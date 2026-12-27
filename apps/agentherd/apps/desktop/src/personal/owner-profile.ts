import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Readable } from "node:stream";

export type Setup = { connectionDirectory: string } | { origin: string; token: string };
export interface Pairing {
  origin: string;
  cert: string;
  token: string;
  deviceId: string;
}
export interface Saved {
  connectionDirectory: string;
  fingerprint: string;
  session?: Pairing;
  revoked?: true;
}

function invalid(): never {
  throw Error("invalid");
}
function path(value: unknown): value is string {
  return (
    typeof value === "string" && isAbsolute(value) && !value.includes("\0") && value.length <= 4096
  );
}
function token(value: unknown) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/u.test(value);
}
function parse(bytes: Buffer): Record<string, unknown> {
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value;
}

export function bootstrap(stream: Readable, wait = 1500): Promise<Setup | undefined> {
  return new Promise((resolve, reject) => {
    let bytes = Buffer.alloc(0);
    const timer = setTimeout(() => finish(undefined, bytes.length > 0), wait);
    function finish(result?: Setup, failed = false) {
      clearTimeout(timer);
      stream.destroy();
      if (failed) reject(Error("invalid"));
      else resolve(result);
    }
    stream.on("error", () => finish(undefined, true));
    stream.on("data", (chunk: Buffer) => {
      if (bytes.length + chunk.length > 4096) return finish(undefined, true);
      bytes = Buffer.concat([bytes, chunk]);
    });
    stream.on("end", () => {
      if (!bytes.length) return finish();
      try {
        const value = parse(bytes);
        const { connectionDirectory, origin, token: secret } = value;
        if (Object.keys(value).length === 1 && path(connectionDirectory))
          return finish({ connectionDirectory });
        if (
          (Object.keys(value).length === 2 ||
            (Object.keys(value).length === 3 && typeof value.deviceId === "string")) &&
          typeof origin === "string" &&
          typeof secret === "string" &&
          token(secret) &&
          new URL(origin).protocol === "https:"
        )
          return finish({ origin, token: secret });
      } catch {
        /* Never forward parser details. */
      }
      finish(undefined, true);
    });
  });
}

export function privateInput() {
  try {
    const descriptor = fstatSync(0);
    if (!process.stdin.isTTY && (descriptor.isFIFO() || descriptor.isSocket()))
      return bootstrap(process.stdin);
  } catch {
    /* Finder may launch without an input descriptor. */
  }
  return Promise.resolve(undefined);
}

export function pairing(value: Pairing): Pairing {
  const { origin, cert, token: secret, deviceId } = value;
  if (
    typeof origin !== "string" ||
    !/^https:\/\/127\.0\.0\.1:\d{4,5}$/u.test(origin) ||
    typeof cert !== "string" ||
    !cert.length ||
    cert.length > 65536 ||
    !token(secret) ||
    typeof deviceId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(deviceId)
  )
    invalid();
  return { origin, cert, token: secret, deviceId };
}

function validate(value: Saved): Saved {
  const { connectionDirectory, fingerprint, session, revoked } = value;
  if (
    !path(connectionDirectory) ||
    typeof fingerprint !== "string" ||
    !/^[a-f0-9]{64}$/u.test(fingerprint) ||
    (revoked !== undefined && revoked !== true) ||
    (session !== undefined && (revoked || Object.keys(session).length !== 4)) ||
    Object.keys(value).length !== 2 + Number(session !== undefined || revoked !== undefined)
  )
    invalid();
  return {
    connectionDirectory,
    fingerprint,
    ...(session ? { session: pairing(session) } : {}),
    ...(revoked ? { revoked } : {}),
  };
}

// The OS account owns this private directory. Electron's web session is in memory.
export function ownerProfile(userData: string) {
  const root = join(userData, "owner");
  const file = join(root, "connection.json");
  function exists() {
    if (!lstatSync(root, { throwIfNoEntry: false })) mkdirSync(root, { mode: 0o700 });
    const folder = lstatSync(root);
    if (
      !folder.isDirectory() ||
      folder.uid !== process.getuid?.() ||
      (folder.mode & 0o7777) !== 0o700
    )
      invalid();
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return false;
    if (
      !stat.isFile() ||
      stat.uid !== folder.uid ||
      stat.nlink !== 1 ||
      (stat.mode & 0o7777) !== 0o600 ||
      stat.size > 100000
    )
      invalid();
    return true;
  }
  return {
    read(): Saved | undefined {
      if (!exists()) return;
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!fstatSync(fd).isFile()) invalid();
        return validate(parse(readFileSync(fd)) as unknown as Saved);
      } finally {
        closeSync(fd);
      }
    },
    write(value: Saved) {
      exists();
      const data = JSON.stringify(validate(value));
      const next = join(root, randomUUID());
      const fd = openSync(next, "wx", 0o600);
      try {
        try {
          writeFileSync(fd, data);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        renameSync(next, file);
      } catch (error) {
        unlinkSync(next);
        throw error;
      }
    },
    clear() {
      if (exists()) unlinkSync(file);
    },
  };
}
