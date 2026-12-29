import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

type Target = { version: 1; device: string; project: string; task: string };
type Ticket = Target & { request: string; session: string; expiresAt: number };
type Work = { task: string; request: string; signal: AbortSignal };
export interface DeviceOptions {
  /** Dedicated device journal. Never use a personal profile as the journal. */
  journal: string;
  device: string;
  project: string;
  now?: () => number;
  online: () => boolean;
  /** Recheck the local project policy. A transport connection is never execution authority. */
  permitted: (task: string) => boolean;
  tasks: Readonly<Record<string, (work: Readonly<Work>) => Promise<string>>>;
}
const name = /^[a-z][a-z0-9-]{0,47}$/u;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const exact = (frame: Record<string, unknown>, keys: string[]) =>
  Object.keys(frame).sort().join("|") === keys.sort().join("|");
function parse(frame: unknown) {
  if (!frame || typeof frame !== "object" || Array.isArray(frame))
    throw Error("Invalid project frame");
  const data = frame as Record<string, unknown>;
  const fields = ["version", "device", "project", "task", "op"];
  if (
    data.version !== 1 ||
    typeof data.device !== "string" ||
    typeof data.project !== "string" ||
    typeof data.task !== "string" ||
    ![data.device, data.project, data.task].every((item) => name.test(item))
  )
    throw Error("Unsupported project scope");
  const target: Target = {
    version: 1,
    device: data.device,
    project: data.project,
    task: data.task,
  };
  if (data.op === "hello" && exact(data, fields)) return { op: "hello" as const, target };
  const { op, request, session, expiresAt } = data;
  if (
    (op !== "run" && op !== "status" && op !== "cancel") ||
    !exact(data, [...fields, "request", "session", "expiresAt"]) ||
    typeof request !== "string" ||
    !/^[a-f0-9]{64}$/u.test(request) ||
    typeof session !== "string" ||
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt)
  )
    throw Error("Invalid project ticket");
  const ticket: Ticket = { ...target, request, session, expiresAt };
  return { op, target, ticket };
}

