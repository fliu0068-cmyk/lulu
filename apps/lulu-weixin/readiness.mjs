import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const invalid = () => Error("Lulu service readiness could not be verified.");
const privateMode = (stat, mode) => stat.uid === process.getuid?.() && (stat.mode & 0o7777) === mode;

// This is a per-launch receipt, never an input supplied by the channel. Only
// absence of the file is transient. The host publishes the complete file by
// atomic rename once both required services finish starting.
function isReady(file, binding) {
  let fd;
  try {
    const parent = lstatSync(dirname(file));
    if (!parent.isDirectory() || !privateMode(parent, 0o700)) throw invalid();
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return false;
    if (!entry.isFile() || !constants.O_NOFOLLOW) throw invalid();
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || !privateMode(stat, 0o600) || stat.nlink !== 1
      || stat.dev !== entry.dev || stat.ino !== entry.ino || !stat.size || stat.size > 1024) throw invalid();
    const bytes = Buffer.alloc(stat.size + 1);
    if (readSync(fd, bytes) !== stat.size) throw invalid();
    const receipt = JSON.parse(bytes.toString("utf8", 0, stat.size));
    if (!receipt || Object.keys(receipt).length !== 3 || receipt.pid !== process.pid
      || receipt.accountId !== binding.accountId || receipt.senderId !== binding.senderId) throw invalid();
    return true;
  } catch {
    // Filesystem and JSON errors may contain private paths or owner data.
    throw invalid();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export async function waitForLulu(binding, signal, {
  file = process.env.LULU_SERVICE_READY, now = () => performance.now(), pause = delay,
} = {}) {
  signal?.throwIfAborted();
  if (!file || !isAbsolute(file) || resolve(file) !== file) throw invalid();
  const deadline = now() + 20_000;
  for (;;) {
    signal?.throwIfAborted();
    const remaining = deadline - now();
    if (remaining <= 0) throw Error("Lulu services did not become ready within 20 seconds.");
    if (isReady(file, binding)) return;
    await pause(Math.min(100, remaining), undefined, { signal });
  }
}
