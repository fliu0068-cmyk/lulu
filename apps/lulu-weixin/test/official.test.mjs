// Exercise the actual published package and OpenClaw CLI without starting a
// receiver, opening a login prompt, touching another profile or sending data.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const directory = resolve(process.env.LULU_WEIXIN_PACKAGE ??
  join(root, "../lulu-openclaw/node_modules/@tencent-weixin/openclaw-weixin"));
const installed = !!process.env.LULU_WEIXIN_PACKAGE || existsSync(directory);

test("Tencent 2.4.10 is available through one pinned OpenClaw channel registration",
  { skip: installed ? false : "Install the documented OpenClaw peers for the offline CLI check." }, () => {
    const home = mkdtempDisposableSync(join(tmpdir(), "lulu-wx-"));
    try {
      const config = join(home.path, "openclaw.json");
      const id = "openclaw-weixin";
      const peer = createRequire(join(directory, "dist/index.js"));
      const cli = resolve(peer.resolve("openclaw"), "../../openclaw.mjs");
      function inspect(officialDirectory) {
        writeFileSync(config, JSON.stringify({
          gateway: { mode: "local", bind: "loopback" }, update: { checkOnStart: false },
          plugins: { allow: [id], load: { paths: [root] }, slots: { memory: "none" },
            entries: { [id]: { enabled: true, config: { officialDirectory } } } },
          channels: { [id]: { enabled: true } },
        }), { mode: 0o600 });
        // Without --runtime the manifest alone can report "loaded" even
        // when the pinned implementation is missing or fails to register.
        const result = spawnSync(process.execPath, [cli, "plugins", "inspect", id, "--runtime", "--json"], {
          cwd: home.path, timeout: 45_000, encoding: "utf8",
          env: { HOME: home.path, OPENCLAW_HOME: home.path, OPENCLAW_STATE_DIR: home.path,
            OPENCLAW_CONFIG_PATH: config, TMPDIR: home.path, OPENCLAW_NO_RESPAWN: "1",
            OPENCLAW_DISABLE_BONJOUR: "1", OPENCLAW_SKIP_CHANNELS: "1", CI: "1", PATH: process.env.PATH },
        });
        assert.equal(result.status, 0, "OpenClaw could not inspect the local Weixin package.");
        return JSON.parse(result.stdout);
      }
      const { plugin, diagnostics } = inspect(directory);
      assert.equal(plugin.id, id);
      assert.equal(plugin.status, "loaded");
      assert.equal(plugin.activated, true);
      assert.equal(plugin.source, join(root, "index.mjs"));
      assert.deepEqual(plugin.channelIds, [id]);
      assert.deepEqual(diagnostics, []);
      const missing = inspect(home.path);
      assert.equal(missing.plugin.status, "error");
      assert.ok(missing.diagnostics.some((d) => d.pluginId === id && d.level === "error"
        && d.message.includes("failed during register")));
    } finally { home.remove(); }
  });
