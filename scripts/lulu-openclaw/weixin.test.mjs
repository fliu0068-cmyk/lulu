import assert from "node:assert/strict";
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempDisposableSync,
  readFileSync, renameSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertPairable, checkWeixin, prepareWeixin, weixinChannelMatches } from "./weixin.mjs";

const channel = "openclaw-weixin";
const selected = { accountId: "test-bot-im-bot", senderId: "Owner_42@im.wechat" };
const iso = "2026-12-01T00:00:00.000Z";
const credential = {
  userId: selected.senderId, token: "opaque-local-fixture", savedAt: iso,
  baseUrl: "https://ilinkai.weixin.qq.com",
};
const ownerFile = { version: 1, allowFrom: [selected.senderId] };
const write = (path, data, mode = 0o600) => writeFileSync(path, JSON.stringify(data), { mode });
const mkdir = (path, mode = 0o700) => mkdirSync(path, { mode });

function fixture(t) {
  const tmp = mkdtempDisposableSync(join(tmpdir(), "lulu-weixin-test-"));
  t.after(() => tmp.remove());
  const root = tmp.path;
  const state = join(root, "state");
  const base = join(state, channel);
  const dir = join(base, "accounts");
  const index = join(base, "accounts.json");
  const auth = join(dir, selected.accountId + ".json");
  const owners = join(state, "credentials");
  const allow = join(owners, channel + "-" + selected.accountId + "-allowFrom.json");
  mkdir(state);
  function scanned() {
    mkdir(base, 0o755);
    mkdir(dir, 0o755);
    write(index, [selected.accountId], 0o644);
    write(auth, credential);
  }
  return { root, state, base, dir, index, auth, owners, allow, scanned };
}

test("review a QR binding without starting a receiver or writing an owner until explicit selection", t => {
  const f = fixture(t);
  assertPairable(f.root);
  assert.throws(() => assertPairable(f.root, selected));
  assert.throws(() => prepareWeixin(f.root));
  f.scanned();
  assert.throws(() => assertPairable(f.root));
  assert.deepEqual(prepareWeixin(f.root), selected);
  assert.equal(existsSync(f.owners), false);
  assert.throws(() => checkWeixin(f.root, selected), /allowlist/);
  for (const unexpected of [
    { ...selected, senderId: "owner_42@im.wechat" }, { ...selected, accountId: "another-im-bot" },
    { ...selected, senderId: "*" }, { ...selected, unexpected: true }, null,
  ]) assert.throws(() => prepareWeixin(f.root, unexpected));
  assert.equal(existsSync(f.owners), false);
  assert.deepEqual(prepareWeixin(f.root, selected), selected);
  assert.deepEqual(JSON.parse(readFileSync(f.allow, "utf8")), ownerFile);
  assert.equal(statSync(f.allow).mode & 0o777, 0o600);
  const original = statSync(f.allow);
  assert.deepEqual(prepareWeixin(f.root, selected), selected);
  assert.equal(statSync(f.allow).ino, original.ino);
  checkWeixin(f.root, selected);
  assert.throws(() => checkWeixin(f.root));
  assert.deepEqual(JSON.parse(readFileSync(f.auth, "utf8")), credential);
});

test("do not pair over previous credentials, a legacy cursor or an orphaned owner", t => {
  for (const name of [channel, channel + "-allowFrom.json", channel + "-old-allowFrom.json"]) {
    const f = fixture(t);
    mkdir(f.owners);
    write(join(f.owners, name), { allowFrom: [] });
    assert.throws(() => assertPairable(f.root));
  }
  const f = fixture(t);
  mkdirSync(join(f.state, "agents/default/sessions/.openclaw-weixin-sync"), { recursive: true, mode: 0o700 });
  assert.throws(() => assertPairable(f.root));
});

test("the SDK account index must name one exact normalized non-default account", t => {
  const f = fixture(t);
  f.scanned();
  for (const ids of [[], {}, [null], [selected.accountId, "other"], [selected.accountId, selected.accountId],
    ["Bot@im.bot"], ["../accounts"], ["default"], ["constructor"], ["a".repeat(65)]]) {
    write(f.index, ids);
    assert.throws(() => prepareWeixin(f.root), /one existing account/);
  }
  write(f.index, [selected.accountId]);
  write(join(f.dir, "other.json"), credential);
  assert.throws(() => prepareWeixin(f.root, selected));
  assert.equal(existsSync(f.owners), false);
});

