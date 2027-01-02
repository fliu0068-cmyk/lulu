// Pinned compute runtime: manifest/checksum verification, interpreter
// resolution, private working directory and the fixed child spawn spec.
//
// Nothing here is derived from task input. The host fixes the interpreter,
// entry file, arguments, environment and working directory.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync, chmodSync, constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OPERATIONS } from "./operations.ts";
import {
  MODULE_ID, MODULE_VERSION, PROTOCOL, PROTOCOL_MAJOR, TASK_TIMEOUT_MS,
  HANDSHAKE_TIMEOUT_MS, IDLE_EXIT_MS,
} from "./protocol.ts";
import type { ComputeReason } from "./reasons.ts";

export const PINNED_PYTHON = { major: 3, minor: 12, micro: 16, version: "3.12.16" } as const;
export const PINNED_WORKER_SHA256 = "44c0ab28693d26118ff36c2698977f98af01cb6e7befb3a5d8f408d7465d133d";
export const COMPUTE_ENTRY = "worker.py";
export const WORKDIR_PREFIX = "lulu-compute-";
export const WORKER_ENV_KEYS = ["LANG", "LC_ALL", "HOME", "TMPDIR"] as const;
export const WORKER_ARGUMENTS = ["-I", "-S", "-B", "-u"] as const;
export const WORKER_PROBE_TIMEOUT_MS = 2_500;

export interface ComputeManifest {
  manifestVersion: number;
  protocol: string;
  protocolMajor: number;
  module: { id: string; version: string };
  python: {
    implementation: string;
    version: string;
    major: number;
    minor: number;
    micro: number;
    stdlibOnly: boolean;
    runtimeInstall: boolean;
  };
  entry: string;
  dependencies: { thirdParty: string[]; stdlibModules: string[] };
  operations: string[];
  limits: { maxFrameBytes: number; handshakeTimeoutMs: number; taskTimeoutMs: number; idleExitMs: number };
  source: { origin: string; license: string; upstreamCrops: string[]; cutBoundary: string };
  checksums: Record<string, string>;
}

export interface ComputeBundle {
  manifest: ComputeManifest;
  manifestPath: string;
  workerPath: string;
}

export type BundleResult = { ok: true; bundle: ComputeBundle } | { ok: false; reason: ComputeReason };

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

function boolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function strings(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? (value as string[]) : null;
}

function parseManifest(value: unknown): ComputeManifest | null {
  const root = record(value);
  if (!root) return null;
  const module = record(root.module);
  const python = record(root.python);
  const dependencies = record(root.dependencies);
  const limits = record(root.limits);
  const source = record(root.source);
  const checksums = record(root.checksums);
  if (!module || !python || !dependencies || !limits || !source || !checksums) return null;
  const checksumEntries: Record<string, string> = {};
  for (const [key, entry] of Object.entries(checksums)) {
    if (typeof entry !== "string") return null;
    checksumEntries[key] = entry;
  }
  const thirdParty = strings(dependencies.third_party);
  const stdlibModules = strings(dependencies.stdlib_modules);
  const operations = strings(root.operations);
  const upstreamCrops = strings(source.upstream_crops);
  const manifestVersion = number(root.manifest_version);
  const protocolMajor = number(root.protocol_major);
  const maxFrameBytes = number(limits.max_frame_bytes);
  const handshakeTimeoutMs = number(limits.handshake_timeout_ms);
  const taskTimeoutMs = number(limits.task_timeout_ms);
  const idleExitMs = number(limits.idle_exit_ms);
  if (
    manifestVersion === null || protocolMajor === null || maxFrameBytes === null
    || handshakeTimeoutMs === null || taskTimeoutMs === null || idleExitMs === null
    || thirdParty === null || stdlibModules === null || operations === null || upstreamCrops === null
  ) {
    return null;
  }
  const entry = text(root.entry);
  const protocol = text(root.protocol);
  const moduleId = text(module.id);
  const moduleVersion = text(module.version);
  const implementation = text(python.implementation);
  const pythonVersion = text(python.version);
  const pythonMajor = number(python.major);
  const pythonMinor = number(python.minor);
  const pythonMicro = number(python.micro);
  const stdlibOnly = boolean(python.stdlib_only);
  const runtimeInstall = boolean(python.runtime_install);
  const origin = text(source.origin);
  const license = text(source.license);
  const cutBoundary = text(source.cut_boundary);
  if (
    entry === null || protocol === null || moduleId === null || moduleVersion === null
    || implementation === null || pythonVersion === null || pythonMajor === null || pythonMinor === null
    || pythonMicro === null || stdlibOnly === null || runtimeInstall === null || origin === null
    || license === null || cutBoundary === null
  ) {
    return null;
  }
  return {
    manifestVersion,
    protocol,
    protocolMajor,
    module: { id: moduleId, version: moduleVersion },
    python: {
      implementation,
      version: pythonVersion,
      major: pythonMajor,
      minor: pythonMinor,
      micro: pythonMicro,
      stdlibOnly,
      runtimeInstall,
    },
    entry,
    dependencies: { thirdParty, stdlibModules },
    operations,
    limits: { maxFrameBytes, handshakeTimeoutMs, taskTimeoutMs, idleExitMs },
    source: { origin, license, upstreamCrops, cutBoundary },
    checksums: checksumEntries,
  };
}

