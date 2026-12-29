import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempDisposableSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { acceptWeixin, buildConfig, createProfile, exclusive, hostVersion, launchOptions, mainSession } from "./profile.mjs";

const options = {
  deviceId: "a".repeat(64), ownerId: "owner", macNodeId: "b".repeat(64), port: 23855,
  model: { baseUrl: "http://127.0.0.1:23856/v1", id: "fixture" },
};
const privateJson = (file, value) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 });

function addon(t, name, version, id) {
  const tmp = mkdtempDisposableSync(join(tmpdir(), "lulu-addon-"));
  t.after(() => tmp.remove());
  privateJson(join(tmp.path, "package.json"), { name, version });
  privateJson(join(tmp.path, "openclaw.plugin.json"), { id });
  return tmp.path;
}

function fixture(t, config = options) {
  const tmp = mkdtempDisposableSync(join(tmpdir(), "lulu-profile-"));
  t.after(() => tmp.remove());
  const root = join(tmp.path, "private");
  const cli = join(tmp.path, "openclaw.mjs");
  privateJson(join(tmp.path, "package.json"), { name: "openclaw", version: hostVersion });
  privateJson(cli, {});
  createProfile(root, config);
  return { root, cli };
}

test("a fresh profile has one session and an agent-scoped no-retry policy", t => {
  const { root, cli } = fixture(t);
  const cmd = launchOptions(root, cli, { PATH: "/bin", OPENCLAW_OAUTH_DIR: "/legacy", LULU_MODEL_API_KEY: "not-for-local" });
  const cfg = JSON.parse(readFileSync(cmd.env.OPENCLAW_CONFIG_PATH, "utf8"));
  const retry = JSON.parse(readFileSync(join(root, "state/agents/main/agent/settings.json"), "utf8"));
  assert.equal(retry.retry.provider.maxRetries, 0);
  assert.equal(cfg.retry, undefined);
  assert.equal(cfg.agents.defaults.compaction.memoryFlush.enabled, false);
  assert.equal(cfg.agents.defaults.compaction.enabled, false);
  assert.equal(cfg.agents.defaults.compaction.idle, false);
  assert.deepEqual(cfg.agents.defaults.model, { primary: "lulu-model/fixture", fallbacks: [] });
  assert.equal(cfg.plugins.entries.lulu.config.sessionKey, mainSession);
  assert.equal(cfg.session.dmScope, "main");
  assert.deepEqual(cfg.gateway.nodes.commands.allow, ["lulu.findPdf"]);
  assert.equal(cfg.tools.allow.includes("exec"), false);
  assert.equal(cfg.tools.allow.includes("lulu_find_pdf"), true);
  assert.equal(cmd.env.OPENCLAW_SKIP_CHANNELS, "1");
  assert.equal(cmd.env.OPENCLAW_OAUTH_DIR, undefined);
  assert.equal(cmd.env.OPENCLAW_DISABLE_CRON_HOST_EXECUTION, "1");
  assert.equal(cmd.env.LULU_MODEL_API_KEY, undefined);
  assert.equal(statSync(join(root, "gateway.key")).mode & 0o077, 0);
  assert.ok(!JSON.stringify(cfg).includes(cmd.env.OPENCLAW_GATEWAY_TOKEN));
  assert.ok(!cmd.args.join(" ").includes(cmd.env.OPENCLAW_GATEWAY_TOKEN));
});

test("a second initialization cannot replace any profile or pairing", t => {
  const { root } = fixture(t);
  const key = join(root, "gateway.key");
  const before = readFileSync(key);
  assert.throws(() => createProfile(root, { ...options, ownerId: "other" }), { code: "EEXIST" });
  assert.deepEqual(readFileSync(key), before);
});

test("reject unknown settings, an overbroad endpoint and a shared device identity", () => {
  for (const value of [
    { macNodeId: options.deviceId }, { deviceId: "" }, { port: 0 }, { deliver: true },
    { model: { id: "id", baseUrl: "https://api.deepseek.com.example.org/" } },
    { model: { id: "id", baseUrl: "https://user:pass@api.openai.com/v1" } },
    { apiKey: "unsafe" }, { tools: { allow: ["exec"] } }, { proactive: 1 },
    { policy: { timeZone: "Asia/Example" } }, { policy: { quietStart: 28 } },
    { publicSources: [{ topic: "OpenClaw", origin: "https://docs.openclaw.ai" }] },
  ]) assert.throws(() => buildConfig("/private", { ...options, ...value }));
});

