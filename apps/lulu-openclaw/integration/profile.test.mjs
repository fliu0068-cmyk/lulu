// Validate every configuration with the actual pinned CLI. The login path
// is only a configuration input to "config validate". Never run login here.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { acceptWeixin, createProfile, launchOptions } from "../../../scripts/lulu-openclaw/profile.mjs";

const packages = resolve(import.meta.dirname, "../node_modules");
const cli = join(packages, "openclaw/openclaw.mjs");
const weixinPlugin = join(packages, "@tencent-weixin/openclaw-weixin");
const searchPlugin = resolve(process.env.LULU_TEST_SEARCH_PLUGIN ?? join(packages, "@openclaw/duckduckgo-plugin"));

test("OpenClaw validates the unbound, login-only and selected owner configurations without starting a receiver", () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), "lulu-validate-"));
  const root = join(scratch.path, "fresh");
  createProfile(root, {
    ownerId: "fixture", deviceId: "1".repeat(64), macNodeId: "2".repeat(64),
    model: { id: "fixture", baseUrl: "http://127.0.0.1:24322/v1" },
    weixinPlugin, searchPlugin, proactive: true,
    publicSources: [{ topic: "OpenClaw", origin: "https://docs.openclaw.ai" }],
  });
  const validate = mode => {
    const { cli: entry, env } = launchOptions(root, cli, process.env, mode, true);
    const result = spawnSync(process.execPath, [entry, "config", "validate"], {
      env: { ...env, OPENCLAW_OFFLINE: "1", OPENCLAW_SKIP_CHANNELS: "1" },
      encoding: "utf8", cwd: root, timeout: 45_000,
    });
    assert.equal(result.status, 0, "Invalid " + mode + " configuration. " +
      (result.stdout + result.stderr).slice(-600));
  };
  validate("check");
  validate("pair-weixin");
  const channels = join(root, "state/openclaw-weixin");
  mkdirSync(join(channels, "accounts"), { recursive: true, mode: 0o700 });
  writeFileSync(join(channels, "accounts.json"), '["test-bot"]', { mode: 0o600 });
  writeFileSync(join(channels, "accounts/test-bot.json"), JSON.stringify({
    token: "synthetic", userId: "test@im.wechat",
  }), { mode: 0o600 });
  acceptWeixin(root, { accountId: "test-bot", senderId: "test@im.wechat", deliver: true });
  validate("check");
});
