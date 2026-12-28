// Privileged process only. No renderer-controlled executable, host options or command.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { isIPv4 } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { Duplex } from "node:stream";
import { pinnedTransport } from "./owner-https.ts";

function unavailable() {
  return Error("owner link unavailable");
}

function check(info: Stats, folder = false) {
  if (
    info.uid !== process.getuid?.() ||
    (info.mode & 0o7777) !== (folder ? 0o700 : 0o600) ||
    (folder
      ? !info.isDirectory()
      : !info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > 65536)
  )
    throw unavailable();
  return [info.dev, info.ino, info.mtimeMs, info.size];
}

function read(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stamp = check(fstatSync(fd));
    return { stamp, text: readFileSync(fd, "utf8") };
  } finally {
    closeSync(fd);
  }
}

function connection(directory: string) {
  try {
    if (!isAbsolute(directory) || resolve(directory) !== directory) throw unavailable();
    check(lstatSync(directory), true);
    const root = realpathSync.native(directory);
    // OpenSSH has its own quoting, token and environment expansion even without a shell.
    if (/[\p{Cc}%"$\\]/u.test(root)) throw unavailable();
    const identity = join(root, "identity");
    const hosts = join(root, "known_hosts");
    const address = read(join(root, "target"));
    const target = address.text.replace(/\n$/u, "");
    const known = read(hosts);
    const line = known.text.replace(/\n$/u, "");
    if (
      !isIPv4(target) ||
      line.split(/[ \t]+/u, 1)[0] !== target ||
      !/^\S+[ \t]+(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521))[ \t]+[a-zA-Z0-9+/]+=*(?:[ \t]+[^\r\n]*)?$/u.test(
        line,
      )
    )
      throw unavailable();
    const stamp = JSON.stringify([check(lstatSync(identity)), address.stamp, known.stamp]);
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([root, target, known.text]))
      .digest("hex");
    return { identity, hosts, target, stamp, fingerprint };
  } catch {
    throw unavailable();
  }
}

export function ownerLink(directory: string) {
  const saved = connection(directory);
  const children = new Set<ChildProcessWithoutNullStreams>();
  let closed = false;
  let device: AbortController | undefined;

  function validate() {
    if (closed) throw unavailable();
    const current = connection(directory);
    if (current.fingerprint !== saved.fingerprint || current.stamp !== saved.stamp)
      throw unavailable();
  }

  function open(command: "lulu-control" | "lulu-tunnel") {
    validate();
    const { identity, hosts, target } = saved;
    const options = [
      "BatchMode=yes",
      "RequestTTY=no",
      "IdentitiesOnly=yes",
      "IdentityAgent=none",
      "ForwardAgent=no",
      "ClearAllForwardings=yes",
      "StrictHostKeyChecking=yes",
      "CheckHostIP=yes",
      "UpdateHostKeys=no",
      "ConnectTimeout=8",
      "ServerAliveInterval=15",
      "ServerAliveCountMax=2",
      "GlobalKnownHostsFile=/dev/null",
      `UserKnownHostsFile="${hosts}"`,
      "ControlMaster=no",
      "CertificateFile=none",
      "LogLevel=QUIET",
    ];
    const args = [
      "-F",
      "/dev/null",
      "-S",
      "none",
      "-T",
      "-x",
      ...options.flatMap((o) => ["-o", o]),
      "-i",
      identity,
      `ubuntu@${target}`,
      command,
    ];
    try {
      const child = spawn("/usr/bin/ssh", args, { env: { LC_ALL: "C" }, stdio: "pipe" });
      children.add(child);
      child.stderr.resume();
      child.on("error", () => child.stdout.destroy());
      child.stdin.on("error", () => child.stdout.destroy());
      child.once("close", () => children.delete(child));
      return child;
    } catch {
      throw unavailable();
    }
  }

  function tunnel() {
    const child = open("lulu-tunnel");
    const pipe = Duplex.from({ readable: child.stdout, writable: child.stdin });
    pipe.once("close", () => child.kill());
    return pipe;
  }

  return {
    get fingerprint() {
      return saved.fingerprint;
    },
    control: () => open("lulu-control"),
    pinned(origin: string, cert: string) {
      if (closed) throw unavailable();
      const next = new AbortController();
      const port = pinnedTransport(origin, cert, tunnel, next.signal);
      device?.abort();
      device = next;
      return async (req: Request) => {
        validate();
        return port(req);
      };
    },
    close() {
      closed = true;
      device?.abort();
      for (const child of children) child.kill();
    },
  };
}