test("launch refuses provider or retry drift instead of silently falling back", t => {
  const { root, cli } = fixture(t);
  const configFile = join(root, "state/openclaw.json");
  const cfg = JSON.parse(readFileSync(configFile, "utf8"));
  cfg.agents.defaults.model.fallbacks.push("other/provider");
  privateJson(configFile, cfg);
  assert.throws(() => launchOptions(root, cli), /configuration/);
  cfg.agents.defaults.model.fallbacks = [];
  privateJson(configFile, cfg);
  privateJson(join(root, "state/agents/main/agent/settings.json"), { retry: { provider: { maxRetries: 8 } } });
  assert.throws(() => launchOptions(root, cli), /single-attempt/);
});

test("only an explicit model key reaches the selected remote profile", t => {
  const { root, cli } = fixture(t, { ...options, model: { baseUrl: "https://api.deepseek.com", id: "deepseek-flash" } });
  assert.throws(() => launchOptions(root, cli, {}), /LULU_MODEL_API_KEY/);
  const cmd = launchOptions(root, cli, { LULU_MODEL_API_KEY: "test-provider-value", OPENAI_API_KEY: "unrelated" });
  assert.equal(cmd.env.LULU_MODEL_API_KEY, "test-provider-value");
  assert.equal(cmd.env.OPENAI_API_KEY, undefined);
  assert.ok(!readFileSync(cmd.env.OPENCLAW_CONFIG_PATH, "utf8").includes("test-provider-value"));
});

const weixin = { accountId: "one", senderId: "owner@im.wechat" };
function pending(t) {
  const weixinPlugin = addon(t, "@tencent-weixin/openclaw-weixin", "2.4.10", "openclaw-weixin");
  const { root, cli } = fixture(t, { ...options, proactive: true, weixinPlugin });
  const state = join(root, "state");
  mkdirSync(join(state, "openclaw-weixin"), { mode: 0o700 });
  mkdirSync(join(state, "openclaw-weixin/accounts"), { mode: 0o700 });
  mkdirSync(join(state, "credentials"), { mode: 0o700 });
  const accounts = join(state, "openclaw-weixin/accounts.json");
  const allow = join(state, "credentials/openclaw-weixin-one-allowFrom.json");
  privateJson(accounts, ["one"]);
  privateJson(join(state, "openclaw-weixin/accounts/one.json"), { token: "test", userId: weixin.senderId });
  return { root, cli, accounts, allow };
}

test("pairing requires a fresh profile and never starts the receiver or passes model credentials", t => {
  const weixinPlugin = addon(t, "@tencent-weixin/openclaw-weixin", "2.4.10", "openclaw-weixin");
  assert.throws(() => fixture(t, { ...options, weixin, weixinPlugin }), /fresh Weixin/);
  const { root, cli } = fixture(t, { ...options, weixinPlugin,
    model: { baseUrl: "https://api.deepseek.com", id: "deepseek-flash" } });
  assert.throws(() => launchOptions(root, cli, {}, "pair-weixin"), /previous receiver/);
  const login = launchOptions(root, cli, { LULU_MODEL_API_KEY: "unused" }, "pair-weixin", true);
  assert.equal(login.env.LULU_MODEL_API_KEY, undefined);
  assert.equal(login.env.OPENCLAW_GATEWAY_TOKEN, undefined);
  assert.equal(JSON.parse(readFileSync(login.env.OPENCLAW_CONFIG_PATH)).gateway.mode, "remote");
  assert.deepEqual(login.args, ["channels", "login", "--channel", "openclaw-weixin", "--account", "lulu"]);
  privateJson(login.env.OPENCLAW_CONFIG_PATH, { gateway: { mode: "local" } });
  assert.throws(() => launchOptions(root, cli, {}, "pair-weixin", true), /login configuration/);
});