test("a missing QR owner, token or safe service origin keeps both fallback and explicit access closed", t => {
  const f = fixture(t);
  f.scanned();
  for (const override of [
    { userId: undefined }, { userId: "" }, { userId: "*@im.wechat" }, { userId: "not-a-sender" },
    { token: undefined }, { token: "" }, { token: "unsafe\nvalue" }, { savedAt: "unknown" },
    { baseUrl: "http://ilinkai.weixin.qq.com" }, { baseUrl: "https://weixin.qq.com.example/" },
    { baseUrl: "https://user@ilinkai.weixin.qq.com" }, { baseUrl: "https://ilinkai.weixin.qq.com/path" },
    { baseUrl: "https://ilinkai.weixin.qq.com:8877" }, { baseUrl: "https://ilinkai.weixin.qq.com/?private" },
  ]) {
    write(f.auth, { ...credential, ...override });
    assert.throws(() => prepareWeixin(f.root, selected), /QR result/);
    assert.equal(existsSync(f.owners), false);
  }
  writeFileSync(f.auth, '{"token":"opaque-local-fixture",');
  assert.throws(() => prepareWeixin(f.root), error => !String(error).includes(credential.token));
  write(f.auth, { ...credential, baseUrl: undefined });
  assert.deepEqual(prepareWeixin(f.root), selected);
});

test("an empty, wildcard, additional or conflicting owner is never repaired by overwrite", t => {
  const f = fixture(t);
  f.scanned();
  mkdir(f.owners);
  for (const row of [
    { version: 2, allowFrom: [selected.senderId] }, { allowFrom: [] }, { allowFrom: ["*"] },
    { allowFrom: ["other@im.wechat"] }, { allowFrom: [selected.senderId, "other@im.wechat"] },
    { allowFrom: [selected.senderId, selected.senderId] },
  ]) {
    write(f.allow, row);
    assert.throws(() => prepareWeixin(f.root, selected), /allowlist/);
    assert.throws(() => checkWeixin(f.root, selected), /allowlist/);
    assert.deepEqual(JSON.parse(readFileSync(f.allow, "utf8")), row);
  }
  write(f.allow, ownerFile);
  write(join(f.owners, channel + "-other-allowFrom.json"), ownerFile);
  assert.throws(() => checkWeixin(f.root, selected), /allowlist/);
});

test("on restart allow the current cursor but recheck stored owner, credential and scope", t => {
  const f = fixture(t);
  f.scanned();
  prepareWeixin(f.root, selected);
  for (const suffix of [".sync.json", ".context-tokens.json"]) write(join(f.dir, selected.accountId + suffix), {});
  checkWeixin(f.root, selected);
  assert.throws(() => prepareWeixin(f.root, selected));
  write(f.auth, { ...credential, userId: "other@im.wechat" });
  assert.throws(() => checkWeixin(f.root, selected));
  write(f.auth, credential);
  chmodSync(f.auth, 0o644);
  assert.throws(() => checkWeixin(f.root, selected));
  chmodSync(f.auth, 0o600);
  chmodSync(f.allow, 0o644);
  assert.throws(() => checkWeixin(f.root, selected));
  chmodSync(f.allow, 0o600);
  chmodSync(f.dir, 0o777);
  assert.throws(() => checkWeixin(f.root, selected));
});

test("linked state and shared credentials cannot redirect selection or authorization", t => {
  for (const key of ["state", "base", "dir", "index", "auth", "owners", "allow"]) {
    const f = fixture(t);
    f.scanned();
    prepareWeixin(f.root, selected);
    const path = f[key];
    renameSync(path, path + "-orig");
    symlinkSync(path + "-orig", path);
    assert.throws(() => checkWeixin(f.root, selected));
  }
  const f = fixture(t);
  f.scanned();
  linkSync(f.auth, join(f.root, "another"));
  assert.throws(() => prepareWeixin(f.root));
});

test("only the known login timestamp may drift in channel config", () => {
  const config = { [channel]: { enabled: false } };
  const fresh = { [channel]: { enabled: false, channelConfigUpdatedAt: iso } };
  assert.equal(weixinChannelMatches(undefined, undefined), true);
  assert.equal(weixinChannelMatches(config, config), true);
  assert.equal(weixinChannelMatches(fresh, config), true);
  assert.equal(weixinChannelMatches(fresh, undefined), false);
  for (const changes of [
    { enabled: true }, { accounts: {} }, { routeTag: "other" }, { channelConfigUpdatedAt: "today" },
    { channelConfigUpdatedAt: null }, { baseUrl: "https://example.org" },
  ]) assert.equal(weixinChannelMatches({ [channel]: { ...fresh[channel], ...changes } }, config), false);
  assert.equal(weixinChannelMatches({ ...fresh, other: {} }, config), false);
});
