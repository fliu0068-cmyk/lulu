import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import test from "node:test";

const root = new URL("../../../", import.meta.url);
const read = (name) => readFileSync(new URL(name, root), "utf8");
const version = /^## (\d+\.\d+\.\d+) /m.exec(read("CHANGELOG.md"))?.[1];
const candidate = process.env.LULU_TEST_CANDIDATE;

test("the Mac installer uses the release version and tests the signed page journey", () => {
  const source = read("scripts/lulu-v2/setup/package.sh");
  assert.ok(version);
  assert.equal(/^version=(\d+\.\d+\.\d+)$/m.exec(source)?.[1], version);
  const verify = source.indexOf('codesign --verify --deep --strict "$candidate"');
  assert.ok(verify >= 0 && verify < source.indexOf('ditto "$candidate" "$app"'));
  const journey = source.indexOf("weixin/page-journey.test.mjs");
  assert.ok(journey > source.indexOf('codesign --force --deep --sign - "$app"'));
  assert.ok(journey < source.indexOf("hdiutil create"));
});

test("signed Mac package matches its sources and has no shared Host files", {
  skip: !candidate || process.platform !== "darwin",
}, () => {
  const contents = join(candidate, "Contents");
  const res = join(contents, "Resources");
  const info = (key) =>
    execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :" + key, join(contents, "Info.plist")], {
      encoding: "utf8",
    }).trim();
  assert.equal(info("CFBundleShortVersionString"), version);
  assert.equal(info("CFBundleVersion"), version);
  assert.equal(info("CFBundleIdentifier"), "local.lulu.trial");
  assert.equal(JSON.parse(readFileSync(join(res, "app/package.json"))).version, version);
  assert.equal(realpathSync(process.execPath), realpathSync(join(res, "trial/node")));
  const host = realpathSync(join(res, "host"));
  for (const name of [".modules.yaml", ".pnpm-workspace-state-v1.json"]) {
    assert.equal(existsSync(join(host, "node_modules", name)), false);
  }
  for (const entry of readdirSync(host, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    if (entry.isFile()) assert.equal(statSync(file).nlink, 1, file);
    if (entry.isSymbolicLink()) assert.ok(realpathSync(file).startsWith(host + sep), file);
  }
  const channel = join(res, "trial/scripts/lulu-v2/weixin");
  const modules = readdirSync(channel)
    .filter((n) => n.endsWith(".mjs"))
    .sort();
  assert.deepEqual(modules, ["bridge.mjs", "media.mjs", "native-channel.mjs", "transport.mjs"]);
  for (const name of modules) {
    assert.equal(readFileSync(join(channel, name), "utf8"), read("scripts/lulu-v2/weixin/" + name));
  }
  for (const sub of [
    "packages/pi-acp/extension/gate.ts",
    "packages/acp-client/src/connection.ts",
    "packages/acp-client/src/mapping.ts",
    "packages/pi-acp/src/bridge.ts",
    "packages/core/src/permission.ts",
    "packages/host/src/weixin-pages.ts",
  ]) {
    assert.equal(readFileSync(join(host, sub), "utf8"), read("apps/agentherd/" + sub));
  }
});