function sha256(path: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

/** Load the shipped manifest and verify the worker against the pinned digest. */
export function loadComputeBundle(): BundleResult {
  const manifestPath = fileURLToPath(new URL("../../compute/manifest.json", import.meta.url));
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    return { ok: false, reason: "manifest_invalid" };
  }
  const manifest = parseManifest(parsed);
  if (!manifest) return { ok: false, reason: "manifest_invalid" };
  if (
    manifest.manifestVersion !== 1
    || manifest.protocol !== PROTOCOL
    || manifest.protocolMajor !== PROTOCOL_MAJOR
    || manifest.module.id !== MODULE_ID
    || manifest.module.version !== MODULE_VERSION
    || manifest.python.implementation !== "cpython"
    || manifest.python.major !== PINNED_PYTHON.major
    || manifest.python.minor !== PINNED_PYTHON.minor
    || manifest.python.micro !== PINNED_PYTHON.micro
    || manifest.python.version !== PINNED_PYTHON.version
    || !manifest.python.stdlibOnly
    || manifest.python.runtimeInstall
    || manifest.entry !== COMPUTE_ENTRY
    || manifest.dependencies.thirdParty.length !== 0
    || manifest.limits.maxFrameBytes !== 262_144
    || manifest.limits.handshakeTimeoutMs !== HANDSHAKE_TIMEOUT_MS
    || manifest.limits.taskTimeoutMs !== TASK_TIMEOUT_MS
    || manifest.limits.idleExitMs !== IDLE_EXIT_MS
    || manifest.operations.length !== OPERATIONS.length
    || OPERATIONS.some((operation) => !manifest.operations.includes(operation))
  ) {
    return { ok: false, reason: "manifest_invalid" };
  }
  const workerPath = join(dirname(manifestPath), manifest.entry);
  const digest = sha256(workerPath);
  if (digest === null) return { ok: false, reason: "worker_checksum_mismatch" };
  if (manifest.checksums[manifest.entry] !== PINNED_WORKER_SHA256 || digest !== PINNED_WORKER_SHA256) {
    return { ok: false, reason: "worker_checksum_mismatch" };
  }
  return { ok: true, bundle: { manifest, manifestPath, workerPath } };
}

// ---------------------------------------------------------------------------
// Interpreter resolution

export interface InterpreterSuccess {
  ok: true;
  executable: string;
  version: string;
}

export interface InterpreterFailure {
  ok: false;
  reason: "interpreter_unavailable" | "interpreter_version_mismatch";
  found: string | null;
}

export type InterpreterResolution = InterpreterSuccess | InterpreterFailure;

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveCommand(command: string): string[] {
  if (isAbsolute(command) || command.includes("/") || command.includes("\\")) return [command];
  const found: string[] = [];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, command);
    if (isExecutable(candidate)) found.push(candidate);
  }
  return found.length > 0 ? found : [command];
}

/** Fixed priority: LULU_PYTHON (explicit, authoritative), python3.12 on PATH, /opt/homebrew/bin/python3.12. */
export function interpreterCandidates(override?: string): string[] {
  const explicit = (override ?? process.env.LULU_PYTHON ?? "").trim();
  if (explicit) return resolveCommand(explicit);
  const candidates = resolveCommand("python3.12");
  candidates.push("/opt/homebrew/bin/python3.12");
  return [...new Set(candidates)];
}

