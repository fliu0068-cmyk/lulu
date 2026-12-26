// E2E-LULU-FILE-SCOPE. Real files in a disposable directory on macOS.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { filePlanner } from "../src/scoped-files.ts";

describe.runIf(process.platform === "darwin")("scoped file operations", () => {
  let base: string, helper: string;
  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "lulu-archive-")));
    helper = join(base, "LuluFiles");
    execFileSync("xcrun", [
      "swiftc",
      fileURLToPath(new URL("../../../apps/desktop/native/LuluFiles.swift", import.meta.url)),
      "-o",
      helper,
    ]);
  }, 90000);
  afterAll(() => {
    if (base) rmSync(base, { recursive: true, force: true });
  });
  function setup() {
    const dir = mkdtempSync(join(base, "pair-")),
      src = join(dir, "A reports"),
      dst = join(dir, "B reports"),
      other = join(dir, "B reports 2");
    for (const name of [src, dst, other]) mkdirSync(name);
    const plan = filePlanner(helper);
    const text = "按月归档「" + src + "」到「" + dst + "」";
    const signal = new AbortController().signal;
    return { src, dst, other, text, plan, signal };
  }
  const read = (p: string) => readFileSync(p, "utf8");
  async function comparison() {
    const { src, dst, other, plan, signal } = setup();
    const folder = join(src, "docs");
    mkdirSync(folder);
    const target = join(folder, "copy.md");
    const reference = join(dst, "draft.txt");
    writeFileSync(target, "same\n");
    writeFileSync(reference, "same\n");
    const project = { root: src, identity: await plan.projectIdentity!(src) };
    let allowed = true;
    const prepare = (file = reference) => plan.compareText!(project, target, file, () => allowed);
    return {
      src,
      dst,
      other,
      target,
      reference,
      prepare,
      signal,
      revoke: () => {
        allowed = false;
      },
    };
  }
  it("compares bytes only after consent and returns no text", async () => {
    const f = await comparison();
    expect(await (await f.prepare())(f.signal)).toBe("same");
    writeFileSync(f.reference, "same\r\n");
    expect(await (await f.prepare())(f.signal)).toBe("different");
    for (const bytes of [Buffer.of(0xff), Buffer.of(0)]) {
      writeFileSync(f.reference, bytes);
      // The metadata-only offer is allowed. No contents are decoded until execution.
      const run = await f.prepare();
      await expect(run(f.signal)).rejects.toThrow();
      expect(readFileSync(f.reference)).toEqual(bytes);
    }
    expect(read(f.target)).toBe("same\n");
  });
  it.each(["root", "parent", "target", "reference", "rule", "abort"])(
    "rejects a changed comparison after preparation: %s",
    async (change) => {
      const f = await comparison();
      const run = await f.prepare();
      const controller = new AbortController();
      if (change === "abort") controller.abort();
      if (change === "rule") f.revoke();
      if (change === "root") {
        renameSync(f.src, f.src + "-old");
        mkdirSync(f.src);
        renameSync(join(f.src + "-old", "docs"), join(f.src, "docs"));
      }
      if (change === "parent") {
        renameSync(f.dst, f.dst + "-old");
        mkdirSync(f.dst);
        renameSync(join(f.dst + "-old", "draft.txt"), f.reference);
      }
      if (change === "target") writeFileSync(f.target, "changed");
      if (change === "reference") {
        renameSync(f.reference, f.reference + "-old");
        writeFileSync(f.reference, "same\n");
      }
      await expect(run(controller.signal)).rejects.toThrow();
      expect(read(f.target)).toBe(change === "target" ? "changed" : "same\n");
      expect(read(f.reference)).toBe("same\n");
    },
  );
  it("refuses links, hidden or sensitive names, oversized inputs and references inside the project", async () => {
    const f = await comparison();
    const linked = join(f.other, "link.md");
    symlinkSync(f.reference, linked);
    const alias = join(f.other, "design");
    symlinkSync(f.dst, alias);
    for (const path of [linked, join(alias, "draft.txt"), f.target])
      await expect(f.prepare(path)).rejects.toThrow();
    for (const name of [".title.md", "token.txt", "AGENTS.md", "draft.sh", "密码.txt"]) {
      const path = join(f.other, name);
      writeFileSync(path, "placeholder");
      await expect(f.prepare(path)).rejects.toThrow();
    }
    linkSync(f.reference, join(f.other, "hard.md"));
    await expect(f.prepare()).rejects.toThrow();
    const large = join(f.other, "large.md");
    writeFileSync(large, Buffer.alloc(1024 * 1024 + 1, 65));
    await expect(f.prepare(large)).rejects.toThrow();
    expect(read(f.target)).toBe("same\n");
  });
  it("retains the first completed move and starts no more after revocation", async () => {
    const { src, dst, plan, text } = setup();
    const stop = new AbortController();
    for (const file of ["2026-04-A.pdf", "2026-04-B.pdf", "2026-04-C.pdf"])
      writeFileSync(join(src, file), file);
    const moved = join(dst, "2026-04");
    const grant = await plan(text, () => {
      if (existsSync(moved) && readdirSync(moved).length === 1) stop.abort();
      return true;
    });
    const summary = await grant.execute("folders", stop.signal);
    expect(summary).toContain("完成 1 份");
    expect(summary).toContain("已停止");
    expect(readdirSync(src)).toHaveLength(2);
    expect(readdirSync(moved)).toHaveLength(1);
    for (const dir of [src, moved])
      for (const file of readdirSync(dir)) expect(read(join(dir, file))).toBe(file);
  });
  const edit = (file: string, old = "旧标题", replacement = "新版标题") =>
    `修改文案「${file}」把「${old}」改为「${replacement}」`;
  it("binds the enclosing project even when the original parent and file move into a replacement root", async () => {
    const { src, plan, signal } = setup();
    const docs = join(src, "docs");
    mkdirSync(docs);
    const file = join(docs, "title.md");
    writeFileSync(file, "旧标题");
    const identity = await plan.projectIdentity?.(src);
    if (!identity) throw Error("missing project identity");
    const pending = await plan(edit(file), () => true, { root: src, identity });
    const old = src + " old";
    renameSync(src, old);
    mkdirSync(src);
    renameSync(join(old, "docs"), docs);
    expect(await pending.execute("step", signal)).toContain("未修改");
    expect(read(file)).toBe("旧标题");
    expect(readdirSync(docs)).toEqual(["title.md"]);
  });

  it("limits a project grant to owned text below the verified root, including direct children", async () => {
    const { src, dst, plan, text, signal } = setup();
    const identity = await plan.projectIdentity?.(src);
    if (!identity) throw Error("missing project identity");
    const scope = { root: src, identity };
    const safe = join(src, "介绍.txt");
    writeFileSync(safe, "旧标题");
    const pending = await plan(edit(safe), () => true, scope);
    expect(await pending.execute("step", signal)).toContain("已修改 1 处");
    expect(read(safe)).toBe("新版标题");
    for (const name of [
      "secrets.txt",
      "api-key.md",
      "AGENTS.md",
      "部署密码.txt",
      ".env.txt",
      "workflow.instructions.md",
    ]) {
      const file = join(src, name);
      writeFileSync(file, "旧标题");
      await expect(plan(edit(file), () => true, scope)).rejects.toThrow();
      expect(read(file)).toBe("旧标题");
    }
    const alias = join(src, "alias.txt");
    const outside = join(dst, "outside.md");
    writeFileSync(outside, "旧标题");
    linkSync(outside, alias);
    const symbolic = join(src, "symbolic.md");
    symlinkSync(outside, symbolic);
    for (const file of [alias, symbolic, outside])
      await expect(plan(edit(file), () => true, scope)).rejects.toThrow();
    const folderLink = join(src, "nested");
    symlinkSync(dst, folderLink);
    await expect(plan.projectIdentity?.(folderLink)).rejects.toThrow();
    await expect(plan(edit(join(folderLink, "outside.md")), () => true, scope)).rejects.toThrow();
    await expect(plan(text, () => true, scope)).rejects.toThrow();
    expect(read(outside)).toBe("旧标题");
  });
  it("applies at most one of two concurrent edits to the same approved version", async () => {
    const { src, plan, signal } = setup();
    const file = join(src, "draft.txt");
    writeFileSync(file, "旧标题");
    const plans = await Promise.all(
      ["甲", "乙"].map((value) => plan(edit(file, "旧标题", value), () => true)),
    );
    const results = await Promise.all(plans.map((grant) => grant.execute("step", signal)));
    expect(results.filter((text) => text.includes("已修改 1 处"))).toHaveLength(1);
    expect(results.filter((text) => text.includes("未修改"))).toHaveLength(1);
    expect(["甲", "乙"]).toContain(read(file));
    expect(readdirSync(src)).toEqual(["draft.txt"]);
  });
  it("edits only the named Markdown file, preserving surrounding bytes and file permissions", async () => {
    const { src, other, plan, signal } = setup();
    const target = join(src, "产品 说明.md");
    const neighbor = join(other, "产品 说明.md");
    const content = "\uFEFF# 旧标题\r\n\r\n未展示的正文\r\n";
    writeFileSync(target, content, { mode: 0o600 });
    writeFileSync(neighbor, content);
    const grant = await plan(edit(target), () => true);
    expect(grant.modes).toEqual(["step"]);
    expect(grant.revise).toBeUndefined();
    expect(grant.roots.map((r) => r.path)).toEqual([target]);
    expect(grant.step).toContain("旧标题");
    expect(grant.step).toContain("新版标题");
    expect(JSON.stringify(grant)).not.toContain("未展示的正文");
    expect(read(target)).toBe(content);
    const result = await grant.execute("step", signal);
    expect(result).toContain("已修改 1 处");
    expect(result).not.toContain("未展示的正文");
    expect(read(target)).toBe(content.replace("旧标题", "新版标题"));
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(read(neighbor)).toBe(content);
    expect(readdirSync(src)).toEqual(["产品 说明.md"]);
  });
  it.each(["changed", "replaced", "parent", "symlink", "hardlink"])(
    "refuses an edit after the approved object has %s",
    async (change) => {
      const { src, other, plan, signal } = setup();
      const target = join(src, "copy.txt");
      const privateFile = join(other, "other.txt");
      writeFileSync(target, "旧标题\nA");
      writeFileSync(privateFile, "旧标题\nB");
      const grant = await plan(edit(target), () => true);
      if (change === "changed") writeFileSync(target, "旧标题\nC");
      if (change === "parent") {
        renameSync(src, `${src} old`);
        mkdirSync(src);
        writeFileSync(target, "旧标题\nD");
      }
      if (change === "replaced" || change === "symlink") {
        renameSync(target, join(src, "old"));
        if (change === "symlink") symlinkSync(privateFile, target);
        else writeFileSync(target, "旧标题\nA");
      }
      if (change === "hardlink") linkSync(target, join(other, "link.txt"));
      const before = read(target);
      expect(await grant.execute("step", signal)).toContain("未修改");
      expect(read(target)).toBe(before);
      expect(read(privateFile)).toBe("旧标题\nB");
    },
  );
  it.each([
    ["no match", "保持原样", "旧标题"],
    ["repeated match", "旧标题 / 旧标题", "旧标题"],
    ["overlapping matches", "aaa", "aa"],
    ["binary", "旧标题\0", "旧标题"],
    ["invalid UTF-8", Buffer.from([0xff, 0x61]), "a"],
  ] as const)("does not guess for %s", async (_, value, old) => {
    const { src, plan, signal } = setup();
    const file = join(src, "文案.txt");
    writeFileSync(file, value);
    const grant = await plan(edit(file, old), () => true);
    expect(await grant.execute("step", signal)).toContain("未修改");
    expect(readFileSync(file)).toEqual(Buffer.from(value));
    expect(readdirSync(src)).toEqual(["文案.txt"]);
  });
  it("does not offer missing, linked, oversized, executable or configuration targets", async () => {
    const { src, other, plan } = setup();
    const file = join(src, "文案.txt");
    writeFileSync(file, "旧标题");
    symlinkSync(file, join(src, "alias.txt"));
    symlinkSync(src, join(other, "linked"));
    writeFileSync(join(src, "large.txt"), Buffer.alloc(1024 * 1024 + 1));
    writeFileSync(join(src, "run.txt"), "旧标题", { mode: 0o700 });
    for (const name of ["AGENTS.md", "CLAUDE.md", "SKILL.md", "copy.js", ".secret.txt"])
      writeFileSync(join(src, name), "旧标题");
    for (const name of readdirSync(src)
      .filter((name) => name !== "文案.txt")
      .concat("missing.txt"))
      await expect(plan(edit(join(src, name)), () => true)).rejects.toThrow();
    await expect(plan(edit(join(other, "linked", "文案.txt")), () => true)).rejects.toThrow();
    await expect(plan(edit(file), (paths) => !paths.includes(file))).rejects.toThrow();
    await expect(plan(edit(file, "旧标题", "旧标题"), () => true)).rejects.toThrow();
    linkSync(file, join(other, "hard.txt"));
    await expect(plan(edit(file), () => true)).rejects.toThrow();
    expect(read(file)).toBe("旧标题");
  });
  it("rechecks cancellation and rules, and cannot switch from an archive to an edit", async () => {
    const { src, plan, signal, text } = setup();
    const file = join(src, "note.txt");
    writeFileSync(file, "旧标题");
    let allowed = true;
    const grant = await plan(edit(file), () => allowed);
    const archive = await plan(text, () => true);
    await expect(archive.revise?.(edit(file))).rejects.toThrow();
    await grant.execute("folders", signal);
    await grant.execute("step", AbortSignal.abort());
    allowed = false;
    await grant.execute("step", signal);
    expect(read(file)).toBe("旧标题");
  });
  it("uses only the revised list, in order, and names the source of a conflict", async () => {
    const { src, dst, other, plan, text, signal } = setup();
    const removed = src + " old";
    mkdirSync(removed);
    const shared = "2026-05-report.docx";
    for (const dir of [src, other, removed]) writeFileSync(join(dir, shared), dir);
    writeFileSync(join(src, "2026-06.pdf"), "independent");
    const checked: string[] = [];
    const original = await plan(text.replace(src, removed), (paths) => {
      checked.push(...paths);
      return true;
    });
    checked.length = 0;
    const grant = await original.revise?.(`「${other}」、「${src}」到「${dst}」`);
    if (!grant) throw Error("missing replacement");
    expect(grant.roots.map((r) => [r.path, r.recursive])).toEqual([
      [other, false],
      [src, false],
      [dst, true],
    ]);
    expect(await grant.execute("folders", signal)).toMatch(
      /完成 2 份，跳过 1 份。\n来源 2 · 2026-05-report.docx · 目标同名/,
    );
    expect(read(join(dst, "2026-05", shared))).toBe(other);
    expect(read(join(src, shared))).toBe(src);
    expect(read(join(dst, "2026-06", "2026-06.pdf"))).toBe("independent");
    expect(checked.some((p) => p.startsWith(removed))).toBe(false);
    expect(read(join(removed, shared))).toBe(removed);
  });
  it("counts all listed sources for one step and never moves a file", async () => {
    const { src, dst, other, plan, signal } = setup();
    for (const dir of [src, other]) writeFileSync(join(dir, "2026-04.pdf"), dir);
    const grant = await plan(`按月份归档「${src}」、 「${other}」到「${dst}」`, () => true);
    expect(grant.step).toContain("统计");
    expect(await grant.execute("step", signal)).toContain("2 项");
    for (const dir of [src, other]) expect(read(join(dir, "2026-04.pdf"))).toBe(dir);
    expect(readdirSync(dst)).toEqual([]);
  });
  it("keeps the named first step when the owner adjusts only the folders", async () => {
    const { src, dst, other, plan, text, signal } = setup();
    const target = join(dst, "new archive");
    mkdirSync(target);
    writeFileSync(join(other, "2026-03.pdf"), "kept");
    const original = await plan(`${text}，先建 2026-03`, () => true);
    const revised = await original.revise?.(`「${src}」、「${other}」到「${target}」`);
    if (!revised) throw Error("missing replacement");
    expect(revised.step).toContain(join(target, "2026-03"));
    expect(await revised.execute("step", signal)).toContain("已创建");
    expect(readdirSync(dst)).toEqual(["new archive"]);
    expect(readdirSync(join(target, "2026-03"))).toEqual([]);
    expect(read(join(other, "2026-03.pdf"))).toBe("kept");
  });
  it("accepts eight named sources and rejects a ninth without dropping it silently", async () => {
    const { src, dst, plan } = setup();
    const names = Array.from({ length: 9 }, (_, i) => {
      const dir = join(src, String(i));
      mkdirSync(dir);
      return `「${dir}」`;
    });
    const request = (n: number) => `按月归档${names.slice(0, n).join("、")}到「${dst}」`;
    expect((await plan(request(8), () => true)).roots).toHaveLength(9);
    await expect(plan(request(9), () => true)).rejects.toThrow();
    expect(readdirSync(dst)).toEqual([]);
  });
  it("rejects overlapping, unverified or denied sources before issuing a card", async () => {
    const { src, dst, other, plan } = setup();
    const nested = join(src, "nested");
    mkdirSync(nested);
    const alias = join(other, "alias");
    symlinkSync(src, alias);
    for (const invalid of [src, dst, nested, alias, other + "/missing"]) {
      await expect(
        plan(`按月归档「${src}」、「${invalid}」到「${dst}」`, () => true),
      ).rejects.toThrow();
    }
    await expect(
      plan(`按月归档「${src}」、「${other}」到「${dst}」`, (paths) => !paths.includes(other)),
    ).rejects.toThrow();
    expect(readdirSync(dst)).toEqual([]);
  });
  it("skips a replaced source without treating it as empty or blocking an independent one", async () => {
    const { src, dst, other, plan, signal } = setup();
    const file = "2026-03.pdf";
    writeFileSync(join(other, file), "safe");
    const grant = await plan(`按月归档「${src}」、「${other}」到「${dst}」`, () => true);
    renameSync(src, src + " old");
    mkdirSync(src);
    writeFileSync(join(src, file), "replacement");
    const result = await grant.execute("folders", signal);
    expect(result).toContain("完成 1 份");
    expect(result).toMatch(/来源 1.*无法检查/);
    expect(read(join(dst, "2026-03", file))).toBe("safe");
    expect(read(join(src, file))).toBe("replacement");
  });
  it("applies the 200-match ceiling across roots before moving the first file", async () => {
    const { src, dst, other, plan, signal } = setup();
    for (let i = 0; i <= 200; i++)
      writeFileSync(join(i % 2 ? src : other, `2026-03-${i}.pdf`), "x");
    const grant = await plan(`按月归档「${src}」、「${other}」到「${dst}」`, () => true);
    expect(await grant.execute("folders", signal)).toContain("超过检查上限");
    expect(readdirSync(dst)).toEqual([]);
    expect(readdirSync(src)).toHaveLength(100);
    expect(readdirSync(other)).toHaveLength(101);
  });
  it("shares the 10,000-entry scan limit even for non-matching names", async () => {
    const { src, dst, other, plan, signal } = setup();
    writeFileSync(join(src, "2026-03.pdf"), "kept");
    for (let i = 0; i < 10000; i++) writeFileSync(join(i % 2 ? src : other, String(i)), "");
    const grant = await plan(`按月归档「${src}」、「${other}」到「${dst}」`, () => true);
    expect(await grant.execute("folders", signal)).toContain("超过检查上限");
    expect(read(join(src, "2026-03.pdf"))).toBe("kept");
    expect(readdirSync(dst)).toEqual([]);
  }, 15000);
  it("moves two files, preserves both April files byte for byte and ignores unrelated names", async () => {
    const { src, dst, plan, text, signal } = setup();
    for (const month of ["03", "04", "05"])
      writeFileSync(join(src, "2026-" + month + "-报告.pdf"), "source " + month);
    writeFileSync(join(src, "2026-00-secret.pdf"), "not a report");
    writeFileSync(join(src, "2026-03.sh"), "script");
    mkdirSync(join(dst, "2026-04"));
    const april = join(dst, "2026-04", "2026-04-报告.pdf");
    writeFileSync(april, "original");
    const grant = await plan(text, () => true);
    expect(readdirSync(src)).toHaveLength(5);
    expect(await grant.execute("folders", signal)).toMatch(
      /完成 2 份，跳过 1 份。\n2026-04-报告.pdf · 目标同名/,
    );
    expect(read(april)).toBe("original");
    expect(read(join(src, "2026-04-报告.pdf"))).toBe("source 04");
    for (const month of ["03", "05"]) {
      const filename = "2026-" + month + "-报告.pdf";
      expect(read(join(dst, "2026-" + month, filename))).toBe("source " + month);
      expect(existsSync(join(src, filename))).toBe(false);
    }
    expect(readdirSync(src)).toHaveLength(3);
  });
  it("skips symlinks, hardlinks and linked month folders, preserving independent work", async () => {
    const { src, dst, other, plan, text, signal } = setup();
    writeFileSync(join(other, "private"), "private");
    symlinkSync(join(other, "private"), join(src, "2026-03-link.pdf"));
    linkSync(join(other, "private"), join(src, "2026-02-hard.pdf"));
    symlinkSync(other, join(dst, "2026-04"));
    writeFileSync(join(src, "2026-04.Docx"), "unsafe destination");
    writeFileSync(join(src, "2026-05.Docx"), "safe");
    const grant = await plan(text, () => true);
    expect(await grant.execute("folders", signal)).toContain("完成 1 份，跳过 3 份");
    expect(read(join(dst, "2026-05", "2026-05.Docx"))).toBe("safe");
    expect(readdirSync(other)).toEqual(["private"]);
    expect(read(join(other, "private"))).toBe("private");
    expect(readdirSync(src)).toHaveLength(3);
  });
  it.each(["src", "dst"])(
    "rejects an ordinary directory replacing the approved %s",
    async (which) => {
      const { src, dst, plan, text, signal } = setup();
      writeFileSync(join(src, "2026-02.pdf"), "original");
      const grant = await plan(text, () => true);
      const old = which === "src" ? src : dst;
      renameSync(old, old + "-previous");
      mkdirSync(old);
      if (which === "src") writeFileSync(join(src, "2026-02.pdf"), "replaced");
      expect(await grant.execute("folders", signal)).toMatch(/变化|无法检查/);
      expect(readdirSync(dst)).toHaveLength(0);
      expect(read(join(src, "2026-02.pdf"))).toBe(which === "src" ? "replaced" : "original");
    },
  );
  it("a single step creates only the exact month folder", async () => {
    const { src, dst, plan, text, signal } = setup();
    writeFileSync(join(src, "2026-03.pdf"), "source");
    const grant = await plan(text + "，先建 2026-04", () => true);
    expect(grant.step).toContain(join(dst, "2026-04"));
    expect(await grant.execute("step", signal)).toContain("已创建");
    expect(readdirSync(dst)).toEqual(["2026-04"]);
    expect(read(join(src, "2026-03.pdf"))).toBe("source");
  });
  it("two simultaneous requests never replace each other's target", async () => {
    const { src, dst, other, plan, text, signal } = setup();
    const name = "2026-01-report.docx";
    writeFileSync(join(src, name), "one");
    writeFileSync(join(other, name), "two");
    const a = await plan(text, () => true),
      b = await plan(text.replace(src, other), () => true);
    const replies = await Promise.all([a.execute("folders", signal), b.execute("folders", signal)]);
    expect(replies.filter((t) => t.includes("目标同名"))).toHaveLength(1);
    const kept = [src, other].filter((d) => existsSync(join(d, name)));
    expect(kept).toHaveLength(1);
    expect(new Set([read(join(dst, "2026-01", name)), read(join(kept[0] ?? "", name))])).toEqual(
      new Set(["one", "two"]),
    );
  });
  it("checks the binding and rules before each action and rejects aliased roots", async () => {
    const { src, dst, other, plan, text, signal } = setup();
    let allowed = true;
    const grant = await plan(text, () => allowed);
    allowed = false;
    expect(await grant.execute("folders", signal)).toContain("失效");
    await expect(plan(text, () => false)).rejects.toThrow();
    symlinkSync(src, join(other, "linked"));
    await expect(plan(text.replace(src, join(other, "linked")), () => true)).rejects.toThrow();
    await expect(plan(text.replace(src, src + "/../B reports 2"), () => true)).rejects.toThrow();
    expect(readdirSync(dst)).toHaveLength(0);
  });
});
