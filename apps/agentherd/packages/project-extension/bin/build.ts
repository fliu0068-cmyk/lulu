import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const guides = ["README.md", "README.zh-CN.md"];
const [destination, ...extra] = process.argv.slice(2);
if (!destination || destination.startsWith("-") || extra.length)
  throw Error("Pass a new output directory");
const meta = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const code = stripTypeScriptTypes(readFileSync(join(root, "src/device.ts"), "utf8"), {
  mode: "strip",
});
mkdirSync(destination, { mode: 0o700 });
writeFileSync(join(destination, "device.mjs"), code, { flag: "wx" });
writeFileSync(
  join(destination, "package.json"),
  `${JSON.stringify(
    {
      name: meta.name,
      version: meta.version,
      type: "module",
      private: true,
      engines: meta.engines,
      exports: "./device.mjs",
      files: ["device.mjs", ...guides],
    },
    null,
    2,
  )}\n`,
  { flag: "wx" },
);
for (const guide of guides) copyFileSync(join(root, guide), join(destination, guide));