const PROBE_SCRIPT = [
  "import json,sys",
  "print(json.dumps({'implementation':sys.implementation.name,'major':sys.version_info[0],",
  "'minor':sys.version_info[1],'micro':sys.version_info[2],'executable':sys.executable}))",
].join("\n");

interface ProbeOutput {
  implementation: string;
  major: number;
  minor: number;
  micro: number;
  executable: string;
}

function probe(candidate: string): Promise<ProbeOutput | null> {
  return new Promise((resolve) => {
    execFile(
      candidate,
      ["-I", "-S", "-B", "-c", PROBE_SCRIPT],
      {
        timeout: WORKER_PROBE_TIMEOUT_MS,
        maxBuffer: 4096,
        windowsHide: true,
        // The probe needs no inherited environment; nothing from the host
        // profile, database path or credentials is passed to it.
        env: { LANG: "C", LC_ALL: "C" },
      },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        try {
          const parsed: unknown = JSON.parse(String(stdout).trim());
          if (typeof parsed !== "object" || parsed === null) {
            resolve(null);
            return;
          }
          const value = parsed as Record<string, unknown>;
          if (
            typeof value.implementation !== "string"
            || typeof value.major !== "number"
            || typeof value.minor !== "number"
            || typeof value.micro !== "number"
            || typeof value.executable !== "string"
            || value.executable.length === 0
          ) {
            resolve(null);
            return;
          }
          resolve({
            implementation: value.implementation,
            major: value.major,
            minor: value.minor,
            micro: value.micro,
            executable: value.executable,
          });
        } catch {
          resolve(null);
        }
      },
    );
  });
}

/**
 * Find the pinned CPython 3.12.16 interpreter. An explicit override is
 * authoritative: if it is missing or another version, the result is a failure
 * and no other candidate is silently substituted.
 */
export async function resolveInterpreter(override?: string): Promise<InterpreterResolution> {
  const explicit = (override ?? process.env.LULU_PYTHON ?? "").trim();
  let found: string | null = null;
  for (const candidate of interpreterCandidates(override)) {
    const output = await probe(candidate);
    if (!output) continue;
    const version = `${output.major}.${output.minor}.${output.micro}`;
    if (
      output.implementation === "cpython"
      && output.major === PINNED_PYTHON.major
      && output.minor === PINNED_PYTHON.minor
      && output.micro === PINNED_PYTHON.micro
    ) {
      return { ok: true, executable: output.executable, version };
    }
    found = version;
    if (explicit) {
      return { ok: false, reason: "interpreter_version_mismatch", found };
    }
  }
  return {
    ok: false,
    reason: found === null ? "interpreter_unavailable" : "interpreter_version_mismatch",
    found,
  };
}

// ---------------------------------------------------------------------------
// Private working directory and child spawn spec

export type WorkdirResult = { ok: true; path: string } | { ok: false; reason: ComputeReason };

export function createPrivateWorkdir(baseDir: string): WorkdirResult {
  try {
    mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    const path = mkdtempSync(join(baseDir, WORKDIR_PREFIX));
    chmodSync(path, 0o700);
    const stat = lstatSync(path);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) {
      rmSync(path, { recursive: true, force: true });
      return { ok: false, reason: "spawn_failed" };
    }
    return { ok: true, path };
  } catch {
    return { ok: false, reason: "spawn_failed" };
  }
}

export function removeWorkdir(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // Best effort cleanup of a private temporary directory.
  }
}

export interface WorkerSpawnSpec {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

/**
 * Fixed child launch: no shell, no inherited environment, no PATH, no extra
 * arguments. `-I` ignores PYTHON* variables and user site, `-S` skips site,
 * `-B` forbids bytecode writes and `-u` keeps stdio unbuffered.
 */
export function buildWorkerSpawnSpec(interpreter: string, workerPath: string, workdir: string): WorkerSpawnSpec {
  return {
    command: interpreter,
    args: [...WORKER_ARGUMENTS, workerPath],
    cwd: workdir,
    env: { LANG: "C.UTF-8", LC_ALL: "C.UTF-8", HOME: workdir, TMPDIR: workdir },
  };
}

export function defaultBaseDir(): string {
  return tmpdir();
}
