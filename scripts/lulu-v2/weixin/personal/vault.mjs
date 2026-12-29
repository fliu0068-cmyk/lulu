// This module ships only in the optional directory, beside the built service.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync, constants, fsyncSync, lstatSync, openSync, renameSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  checkDatabase, hostFiles, preparedSelection, privateDirectory, profileBinding, readPrivate, validTokenPlanKey,
} from "../../run.mjs";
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
// A scan may rotate the transport, never the owner. Only the paused manager
// holds the profile lock. Keep the existing host and listener checks strict.
export function rotateBot(root, vault, auth) {
  const { auth: prior, rotation, database, resume, expired, pending } = vault.state;
  if (!prior || auth.owner !== prior.owner || database !== "ready" || resume ||
      (!expired && !pending) || (rotation && (!pending || auth.bot !== prior.bot))) throw Error("rotation");
  const files = hostFiles(root);
  if (!files.limits) throw Error("profile");
  const from = { owner:files.owner, sender:prior.owner, bot:rotation?.from ?? prior.bot, generation:1 };
  const to = { ...from, bot:auth.bot };
  const oldBinding = profileBinding(from), newBinding = profileBinding(to);
  if (oldBinding === newBinding) throw Error("unchanged bot");

  // Preserve the operator's exact selection. Pin it across a partial write,
  // including the absence of a selection on a read-only profile.
  const path = join(root, "capabilities.json");
  let original, replacement, policy = null;
  if (files.capabilities) {
    original = readPrivate(path);
    const { version, binding, ...request } = JSON.parse(original);
    if (version !== 2 || (binding !== oldBinding && !(rotation && binding === newBinding)))
      throw Error("selection");
    replacement = JSON.stringify(preparedSelection(to, request));
    policy = createHash("sha256").update(replacement).digest("hex");
  }
  if (rotation && rotation.policy !== policy) throw Error("changed selection");
  checkDatabase(files.database);
  const db = new DatabaseSync(files.database);
  try {
    db.exec("BEGIN IMMEDIATE");
    const rows = db.prepare("SELECT owner,sender,bot,generation,blocked,recovering,cursor FROM personal_bindings LIMIT 2").all();
    const owners = db.prepare("SELECT owner,generation FROM personal_owners LIMIT 2").all();
    const row = rows[0];
    const committed = rotation && row?.bot === to.bot;
    if (rows.length !== 1 || row.owner !== from.owner || row.sender !== from.sender ||
        row.generation !== from.generation || (!committed && row.bot !== from.bot) ||
        (committed && (!row.blocked || !row.recovering || row.cursor !== "")) ||
        owners.length !== 1 || owners[0].owner !== from.owner || owners[0].generation !== from.generation ||
        db.prepare("SELECT 1 FROM personal_devices WHERE owner!=? OR generation!=? LIMIT 1").get(from.owner,from.generation))
      throw Error("binding");

    // The sealed intent cannot authorize a start. After interruption, the
    // next verified owner scan finishes it before accepting another bot.
    if (!rotation) vault.update({auth,receipt:null,pending:true,expired:true,rotation:{from:from.bot,policy}});
    if (!files.unchanged() || (files.capabilities && readPrivate(path) !== original))
      throw Error("changed profile");
    if (original !== replacement) {
      const tmp = join(root, `.managed-${randomUUID()}`);
      create(tmp, replacement);
      renameSync(tmp, path);
      syncDirectory(root);
    }
    if (!committed) {
      const now = Date.now();
      const result = db.prepare(`UPDATE personal_bindings
        SET bot=?,since=?,checked=?,cursor='',recovering=1,blocked=1
        WHERE owner=? AND sender=? AND generation=? AND bot=?`)
        .run(to.bot,now,now,from.owner,from.sender,from.generation,from.bot);
      if (result.changes !== 1) throw Error("binding");
    }
    db.exec("COMMIT");
  } finally { db.close(); }
  vault.update({rotation:null});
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
  // A v1-only daemon must refuse a Token Plan profile, even on an accidental downgrade.
  // The original key remains sealed and can only be reselected while stopped.
  if (!state || (state.v === 1 ? state.tokenPlanKey !== undefined :
      state.v !== 2 || !validTokenPlanKey(state.tokenPlanKey) || state.key === state.tokenPlanKey) ||
      !Number.isSafeInteger(state.spent) ||
      state.spent < 0 || (state.key !== null && !validModel(state.key)) ||
      (state.resumePolicy !== undefined && !["pilot","ongoing"].includes(state.resumePolicy)) ||
      !["fresh","creating","ready"].includes(state.database) ||
      ["resume","expired","pending"].some(k => typeof state[k] !== "boolean") ||
      (state.database !== "fresh" && !state.auth)) throw Error("state");
  if (state.resumeFile !== undefined && (state.database !== "ready" ||
      typeof state.resumeFile !== "string" || !/^\d{1,20}:\d{1,20}:\d{1,20}$/u.test(state.resumeFile)))
    throw Error("database identity");
  if (state.auth) verifiedLogin(state.auth);
  if (state.rotation && (!state.pending || !state.expired || state.resume ||
      state.database !== "ready" || typeof state.rotation.from !== "string" ||
      state.rotation.from === state.auth.bot)) throw Error("rotation");
  return Object.freeze(state);
}

// Only these flat objects are meaningful. Each permitted key/value pair has
// exactly one colon. Count before parsing, since JSON.parse drops duplicate keys.
function readPolicy(root) {
  try {
    checkRoot(root);
    const file = join(root, "pilot.json");
    checkPrivate(file);
    const text = readPrivate(file);
    const fields = text.split(":").length - 1;
    const policy = JSON.parse(text);
    if (fields === 1 && policy?.maxSends === 6) return "pilot";
    if (fields === 2 && policy?.maxSends === "ongoing" && policy.maxRequests === "ongoing")
      return "ongoing";
  } catch { /* A missing, unsafe or malformed file grants no access. */ }
  return "unavailable";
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
      if (next.spent < state.spent) throw Error("counter");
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
  // Pin admission for this writer lifetime. After a mismatch even restoring
  // the file requires a settled stop and a new start.
  let pinned;
  function policy() {
    if (failed) return "unavailable";
    const current = readPolicy(root);
    // A crash is not an operator pause. The original envelope could only be
    // running the pilot, so a missing historical pin cannot opt in.
    const expected = pinned ?? (state.resume ? state.resumePolicy ?? "pilot" : undefined);
    if (expected !== undefined && current !== expected) pinned = "unavailable";
    return pinned ?? current;
  }
  function canSubmit() {
    if (pinned === undefined || state.spent >= Number.MAX_SAFE_INTEGER) return false;
    const mode = policy();
    return mode === "ongoing" || (mode === "pilot" && state.spent < 6);
  }
  return {
    get state() { return state; },
    get failed() { return failed; },
    update,
    policy,
    beginUsage() {
      const mode = policy();
      if (pinned !== undefined || mode === "unavailable") return false;
      pinned = mode;
      return mode;
    },
    endUsage() { pinned = undefined; },
    canSubmit,
    claim() {
      if (!canSubmit()) throw Error("send limit");
      update({ spent:state.spent + 1 });
    },
    context: {
      invalidate() { if (state.receipt) update({receipt:null}); },
      store(scope, receipt) { update({ receipt:{ scope, ...receipt } }); },
      load(scope) { return !failed && state.receipt?.scope === scope ? state.receipt : undefined; },
    },
  };
}
