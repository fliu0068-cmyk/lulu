import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("the release transport imports its locked SDK through a shared dependency directory", (t) => {
  const release = mkdtempSync(join(tmpdir(), "lulu-weixin-layout-"));
  t.after(() => rmSync(release, { recursive: true, force: true }));
  copyFileSync(new URL("./transport.mjs", import.meta.url), join(release, "transport.mjs"));
  symlinkSync(join(import.meta.dirname, "node_modules"), join(release, "node_modules"), "dir");

  // A fresh process ensures that neither the SDK nor its two local replacements are cached.
  const probe = `
    globalThis.fetch = () => { throw Error("unexpected network request"); };
    const { nativeTransport } = await import("./transport.mjs");
    if (typeof nativeTransport.getUpdates !== "function") throw Error("missing transport");
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
    cwd: release,
    env: { HOME: release, TMPDIR: release },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "");
  assert.equal(child.stderr, "");
});
