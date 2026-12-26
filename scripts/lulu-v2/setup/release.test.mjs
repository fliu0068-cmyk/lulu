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
  const helper = source.indexOf("LuluFiles.swift");
  const sign = source.indexOf('codesign --force --deep --sign - "$app"');
  assert.ok(helper >= 0 && helper < sign);
  assert.ok(source.indexOf('codesign --verify --strict "$runtime/LuluFiles"') > helper);
  assert.ok(source.indexOf("weixin/scoped-files.test.mjs") > sign);
  assert.ok(source.indexOf("weixin/scoped-files.test.mjs") < source.indexOf("hdiutil create"));
  assert.match(source, /prepareFileGrant/);
  const launcher = source.indexOf("LuluTasks.swift");
  assert.ok(launcher >= 0 && launcher < sign);
  assert.ok(source.indexOf('codesign --verify --strict "$runtime/LuluTasks"') > launcher);
  const project = source.indexOf("weixin/project-tests.test.mjs");
  assert.ok(project > sign && project < source.indexOf("hdiutil create"));
  const titles = source.indexOf("LuluTitles.swift");
  assert.ok(titles > helper && titles < sign);
  assert.ok(source.indexOf('codesign --verify --strict "$runtime/LuluTitles"') > titles);
  assert.doesNotMatch(source, /LULU_TITLE_FIXTURES/);
  for (const suite of ["setup/visible-titles.test.mjs", "setup/window-capture.test.mjs", "weixin/visible-titles.test.mjs"]) {
    assert.ok(source.indexOf(suite) > sign && source.indexOf(suite) < source.indexOf("hdiutil create"));
  }
  const access = source.indexOf("setup/access.test.mjs");
  assert.ok(access > sign && access < source.indexOf("hdiutil create"));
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
  assert.deepEqual(modules, ["bridge.mjs", "media.mjs", "native-channel.mjs", "spoken-decisions.mjs", "transport.mjs", "window-request.mjs"]);
  for (const name of modules) {
    assert.equal(readFileSync(join(channel, name), "utf8"), read("scripts/lulu-v2/weixin/" + name));
  }
  for (const name of ["access.html", "access.js", "access.cjs", "access-preload.cjs",
      "index.html", "entry.mjs", "view.js", "style.css", "access.mjs"]) {
    const base = name === "access.mjs" ? "trial/scripts/lulu-v2/setup" : "app/setup";
    assert.equal(readFileSync(join(res, base, name), "utf8"), read("scripts/lulu-v2/setup/" + name));
  }
  for (const name of ["LuluFiles", "LuluTasks", "LuluTitles", "LuluWindow"]) {
    const helper = join(res, "trial", name);
    assert.equal(realpathSync(helper), join(realpathSync(res), "trial", name));
    assert.equal(statSync(helper).nlink, 1);
    execFileSync("codesign", ["--verify", "--strict", helper]);
    execFileSync("lipo", [helper, "-verify_arch", "arm64"]);
  }
  for (const sub of [
    "packages/pi-acp/extension/gate.ts",
    "packages/host/src/weixin-pages.ts",
    "packages/host/src/visible-titles.ts",
    "packages/host/src/window-capture.ts",
    "packages/host/src/run.ts",
    "packages/host/src/host.ts",
    "packages/host/src/scoped-files.ts",
    "packages/host/src/task-exec.ts",
    "packages/host/src/macos-exec.ts",
    "packages/core/src/edit-and-test.ts",
    "packages/core/src/project-check.ts",
    "packages/core/src/project-grants.ts",
    "packages/core/src/store.ts",
    "packages/core/src/store-schema.ts",
    "packages/core/src/upgrade-copy.ts",
    "packages/core/src/request-grants.ts",
    "packages/core/src/owner-commands.ts",
    "packages/acp-client/src/connection.ts",
    "packages/acp-client/src/mapping.ts",
    "packages/pi-acp/src/bridge.ts",
    "packages/core/src/permission.ts",
  ]) {
    assert.equal(readFileSync(join(host, sub), "utf8"), read("apps/agentherd/" + sub));
  }
});