test("scan, explicit acceptance and receiver start are three separate decisions", t => {
  const { root, cli } = pending(t);
  assert.throws(() => launchOptions(root, cli, {}, "pair-weixin", true), /fresh/);
  assert.throws(() => acceptWeixin(root, { ...weixin, senderId: "other@im.wechat" }), /QR/);
  assert.throws(() => launchOptions(root, cli), /before the first run/);
  assert.equal(launchOptions(root, cli, {}, "check").env.OPENCLAW_SKIP_CHANNELS, "1");
  acceptWeixin(root, weixin);
  assert.throws(() => acceptWeixin(root, weixin), /unbound/);
  assert.throws(() => launchOptions(root, cli), /previous receiver/);
  const checked = launchOptions(root, cli, {}, "check");
  const config = JSON.parse(readFileSync(checked.env.OPENCLAW_CONFIG_PATH));
  assert.equal(checked.env.OPENCLAW_SKIP_CHANNELS, "1");
  assert.equal(config.plugins.entries.lulu.config.deliver, false);
  assert.equal(config.channels["openclaw-weixin"].enabled, true);
  const original = config.plugins.entries["openclaw-weixin"].config.officialDirectory;
  assert.ok(original);
  assert.ok(!config.plugins.load.paths.includes(original));
  assert.equal(config.plugins.load.paths.filter(path => path.endsWith("/lulu-weixin/")).length, 1);
  config.channels["openclaw-weixin"].channelConfigUpdatedAt = new Date().toISOString();
  privateJson(checked.env.OPENCLAW_CONFIG_PATH, config);
  assert.equal(launchOptions(root, cli, {}, "run", true).env.OPENCLAW_SKIP_CHANNELS, undefined);
  config.channels["openclaw-weixin"].accounts = { extra: {} };
  privateJson(checked.env.OPENCLAW_CONFIG_PATH, config);
  assert.throws(() => launchOptions(root, cli, {}, "run", true), /channel configuration/);
});

test("Weixin stays closed on an empty, mixed or mismatched owner list", t => {
  const { root, cli, accounts, allow } = pending(t);
  acceptWeixin(root, { ...weixin, deliver: true });
  for (const allowFrom of [[], ["*"], ["other@im.wechat"], [weixin.senderId, "other@im.wechat"]]) {
    privateJson(allow, { allowFrom });
    assert.throws(() => launchOptions(root, cli), /allowlist/);
    assert.throws(() => launchOptions(root, cli, {}, "check"), /allowlist/);
  }
  privateJson(allow, { allowFrom: [weixin.senderId] });
  const cmd = launchOptions(root, cli, {}, "run", true);
  assert.equal(cmd.env.OPENCLAW_SKIP_CHANNELS, undefined);
  assert.equal(JSON.parse(readFileSync(cmd.env.OPENCLAW_CONFIG_PATH)).plugins.entries.lulu.config.deliver, true);
  privateJson(accounts, ["one", "two"]);
  assert.throws(() => launchOptions(root, cli), /one existing account/);
});

test("a second operation cannot start while pairing, checking or serving", async t => {
  const { root } = fixture(t);
  await exclusive(root, async () => {
    await assert.rejects(exclusive(root, () => assert.fail("overlap")), { code: "EEXIST" });
  });
  await assert.rejects(exclusive(root, () => { throw Error("test"); }), /test/);
  assert.equal(await exclusive(root, () => 12), 12);
});

test("register a selected search provider, never enable one as a side effect", t => {
  const searchPlugin = addon(t, "@openclaw/duckduckgo-plugin", hostVersion, "duckduckgo");
  assert.ok(!buildConfig("/isolated", options).tools.allow.includes("web_search"));
  const cfg = buildConfig("/isolated", { ...options, searchPlugin });
  assert.ok(cfg.tools.allow.includes("web_search"));
  assert.equal(cfg.tools.web.search.provider, "duckduckgo");
  assert.ok(cfg.plugins.load.paths.includes(searchPlugin));
  assert.ok(!Object.hasOwn(cfg.plugins.entries.lulu.config, "searchPlugin"));
  assert.throws(() => buildConfig("/isolated", { ...options, weixinPlugin: searchPlugin }), /Unexpected/);
});
