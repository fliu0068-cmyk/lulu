import { copyFileSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { build, type Plugin } from "vite";
import { modelPackages, serviceMetadata } from "./build-personal-service-lock.ts";
import { personalBuildDestination } from "./personal-build-destination.ts";

const workspace = resolve(import.meta.dirname, "../../..");
const root = join(workspace, "packages/personal-service");
const args = process.argv.slice(2);
const withoutMail = args[0] === "--without-mail";
const destination = personalBuildDestination(withoutMail ? args.slice(1) : args);

// Vite can silently change the emitted class fields in a partial source export.
for (const config of [
  "tsconfig.base.json",
  "packages/personal-service/tsconfig.json",
  "packages/herder-loop/tsconfig.json",
  "packages/rules/tsconfig.json",
]) {
  if (!lstatSync(join(workspace, config), { throwIfNoEntry: false })?.isFile())
    throw Error(`Missing personal service build input: ${config}`);
}

const modules = new Set<string>();
const imports = new Set<string>();
const allowed = new Set<string>([
  ...modelPackages,
  "@earendil-works/pi-ai/compat",
  "@earendil-works/pi-ai/providers/all",
  "node:crypto",
  "node:dns/promises",
  "node:fs",
  "node:https",
  "node:path",
  "node:sqlite",
  "node:tls",
  "node:net",
  "node:util",
]);
function localModule(id: string) {
  const name = relative(workspace, id).split(sep).join("/");
  if (
    !/^packages\/(personal-service|herder-loop)\/src\/[\w-]+\.ts$/u.test(name) &&
    name !== "packages/rules/src/redact.ts"
  )
    throw Error(`Unexpected source module in personal service: ${name}`);
  return name;
}
const boundary: Plugin = {
  name: "personal-service-boundary",
  load(id) {
    // A re-export would retain the classifier and its schema initialization.
    if (withoutMail && relative(root, id) === join("src", "mail-model.ts")) return "export {};";
  },
  moduleParsed(info) {
    localModule(info.id);
  },
  generateBundle(_options, outputs) {
    for (const output of Object.values(outputs)) {
      if (output.type !== "chunk" || output.fileName !== "run.mjs")
        throw Error(`Unexpected service output: ${output.fileName}`);
      for (const [id, module] of Object.entries(output.modules)) {
        const name = localModule(id);
        if (module.renderedLength > 0) {
          // Intake must still honor a hold on a previously queued letter.
          if (
            withoutMail &&
            /\/mail(?:-[\w-]+)?\.ts$/u.test(name) &&
            (!name.endsWith("/mail-policy.ts") ||
              module.renderedExports.length !== 1 ||
              module.renderedExports[0] !== "defersMail")
          )
            throw Error("Mail implementation in a personal-only build");
          modules.add(name);
        }
      }
      for (const id of [...output.imports, ...output.dynamicImports]) {
        if (!allowed.has(id)) throw Error(`Unexpected runtime import: ${id}`);
        imports.add(id);
      }
    }
  },
};
const meta = serviceMetadata(workspace);
const result = await build({
  root,
  configFile: false,
  define: { __LULU_WITHOUT_MAIL__: JSON.stringify(withoutMail) },
  envFile: false,
  publicDir: false,
  plugins: [boundary],
  logLevel: "error",
  ssr: { noExternal: true },
  build: {
    ssr: join(root, "src/entry.ts"),
    target: "node24",
    write: false,
    minify: false,
    rollupOptions: {
      external: (id) => allowed.has(id),
      output: { format: "es", entryFileNames: "run.mjs", inlineDynamicImports: true },
    },
  },
});
if (Array.isArray(result) || !("output" in result) || result.output.length !== 1)
  throw Error("Expected one standalone ESM entry");
const [entry] = result.output;
if (entry.type !== "chunk" || !modules.size || !imports.size)
  throw Error("Missing service module evidence");

// Claim the name only after compilation and lock validation. Never empty an existing directory.
mkdirSync(dirname(destination), { recursive: true });
mkdirSync(destination, { mode: 0o700 });
const write = (name: string, content: string) =>
  writeFileSync(join(destination, name), content, { flag: "wx" });
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
write("run.mjs", entry.code);
copyFileSync(join(root, "bin/host.mjs"), join(destination, "host.mjs"));
write("package.json", json(meta.manifest));
write("pnpm-lock.yaml", meta.lock);
write("modules.json", json({ sources: [...modules].sort(), imports: [...imports].sort() }));
mkdirSync(join(destination, "licenses"));
for (const [source, notice] of [
  ["LICENSE", "AgentHerd-MIT.txt"],
  ["packages/herder-loop/LICENSE", "Pi-agent-loop-MIT.txt"],
]) {
  copyFileSync(join(workspace, source), join(destination, "licenses", notice));
}
console.log(
  `Built run.mjs from ${modules.size} source modules with ${imports.size} runtime imports.`,
);
