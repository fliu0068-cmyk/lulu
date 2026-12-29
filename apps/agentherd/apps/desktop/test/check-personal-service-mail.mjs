// Run inside the disposable build fixture with Node and the existing pinned dependencies.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import * as normal from "./normal/run.mjs";
import * as restricted from "./restricted/run.mjs";

assert.equal(typeof normal.createMailClassifier, "function");
assert.deepEqual(
  Object.keys(restricted),
  Object.keys(normal).filter((k) => k !== "createMailClassifier"),
);
assert.throws(
  () => new restricted.PersonalService({ path: ":memory:", mail: {} }),
  /Mail is disabled/,
);
const account = { owner: "fixture", sender: "owner", bot: "test", generation: 1 };
const policy = { zone: "UTC", enable: ["mail"] };
const binding = normal.profileBinding(account);
writeFileSync("capabilities.json", JSON.stringify({ ...policy, binding, version: 1 }), {
  flag: "wx",
  mode: 0o600,
});
const offline = () => assert.fail("unexpected adapter call");
const adapters = {
  mail: { send: offline, classify: offline, contacts: offline, account: offline },
};
const select = (api) => api.managedCapabilities(process.cwd(), account, {}, adapters);
assert.equal(select(normal).allows("mail"), true);
assert.throws(() => select(restricted), /invalid capability selection/);
for (const api of [normal, restricted]) assert.throws(() => api.checkProfileRequest(policy));

const service = new restricted.PersonalService({ path: ":memory:" });
try {
  const owner = account.owner;
  const message = service.inbox.desktop(owner, "request", "通过后发给王老师");
  service.inbox.resolve(owner, message.seq, "unrelated");
  const id = service.actions.prepare(owner, {
    source: message.id,
    step: "mail:body",
    object: "draft",
    version: 1,
    target: "recipient",
    mandate: "request",
    revision: 1,
  });
  const pause = service.inbox.desktop(owner, "pause", "给王老师的那封邮件先暂停一下。");
  service.inbox.resolve(owner, pause.seq, "unrelated");
  assert.equal(service.actions.pauseReason(owner, id), "specific instruction unresolved");
} finally {
  service.close();
}
