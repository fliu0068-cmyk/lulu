import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempDisposableSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { requirePluginSpace, servicesReady } from "./profile.mjs";
import { serviceReadiness } from "../../apps/lulu-openclaw/src/readiness.ts";

test("reject insufficient scratch space before starting a host that might skip its plugins", () => {
  const minimum = 512 * 1024 * 1024 / 4096;
  assert.throws(() => requirePluginSpace({ bavail: minimum - 1, bsize: 4096 }), /512 MiB/);
  assert.throws(() => requirePluginSpace({ bavail: 0, bsize: 4096 }), /512 MiB/);
  requirePluginSpace({ bavail: minimum, bsize: 4096 });
});

test("only both services in the same owner process authorize this launch", () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "lulu-start-"));
  const id = { accountId: "fixture", senderId: "owner@im.wechat" };
  for (const order of [["conversation", "reminders"], ["reminders", "conversation"]]) {
    const path = join(dir.path, "launch-" + order[0]);
    const mark = serviceReadiness({ weixin: id }, path);
    mark(order[0], true);
    assert.equal(servicesReady(path, process.pid, id), false);
    mark(order[1], true);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(servicesReady(path, process.pid, id), true);
    assert.ok(!existsSync(path + ".new"));
    assert.throws(() => servicesReady(path, process.pid + 1, id), /Unexpected/);
    assert.throws(() => servicesReady(path, process.pid, { ...id, senderId: "other" }), /Unexpected/);
    mark(order[0], false);
    assert.equal(servicesReady(path, process.pid, id), false);
    mark(order[0], true);
    assert.equal(servicesReady(path, process.pid, id), true);
    mark(order[1], false);
    assert.ok(!existsSync(path));
  }
});

test("a pet-only launch will not adopt a marker left by another instance", () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "lulu-ready-"));
  const path = join(dir.path, "old");
  writeFileSync(path, '{"pid":1}', { mode: 0o600 });
  const mark = serviceReadiness({}, path);
  mark("conversation", true);
  assert.throws(() => mark("reminders", true), /Invalid Lulu launch/);
  const fresh = join(dir.path, "new");
  const launch = serviceReadiness({}, fresh);
  launch("conversation", true);
  launch("reminders", true);
  assert.equal(servicesReady(fresh, process.pid), true);
  launch("conversation", false);
});
