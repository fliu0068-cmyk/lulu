import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import {
  checksum,
  encodeChanges,
  imageLimit,
  type RecoveryProof,
  readBounded,
  rebuild,
} from "./recovery-blocks.ts";
import { deactivateBackup, verifyDatabase, verifyInactive } from "./recovery-schema.ts";
import type { PersonalStore } from "./store.ts";

export type { RecoveryProof } from "./recovery-blocks.ts";

function reserveDirectory(path: string) {
  // The caller supplies an existing, trusted parent. A directory is used as the
  // unit of ownership so pre-existing targets, links and SQLite sidecars stay untouched.
  const root = resolve(path);
  mkdirSync(root, { mode: 0o700 });
  return root;
}

function sync(path: string) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function verifyFile(path: string, requireInactive: boolean) {
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  try {
    verifyDatabase(db);
    if (requireInactive) verifyInactive(db);
  } finally {
    db.close();
  }
}

function sourcePosition(db: DatabaseSync) {
  return JSON.stringify([
    db.prepare("SELECT total_changes() AS n").get(),
    db.prepare("PRAGMA schema_version").get(),
    db.prepare("PRAGMA data_version").get(),
  ]);
}

/** Copy only a paused writer into a private, newly reserved staging directory. */
export async function stageSnapshot(
  store: PersonalStore,
  directory: string,
  limit: number,
  previouslyInstalled?: ReturnType<typeof verifyDatabase>,
) {
  const db = store.db;
  if (db.isTransaction) throw Error("Pause the writer before taking a recovery snapshot");
  const pageSize = Number(db.prepare("PRAGMA page_size").get()?.page_size);
  const pages = Number(db.prepare("PRAGMA page_count").get()?.page_count);
  if (pageSize * pages > limit)
    throw Error(`Offline recovery image exceeds ${limit / 1024 / 1024} MiB`);
  const before = sourcePosition(db);
  const root = reserveDirectory(directory);
  const staging = join(root, "snapshot.partial");
  writeFileSync(staging, "", { mode: 0o600, flag: "wx" });
  await backup(db, staging, {
    rate: 64,
    progress: ({ totalPages }) => {
      if (totalPages * pageSize > limit)
        throw Error(`Offline recovery image exceeds ${limit / 1024 / 1024} MiB`);
    },
  });
  if (db.isTransaction || before !== sourcePosition(db))
    throw Error("Recovery source changed during backup");

  const copy = new DatabaseSync(staging, { allowExtension: false });
  let installed: ReturnType<typeof verifyDatabase>;
  try {
    installed = verifyDatabase(copy, previouslyInstalled);
    if (copy.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete")
      throw Error("Could not seal a standalone backup");
  } finally {
    copy.close();
  }
  // Verify with a newly opened handle after SQLite closed and flushed the transaction.
  verifyFile(staging, false);
  return { root, staging, installed };
}

async function capture(
  store: PersonalStore,
  directory: string,
  previouslyInstalled?: ReturnType<typeof verifyDatabase>,
) {
  const { root, staging, installed } = await stageSnapshot(
    store,
    directory,
    imageLimit,
    previouslyInstalled,
  );
  const bytes = readBounded(staging, "image");
  sync(staging);
  const file = join(root, "snapshot.sqlite");
  renameSync(staging, file);
  sync(root);
  return { file, bytes, root, installed };
}

/**
 * Bounded offline exercise for a paused, trusted single writer and synthetic fixtures.
 * Capture both checkpoints from this same writer. Keep the detached proof independently
 * of the artifacts. Local files are private but are not encrypted. Each directory passed
 * to these functions must be new and have a trusted parent. A failed directory is not
 * reused. No application profile, listener or provider is opened.
 */
export async function beginRecovery(store: PersonalStore, directory: string) {
  const initial = await capture(store, directory);
  const expected = checksum(initial.bytes);
  const basePath = initial.file;
  const installed = initial.installed;
  return {
    basePath,
    baseDigest: expected,
    async captureChanges(nextDirectory: string) {
      const base = readBounded(basePath, "image");
      if (checksum(base) !== expected) throw Error("Recovery base changed after capture");
      const updated = await capture(store, nextDirectory, installed);
      const { bytes, blocks, proof } = encodeChanges(base, updated.bytes);
      const changePath = join(updated.root, "changes.bin");
      const staging = join(updated.root, "changes.partial");
      writeFileSync(staging, bytes, { mode: 0o600, flag: "wx" });
      sync(staging);
      renameSync(staging, changePath);
      sync(updated.root);
      for (const name of updated.installed) installed.add(name);
      return { changePath, blocks, proof };
    },
  };
}

/** Publish only a verified inactive image. An interruption may leave a private partial file. */
export function restoreRecovery(
  basePath: string,
  changePath: string,
  proof: RecoveryProof,
  directory: string,
) {
  const bytes = rebuild(readBounded(basePath, "image"), readBounded(changePath, "changes"), proof);
  const root = reserveDirectory(directory);
  const staging = join(root, "restore.partial");
  writeFileSync(staging, bytes, { mode: 0o600, flag: "wx" });
  const checkpointDigest = checksum(readBounded(staging, "image"));
  if (checkpointDigest !== proof.updated) throw Error("Recovery readback mismatch");
  // Keep the exact base and delta intact. Only the separate usable copy loses old authority.
  const copy = new DatabaseSync(staging, { allowExtension: false });
  try {
    verifyDatabase(copy);
    deactivateBackup(copy);
  } finally {
    copy.close();
  }
  verifyFile(staging, true);
  const digest = checksum(readBounded(staging, "image"));
  sync(staging);
  const path = join(root, "personal.sqlite");
  renameSync(staging, path);
  sync(root);
  return { path, checkpointDigest, digest };
}
