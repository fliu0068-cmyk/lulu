// Local, ad-hoc macOS build. No dependency installation, account or release identity.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { personalPackageDestination } from "./personal-build-destination.ts";
import { verifyPersonalClient } from "./personal-runtime.ts";

const [clientArg, archiveArg, output, ...extra] = process.argv.slice(2);
if (process.platform !== "darwin" || !clientArg || !archiveArg || !output || extra.length)
  throw Error("Expected a personal build, a local Electron zip and a new Mac output directory");
const client = resolve(clientArg);
const destination = personalPackageDestination(client, output);
const { buildId } = verifyPersonalClient(client, true);
const pkg = JSON.parse(readFileSync(join(client, "package.json"), "utf8"));
if (pkg.version !== "0.1.0") throw Error("Unsupported local client version");
const desktop = resolve(import.meta.dirname, "..");
const version = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8")).devDependencies
  .electron;
const archive = `electron-v${version}-darwin-${process.arch}.zip`;
const trusted = JSON.parse(
  readFileSync(join(desktop, "node_modules/electron/checksums.json"), "utf8"),
)[archive];
const name = "Lulu Personal";
const scratch = mkdtempSync(join(tmpdir(), "lulu-payload-"));
try {
  const zip = join(scratch, "runtime.zip");
  copyFileSync(resolve(archiveArg), zip, constants.COPYFILE_EXCL);
  const digest = createHash("sha256").update(readFileSync(zip)).digest("hex");
  if (digest !== trusted) throw Error("Expected the pinned Electron archive for this Mac");
  mkdirSync(destination, { mode: 0o700 });
  execFileSync("/usr/bin/ditto", ["-x", "-k", zip, destination]);
  const bundle = join(destination, "Electron.app");
  const contents = join(bundle, "Contents");
  const resources = join(contents, "Resources");
  const installed = join(resources, "app");
  renameSync(join(resources, "default_app.asar"), join(destination, "runtime-default.asar"));
  cpSync(client, installed, { recursive: true, force: false, errorOnExist: true });
  const plist = join(contents, "Info.plist");
  const info = JSON.parse(
    execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist], { encoding: "utf8" }),
  );
  if (
    info.CFBundleShortVersionString !== version ||
    info.CFBundleIdentifier !== "com.github.Electron"
  )
    throw Error("Unexpected runtime identity");
  for (const key of [
    "ElectronAsarIntegrity",
    "NSMicrophoneUsageDescription",
    "NSCameraUsageDescription",
    "NSBluetoothAlwaysUsageDescription",
    "NSBluetoothPeripheralUsageDescription",
    "NSAudioCaptureUsageDescription",
    "NSAppTransportSecurity",
  ])
    delete info[key];
  Object.assign(info, {
    CFBundleName: name,
    CFBundleDisplayName: name,
    CFBundleIdentifier: "io.lulu.personal.pilot",
    CFBundleShortVersionString: pkg.version,
    CFBundleVersion: "1",
  });
  execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", plist, "-"], {
    input: JSON.stringify(info),
  });
  const verify = () => {
    if (verifyPersonalClient(installed, true).buildId !== buildId)
      throw Error("Client changed while packaging");
  };
  verify();
  execFileSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", bundle]);
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
  verify();
  const receipt = {
    kind: "local-ad-hoc",
    buildId,
    version: pkg.version,
    runtime: archive,
    sha256: digest,
  };
  writeFileSync(join(destination, "build.json"), `${JSON.stringify(receipt, null, 2)}\n`, {
    flag: "wx",
  });
  renameSync(bundle, join(destination, `${name}.app`));
  console.log(JSON.stringify(receipt));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
