import { lstat, opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, parse } from "node:path";
import { command, gateway } from "./profile.mjs";

const maxNames = 12;
const maxEntries = 2048;
const unsuitable = /[\\/\p{Cc}\p{Cf}]/u;

export async function grantFolder(selected) {
  if (!isAbsolute(selected) || !(await lstat(selected)).isDirectory()) throw Error("Choose a folder.");
  const root = await realpath(selected);
  if (root === parse(root).root || root === await realpath(homedir())) throw Error("Choose a specific folder.");
  const identity = await lstat(root, { bigint: true });
  if (!identity.isDirectory()) throw Error("Folder changed.");
  return Object.freeze({ root, dev: identity.dev, ino: identity.ino, born: identity.birthtimeNs });
}

async function currentFolder(grant, signal) {
  signal.throwIfAborted();
  const stat = await lstat(grant.root, { bigint: true });
  if (!stat.isDirectory() || stat.dev !== grant.dev || stat.ino !== grant.ino ||
      stat.birthtimeNs !== grant.born || await realpath(grant.root) !== grant.root) {
    throw Error("Folder changed.");
  }
  signal.throwIfAborted();
}

function checkedQuery(input) {
  if (!input || Object.keys(input).length !== 1 || typeof input.query !== "string") return;
  const q = input.query.normalize("NFKC").trim();
  if (q.length < 2 || q.length > 120 || unsuitable.test(q) || !/[\p{L}\p{N}]/u.test(q)) return;
  return q;
}

// Limit searches to immediate regular children. Names come from directory
// entries, never from a remotely supplied path. No PDF bytes are opened.
async function findNames(grant, query, signal) {
  await currentFolder(grant, signal);
  const folded = query.toLowerCase();
  const names = [];
  let entries = 0;
  let truncated = false;
  for await (const entry of await opendir(grant.root)) {
    signal.throwIfAborted();
    if (++entries > maxEntries) {
      truncated = true;
      break;
    }
    const name = entry.name;
    if (!entry.isFile() || name.length > 255 || name.startsWith(".") || unsuitable.test(name) || !/\.pdf$/i.test(name) ||
        !name.normalize("NFKC").toLowerCase().includes(folded)) continue;
    const file = await lstat(join(grant.root, name), { bigint: true });
    if (!file.isFile() || file.nlink !== 1n || file.dev !== grant.dev) continue;
    if (names.length === maxNames) {
      truncated = true;
      break;
    }
    names.push(name);
  }
  await currentFolder(grant, signal);
  return { names: names.sort(), truncated };
}

const fail = (code, message) => ({ ok: false, error: { code, message } });

// Exactly one native prompt at a time. Revocation, a lost socket and Gateway
// cancellation retire the in-flight request, including an unanswered dialog.
export function openPdfNode(profile, grant, approve, notify, makeClient = gateway) {
  const nodeId = profile.node.deviceId;
  const recent = new Set();
  let generation = 0;
  let ended = false;
  let online = false;
  let active;

  function offline(status) {
    generation++;
    online = false;
    active?.controller.abort();
    if (!ended) notify(status);
  }

  async function respond(id, result, epoch) {
    if (ended || !online || epoch !== generation) return;
    try {
      await client.request("node.invoke.result", { id, nodeId, ...result });
    } catch {
      // Reports have no replay path. A new lookup needs a new native decision.
      if (!ended && epoch === generation) notify("unknown");
    }
  }

  async function invoke(data) {
    const { id } = data;
    if (!online || ended || typeof id !== "string" || !id || id.length > 256 || recent.has(id)) return;
    recent.add(id);
    if (recent.size > 256) recent.delete(recent.values().next().value);
    const epoch = generation;
    if (data.command !== command || data.sessionKey !== profile.sessionKey) {
      return respond(id, fail("DENIED", "Unsupported command or session."), epoch);
    }
    if (active) return respond(id, fail("BUSY", "Another lookup is pending."), epoch);
    let query;
    try {
      if (typeof data.paramsJSON === "string" && data.paramsJSON.length < 1024) {
        query = checkedQuery(JSON.parse(data.paramsJSON));
      }
    } catch { /* Invalid input cannot open a dialog. */ }
    if (!query) return respond(id, fail("INVALID_REQUEST", "Use a PDF title fragment."), epoch);

    const controller = new AbortController();
    active = { id, controller };
    const { signal } = controller;
    const ttl = Number.isSafeInteger(data.timeoutMs) ? Math.max(1, data.timeoutMs) : 30_000;
    const timer = setTimeout(() => controller.abort(), Math.min(ttl, 60_000));
    let result;
    try {
      const aborted = new Promise(resolve => signal.addEventListener("abort", () => resolve(false), { once: true }));
      const allowed = await Promise.race([approve(query, signal), aborted]);
      if (allowed === true && !signal.aborted) {
        const payload = await findNames(grant, query, signal);
        result = { ok: true, payload };
      } else {
        result = fail("DENIED", "The Mac did not approve this lookup.");
      }
    } catch {
      result = fail("UNAVAILABLE", "Choose the folder again on the Mac.");
    } finally {
      clearTimeout(timer);
      if (active?.id === id) active = undefined;
    }
    if (signal.aborted) result = fail("CANCELLED", "Lookup cancelled.");
    const invalid = result.error?.code === "UNAVAILABLE";
    const reply = respond(id, result, epoch);
    if (invalid && !ended && generation === epoch) {
      // Retire a failed grant immediately. Even restoring a previous folder
      // at the same path must not silently restore permission.
      ended = true;
      offline("disabled");
      notify("unavailable");
      await reply;
      client.stop();
    } else {
      await reply;
    }
  }

  const client = makeClient(profile, "node", {
    onHelloOk(hello) {
      if (ended) return;
      if (hello?.auth?.role !== "node") {
        offline("unpaired");
        client.stop();
        return;
      }
      generation++;
      online = true;
      notify("online");
    },
    onEvent({ event, payload }) {
      if (!online || payload?.nodeId !== nodeId) return;
      if (event === "node.invoke.request") void invoke(payload);
      if (event === "node.invoke.cancel" && active && payload.invokeId === active.id) active.controller.abort();
    },
    onGap: () => active?.controller.abort(),
    onClose: () => offline("offline"),
    onConnectError: () => offline("offline"),
    onReconnectPaused: () => offline("unpaired"),
  });
  return {
    start() { client.start(); },
    async revoke() {
      ended = true;
      offline("disabled");
      await client.stopAndWait();
    },
  };
}
