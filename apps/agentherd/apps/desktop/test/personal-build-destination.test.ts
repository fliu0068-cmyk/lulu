import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  personalBuildDestination,
  personalPackageDestination,
} from "../scripts/personal-build-destination.ts";

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "personal-build-"));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const desktop = join(base, "apps", "desktop");
  mkdirSync(desktop, { recursive: true });
  return { base, desktop, check: (...args: string[]) => personalBuildDestination(args, desktop) };
}

describe("personal build destination", () => {
  it("requires exactly one explicit, new directory", () => {
    const { base, check } = fixture();
    for (const args of [[], [""], ["  "], ["--help"], ["one", "two"]])
      expect(() => check(...args)).toThrow(/explicit/);
    expect(() => check(base)).toThrow(/new directory/);
  });

  it("rejects regular packaging paths before they exist, including case aliases", () => {
    const { base, desktop, check } = fixture();
    for (const name of ["out", "OuT", "resources", "agents", "dws", "release"]) {
      const root = join(desktop, name);
      expect(() => check(root)).toThrow(/outside/);
      expect(() => check(relative(process.cwd(), join(root, "new", "build")))).toThrow(/outside/);
      expect(existsSync(root)).toBe(false);
    }
    expect(() => check(join(base, "dist/windows/test"))).toThrow(/outside/);
  });

  it("accepts a fresh sibling without creating it", () => {
    const { desktop, check } = fixture();
    const path = join(desktop, "output", "personal");
    expect(check(path)).toBe(join(realpathSync.native(desktop), "output", "personal"));
    expect(existsSync(path)).toBe(false);
  });

  it("keeps a new output out of an installed Mac app, including directory aliases", () => {
    const { base, check } = fixture();
    const contents = join(base, "Lulu Personal.APP", "Contents");
    mkdirSync(contents, { recursive: true });
    const alias = join(base, "alias");
    symlinkSync(contents, alias, "junction");
    for (const parent of [contents, alias]) {
      expect(() => check(join(parent, "new", "client"))).toThrow(/Mac app/);
    }
    expect(existsSync(join(contents, "new"))).toBe(false);
    expect(check(join(base, "Lulu Personal.app.backup", "client"))).toBe(
      join(realpathSync.native(base), "Lulu Personal.app.backup", "client"),
    );
  });

  it("never extracts the runtime into the client being packaged", () => {
    const { base } = fixture();
    const client = join(base, "client");
    mkdirSync(client);
    const alias = join(base, "alias");
    symlinkSync(client, alias, "junction");
    for (const parent of [client, alias]) {
      expect(() => personalPackageDestination(client, join(parent, "package"))).toThrow(/input/);
    }
    expect(existsSync(join(client, "package"))).toBe(false);
    expect(personalPackageDestination(client, join(base, "client-mac"))).toBe(
      join(realpathSync.native(base), "client-mac"),
    );
  });

  it("rejects existing parent aliases leading into the regular output", () => {
    const { base, desktop, check } = fixture();
    const nested = join(desktop, "out", "main");
    mkdirSync(nested, { recursive: true });
    symlinkSync(nested, join(base, "alias"), "junction");
    expect(() => check(join(base, "alias", "missing", "service"))).toThrow(/outside/);
    expect(existsSync(join(nested, "missing"))).toBe(false);
  });

  it("checks the physical target when the packaging root itself is linked", () => {
    const { base, desktop, check } = fixture();
    const shared = join(base, "shared");
    mkdirSync(shared);
    symlinkSync(shared, join(desktop, "out"), "junction");
    expect(() => check(join(shared, "personal"))).toThrow(/outside/);
  });

  it.skipIf(process.platform === "win32")(
    "refuses dangling links at or above the destination",
    () => {
      const { base, check } = fixture();
      const link = join(base, "broken");
      symlinkSync(join(base, "missing"), link);
      expect(() => check(link)).toThrow(/new directory/);
      expect(() => check(join(link, "client"))).toThrow();
    },
  );
});
