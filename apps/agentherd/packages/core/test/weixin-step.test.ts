import { mkdtempSync, mkdirSync, rmSync, realpathSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { it, expect } from "vitest";
import { decide } from "../src/pipeline.ts";

it.skipIf(process.platform === "win32")(
  "scopes local Weixin reads and non-overwriting copies, even in assist",
  () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "wx-step-")));
    const cwd = join(home, "weixin-workspace");
    try {
      mkdirSync(cwd);
      mkdirSync(join(home, "Downloads"));
      writeFileSync(join(home, "Downloads", "AdBid.md"), "test");
      symlinkSync(home, join(cwd, "link"));
      const out = "./Lulu_012345abcdef_AdBid.md";
      const cp = "cp -n ~/Downloads/AdBid.md " + out;
      for (const mode of ["observe", "assist"] as const) {
        const check = (command: string, weixinWorkspace = true) =>
          decide(
            {
              id: "sample",
              sessionId: "wx",
              state: "open",
              createdAt: new Date().toISOString(),
              title: command,
              body: command,
              risk: "medium",
              kind: "permission",
              cwd,
              profileId: "pi",
              toolCall: {
                kind: "execute",
                command,
                rawInput: { command },
                paths: [],
                title: command,
              },
            },
            { home, mode, weixinWorkspace, rules: [] },
          ).apply;
        for (const cmd of [
          cp,
          "ls ~/Downloads 2>/dev/null | head -100",
          'find ~/Downloads -maxdepth 3 -iname "*adbid*" 2>/dev/null | head -50',
          "ls -la .",
          'find ~/Downloads -iname "*AdBid*" -o -iname "*adbid*"',
          "head -10 ~/Downloads/AdBid.md",
          "head -n 30 ~/Downloads/AdBid.md",
        ])
          expect(check(cmd), cmd).toBe(true);
        for (const cmd of [
          "cat link",
          "cat ../config.json",
          "ls; rm a",
          "ls $(echo x)",
          "ls /",
          "find . -delete",
          'find . -name "*.pdf" -o -delete',
          "cp ~/Downloads/AdBid.md " + out,
          cp + "x",
          "curl example.com",
          "ls\nrm x",
          "cat ~/Downloads/../config.json",
        ])
          expect(check(cmd), cmd).toBe(false);
        const multiRoot =
          'find ~/Desktop ~/Documents ~/Downloads -maxdepth 3 -newermt "2026-12-15 12:00" ! -newermt "2026-12-17 00:00" -print';
        expect(check(multiRoot)).toBe(false);
        expect(check(multiRoot, false)).toBe(mode === "assist");
        if (mode === "observe") expect(check("ls", false)).toBe(false);
        writeFileSync(join(cwd, out), "old");
        expect(check(cp)).toBe(false);
        rmSync(join(cwd, out));
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);
