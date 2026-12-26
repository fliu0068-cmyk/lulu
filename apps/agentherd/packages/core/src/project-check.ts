// A remembered check stores only top-level names and a fingerprint of
// the launcher observations. Never persist an executable command.
import { join } from "node:path";
import type { ProjectRoot } from "./project-grants.ts";
import type { GrantPlan, PrepareGrant, ScopeCheck } from "./request-grants.ts";

const prefix = "edit-check-v1:";
export interface SavedCheck {
  names: string[];
  fingerprint: string;
}

function namedFiles(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 9 &&
    value.every(
      (s) =>
        typeof s === "string" &&
        s.length <= 180 &&
        s.endsWith(".cjs") &&
        !s.startsWith(".") &&
        s.trim() === s &&
        !/[\p{C}\p{Zl}\p{Zp}/\\「」、]/u.test(s),
    ) &&
    value[0].endsWith(".test.cjs") &&
    new Set(value.map((s) => s.normalize().toLowerCase())).size === value.length
  );
}

export function encodeCheck(check: SavedCheck): string {
  return prefix + JSON.stringify([check.names, check.fingerprint]);
}

export function savedCheck(action: string): SavedCheck | undefined {
  if (typeof action !== "string" || !action.startsWith(prefix) || action.length > 2048) return;
  try {
    const tuple: unknown = JSON.parse(action.slice(prefix.length));
    if (!Array.isArray(tuple) || tuple.length !== 2) return;
    const [names, fingerprint] = tuple;
    if (
      !namedFiles(names) ||
      typeof fingerprint !== "string" ||
      !/^[a-f0-9]{64}$/.test(fingerprint)
    )
      return;
    const scope = { names, fingerprint };
    if (action === encodeCheck(scope)) return scope;
  } catch {
    // An unknown or corrupt action is never a text-only permission.
  }
}

export async function prepareCheck(
  prepare: PrepareGrant | undefined,
  project: ProjectRoot,
  names: string[],
  allowed: ScopeCheck,
): Promise<{ action: string; plan: GrantPlan }> {
  if (!prepare || !namedFiles(names)) throw Error("Expected a fixed restricted test");
  const { root, identity } = project;
  const files = names.map((name) => join(root, name));
  const quoted = files.map((file) => "「" + file + "」");
  const text =
    "运行受限测试" + quoted[0] + (quoted.length > 1 ? "只读" + quoted.slice(1).join("、") : "");
  const paths = [root, ...files, root];
  if (!allowed(paths)) throw Error("Blocked project check");
  const plan = await prepare(text, allowed);
  const evidence = plan.restrictedInputs;
  if (
    !allowed(paths) ||
    plan.task !== "restricted" ||
    plan.modes.length !== 1 ||
    plan.modes[0] !== "restricted" ||
    !evidence ||
    evidence.identity !== identity ||
    JSON.stringify(evidence.names) !== JSON.stringify(names) ||
    typeof evidence.fingerprint !== "string" ||
    !/^[a-f0-9]{64}$/.test(evidence.fingerprint) ||
    plan.roots.length !== paths.length ||
    plan.roots.some(
      (r, i) => r.recursive || r.path !== paths[i] || !!r.file !== (i > 0 && i < paths.length - 1),
    )
  )
    throw Error("Changed or unverified project check");
  const action = encodeCheck(evidence);
  if (!savedCheck(action)) throw Error("Unstorable project check");
  return { action, plan };
}
