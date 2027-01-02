import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { StorageError } from "../../core/store/errors.ts";
import type { ActiveWriterPointer, MigrationPlan } from "./types.ts";

export function defaultPointerFile(targetFile: string): string {
  return targetFile + ".active-writer.json";
}

export function defaultPlanFile(targetFile: string): string {
  return targetFile + ".w12-plan.json";
}

export function defaultLockFile(targetFile: string): string {
  return targetFile + ".w12.lock";
}

function readPrivateJson(file: string, maxBytes = 512 * 1024): unknown | undefined {
  let info;
  try {
    info = lstatSync(file);
  } catch {
    return undefined;
  }
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0) {
    throw new StorageError("invalid", "Expected a private regular W12 state file");
  }
  if (info.size > maxBytes) throw new StorageError("invalid", "W12 state file is too large");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new StorageError("invalid", "Unsafe W12 state file");
    return JSON.parse(readFileSync(fd, "utf8")) as unknown;
  } catch (error) {
    if (error instanceof StorageError) throw error;
    throw new StorageError("invalid", "Unreadable W12 state file");
  } finally {
    closeSync(fd);
  }
}

function writePrivateJson(file: string, value: unknown, exclusive = false): void {
  const data = JSON.stringify(value, null, 2) + "\n";
  if (exclusive) {
    try {
      writeFileSync(file, data, { flag: "wx", mode: 0o600, flush: true });
    } catch {
      throw new StorageError("conflict", "W12 state file already exists");
    }
    return;
  }
  const temp = file + ".new";
  writeFileSync(temp, data, { flag: "wx", mode: 0o600, flush: true });
  renameSync(temp, file);
}

export function readPointer(file: string): ActiveWriterPointer | undefined {
  const value = readPrivateJson(file);
  if (value === undefined) return undefined;
  const p = value as Partial<ActiveWriterPointer>;
  if (!p || p.format !== "lulu.w12.writer.v1" || !Number.isSafeInteger(p.generation) || (p.generation ?? -1) < 0
    || typeof p.writerId !== "string" || !p.writerId || (p.profile !== "source" && p.profile !== "target")
    || typeof p.file !== "string" || !p.file || typeof p.scopeRef !== "string" || typeof p.bindingEpoch !== "string"
    || !Number.isSafeInteger(p.cutoverRevision) || !Number.isSafeInteger(p.recoveryLogPosition)
    || typeof p.updatedAt !== "number") {
    throw new StorageError("invalid", "Invalid active-writer pointer");
  }
  return p as ActiveWriterPointer;
}

export function writePointer(file: string, pointer: ActiveWriterPointer): void {
  writePrivateJson(file, pointer);
}

export function readPlan(file: string): MigrationPlan | undefined {
  const value = readPrivateJson(file);
  if (value === undefined) return undefined;
  const p = value as Partial<MigrationPlan>;
  if (!p || p.format !== "lulu.w12.migration.v1" || typeof p.migrationId !== "string" || typeof p.sourceFile !== "string"
    || typeof p.targetFile !== "string" || typeof p.phase !== "string") {
    throw new StorageError("invalid", "Invalid migration plan file");
  }
  return p as MigrationPlan;
}

export function writePlan(file: string, plan: MigrationPlan): void {
  writePrivateJson(file, plan);
}

/** Exclusive operator lock. A stale lock left by a crashed process must be
 * inspected by the operator; it is never silently broken. */
export function acquireWriterLock(file: string, writerId: string): () => void {
  let fd: number;
  try {
    fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch {
    throw new StorageError("conflict", "Another W12 writer holds the migration lock");
  }
  try {
    writeFileSync(fd, JSON.stringify({ writerId, pid: process.pid, at: Date.now() }) + "\n");
  } finally {
    closeSync(fd);
  }
  return () => {
    try {
      if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) unlinkSync(file);
    } catch { /* the operator can inspect a leftover lock */ }
  };
}
