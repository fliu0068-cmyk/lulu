// Shared helpers for the qualification harnesses (evidence only, not shipped).

import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { redact as redactSecrets } from "../../../../../packages/rules/src/redact.ts";

export const HOME = homedir();
export const TEMP = tmpdir();

function pathForms(path: string): string[] {
  return [path, JSON.stringify(path).slice(1, -1), path.replaceAll("\\", "/")];
}

const desktopRoot = process.env.ZCODE_BIN?.match(
  /^(.+)[\\/]resources[\\/]glm[\\/]zcode\.cjs$/i,
)?.[1];
const pathAliases: [string, string][] = [
  ...(desktopRoot
    ? pathForms(desktopRoot).map((path): [string, string] => [path, "%ZCODE_DESKTOP%"])
    : []),
  ...pathForms(TEMP).map((path): [string, string] => [path, "%TEMP%"]),
  ...pathForms(HOME).map((path): [string, string] => [path, "~"]),
];
pathAliases.sort(([a], [b]) => b.length - a.length);
const env = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
);

function redact(text: string): string {
  text = redactSecrets(text, env);
  // Match raw, JSON-escaped and POSIX spellings; the temp root may be inside the home.
  for (const [path, alias] of pathAliases) text = text.replaceAll(path, alias);
  return (
    text
      .replaceAll(/(?:sk|key|token|secret)[_-][A-Za-z0-9_-]{12,}/gi, "<token>")
      .replaceAll(/(\b(?:Authorization|Proxy-Authorization)\s*:\s*)[^\r\n]+/gi, "$1<redacted>")
      .replaceAll(/[\w.+-]+@[\w.-]+\.\w+/g, "<email>")
      // The ZCode desktop install root leaks through session-context dumps and the recorded
      // ZCODE_BIN: it is neither under the user's home nor under TEMP, so name it, don't show it.
      .replaceAll(/[A-Z]:\\+Develop\\+Agent\\+Zcode/gi, "%ZCODE_DESKTOP%")
      .replaceAll(/[A-Z]:\/+Develop\/+Agent\/+Zcode/gi, "%ZCODE_DESKTOP%")
      // A temp dir redirected into the agent host's own data (`<home>\.t3\...`, so after the
      // home substitution: `~\.t3\...`) shows the host's private structure; the specific
      // subfolder never matters for the evidence. The separator may sit between `~` and `.t3`.
      .replaceAll(/~\\+\.t3[\\/]+[A-Za-z0-9_. \\/()-]*/g, "~\\.t3\\<redacted>")
      .replaceAll(/~\/+\.t3[\\/]+[A-Za-z0-9_. \\/()-]*/g, "~\\.t3/<redacted>")
  );
}

export function evidencePreview(text: string, limit = 600): string {
  const safe = redact(text);
  return safe.length <= limit ? safe : `${safe.slice(0, limit)}…<trimmed>`;
}

const CREDENTIAL_FIELD =
  /^(?:authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|(?:.*[-_])?(?:api[-_]?key|(?:access|refresh|auth|id)[-_]?token|token|(?:client[-_]?)?secret|password|private[-_]?key|credentials?))$/i;

function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return evidencePreview(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, data]) => [
        redact(key),
        CREDENTIAL_FIELD.test(key) ? "<redacted>" : redactDeep(data),
      ]),
    );
  }
  return value;
}

export function evidenceJson(value: unknown): string {
  return JSON.stringify(redactDeep(value), null, 2);
}

export function evidenceError(error: unknown): string {
  return evidencePreview(error instanceof Error ? (error.stack ?? error.message) : String(error));
}

/** Keep a bounded stderr tail without exposing partial credentials split across stream chunks. */
export function collectStderr(input: Readable | null, limit: number): string[] {
  const lines: string[] = [];
  if (input !== null) {
    createInterface({ input, crlfDelay: Infinity }).on("line", (line: string) => {
      if (line.trim() !== "") lines.push(line);
      if (lines.length > limit) lines.shift();
    });
  }
  return lines;
}

/** Finds a command on PATH with Windows PATHEXT, like the host's commandCandidates: on Windows
 * only a name with an extension runs (npm's extensionless sh shim must not be picked). */
export function findOnPath(name: string): string | undefined {
  const exts = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";");
  for (const dir of (process.env.PATH ?? "").split(";")) {
    if (dir === "") continue;
    for (const ext of exts) {
      const candidate = join(dir, `${name}${ext.toLowerCase()}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}
