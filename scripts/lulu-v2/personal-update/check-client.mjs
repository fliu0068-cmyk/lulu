// Execute the assembled preload against synthetic Electron IPC. No Electron binary is needed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants, accessSync, existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";

const client = resolve(process.argv[2]);
const read = (name) => readFileSync(join(client, name), "utf8");
const manifest = JSON.parse(read("package.json"));
assert.equal(manifest.name, "lulu-personal-client");
assert.equal(manifest.main, "main.js");
execFileSync(process.execPath, ["--check", join(client, manifest.main)]);

const prompt = join(client, "lulu-private-prompt");
if (process.platform === "darwin") accessSync(prompt, constants.X_OK);
else assert.ok(!existsSync(prompt), "unexpected native Mac helper");

const html = read("renderer/index.html");
const files = [...html.matchAll(/(?:src|href)="([^"]+)"/gu)].map((match) => match[1]);
assert.ok(files.some((file) => file.endsWith(".js")), "missing compiled renderer");
for (const file of files) {
  assert.match(file, /^\.\/assets\/[\w.-]+$/u, "expected a local compiled asset");
  assert.ok(statSync(join(client, "renderer", file)).size > 0, "empty renderer asset");
}

const exposed = new Map();
const calls = [];
const electron = {
  contextBridge: { exposeInMainWorld: (key, value) => exposed.set(key, value) },
  ipcRenderer: {
    async invoke(...args) {
      calls.push(args);
      return { ok: true, value: { deviceId: "fixture" } };
    },
  },
};
runInNewContext(read("preload.cjs"), {
  exports: {},
  require(name) {
    assert.equal(name, "electron");
    return electron;
  },
}, { filename: "preload.cjs", timeout: 1000 });
assert.deepEqual([...exposed.keys()], ["luluOwner"]);
const owner = exposed.get("luluOwner");
await owner.read();
assert.equal(calls.length, 1);
assert.equal(calls[0][0], "personal:read");
const identity = await owner.chat(7).identity();
assert.equal(identity.deviceId, "fixture");
assert.deepEqual(JSON.parse(JSON.stringify(calls[1])), ["personal:request", 7, { type: "identity" }]);
assert.equal(calls.length, 2);
console.log("Checked the personal client entry, renderer assets and compiled preload IPC.");
