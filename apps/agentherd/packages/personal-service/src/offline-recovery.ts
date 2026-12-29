import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stageSnapshot } from "./recovery.ts";
import { checksum, readRecoveryFile } from "./recovery-blocks.ts";
import {
  messagePrefix,
  type RecoveryPosition,
  type RetainedRows,
  recoveryBarriers,
  recoveryPosition,
  requireProgress,
  retainRows,
} from "./recovery-ledger.ts";
import { deactivateBackup, verifyDatabase, verifyInactive } from "./recovery-schema.ts";
import type { PersonalStore } from "./store.ts";

const chunkSize = 256 * 1024;
const imageLimit = 96 * 1024 * 1024;
const headerBytes = 12 + 16;
const manifestName = "manifest.sealed";
const format = "Lulu-archive-2";
const manifestLimit = 4 * 1024 * 1024;
const hex = /^[0-9a-f]{64}$/u;

export interface ArchiveCheckpoint {
  format: typeof format;
  ordinal: number;
  manifest: string;
  position: RecoveryPosition;
}

interface Manifest {
  ordinal: number;
  previous: string | null;
  installed: Array<ReturnType<typeof verifyDatabase> extends Set<infer Name> ? Name : never>;
  length: number;
  prefix: string;
  records: RetainedRows;
  barriers: string[];
  chunks: string[];
  changed: number[];
  position: RecoveryPosition;
}

export interface ArchivePoint {
  directory: string;
  checkpoint: ArchiveCheckpoint;
}

function seal(key: Uint8Array, label: string, bytes: Buffer) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(`${format}/${label}`));
  const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
}

function unseal(key: Uint8Array, label: string, data: Buffer) {
  try {
    if (data.length <= headerBytes || key.byteLength !== 32)
      throw Error("Invalid archive envelope");
    const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12), {
      authTagLength: 16,
    });
    cipher.setAAD(Buffer.from(`${format}/${label}`));
    cipher.setAuthTag(data.subarray(12, headerBytes));
    return Buffer.concat([cipher.update(data.subarray(headerBytes)), cipher.final()]);
  } catch {
    throw Error("Archive authentication failed");
  }
}

function syncDirectory(path: string) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function put(path: string, bytes: Buffer) {
  writeFileSync(path, bytes, { flag: "wx", mode: 0o600, flush: true });
}

function verifyDirectory(directory: string) {
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.mode & 0o077) throw Error("Expected a private archive directory");
}

function readManifest(directory: string, key: Uint8Array, expected?: ArchiveCheckpoint) {
  verifyDirectory(directory);
  const bytes = readRecoveryFile(join(directory, manifestName), manifestLimit);
  const hash = checksum(bytes);
  const data = JSON.parse(unseal(key, manifestName, bytes).toString()) as Manifest;
  if (
    !Number.isSafeInteger(data.ordinal) ||
    data.ordinal < 0 ||
    !Number.isSafeInteger(data.length) ||
    data.length < 512 ||
    data.length > imageLimit ||
    data.chunks.length !== Math.ceil(data.length / chunkSize) ||
    !data.chunks.every((value) => hex.test(value)) ||
    !data.changed.every(
      (n, i) =>
        Number.isSafeInteger(n) &&
        n >= 0 &&
        n < data.chunks.length &&
        (!i || n > data.changed[i - 1]),
    )
  )
    throw Error("Invalid archive manifest");
  if (
    expected &&
    (expected.format !== format ||
      expected.ordinal !== data.ordinal ||
      expected.manifest !== hash ||
      !samePosition(expected.position, data.position))
  )
    throw Error("Archive checkpoint mismatch");
  return { hash, data, bytes };
}

function samePosition(a: RecoveryPosition, b: RecoveryPosition) {
  return (
    Object.keys(a).length === Object.keys(b).length &&
    (Object.keys(b) as Array<keyof RecoveryPosition>).every(
      (field) => Object.hasOwn(a, field) && a[field] === b[field],
    )
  );
}

function readChunk(fd: number, index: number, length: number) {
  const start = index * chunkSize;
  const bytes = Buffer.alloc(Math.min(chunkSize, length - start));
  let offset = 0;
  while (offset < bytes.length) {
    const n = readSync(fd, bytes, offset, bytes.length - offset, start + offset);
    if (!n) throw Error("Interrupted recovery image");
    offset += n;
  }
  return bytes;
}

function chunkLabel(data: Manifest, i: number) {
  return `${data.ordinal}/${data.previous ?? "base"}/${i}/${data.chunks[i]}`;
}

