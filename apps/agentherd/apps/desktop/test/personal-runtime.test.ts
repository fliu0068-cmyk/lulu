import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  inventoryName,
  personalExternals,
  personalInventory,
  verifyPersonalClient,
} from "../scripts/personal-runtime.ts";

function client() {
  const root = mkdtempSync(join(tmpdir(), "personal-runtime-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "renderer/assets"), { recursive: true });
  for (const file of [
    "main.js",
    "preload.cjs",
    "renderer/index.html",
    "renderer/assets/client-1.js",
  ]) {
    writeFileSync(join(root, file), "test");
  }
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "lulu-personal-client",
      main: "main.js",
      type: "module",
      private: true,
    }),
  );
  const manifest = personalInventory(root, ["electron", "node:path"], false);
  writeFileSync(join(root, inventoryName), JSON.stringify(manifest));
  return root;
}

it("accounts for external and dynamic imports absent from bundled modules", () => {
  expect(personalExternals(["node:fs", "electron", "node:fs"])).toEqual(["electron", "node:fs"]);
  for (const dep of [
    "@agentherd/acp-client",
    "@agentherd/project-extension",
    "node:worker_threads",
    "./lazy.js",
  ]) {
    expect(() => personalExternals(["electron", dep])).toThrow(/dependency/);
  }
});
it("checks the installed files against the exact build and requires the Mac helper", () => {
  const root = client();
  expect(verifyPersonalClient(root, false).inventory.files).toHaveLength(5);
  expect(() => verifyPersonalClient(root, true)).toThrow(/Incomplete/);
  writeFileSync(join(root, "preload.cjs"), "TEST");
  expect(() => verifyPersonalClient(root, false)).toThrow(/changed/);
});
it("rejects an added executor, link and extra package even in a warm tree", () => {
  for (const entry of ["codex", "node_modules", "agents", "project-extension"]) {
    const root = client();
    writeFileSync(join(root, entry), "test");
    expect(() => verifyPersonalClient(root, false)).toThrow(/Unexpected/);
  }
  const root = client();
  symlinkSync(join(root, "main.js"), join(root, "renderer/assets/cached.js"));
  expect(() => verifyPersonalClient(root, false)).toThrow(/Invalid/);
});
