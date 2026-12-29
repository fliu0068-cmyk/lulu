import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { build, type Plugin } from "vite";
import { personalBuildDestination } from "./personal-build-destination.ts";
import { inventoryName, personalExternals, personalInventory } from "./personal-runtime.ts";

const root = resolve(import.meta.dirname, "../src/personal");
const destination = personalBuildDestination(process.argv.slice(2));
const imports = new Set<string>();
const modules = new Set<string>();
const guard: Plugin = {
  name: "personal-import-boundary",
  generateBundle(_opts, chunks) {
    for (const chunk of Object.values(chunks)) {
      if (chunk.type !== "chunk") continue;
      for (const name of personalExternals([...chunk.imports, ...chunk.dynamicImports]))
        imports.add(name);
      for (const id of Object.keys(chunk.modules)) {
        if (
          /(?:packages\/(?:host|core|acp-client|herder|pi-acp|cli|project-extension)\/|(?:^|\/)management\.tsx|dev-bridge|host-process|fetch-agents)/u.test(
            id,
          )
        )
          throw Error("Unexpected management dependency in the personal client");
        modules.add(id);
      }
    }
  },
};
mkdirSync(dirname(destination), { recursive: true });
mkdirSync(destination, { mode: 0o700 });
for (const [entry, format, name] of [
  ["main.ts", "es", "main.js"],
  ["preload.ts", "cjs", "preload.cjs"],
] as const) {
  await build({
    root,
    configFile: false,
    publicDir: false,
    plugins: [guard],
    logLevel: "error",
    build: {
      ssr: join(root, entry),
      target: "node24",
      outDir: destination,
      emptyOutDir: false,
      rollupOptions: {
        external: ["electron"],
        output: { format, entryFileNames: name, inlineDynamicImports: true },
      },
    },
  });
}
await build({
  root,
  configFile: false,
  publicDir: false,
  base: "./",
  plugins: [react(), guard],
  logLevel: "error",
  build: { outDir: join(destination, "renderer"), emptyOutDir: false, assetsInlineLimit: 0 },
});
if (process.platform === "darwin") {
  const helper = join(destination, "lulu-private-prompt");
  execFileSync(
    "/usr/bin/swiftc",
    [
      "-swift-version",
      "5",
      "-parse-as-library",
      "-O",
      join(import.meta.dirname, "../native/personal/LuluPrivatePrompt.swift"),
      "-o",
      helper,
    ],
    { stdio: "inherit" },
  );
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", helper], { stdio: "inherit" });
}
writeFileSync(
  join(destination, "package.json"),
  JSON.stringify(
    {
      name: "lulu-personal-client",
      private: true,
      version: "0.1.0",
      type: "module",
      main: "main.js",
    },
    null,
    2,
  ),
);
writeFileSync(
  join(destination, inventoryName),
  JSON.stringify(personalInventory(destination, imports, process.platform === "darwin")),
  { flag: "wx" },
);
console.log(
  `Built personal client from ${modules.size} modules. Electron must be provided separately.`,
);
