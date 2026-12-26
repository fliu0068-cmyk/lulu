// A report can name any path. Only offer a page whose exact bytes match a
// completed, owner-approved Pi write in this profile's own scratch directory.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { basename, join } from "node:path";
import type { Herd } from "@agentherd/core";

export interface WeixinPage {
  taskId: string;
  name: string;
  title: string;
  version: string;
  size: number;
  read: () => Buffer;
}

const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const limit = 1024 * 1024;

function readPage(home: string, id: string, name: string, expected: string): Buffer {
  const dir = join(home, "tasks", id.slice(0, 8));
  if (realpathSync(dir) !== join(realpathSync(home), "tasks", id.slice(0, 8)))
    throw Error("Unexpected page directory");
  const path = join(dir, name);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > limit)
      throw Error("Invalid page");
    const bytes = Buffer.alloc(info.size);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    const after = lstatSync(path);
    if (
      count !== bytes.length ||
      after.size !== count ||
      after.nlink !== 1 ||
      info.ino !== after.ino ||
      info.dev !== after.dev ||
      hash(bytes) !== expected
    )
      throw Error("Page changed");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export function weixinPages(
  herd: Herd | undefined,
  home: string,
  owner: string,
  now = Date.now(),
  taskId?: string,
): WeixinPage[] {
  if (!herd || !owner) return [];
  const done = new Map(
    herd
      .tasks()
      .filter((t) => t.stage === "done" && (!taskId || t.id === taskId))
      .map((t) => [t.id, t.title]),
  );
  const pages: WeixinPage[] = [];
  const seen = new Set<string>();
  for (const d of herd.store.recentDecisions(100)) {
    const age = now - Date.parse(d.createdAt);
    if (
      !(age >= 0 && age < 86400000) ||
      d.ownerId !== owner ||
      d.action !== "allow" ||
      d.source !== "human"
    )
      continue;
    const item = herd.store.getItem(d.itemId);
    if (item?.profileId !== "pi" || item.kind !== "permission" || item.state !== "decided")
      continue;
    const t = item.toolCall;
    const id = item.sessionId;
    if (
      !done.has(id) ||
      !/^[a-f0-9]{8}-[a-f0-9-]{27}$/.test(id) ||
      t?.kind !== "edit" ||
      t.command !== undefined ||
      t.paths.length !== 1
    )
      continue;
    const dir = join(home, "tasks", id.slice(0, 8));
    const name = basename(t.paths[0]);
    if (seen.has(`${id}/${name}`)) continue;
    seen.add(`${id}/${name}`);
    if (
      !/^[a-z0-9_-][a-z0-9_.-]{0,79}\.html$/i.test(name) ||
      t.paths[0] !== join(dir, name) ||
      (t.title !== `Write ${t.paths[0]}` && t.title !== `Create ${t.paths[0]}`) ||
      item.cwd !== dir
    )
      continue;
    const saved = herd.store.task(id);
    if (saved?.workspace?.kind !== "scratch" || saved.cwd !== dir || saved.profileId !== "pi")
      continue;
    if (
      !herd.store
        .transcript(id)
        .some((e) => e.role === "tool" && e.status === "completed" && e.text === t.title)
    )
      continue;
    const raw = t.rawInput as Record<string, unknown> | undefined;
    if (!raw || typeof raw.content !== "string" || (raw.path !== name && raw.path !== t.paths[0]))
      continue;
    const expected = typeof raw.pageDigest === "string" ? raw.pageDigest : hash(raw.content);
    if (!/^[a-f0-9]{64}$/.test(expected)) continue;
    const read = () => readPage(home, id, name, expected);
    try {
      const size = read().length;
      pages.push({ taskId: id, name, title: done.get(id) ?? name, version: d.itemId, size, read });
    } catch {
      // Changed, moved, oversized and unavailable files must not be offered.
    }
    if (pages.length === 5) break;
  }
  return pages;
}
