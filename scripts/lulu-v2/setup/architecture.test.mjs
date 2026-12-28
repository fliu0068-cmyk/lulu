import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openState } from "../weixin/bridge.mjs";

test("the normal desktop package keeps its one legacy listener and excludes the personal service", () => {
  const modules = readdirSync(new URL("../weixin/", import.meta.url))
    .filter(name => name.endsWith(".mjs") && !name.endsWith(".test.mjs")).sort();
  const legacy = ["bridge.mjs", "media.mjs", "native-channel.mjs", "spoken-decisions.mjs", "transport.mjs", "window-request.mjs"];
  assert.deepEqual(modules, [...legacy, "personal-channel.mjs"].sort());
  const packageScript = readFileSync(new URL("./package.sh", import.meta.url), "utf8");
  const copied = packageScript.match(/^cp scripts\/lulu-v2\/weixin\/\{([^}]+)\}\.mjs /mu);
  assert.deepEqual(copied?.[1].split(",").map((name) => name + ".mjs").sort(), legacy);
  assert.doesNotMatch(packageScript, /weixin\/(?:personal|\*)/u);
  for (const path of ["../weixin-supervisor/listener.mjs", "../../../desktop/main.cjs",
    "../../../src/mini_harness/lulu/service.py"]) {
    assert.equal(existsSync(new URL(path, import.meta.url)), false, path);
  }
});

test("upgrade preserves the original cursor and deduplication without resuming phone watches", t => {
  const root = mkdtempSync(join(tmpdir(), "lulu-upgrade-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "channel.sqlite");
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE binding(id INTEGER PRIMARY KEY,auth TEXT,cursor TEXT,since INTEGER);
    INSERT INTO binding VALUES(1,'{"owner":"fixture","bot":"test"}','prior',123);
    CREATE TABLE seen(id TEXT PRIMARY KEY,at INTEGER);
    INSERT INTO seen VALUES('previous',123);
    CREATE TABLE watches(home TEXT,n INTEGER,payload TEXT);
    INSERT INTO watches VALUES('old',1,'not executable');
  `);
  db.close();
  const store = openState(root);
  try {
    assert.equal(store.get().cursor, "prior");
    assert.equal(store.claim("previous", 124), false);
    assert.equal(store.pendingWatches, undefined);
    assert.throws(() => store.bind({owner:"changed"}, 456));
    assert.throws(() => openState(root));
    store.advance("next", 125);
  } finally { store.close(); }
  const saved = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(saved.prepare("SELECT cursor FROM binding").get().cursor, "next");
    assert.equal(saved.prepare("SELECT payload FROM watches").get().payload, "not executable");
  } finally { saved.close(); }
});
