import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stageHost } from "../scripts/stage-host.ts";

describe.skipIf(process.platform === "win32")("macOS host deployment", () => {
  let base: string;
  afterEach(() => {
    if (base) rmSync(base, { recursive: true, force: true });
  });
  function fixture() {
    base = mkdtempSync(join(tmpdir(), "lulu-host-"));
    const staging = join(base, "deploy");
    const dest = join(base, "app", "host");
    const src = join(base, "workspace.ts");
    const core = join(staging, "node_modules", "@agentherd", "core");
    mkdirSync(core, { recursive: true });
    writeFileSync(src, "original", { mode: 0o755 });
    linkSync(src, join(core, "index.ts"));
    linkSync(src, join(staging, "index.ts"));
    linkSync(src, join(staging, "node_modules", "other.js"));
    return { src, staging, dest, core };
  }
  it("retains internal module links but isolates every deployed file in both directions", () => {
    const { src, staging, dest } = fixture();
    stageHost(staging, dest);
    const core = join(dest, "packages", "core", "index.ts");
    const entry = join(dest, "node_modules", "@agentherd", "core", "index.ts");
    expect(realpathSync(entry)).toBe(realpathSync(core));
    writeFileSync(src, "later workspace edit");
    for (const file of [
      entry,
      join(dest, "packages", "host", "index.ts"),
      join(dest, "node_modules", "other.js"),
    ]) {
      expect(readFileSync(file, "utf8")).toBe("original");
      expect(statSync(file).nlink).toBe(1);
      expect(statSync(file).mode & 0o111).not.toBe(0);
    }
    writeFileSync(core, "later app edit");
    expect(readFileSync(src, "utf8")).toBe("later workspace edit");
  });
  it("omits pnpm state that records the builder's local store path", () => {
    const { staging, dest } = fixture();
    for (const name of [".modules.yaml", ".pnpm-workspace-state-v1.json"]) {
      writeFileSync(join(staging, "node_modules", name), JSON.stringify({ storeDir: base }));
    }
    stageHost(staging, dest);
    expect(existsSync(join(dest, "node_modules", ".modules.yaml"))).toBe(false);
    expect(existsSync(join(dest, "node_modules", ".pnpm-workspace-state-v1.json"))).toBe(false);
  });
  it("refuses a dependency symlink pointing outside the staged host", () => {
    const { src, staging, dest, core } = fixture();
    symlinkSync(src, join(core, "escape.ts"));
    expect(() => stageHost(staging, dest)).toThrow(/outside/);
    expect(readFileSync(src, "utf8")).toBe("original");
  });
  it("does not relocate files through a linked workspace scope", () => {
    const { staging, dest } = fixture();
    const scope = join(staging, "node_modules", "@agentherd");
    const external = join(base, "external");
    renameSync(scope, external);
    symlinkSync(external, scope);
    expect(() => stageHost(staging, dest)).toThrow(/packaged directory/);
    expect(realpathSync(join(external, "core"))).toBe(join(realpathSync(external), "core"));
    expect(readFileSync(join(external, "core", "index.ts"), "utf8")).toBe("original");
  });
});