function encryptedChunk(directory: string, key: Uint8Array, data: Manifest, i: number) {
  const bytes = readRecoveryFile(join(directory, `${i}.sealed`), chunkSize + headerBytes);
  const plain = unseal(key, chunkLabel(data, i), bytes);
  if (
    plain.length !== Math.min(chunkSize, data.length - i * chunkSize) ||
    checksum(plain) !== data.chunks[i]
  )
    throw Error("Invalid archive chunk");
  return { bytes, plain };
}

/**
 * Offline synthetic fixtures only. Supply a paused writer and a new directory under
 * a trusted parent. The caller retains the random key and the latest checkpoint
 * independently. Neither is written to the transport directory.
 */
export async function captureArchive(
  store: PersonalStore,
  owner: string,
  directory: string,
  key: Uint8Array,
  previous?: ArchivePoint,
) {
  const started = performance.now();
  if (key.byteLength !== 32) throw Error("Expected a 32-byte archive key");
  const prior = previous && readManifest(previous.directory, key, previous.checkpoint);
  if (prior && !Array.isArray(prior.data.records.controls))
    throw Error("Earlier archive lacks owner controls. Capture a fresh baseline");
  const target = resolve(directory);
  mkdirSync(target, { mode: 0o700 });
  const work = mkdtempSync(join(dirname(target), ".lulu-snapshot-"));
  try {
    const { installed, staging } = await stageSnapshot(
      store,
      join(work, "snapshot"),
      imageLimit,
      new Set(prior?.data.installed),
    );
    const db = new DatabaseSync(staging, { readOnly: true, allowExtension: false });
    let position: RecoveryPosition;
    let prefix: string;
    let records: RetainedRows;
    let barriers: string[];
    try {
      position = recoveryPosition(db, owner);
      prefix = messagePrefix(db, position.sequence);
      records = retainRows(db, prior?.data.records, prior?.data.position.sequence);
      barriers = recoveryBarriers(db);
      if (prior) {
        requireProgress(prior.data.position, position);
        const present = new Set(barriers);
        if (
          prior.data.prefix !== messagePrefix(db, prior.data.position.sequence) ||
          prior.data.barriers.some((fact) => !present.has(fact))
        )
          throw Error("Recovery history or receipt lost");
      }
    } finally {
      db.close();
    }
    const fd = openSync(staging, "r");
    let encryptedBytes = 0;
    const data: Manifest = {
      ordinal: (prior?.data.ordinal ?? -1) + 1,
      previous: prior?.hash ?? null,
      position,
      installed: [...installed],
      prefix,
      records,
      barriers,
      length: 0,
      chunks: [],
      changed: [],
    };
    try {
      data.length = fstatSync(fd).size;
      if (data.length > imageLimit) throw Error("Archive exceeds capacity");
      for (let i = 0; i * chunkSize < data.length; i++) {
        const chunk = readChunk(fd, i, data.length);
        const hash = checksum(chunk);
        data.chunks.push(hash);
        if (hash === prior?.data.chunks[i]) continue;
        data.changed.push(i);
        const packet = seal(key, chunkLabel(data, i), chunk);
        put(join(target, `${i}.sealed`), packet);
        encryptedChunk(target, key, data, i);
        encryptedBytes += packet.length;
      }
    } finally {
      closeSync(fd);
    }
    const packet = seal(key, manifestName, Buffer.from(JSON.stringify(data)));
    if (packet.length > manifestLimit) throw Error("Archive evidence exceeds capacity");
    const checkpoint: ArchiveCheckpoint = {
      format,
      ordinal: data.ordinal,
      manifest: checksum(packet),
      position,
    };
    put(join(target, "manifest.partial"), packet);
    syncDirectory(target);
    renameSync(join(target, "manifest.partial"), join(target, manifestName));
    syncDirectory(target);
    readManifest(target, key, checkpoint);
    return {
      directory: target,
      checkpoint,
      changedChunks: data.changed.length,
      totalChunks: data.chunks.length,
      imageBytes: data.length,
      encryptedBytes: encryptedBytes + packet.length,
      elapsedMs: performance.now() - started,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Resume only a transfer with the same pinned manifest. Recheck every reused chunk. */
export function transferArchive(
  source: ArchivePoint,
  destination: string,
  key: Uint8Array,
  options: { resume?: boolean; maxChunks?: number } = {},
) {
  const budget = options.maxChunks ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(budget) || budget < 1) throw Error("Invalid transfer budget");
  const { data, bytes, hash } = readManifest(source.directory, key, source.checkpoint);
  const target = resolve(destination);
  const partial = join(target, "manifest.partial");
  if (options.resume) {
    verifyDirectory(target);
    if (
      existsSync(join(target, manifestName)) ||
      checksum(readRecoveryFile(partial, manifestLimit)) !== hash
    )
      throw Error("Transfer checkpoint mismatch");
  } else {
    mkdirSync(target, { mode: 0o700 });
    put(partial, bytes);
    syncDirectory(target);
  }
  let copied = 0;
  let verified = 0;
  for (const i of data.changed) {
    const path = join(target, `${i}.sealed`);
    if (!existsSync(path)) {
      if (copied === budget) break;
      const packet = encryptedChunk(source.directory, key, data, i);
      const temp = join(target, `${i}.${randomBytes(8).toString("hex")}.partial`);
      put(temp, packet.bytes);
      if (checksum(readRecoveryFile(temp, chunkSize + headerBytes)) !== checksum(packet.bytes))
        throw Error("Transfer readback mismatch");
      renameSync(temp, path);
      copied++;
    }
    encryptedChunk(target, key, data, i);
    verified++;
  }
  const complete = verified === data.changed.length;
  syncDirectory(target);
  if (complete) {
    renameSync(partial, join(target, manifestName));
    syncDirectory(target);
  }
  return { directory: target, copied, verified, complete };
}

function validateImage(fd: number, data: Manifest) {
  if (fstatSync(fd).size !== data.length) throw Error("Recovery image size mismatch");
  for (let i = 0; i < data.chunks.length; i++)
    if (checksum(readChunk(fd, i, data.length)) !== data.chunks[i])
      throw Error("Recovery image mismatch");
}

/** Publish only a fully rebuilt and deactivated copy. Never reuse a failed destination. */
export function restoreArchive(
  chain: readonly string[],
  latest: ArchiveCheckpoint,
  directory: string,
  key: Uint8Array,
) {
  const started = performance.now();
  if (!chain.length || latest.ordinal !== chain.length - 1)
    throw Error("Incomplete archive chain or stale checkpoint");
  const manifests = chain.map((root, i) =>
    readManifest(root, key, i === chain.length - 1 ? latest : undefined),
  );
  for (const [i, entry] of manifests.entries()) {
    const prior = manifests[i - 1];
    if (entry.data.ordinal !== i || entry.data.previous !== (prior?.hash ?? null))
      throw Error("Archive delta out of order");
    if (prior) requireProgress(prior.data.position, entry.data.position);
  }
  const target = resolve(directory);
  mkdirSync(target, { mode: 0o700 });
  const staging = join(target, "restore.partial");
  try {
    const fd = openSync(staging, "wx+", 0o600);
    try {
      for (const [n, { data }] of manifests.entries()) {
        ftruncateSync(fd, data.length);
        for (const i of data.changed) {
          const { plain } = encryptedChunk(chain[n], key, data, i);
          let offset = 0;
          while (offset < plain.length) {
            const count = writeSync(
              fd,
              plain,
              offset,
              plain.length - offset,
              i * chunkSize + offset,
            );
            if (!count) throw Error("Interrupted recovery write");
            offset += count;
          }
        }
        validateImage(fd, data);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const final = manifests[manifests.length - 1].data;
    // The authenticated manifest identifies the earlier, read-only proof format.
    // It predates reminders, owner memory and the additional discovery tables.
    const controls = final.records.controls !== undefined;
    if (
      !controls &&
      final.installed.some(
        (name) => !["order", "model", "presence", "interests", "research", "mail"].includes(name),
      )
    )
      throw Error("Missing recovery owner controls");
    const copy = new DatabaseSync(staging, { allowExtension: false });
    try {
      verifyDatabase(copy, new Set(final.installed));
      if (!samePosition(recoveryPosition(copy, undefined, controls), latest.position))
        throw Error("Recovery evidence mismatch");
      deactivateBackup(copy);
    } finally {
      copy.close();
    }
    const check = new DatabaseSync(staging, { readOnly: true, allowExtension: false });
    try {
      verifyDatabase(check, new Set(final.installed));
      verifyInactive(check);
      if (!samePosition(recoveryPosition(check, undefined, controls), latest.position))
        throw Error("Inactive recovery evidence mismatch");
    } finally {
      check.close();
    }
    const path = join(target, "personal.sqlite");
    renameSync(staging, path);
    syncDirectory(target);
    return { path, position: final.position, elapsedMs: performance.now() - started };
  } finally {
    rmSync(staging, { force: true });
  }
}
