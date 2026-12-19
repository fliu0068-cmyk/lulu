// A Pi process in RPC mode (Pi docs/rpc.md): JSONL commands on stdin, responses and events on
// stdout. Records are split on LF only; Node's readline would also split on U+2028/U+2029,
// which are valid inside JSON strings.

import { isUtf8 } from "node:buffer";
import { type ChildProcess, spawn } from "node:child_process";
import { CLOSE_GRACE_MS as BRIDGE_GRACE_MS, commandLine, killTree } from "@agentherd/acp-client";

export type PiRecord = { type: string } & Record<string, unknown>;

export interface PiResponse extends PiRecord {
  type: "response";
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface PiExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface PiRpcOptions {
  /** Pi's command line, without the RPC flags. */
  command: readonly string[];
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Receives Pi's stderr. */
  stderr?: (chunk: string) => void;
}

// Leave time for the bridge to reap Pi before its ACP client forces exit.
// A concurrent close during handoff must also fit inside this deadline.
const CLOSE_GRACE_MS = BRIDGE_GRACE_MS / 2;
const TERM_GRACE_MS = BRIDGE_GRACE_MS / 4;

/** Splits a byte stream into LF-terminated records. */
export class LineSplitter {
  private chunks: Buffer[] = [];
  private invalidEncoding = false;
  get complete(): boolean {
    return !this.invalidEncoding && this.chunks.length === 0;
  }
  push(chunk: Buffer, onLine: (line: string) => void): void {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== 0x0a) continue;
      this.chunks.push(chunk.subarray(start, i));
      const bytes = Buffer.concat(this.chunks);
      if (!isUtf8(bytes)) this.invalidEncoding = true;
      let line = bytes.toString("utf8");
      this.chunks = [];
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line !== "") onLine(line);
      start = i + 1;
    }
    if (start < chunk.length) this.chunks.push(chunk.subarray(start));
  }
}

export class PiRpc {
  private readonly child: ChildProcess;
  private readonly pending = new Map<string, (r: PiResponse) => void>();
  private readonly listeners = new Set<(r: PiRecord) => void>();
  private nextId = 1;
  private exitInfo: PiExit | undefined;
  private readonly splitter = new LineSplitter();
  private malformed = false;
  get outputVerified(): boolean {
    return !this.malformed && this.splitter.complete;
  }
  private closing = false;
  private forced = false;
  readonly exited: Promise<PiExit>;
  private readonly drained: Promise<void>;

  constructor(opts: PiRpcOptions) {
    const [command, ...rest] = opts.command;
    if (command === undefined) throw new Error("empty Pi command");
    const line = commandLine(command, [...rest, ...opts.args]);
    this.child = spawn(line.command, line.args, {
      cwd: opts.cwd,
      env: { ...opts.env, ...line.env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(line.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    // Process exit can precede the final stdout records.
    this.drained = new Promise((resolve) => this.child.once("close", () => resolve()));
    this.child.stdout?.on("data", (chunk: Buffer) =>
      this.splitter.push(chunk, (l) => this.onLine(l)),
    );
    this.child.stderr?.setEncoding("utf8");
    this.child.stderr?.on("data", (chunk: string) => opts.stderr?.(chunk));
    this.child.stdin?.on("error", () => {});
    this.exited = new Promise((resolve) => {
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (this.exitInfo !== undefined) return;
        this.exitInfo = { code, signal };
        const failed: PiResponse = {
          type: "response",
          command: "",
          success: false,
          error: `Pi exited (code ${code}, signal ${signal})`,
        };
        for (const settle of this.pending.values()) settle(failed);
        this.pending.clear();
        resolve(this.exitInfo);
      };
      this.child.on("exit", finish);
      this.child.on("error", (error) => {
        opts.stderr?.(`could not start Pi: ${error.message}\n`);
        finish(null, null);
      });
    });
  }

  get orderlyExit(): boolean {
    return (
      this.closing && !this.forced && this.exitInfo?.code === 0 && this.exitInfo.signal === null
    );
  }

  get running(): boolean {
    return this.exitInfo === undefined;
  }

  onRecord(listener: (r: PiRecord) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Sends a record that has no response, such as `extension_ui_response`. */
  send(record: PiRecord): void {
    if (!this.running) return;
    this.child.stdin?.write(`${JSON.stringify(record)}\n`);
  }

  /** Sends a command and waits for its response. A dead process gives a failed response. */
  request(command: PiRecord): Promise<PiResponse> {
    const id = `ah-${this.nextId++}`;
    return new Promise((resolve) => {
      if (!this.running) {
        resolve({
          type: "response",
          command: command.type,
          success: false,
          error: "Pi is not running",
        });
        return;
      }
      this.pending.set(id, resolve);
      this.send({ ...command, id });
    });
  }

  /** Give Pi a chance to exit on EOF. Concurrent shutdown paths share one deadline. */
  async close(): Promise<void> {
    if (!this.running) return;
    if (this.closing) {
      await this.exited;
      return;
    }
    this.closing = true;
    this.child.stdin?.end();
    let hardStop: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      if (!this.running) return;
      // A signal handler may return exit code zero. That is not a clean handoff.
      this.forced = true;
      killTree(this.child, "SIGTERM");
      hardStop = setTimeout(() => {
        if (this.running) killTree(this.child, "SIGKILL");
      }, TERM_GRACE_MS);
      hardStop.unref();
    }, CLOSE_GRACE_MS);
    timer.unref();
    await this.exited;
    clearTimeout(timer);
    clearTimeout(hardStop);
  }

  async retire(): Promise<void> {
    if (!this.running || this.closing) throw Error("Pi already closing or exited");
    await this.close();
    const exit = await this.exited;
    if (this.forced || exit.code !== 0 || exit.signal) throw Error("Pi exit was not clean");
    // A descendant may inherit a pipe and outlive Pi. It cannot prove
    // retirement, even when the direct child's exit code was zero.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.drained,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            this.child.stdout?.destroy();
            this.child.stderr?.destroy();
            reject(Error("Pi output drain timed out"));
          }, 1500);
          timer.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (!this.outputVerified || !this.child.stdout?.readableEnded)
      throw Error("Pi output was interrupted");
  }

  private onLine(line: string): void {
    let record: PiRecord;
    try {
      record = JSON.parse(line) as PiRecord;
    } catch {
      this.malformed = true;
      return;
    }
    if (
      typeof record !== "object" ||
      record === null ||
      typeof record.type !== "string" ||
      !record.type.trim()
    ) {
      this.malformed = true;
      return;
    }
    if (record.type === "response" && typeof record.id === "string") {
      const settle = this.pending.get(record.id);
      if (settle !== undefined) {
        this.pending.delete(record.id);
        settle(record as PiResponse);
        return;
      }
    }
    for (const listener of this.listeners) listener(record);
  }
}
