import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { verifyMacImage } from "./image.mjs";

// Fake only the OS boundaries. No device, login, real disk image or installed app is used.
function fixture(t) {
  const source = mkdtempSync(join(tmpdir(), "lulu-source-"));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  const image = join(source, "Lulu-arm64.dmg");
  writeFileSync(image, "fixture");
  const info = {
    CFBundleIdentifier: "local.lulu.trial",
    CFBundleShortVersionString: "1.0.5",
    CFBundleVersion: "1.0.5",
  };
  const state = { info, version: "1.0.5", commands: [] };
  function command(tool, args) {
    const call = tool + " " + args[0];
    state.commands.push(call);
    if (call === "hdiutil verify") {
      if (state.invalid) throw Error("invalid image");
    } else if (call === "hdiutil attach") {
      assert.ok(args.includes("-readonly") && args.includes("-nobrowse"));
      state.mount = args[args.indexOf("-mountpoint") + 1];
      const contents = join(state.mount, "噜噜.app/Contents");
      const res = join(contents, "Resources");
      mkdirSync(join(res, "app"), { recursive: true });
      writeFileSync(join(contents, "Info.plist"), "fixture");
      writeFileSync(join(res, "app/package.json"), JSON.stringify({ version: state.version }));
      for (const dir of [source, join(res, "trial")]) {
        const channel = join(dir, "scripts/lulu-v2/weixin");
        mkdirSync(channel, { recursive: true });
        for (const mod of ["bridge", "native-channel", "media", "spoken-decisions", "transport", "window-request"]) {
          const file = join(channel, mod + ".mjs");
          if (dir !== source && state.link && mod === "media")
            symlinkSync(join(source, "scripts/lulu-v2/weixin/media.mjs"), file);
          else writeFileSync(file, dir !== source && state.changed === mod ? "old" : mod);
        }
      }
    } else if (call === "codesign --verify") {
      assert.ok(args.includes("--strict") && args.includes("--deep"));
      if (state.badSignature) throw Error("invalid signature");
    } else if (call === "plutil -convert") {
      return JSON.stringify(info);
    } else if (call === "hdiutil detach") {
      assert.equal(args.at(-1), state.mount);
      rmSync(join(state.mount, "噜噜.app"), { recursive: true });
    } else assert.fail("unexpected command: " + call);
  }
  state.check = () => verifyMacImage(image, "v1.0.5", source, command);
  return state;
}

test("only inspect a verified, read-only image and unmount it on success", t => {
  const f = fixture(t);
  f.check();
  assert.deepEqual(f.commands, ["hdiutil verify", "hdiutil attach", "codesign --verify", "plutil -convert", "hdiutil detach"]);
  assert.equal(existsSync(f.mount), false);
});

test("a matching checksum alone cannot make a non-image eligible", t => {
  const f = fixture(t);
  f.invalid = true;
  assert.throws(f.check, /invalid image/);
  assert.deepEqual(f.commands, ["hdiutil verify"]);
});

for (const [reason, change, expected] of [
  ["a stale installer", f => { f.info.CFBundleShortVersionString = "1.0.3"; }, /version/],
  ["a different build", f => { f.info.CFBundleVersion = "1.0.4"; }, /version/],
  ["a different app", f => { f.info.CFBundleIdentifier = "other"; }, /identifier/],
  ["stale app metadata", f => { f.version = "1.0.4"; }, /version/],
  ["a damaged signature", f => { f.badSignature = true; }, /invalid signature/],
  ["a different channel", f => { f.changed = "native-channel"; }, /native-channel/],
  ["an external link", f => { f.link = true; }, /regular file/],
]) test("reject and detach " + reason, t => {
  const f = fixture(t);
  change(f);
  assert.throws(f.check, expected);
  assert.equal(f.commands.at(-1), "hdiutil detach");
  assert.equal(existsSync(f.mount), false);
});
