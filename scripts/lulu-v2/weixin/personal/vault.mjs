// This module ships only in the optional directory, beside the built service.
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync, constants, fsyncSync, lstatSync, openSync, renameSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkDatabase, privateDirectory, readPrivate } from "../../run.mjs";
import { validateLogin } from "./listener.mjs";

const envelope = Buffer.from("Lulu managed profile v1");
const exists = (path) => lstatSync(path, { throwIfNoEntry: false });

export function checkPrivate(file) {
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() ||
    (info.mode & 0o777) !== 0o600) throw Error("private file");
}
export function checkRoot(input) {
  const root = privateDirectory(input);
  if ((lstatSync(root).mode & 0o777) !== 0o700) throw Error("private profile");
  return root;
}

// The process lock outlives any number of stops of the conversation writer. SQLite
// releases the OS lock on hard exit. Only its holder may retire a stale socket.
export function lockManager(root) {
  const file = join(root, "manager.lock");
  if (!exists(file)) writeFileSync(file, "", { flag:"wx", mode:0o600 });
  checkPrivate(file);
  checkDatabase(file);
  const lock = new DatabaseSync(file);
  try {
    lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
    return lock;
  } catch {
    lock.close();
    throw Error("busy");
  }
}

function create(path, content) {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}
function syncDirectory(root) {
  const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function encrypt(key, state) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(envelope);
  const value = Buffer.concat([cipher.update(JSON.stringify(state)), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), value]).toString("base64");
}
function decrypt(key, text) {
  const bytes = Buffer.from(text, "base64");
  if (bytes.length < 29 || bytes.toString("base64") !== text) throw Error("state");
  const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  cipher.setAAD(envelope);
  cipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString());
}
export function validModel(value) {
  return typeof value === "string" && /^[!-~]{12,512}$/u.test(value);
}
export function verifiedLogin(value) {
  const auth = validateLogin(value);
  if (auth.owner.length > 256 || auth.bot.length > 256 || auth.token.length > 8192 ||
      auth.baseUrl.length > 512) throw Error("account");
  return auth;
}
function validate(state) {
  if (!state || state.v !== 1 || !Number.isSafeInteger(state.spent) ||
      state.spent < 0 || state.spent > 6 || (state.key !== null && !validModel(state.key)) ||
      !["fresh","creating","ready"].includes(state.database) ||
      ["resume","expired","pending"].some(k => typeof state[k] !== "boolean") ||
      (state.database !== "fresh" && !state.auth)) throw Error("state");
  if (state.auth) verifiedLogin(state.auth);
  return Object.freeze(state);
}

export function openVault(root) {
  const keyFile = join(root, "manager.key");
  const path = join(root, "manager.sealed");
  const database = join(root, "service.sqlite");
  if (!exists(keyFile) && !exists(path) && !exists(database)) {
    const key = randomBytes(32);
    create(keyFile, key.toString("base64"));
    create(path, encrypt(key, {
      v:1, spent:0, key:null, auth:null, database:"fresh", resume:false,
      expired:false, pending:false, receipt:null,
    }));
    syncDirectory(root);
  }
  const loadKey = () => {
    checkPrivate(keyFile);
    const encoded = readPrivate(keyFile);
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length !== 32 || bytes.toString("base64") !== encoded) throw Error("credential");
    return bytes;
  };
  const key = loadKey();
  checkPrivate(path);
  let sealed = readPrivate(path);
  let state = validate(decrypt(key, sealed));
  let failed = false;
  function update(patch) {
    if (failed) throw Error("storage");
    try {
      checkRoot(root);
      checkPrivate(path);
      if (!key.equals(loadKey()) || sealed !== readPrivate(path)) throw Error("state changed");
      const next = validate({ ...state, ...patch });
      const bytes = encrypt(key, next);
      if (bytes.length > 65536) throw Error("state size");
      const temp = join(root, `.managed-${randomUUID()}`);
      create(temp, bytes);
      renameSync(temp, path);
      syncDirectory(root);
      sealed = bytes;
      state = next;
    } catch {
      // A failed fsync can leave either version on disk. No further send is safe.
      failed = true;
      throw Error("storage");
    }
  }
  function remaining() {
    if (failed) return 0;
    try {
      const pilot = join(root, "pilot.json");
      checkPrivate(pilot);
      const policy = JSON.parse(readPrivate(pilot));
      return policy?.maxSends === 6 && Object.keys(policy).length === 1 ? 6 - state.spent : 0;
    } catch { return 0; }
  }
  return {
    get state() { return state; },
    get failed() { return failed; },
    update,
    remaining,
    claim() {
      if (!remaining()) throw Error("send limit");
      update({ spent:state.spent + 1 });
    },
    context: {
      invalidate() { if (state.receipt) update({receipt:null}); },
      store(scope, receipt) { update({ receipt:{ scope, ...receipt } }); },
      load(scope) { return !failed && state.receipt?.scope === scope ? state.receipt : undefined; },
    },
  };
}
