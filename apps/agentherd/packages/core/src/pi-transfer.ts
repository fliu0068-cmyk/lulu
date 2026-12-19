import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";

// Local databases only. Never use a persisted PID to terminate a process.
const machine = createHash("sha256")
  .update(process.platform + "/" + hostname())
  .digest("hex");
export const transferKey = (id: string) => "pi.transfer:" + id;
export type PiTransfer = {
  token: string;
  machine: string;
  host: number;
  task: string;
  session: string | null;
  started: string | null;
  group: number | "starting" | "gated" | null;
  settled: boolean;
};

export function newTransfer(
  id: string,
  session?: string,
  started?: string,
  group?: number,
): PiTransfer {
  return {
    token: randomUUID(),
    host: process.pid,
    machine,
    task: id,
    session: session ?? null,
    started: started ?? null,
    group: group ?? null,
    settled: false,
  };
}

export function validPid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 1 && pid <= 2147483647;
}

export function absent(pid: number): boolean {
  if (process.platform === "win32" || !validPid(Math.abs(pid))) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export function recoverable(
  record: PiTransfer,
  id: string,
  session: string | null,
  started: string,
): boolean {
  return (
    process.platform !== "win32" &&
    record?.machine === machine &&
    record.task === id &&
    record.session === session &&
    record.started === started &&
    typeof record.token === "string" &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(record.token) &&
    validPid(record.host) &&
    (record.settled === true
      ? validPid(record.group)
      : record.settled === false && absent(record.host)) &&
    (record.group === null ||
      record.group === "gated" ||
      (validPid(record.group) && absent(-record.group)))
  );
}
