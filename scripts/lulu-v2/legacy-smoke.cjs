// Load the restored synthetic profile before the legacy smoke app opens SQLite.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { app } = require("electron");
const root = process.env.HOME;
assert.match(root, /^\/tmp\/lu-switch-[\w-]+$/);
assert(process.argv.includes("--smoke"));
app.setPath("temp", root);
const create = fs.mkdtempSync;
fs.mkdtempSync = (prefix, ...args) => {
  const dir = create(prefix, ...args);
  if (prefix === path.join(root, "lulu-test-")) {
    fs.mkdtempSync = create;
    if (process.argv.includes("--restore-fixture")) {
      fs.cpSync(path.join(root, "restored"), dir, { recursive: true });
    }
  }
  return dir;
};
require("../../desktop/main.cjs");
