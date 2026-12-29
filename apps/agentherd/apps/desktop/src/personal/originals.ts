// Main process only. Neither the destination nor the original bytes cross IPC.
import { createHash, randomUUID } from "node:crypto";
import { link, lstat, open, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { ArtifactVersion } from "../../../../packages/personal-service/src/artifacts.ts";
import type {
  ListedOriginal,
  OriginalCatalog,
  PendingOriginal,
} from "../../../../packages/personal-service/src/device-api.ts";
import type { OriginalSaveResult, OriginalSummary, PersonalIdentity } from "../shared/personal.ts";

interface Transport {
  identity(): Promise<PersonalIdentity>;
  catalog?(verify?: { artifactId: string; version: number }): Promise<OriginalCatalog>;
  originals(): Promise<ArtifactVersion[]>;
  original(artifactId: string, version: number): Promise<Uint8Array>;
}

type WriteNew = (
  path: string,
  bytes: Uint8Array,
  options: { flag: "wx"; mode: number },
) => Promise<void>;

function defaultName(item: ArtifactVersion) {
  const suffix = item.title
    .match(/\.(pdf|docx|pptx|xlsx|txt|md|png|jpe?g|csv)$/iu)?.[1]
    ?.toLowerCase();
  const extension =
    item.kind === "html" ? "html" : (suffix ?? (item.kind === "document" ? "md" : "bin"));
  const title = item.title.replace(/\.[a-z0-9]+$/iu, "").replace(/[^\p{L}\p{N}_-]+/gu, "-");
  return `Lulu-${Array.from(title).slice(0, 48).join("") || "original"}-v${item.version}.${extension}`;
}

// JSON received from the device transport has not been runtime-checked.
function metadata(item: ListedOriginal): ListedOriginal {
  if (
    typeof item?.artifactId !== "string" ||
    !item.artifactId.trim() ||
    item.artifactId.length > 256 ||
    typeof item.title !== "string" ||
    (item.savedAt !== undefined &&
      (!Number.isSafeInteger(item.savedAt) ||
        item.savedAt < 0 ||
        item.savedAt > 8640000000000000 - 28_800_000)) ||
    typeof item.sourceMessage !== "string" ||
    !["html", "document", "attachment"].includes(item.kind) ||
    typeof item.conflict !== "boolean" ||
    !Number.isSafeInteger(item.version) ||
    item.version < 1 ||
    !Number.isSafeInteger(item.length) ||
    item.length < 1 ||
    typeof item.digest !== "string" ||
    !/^[a-f0-9]{64}$/u.test(item.digest)
  )
    throw Error("invalid original");
  return { ...item };
}

function pendingSummary(item: PendingOriginal, index: number): OriginalSummary {
  const { title, kind, length, received } = item;
  if (
    typeof title !== "string" ||
    !title.trim() ||
    !["html", "document", "attachment"].includes(kind) ||
    !Number.isSafeInteger(length) ||
    length < 1 ||
    !Number.isSafeInteger(received) ||
    received < 0 ||
    received > length
  )
    throw Error("Invalid upload progress");
  // Version zero is display-only. Neither the renderer nor privileged IPC accepts it for saving.
  return {
    artifactId: `pending-${index}`,
    version: 0,
    title,
    kind,
    conflict: false,
    length,
    received,
    pending: true,
  };
}

// Stage in the selected directory, verify the opened inode and publish with a
// non-replacing hard link. A failed or interrupted write never exposes a partial destination.
async function exportOriginal(
  path: string,
  bytes: Uint8Array,
  recheck: () => Promise<void>,
  selected: () => boolean,
) {
  const temporary = join(dirname(path), `.lulu-${randomUUID()}.part`);
  const file = await open(temporary, "wx+", 0o600);
  try {
    const opened = await file.stat();
    const sameFile = async () => {
      const current = await lstat(temporary);
      return current.isFile() && current.dev === opened.dev && current.ino === opened.ino;
    };
    try {
      await file.writeFile(bytes);
      await file.sync();
      await recheck();
      // Check the local snapshot after the final network wait as well.
      const data = Buffer.alloc(bytes.byteLength);
      const { bytesRead } = await file.read(data, 0, data.length, 0);
      if (
        bytesRead !== bytes.length ||
        !data.equals(bytes) ||
        (await file.stat()).size !== data.length
      )
        throw Error("Export verification failed");
      if (!(await sameFile()) || !selected()) throw Error("Export path changed");
      await link(temporary, path);
    } finally {
      if (await sameFile().catch(() => false)) await unlink(temporary);
    }
  } finally {
    await file.close();
  }
}

function selected(rows: readonly ListedOriginal[], id: string, version: number) {
  const matches = rows.filter((r) => r.artifactId === id && r.version === version);
  return matches.length === 1 ? matches[0] : undefined;
}

export function createOriginalPickup(
  transport: Transport,
  choose: (defaultName: string) => Promise<string | undefined>,
  write?: WriteNew,
) {
  let current: PersonalIdentity | undefined;
  let connection = 0;
  let revision = 0;
  let listed: ListedOriginal[] = [];
  let saving = false;

  function clearSelection() {
    revision++;
    listed = [];
  }

  function invalidate() {
    connection++;
    current = undefined;
    clearSelection();
  }

  // A new list supersedes a dialog, but not a second chat request already in
  // flight on this connection. Only a real reconnect retires those requests.
  function captureDisconnect() {
    const started = connection;
    return (allowRelist: boolean) => {
      if (started !== connection || !current) return;
      if (allowRelist) clearSelection();
      else invalidate();
    };
  }

  async function identity() {
    invalidate();
    const started = connection;
    const device = await transport.identity();
    if (started !== connection) throw Error("offline");
    current = { ...device };
    return device;
  }

  async function check(device: PersonalIdentity, selection: number) {
    if (device !== current || selection !== revision) throw Error("offline");
    const actual = await transport.identity();
    if (device !== current || selection !== revision) throw Error("offline");
    if (
      actual.ownerId !== device.ownerId ||
      actual.deviceId !== device.deviceId ||
      actual.generation !== device.generation
    ) {
      invalidate();
      throw Error("revoked");
    }
  }

  async function originals(): Promise<OriginalSummary[]> {
    const device = current;
    if (!device) throw Error("offline");
    clearSelection();
    const started = revision;
    const { originals: rows, pending } = transport.catalog
      ? await transport.catalog()
      : { originals: await transport.originals(), pending: [] };
    await check(device, started);
    if (revision !== started) throw Error("offline");
    const progress = pending.map(pendingSummary);
    listed = rows.map(metadata);
    return [
      ...listed.map(({ artifactId, version, title, kind, length, conflict, savedAt }) => ({
        artifactId,
        version,
        title,
        kind,
        length,
        conflict,
        ...(savedAt !== undefined ? { savedAt } : {}),
      })),
      ...progress,
    ];
  }

  async function saveOriginal(id: string, version: number): Promise<OriginalSaveResult> {
    const device = current;
    const item = selected(listed, id, version);
    const started = revision;
    if (!device || !item || saving) return "unavailable";
    saving = true;
    try {
      await check(device, started);
      if (started !== revision) return "unavailable";
      const path = await choose(defaultName(item));
      if (path === undefined) return "cancelled";
      if (!isAbsolute(path)) return "unavailable";
      await check(device, started);
      if (started !== revision) return "unavailable";
      const bytes = await transport.original(id, version);
      if (started !== revision) return "unavailable";
      const recheck = async () => {
        const rows = transport.catalog
          ? (await transport.catalog({ artifactId: id, version })).originals
          : await transport.originals();
        const latest = selected(rows, id, version);
        await check(device, started);
        if (
          started !== revision ||
          device !== current ||
          !latest ||
          latest.digest !== item.digest ||
          latest.length !== item.length ||
          latest.kind !== item.kind ||
          latest.title !== item.title ||
          latest.sourceMessage !== item.sourceMessage ||
          latest.savedAt !== item.savedAt ||
          latest.conflict !== item.conflict ||
          latest.conflictOf !== item.conflictOf ||
          latest.baseVersion !== item.baseVersion ||
          bytes.byteLength !== item.length ||
          createHash("sha256").update(bytes).digest("hex") !== item.digest
        )
          throw Error("Original changed");
      };
      await recheck();
      if (write) await write(path, bytes, { flag: "wx", mode: 0o600 });
      else
        await exportOriginal(
          path,
          bytes,
          recheck,
          () => started === revision && device === current,
        );
      return "saved";
    } catch (error) {
      if (error instanceof Error && error.message === "revoked") {
        if (device === current) invalidate();
        throw error;
      }
      return error instanceof Error && "code" in error && error.code === "EEXIST"
        ? "exists"
        : "unavailable";
    } finally {
      saving = false;
    }
  }

  return { identity, originals, saveOriginal, invalidate, captureDisconnect };
}
