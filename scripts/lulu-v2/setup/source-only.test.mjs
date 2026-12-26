import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../../../" + path, import.meta.url), "utf8");
const entryPoints = ["README.md", "README.en.md", "docs/README.md", "docs/lulu-install.md",
  "scripts/lulu-v2/setup/index.html"];

test("Lulu entry points do not send readers to a retired binary", () => {
  for (const path of entryPoints) {
    assert.doesNotMatch(read(path), /lulu\/releases\/(?:latest\/)?download\/|\]\([^)]*\.dmg(?:\.sha256)?\)|下载 Lulu for Mac|Download Lulu for Mac|从同一发行页下载|从 .*下载 Mac 安装包/i, path);
  }
});

test("both home pages lead to source checks and explain the 1.0.4 write risk", () => {
  for (const path of entryPoints.slice(0, 2)) {
    assert.match(read(path), /\]\(docs\/lulu-install.md#从源码验证\)/, path);
    assert.match(read(path), /lulu\/issues\/64\)/, path);
  }
  const guide = read("docs/lulu-install.md");
  assert.match(guide, /^## 从源码验证$/m);
  assert.match(guide, /git rev-parse HEAD/);
  assert.match(guide, /node --test scripts\/lulu-v2\/setup\/\*\.test\.mjs/);
});
