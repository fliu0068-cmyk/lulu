import { expect, it, vi } from "vitest";
import { encodeCheck, prepareCheck, savedCheck } from "../src/project-check.ts";
import type { GrantPlan } from "../src/request-grants.ts";

const fingerprint = "a".repeat(64);
const names = ["run.test.cjs", "unit.cjs"];
const project = { root: "/project", identity: "7:21:12:0" };
const paths = [project.root, ...names.map((name) => project.root + "/" + name), project.root];
const action = encodeCheck({ names, fingerprint });

it("round-trips one canonical project choice and rejects unknown or corrupt revisions", () => {
  expect(savedCheck(action)).toEqual({ names, fingerprint });
  for (const value of [
    "",
    "edit-v1",
    "edit-check-v1:null",
    "edit-check-v1:{}",
    action + " ",
    action.slice(0, -1),
    action.replace("v1", "v2"),
    action.replace(fingerprint, "z".repeat(64)),
    action.replace(fingerprint, fingerprint.slice(1)),
    action.replace("[[", "[ ["),
    action.replace("run.test.cjs", "run.test.cjs".repeat(200)),
  ])
    expect(savedCheck(value)).toBeUndefined();
});

it("rejects ambiguous, hidden, repeated and non-local inputs before consulting the runner", async () => {
  const prepare = vi.fn();
  for (const inputs of [
    [],
    ["run.cjs"],
    [".run.test.cjs"],
    ["s/run.test.cjs"],
    ["..\\run.test.cjs"],
    ["run.test.cjs", "clock.cjs", "CLOCK.cjs"],
    ["run.test.cjs", "x.cjs」、「other.cjs"],
    ["run.test.cjs", "tab\t.cjs"],
    ["run.test.cjs", "é.cjs", "e\u0301.cjs"],
    ["x".repeat(180) + ".test.cjs"],
    ["run.test.cjs", ...Array.from({ length: 9 }, (_, i) => i + ".cjs")],
  ]) {
    expect(savedCheck(encodeCheck({ names: inputs, fingerprint }))).toBeUndefined();
    await expect(prepareCheck(prepare, project, inputs, () => true)).rejects.toThrow();
  }
  expect(prepare).not.toHaveBeenCalled();
});

function verified(): GrantPlan {
  return {
    title: "Test",
    detail: "",
    step: "",
    modes: ["restricted"],
    task: "restricted",
    roots: paths.map((path, i) => ({
      path,
      recursive: false,
      file: i === 1 || i === 2,
      use: "check",
    })),
    restrictedInputs: { identity: project.identity, names: names.slice(), fingerprint },
    execute: vi.fn(),
  };
}

it("requires a matching fixed mode, root, entry, input versions and project cache", async () => {
  const good = verified();
  const prepare = vi.fn(async () => good);
  const allowed = vi.fn(() => true);
  expect(await prepareCheck(prepare, project, names, allowed)).toEqual({ action, plan: good });
  expect(prepare).toHaveBeenCalledWith(
    "运行受限测试「/project/run.test.cjs」只读「/project/unit.cjs」",
    allowed,
  );
  expect(allowed).toHaveBeenCalledTimes(2);
  expect(allowed).toHaveBeenCalledWith(paths);
  const missing = verified();
  delete missing.restrictedInputs;
  await expect(prepareCheck(async () => missing, project, names, allowed)).rejects.toThrow();
  for (const patch of [
    { task: "machine" },
    { modes: ["restricted", "machine"] },
    { modes: ["step"] },
    {
      restrictedInputs: { identity: project.identity, names: names.slice().reverse(), fingerprint },
    },
    { restrictedInputs: { identity: "7:21:13:0", names, fingerprint } },
    { restrictedInputs: { identity: project.identity, names, fingerprint: "bad" } },
    { roots: good.roots.slice(0, 3) },
    { roots: good.roots.map((r, i) => (i === 3 ? { ...r, path: "/other" } : r)) },
    { roots: good.roots.map((r, i) => (i === 1 ? { ...r, file: false } : r)) },
    { roots: good.roots.map((r, i) => (i === 0 ? { ...r, recursive: true } : r)) },
  ] satisfies Partial<GrantPlan>[]) {
    await expect(
      prepareCheck(async () => ({ ...good, ...patch }), project, names, allowed),
    ).rejects.toThrow();
  }
  await expect(prepareCheck(prepare, project, names, () => false)).rejects.toThrow();
  const blocked = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  await expect(prepareCheck(prepare, project, names, blocked)).rejects.toThrow();
  expect(good.execute).not.toHaveBeenCalled();
});
