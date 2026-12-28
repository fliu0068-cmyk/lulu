// Optional SDK directory, with its own npm lock. Never edit the normal desktop package.
import { copyFileSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const service = resolve(process.argv[2] ?? ".");
const source = dirname(import.meta.dirname);
const target = join(service,"weixin");
if (process.argv.length !== 3 || !lstatSync(service).isDirectory() ||
  !lstatSync(join(service,"host.mjs")).isFile() || !lstatSync(join(service,"run.mjs")).isFile() ||
  JSON.parse(readFileSync(join(service,"package.json"),"utf8")).name !== "lulu-personal-service")
  throw Error("Choose a built personal service directory");
const policy = readFileSync(join(source,".npmrc"),"utf8");
if (policy.trim() !== "legacy-peer-deps=true\nignore-scripts=true")
  throw Error("Review the SDK installation policy before packaging");
mkdirSync(target,{mode:0o700});
writeFileSync(join(target,".npmrc"),policy,{flag:"wx"});
mkdirSync(join(target,"personal"),{mode:0o700});
for (const file of ["package.json","package-lock.json","bridge.mjs","transport.mjs",
  "personal-channel.mjs","personal/listener.mjs","personal/start.mjs","personal/phone-check.mjs",
  "personal/controller.mjs","personal/managed-channel.mjs","personal/manager.mjs",
  "personal/vault.mjs","personal/login-worker.mjs","personal/scan.mjs"])
  copyFileSync(join(source,file),join(target,file));
// Keep the offline operator out of the signed listener's exact program set.
mkdirSync(join(service,"operator"),{mode:0o700});
copyFileSync(join(source,"personal/prepare.mjs"),join(service,"operator/prepare.mjs"));
console.log("Added optional Weixin sources. Install the separate locked dependencies before use.");
