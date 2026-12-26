// Inspect the artifact without launching the app, its Node runtime or any bundled tools.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function macTool(tool, args) {
  if (process.platform !== "darwin") throw Error("macOS is required to verify the release image");
  try {
    return execFileSync("/usr/bin/" + tool, args, {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000,
    });
  } catch {
    throw Error(tool + " " + args[0] + " failed. Check the local release image.");
  }
}

function regular(file) {
  if (realpathSync(file) !== file || !lstatSync(file).isFile())
    throw Error("Expected a regular file inside the signed app");
  return file;
}

export function verifyMacImage(image, tag, source = process.cwd(), run = macTool) {
  run("hdiutil", ["verify", "-quiet", image]);
  const mount = mkdtempSync(join(realpathSync(tmpdir()), "lulu-release-"));
  let attached = false;
  try {
    run("hdiutil", ["attach", "-quiet", "-readonly", "-nobrowse", "-mountpoint", mount, image]);
    attached = true;
    const app = join(mount, "噜噜.app");
    const plist = regular(join(app, "Contents/Info.plist"));
    run("codesign", ["--verify", "--deep", "--strict", app]);
    const info = JSON.parse(run("plutil", ["-convert", "json", "-o", "-", plist]));
    const resources = join(app, "Contents/Resources");
    const pkg = JSON.parse(readFileSync(regular(join(resources, "app/package.json")), "utf8"));
    if (info.CFBundleIdentifier !== "local.lulu.trial") throw Error("Wrong app identifier");
    if (![info.CFBundleShortVersionString, info.CFBundleVersion, pkg.version].every(v => v === tag.slice(1)))
      throw Error("The packaged app version does not match " + tag);
    for (const name of ["bridge", "media", "native-channel", "spoken-decisions", "transport", "window-request"]) {
      const path = join("scripts/lulu-v2/weixin", name + ".mjs");
      const shipped = readFileSync(regular(join(resources, "trial", path)));
      if (!shipped.equals(readFileSync(join(source, path)))) throw Error("Stale packaged module: " + path);
    }
  } finally {
    if (attached) run("hdiutil", ["detach", "-quiet", mount]);
    // Never recursively delete a mountpoint, even on a failed attach or detach.
    if (existsSync(mount)) rmdirSync(mount);
  }
}
