import { createRequire } from "node:module";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { channel, registerBoundChannel } from "./bridge.mjs";

const sdkVersion = "2026.12.23";
const officialVersion = "2.4.10";

export function officialEntry(directory) {
  if (typeof directory !== "string" || !isAbsolute(directory) || !lstatSync(directory).isDirectory()) {
    throw Error("Select the installed Tencent Weixin plugin directory.");
  }
  const root = realpathSync(directory);
  const read = (name) => JSON.parse(readFileSync(join(root, name), "utf8"));
  const pkg = read("package.json");
  const manifest = read("openclaw.plugin.json");
  const entry = join(root, "dist", "index.js");
  if (pkg.name !== "@tencent-weixin/openclaw-weixin" || pkg.version !== officialVersion
    || manifest.id !== channel || manifest.version !== officialVersion
    || pkg.openclaw?.runtimeExtensions?.[0] !== "./dist/index.js"
    || realpathSync(entry) !== entry || !lstatSync(entry).isFile()) {
    throw Error("Unexpected Tencent Weixin package or runtime entry.");
  }
  // Install the peer next to the pinned host. Do not redirect process-wide
  // imports or patch the upstream package. Registration is synchronous.
  const local = createRequire(entry);
  const host = JSON.parse(readFileSync(resolve(local.resolve("openclaw"), "../../package.json"), "utf8"));
  if (host.name !== "openclaw" || host.version !== sdkVersion) throw Error("Weixin SDK version mismatch.");
  const official = local(entry).default;
  if (official?.id !== channel || typeof official.register !== "function") throw Error("Missing Tencent channel.");
  return official;
}

export default {
  id: channel,
  name: "Lulu Weixin adapter",
  description: "Preserve Tencent's channel and link authorized private messages to Lulu's main session.",
  register(api) {
    const directory = api.pluginConfig?.officialDirectory;
    if (api.registrationMode !== "cli-metadata" && api.runtime?.version !== sdkVersion) {
      throw Error("Unverified OpenClaw runtime for Weixin.");
    }
    if (directory && api.config?.plugins?.load?.paths?.some((p) =>
      resolve(p) === resolve(directory) || resolve(p) === resolve(directory, "dist/index.js"))) {
      throw Error("Load one Weixin channel. Do not load the Tencent entry alongside this adapter.");
    }
    registerBoundChannel(api, officialEntry(directory));
  },
};
