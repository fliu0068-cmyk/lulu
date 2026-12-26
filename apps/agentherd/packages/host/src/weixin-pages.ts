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
  const started = Date.now();
  const live = new Map(herd.tasks().map((t) => [t.id, t]));
  const pages: WeixinPage[] = [];
  const seen = new Set<string>();
  for (const d of herd.completedPages(owner, now, taskId)) {
    const age = now - Date.parse(d.createdAt);
    if (!(age >= 0 && age < 86400000) || !d.completed || !d.requestId || !d.call) continue;
    const item = herd.store.getItem(d.itemId);
    if (item?.profileId !== "pi" || item.kind !== "permission" || item.state !== "decided")
      continue;
    const t = item.toolCall;
    const id = item.sessionId;
    if (
      id !== d.taskId ||
      (taskId !== undefined && id !== taskId) ||
      !/^[a-f0-9]{8}-[a-f0-9-]{27}$/.test(id) ||
      t?.kind !== "edit" ||
      t.command !== undefined ||
      t.paths.length !== 1
    )
      continue;
    const dir = join(home, "tasks", id.slice(0, 8));
    const name = basename(t.paths[0]);
    if (seen.has(`${id}/${name}`) || name !== d.name) continue;
    seen.add(`${id}/${name}`);
    if (
      !/^[a-z0-9_-][a-z0-9_.-]{0,79}\.html$/i.test(name) ||
      t.paths[0] !== join(dir, name) ||
      (t.title !== `Write ${t.paths[0]}` && t.title !== `Create ${t.paths[0]}`) ||
      item.cwd !== dir
    )
      continue;
    const saved = herd.store.task(id);
    const task = live.get(id) ?? saved?.task;
    if (
      task?.stage !== "done" ||
      saved?.workspace?.kind !== "scratch" ||
      saved.cwd !== dir ||
      saved.profileId !== "pi"
    )
      continue;
    const raw = t.rawInput as Record<string, unknown> | undefined;
    if (!raw || typeof raw.content !== "string" || (raw.path !== name && raw.path !== t.paths[0]))
      continue;
    const expected = typeof raw.pageDigest === "string" ? raw.pageDigest : hash(raw.content);
    if (!/^[a-f0-9]{64}$/.test(expected) || expected !== d.digest) continue;
    const read = () => {
      const current = herd.store.task(id);
      const stage = herd.tasks().find((t) => t.id === id)?.stage ?? current?.task.stage;
      const time = now + Date.now() - started;
      if (
        stage !== "done" ||
        current?.workspace?.kind !== "scratch" ||
        current.cwd !== dir ||
        current.profileId !== "pi" ||
        !herd
          .completedPages(owner, time, id)
          .some(
            (v) =>
              v.itemId === d.itemId &&
              v.name === name &&
              v.digest === expected &&
              v.requestId === d.requestId &&
              v.call === d.call,
          )
      )
        throw Error("Page approval is no longer current");
      return readPage(home, id, name, expected);
    };
    try {
      const size = readPage(home, id, name, expected).length;
      pages.push({ taskId: id, name, title: task.title, version: d.itemId, size, read });
    } catch {
      // Changed, moved, oversized and unavailable files must not be offered.
    }
  }
  return pages;
}