export function openProjectDevice(options: DeviceOptions) {
  const { device, project, journal, now = Date.now } = options;
  if (!name.test(device) || !name.test(project)) throw Error("Invalid project device");
  const jobs = new Map(Object.entries(options.tasks));
  if (!jobs.size || [...jobs].some(([id, run]) => !name.test(id) || typeof run !== "function"))
    throw Error("Invalid task registry");
  if (journal !== ":memory:") {
    const parent = lstatSync(dirname(journal));
    if (!parent.isDirectory() || (process.platform !== "win32" && (parent.mode & 0o077) !== 0))
      throw Error("Use a private device directory");
    if (!existsSync(journal)) closeSync(openSync(journal, "wx", 0o600));
    const file = lstatSync(journal);
    if (
      !file.isFile() ||
      file.nlink !== 1 ||
      (process.platform !== "win32" && (file.mode & 0o077) !== 0)
    )
      throw Error("Invalid device journal");
  }
  const db = new DatabaseSync(journal);
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
      .all();
    if (
      tables.length &&
      (tables.length !== 2 ||
        tables[0]?.name !== "lulu_project_device" ||
        tables[1]?.name !== "lulu_project_requests")
    )
      throw Error("Not a project journal");
    db.exec(`CREATE TABLE IF NOT EXISTS lulu_project_device(
        id INTEGER PRIMARY KEY CHECK(id=1), device TEXT NOT NULL, project TEXT NOT NULL, session TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS lulu_project_requests(
        request TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, state TEXT NOT NULL, output TEXT, sha256 TEXT);`);
    db.prepare("INSERT OR IGNORE INTO lulu_project_device VALUES(1,?,?,?)").run(
      device,
      project,
      randomUUID(),
    );
  } catch (error) {
    db.close();
    throw error;
  }
  const identity = db.prepare("SELECT * FROM lulu_project_device WHERE id=1").get();
  if (
    !identity ||
    identity.device !== device ||
    identity.project !== project ||
    typeof identity.session !== "string"
  ) {
    db.close();
    throw Error("Project device identity changed");
  }
  const session = identity.session;
  let closed = false;
  const active = new Map<string, AbortController>();
  const eligible = (task: string) =>
    !closed && options.online() === true && jobs.has(task) && options.permitted(task) === true;
  const permitted = (ticket: Ticket) => eligible(ticket.task) && now() < ticket.expiresAt;
  const lookup = db.prepare("SELECT * FROM lulu_project_requests WHERE request=?");
  const reserve = db.prepare("INSERT OR IGNORE INTO lulu_project_requests VALUES(?,?,?,NULL,NULL)");
  const finish = db.prepare(
    "UPDATE lulu_project_requests SET state=?,output=?,sha256=? WHERE request=? AND state='running'",
  );
  function result(ticket: Ticket) {
    const row = lookup.get(ticket.request);
    if (!row) return { ...ticket, state: "absent" };
    if (row.fingerprint !== sha256(JSON.stringify(ticket))) throw Error("Request identity changed");
    if (row.state === "done" && typeof row.output === "string")
      return row.sha256 === sha256(row.output)
        ? { ...ticket, state: "done", output: row.output, sha256: row.sha256 }
        : { ...ticket, state: "unknown" };
    return {
      ...ticket,
      state: row.state === "running" && !active.has(ticket.request) ? "unknown" : row.state,
    };
  }
  async function exchange(frame: unknown, signal: AbortSignal) {
    signal.throwIfAborted();
    const parsed = parse(frame);
    const { target } = parsed;
    if (target.device !== device || target.project !== project || !eligible(target.task))
      throw Error("Unavailable device");
    if (parsed.op === "hello") return { ...target, session, online: true };
    const ticket = parsed.ticket;
    if (!ticket || ticket.session !== session) throw Error("Stale installation");
    const { request, task } = ticket;
    const known = result(ticket);
    if (parsed.op === "status") return known;
    if (known.state !== "absent") {
      const handler = active.get(request);
      if (parsed.op === "cancel" && handler) {
        finish.run("cancelled", null, null, request);
        handler.abort();
        return result(ticket);
      }
      return known;
    }
    const left = ticket.expiresAt - now();
    if (left <= 0 || left > 300_000 || !Number.isSafeInteger(left))
      return { ...ticket, state: "rejected" };
    // A cancel can overtake its run. Claim the same key atomically, even on first delivery.
    const state = parsed.op === "cancel" ? "cancelled" : "running";
    const claim = reserve.run(request, sha256(JSON.stringify(ticket)), state);
    if (!claim.changes || state === "cancelled") return result(ticket);
    const controller = new AbortController();
    active.set(request, controller);
    const abort = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(left)]);
    const stop = () => {
      if (!closed) finish.run("cancelled", null, null, request);
    };
    abort.addEventListener("abort", stop, { once: true });
    try {
      const job = jobs.get(task);
      if (!job || !permitted(ticket) || abort.aborted) throw Error("Job no longer permitted");
      const text = await job(Object.freeze({ task, request, signal: abort }));
      if (closed) throw Error("Device disconnected");
      if (
        !abort.aborted &&
        permitted(ticket) &&
        typeof text === "string" &&
        text.trim() &&
        !text.includes("\0") &&
        Buffer.byteLength(text) <= 128 * 1024 &&
        Buffer.from(text).toString() === text
      )
        finish.run("done", text, sha256(text), request);
      else finish.run("rejected", null, null, request);
    } catch {
      if (!closed) finish.run("unknown", null, null, request);
    } finally {
      abort.removeEventListener("abort", stop);
      active.delete(request);
    }
    if (closed) throw Error("Device disconnected");
    return result(ticket);
  }
  function close() {
    if (closed) return;
    closed = true;
    for (const [request, job] of active) {
      finish.run("unknown", null, null, request);
      job.abort();
    }
    db.close();
  }
  return { exchange, close };
}

/** A locally registered, read-only coding task. A remote command cannot supply
 * a path, executable, code or arguments. Supply the reviewed base hash locally. */
export function previewReplacement(
  root: string,
  file: string,
  base: string,
  before: string,
  after: string,
) {
  const directory = realpathSync(root);
  const parts = file.split("/");
  if (
    !/^[0-9a-f]{64}$/u.test(base) ||
    !parts.every((part) => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/u.test(part)) ||
    !/\.(?:[cm]?[jt]sx?|java|go|py|rs|css|md)$/u.test(basename(file)) ||
    !before ||
    before === after ||
    /[\r\n\0]/u.test(before + after)
  )
    throw Error("Invalid preview scope");
  const path = join(directory, ...parts);
  const folder = lstatSync(directory);
  if (!folder.isDirectory()) throw Error("Invalid workspace");
  return async ({ signal }: Readonly<Work>) => {
    signal.throwIfAborted();
    const current = lstatSync(directory);
    if (
      current.dev !== folder.dev ||
      current.ino !== folder.ino ||
      realpathSync(path) !== resolve(path)
    )
      throw Error("Workspace changed");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024)
        throw Error("Unsupported source file");
      const text = readFileSync(fd, "utf8");
      if (
        sha256(text) !== base ||
        text.includes("\0") ||
        text.includes("\r") ||
        !text.endsWith("\n")
      )
        throw Error("Source version changed");
      const lines = text.split("\n");
      const line = lines.indexOf(before);
      if (line < 0 || line !== lines.lastIndexOf(before)) throw Error("Source line is not unique");
      signal.throwIfAborted();
      return [
        `--- a/${file}`,
        `+++ b/${file}`,
        `@@ -${line + 1} +${line + 1} @@`,
        `-${before}`,
        `+${after}`,
        "",
      ].join("\n");
    } finally {
      closeSync(fd);
    }
  };
}
