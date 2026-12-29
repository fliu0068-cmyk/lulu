import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";

const workspace = resolve(import.meta.dirname, "../../..");

test("only the ordinary service ships the optional mail adapter", () => {
  const stage = mkdtempSync(join(tmpdir(), "lulu-mail-build-"));
  try {
    symlinkSync(
      join(workspace, "packages/personal-service/node_modules"),
      join(stage, "node_modules"),
      "junction",
    );
    function build(name: string, ...options: string[]) {
      const output = join(stage, name);
      execFileSync(
        process.execPath,
        [join(workspace, "apps/desktop/scripts/build-personal-service.ts"), ...options, output],
        { timeout: 30_000, stdio: "pipe" },
      );
      const sources: string[] = JSON.parse(
        readFileSync(join(output, "modules.json"), "utf8"),
      ).sources;
      return {
        code: readFileSync(join(output, "run.mjs"), "utf8"),
        mail: sources.filter((source) => /\/mail(?:-[\w-]+)?\.ts$/u.test(source)),
      };
    }
    const normal = build("normal");
    const restricted = build("restricted", "--without-mail");
    expect(normal.mail).toContain("packages/personal-service/src/mail.ts");
    expect(normal.mail).toContain("packages/personal-service/src/mail-model.ts");
    expect(normal.code).toContain("interpret_mail");
    expect(restricted.mail).toEqual(["packages/personal-service/src/mail-policy.ts"]);
    const forbidden =
      /interpret_mail|createMailClassifier|PersonalMail|this\.mail\.(?:handle|submit)/u;
    expect(restricted.code.match(forbidden)?.[0]).toBeUndefined();
    // Run both outputs in Node without Vitest's module transforms.
    const check = "check-personal-service-mail.mjs";
    copyFileSync(join(import.meta.dirname, check), join(stage, check));
    execFileSync(process.execPath, [check], { cwd: stage, stdio: "pipe", timeout: 15_000 });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}, 90_000);
