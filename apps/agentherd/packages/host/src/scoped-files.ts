// A bounded host executor. No agent, shell, workspace copy or file contents
// participate in the grant. Preparation only identifies owner-named roots.
import { execFile } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { GrantPlan, PrepareGrant, ProjectRoot, ScopeCheck } from "@agentherd/core";
import { redact } from "@agentherd/rules";

const run = promisify(execFile);
const packaged = fileURLToPath(new URL("../../../../trial/LuluFiles", import.meta.url));
const reasons: Record<string, string> = {
  conflict: "目标同名，保留两份原文件",
  changed: "目录或文件已变化",
  unsafe: "链接、硬链接或对象不安全",
  unsupported: "目录不可用或含链接",
  volume: "跨卷移动未启用，保留原件",
  denied: "权限不足，请在 Mac 上复查",
  missing: "文件或目录不存在",
  rule: "权限或规则已变化",
};
function protectedText(file: string) {
  return (
    /(?:^|[/._ -])(?:passwords?|secrets?|credentials?|tokens?|private[-_ ]?key|api[-_ ]?key|id_rsa|passwd|instructions)(?:[/._ -]|$)/iu.test(
      file,
    ) || /(?:密码|密钥|口令|凭据|令牌)/u.test(file)
  );
}
function root(path: string | undefined): string {
  if (
    !path?.startsWith("/") ||
    path.length > 700 ||
    /[\p{C}\p{Zl}\p{Zp}「」]/u.test(path) ||
    path
      .slice(1)
      .split("/")
      .some((v) => !v || v.startsWith(".") || v.trim() !== v)
  )
    throw Error("Use an explicit absolute directory without links or dot components");
  return path;
}
function inventory(value: string, remaining: number) {
  const batch: unknown = JSON.parse(value);
  if (
    !batch ||
    typeof batch !== "object" ||
    !("checked" in batch) ||
    typeof batch.checked !== "number" ||
    !Number.isInteger(batch.checked) ||
    batch.checked > remaining ||
    !("files" in batch) ||
    !Array.isArray(batch.files) ||
    batch.files.length > batch.checked ||
    batch.files.length > 200
  )
    throw Error("Invalid inventory");
  const files = batch.files.map((entry: unknown) => {
    if (
      !entry ||
      typeof entry !== "object" ||
      !("id" in entry) ||
      typeof entry.id !== "string" ||
      !("name" in entry) ||
      typeof entry.name !== "string" ||
      !/^\d{4}-(?:0[1-9]|1[0-2])(?:[ _-][^/\p{C}\p{Zl}\p{Zp}]*)?\.(?:pdf|docx|xlsx|pptx)$/iu.test(
        entry.name,
      )
    )
      throw Error("Invalid candidate");
    return { id: entry.id, name: entry.name };
  });
  return { checked: batch.checked, files };
}
function report(done: number, skipped: string[], notes: string[]) {
  const summary = [`完成 ${done} 份，跳过 ${skipped.length} 份。`, ...notes];
  for (const reason of skipped) {
    if (summary.join("\n").length + reason.length > 2400) {
      summary.push("其余跳过项请在原目录核对。");
      break;
    }
    summary.push(reason);
  }
  return summary.join("\n");
}

export function filePlanner(helper: string): PrepareGrant {
  async function invoke(args: string[], signal?: AbortSignal, input?: string) {
    const request = run(helper, args, {
      ...(signal ? { signal } : {}),
      timeout: 10000,
      maxBuffer: 512 * 1024,
      env: { PATH: "/usr/bin:/bin" },
    });
    // Text is sent over a pipe, never through argv or a shell.
    if (input !== undefined) request.child.stdin?.on("error", () => {}).end(input);
    return (await request).stdout.trim();
  }
  async function textInfo(dir: string, name: string) {
    const info = await invoke(["edit-info", dir, name]);
    if (!/^-?\d+:\d+:\d+:\d+\|-?\d+(?::\d+){8}$/.test(info)) throw Error("Cannot verify text file");
    return info;
  }
  async function prepareEdit(
    text: string,
    check: ScopeCheck,
    project?: ProjectRoot,
  ): Promise<GrantPlan> {
    const match =
      /^修改文案\s*「([^「」]+)」\s*把\s*「([^「」]+)」\s*改为\s*「([^「」]+)」[。.]?$/u.exec(text);
    const file = root(match?.[1]),
      dir = dirname(file),
      name = basename(file);
    const old = match?.[2],
      replacement = match?.[3];
    const paths = [dir, file];
    if (
      project &&
      (!file.startsWith(root(project.root) + "/") ||
        !/^-?\d+:\d+:\d+:\d+$/.test(project.identity) ||
        protectedText(file))
    )
      throw Error("Ineligible project file");
    if (
      !old?.trim() ||
      !replacement?.trim() ||
      old.normalize() === replacement.normalize() ||
      [old, replacement].some(
        (s) => /[\p{C}\p{Zl}\p{Zp}]/u.test(s) || Buffer.byteLength(s) > 2048,
      ) ||
      redact(text) !== text ||
      dir === "/" ||
      !/\.(?:md|txt)$/i.test(name) ||
      /^(?:agents|claude|skill|gemini)\.md$/i.test(name) ||
      !check(paths)
    )
      throw Error("Use a single explicit text replacement");
    const info = await textInfo(dir, name);
    const [parent, version] = info.split("|");
    if (!parent || !version || !check(paths)) throw Error("Cannot verify edit target");
    const unchanged = (summary: string) => ({ changed: false, summary });
    const edit = async (signal: AbortSignal) => {
      if (signal.aborted || !check(paths) || signal.aborted)
        return unchanged("授权已失效，未修改。");
      // Revoke before the next operation. Do not interrupt an in-flight swap.
      const state = await invoke(
        project
          ? ["project-edit", dir, name, parent, version, project.root, project.identity]
          : ["edit", dir, name, parent, version],
        undefined,
        JSON.stringify([old, replacement]),
      );
      if (state === "edited") return { changed: true, summary: `已修改 1 处并核对结果。\n${file}` };
      if (state === "busy") return unchanged("文件正在被其他操作使用，未修改。");
      if (state === "no-match") return unchanged("找不到指定原文，未修改。");
      if (state === "ambiguous") return unchanged("原文出现多次，未修改。请提供更长且唯一的原文。");
      if (state === "invalid-text") return unchanged("无法确认为 UTF-8 纯文本，未修改。");
      if (state === "limit") return unchanged("替换后超过 1 MiB，未修改。");
      if (state === "staging") return unchanged("无法安全保存替换内容，未修改。");
      if (Object.hasOwn(reasons, state)) return unchanged(`${reasons[state]}，未修改。`);
      if (/^check:\.lulu-edit-[0-9A-F-]{36}$/.test(state))
        return unchanged(
          `无法核实修改结果，未自动重试。请检查原文件和同目录临时文件 ${state.slice(6)}。`,
        );
      throw Error("Unknown edit result");
    };
    return {
      ...(project ? { project, edit } : {}),
      title: "修改一处文案",
      detail:
        "仅处理下列已有的 UTF-8 文本文件（最多 1 MiB）。原文须恰好出现一次。文件有变化就停止。会在同目录临时复制并核对后替换。",
      step: `把「${old}」改为「${replacement}」。`,
      roots: [{ path: file, use: "仅核对并修改这个文件", recursive: false, file: true }],
      modes: ["step"],
      async execute(mode, signal) {
        if (mode !== "step") return "授权已失效，未修改。";
        return (await edit(signal)).summary;
      },
    };
  }
  async function prepare(
    text: string,
    check: ScopeCheck,
    previousMonth?: string,
  ): Promise<GrantPlan> {
    const match =
      /^按月份?归档\s*(「[^「」]+」(?:\s*、\s*「[^「」]+」){0,7})\s*到\s*「([^「」]+)」(?:[，,]\s*先建\s*(\d{4}-(?:0[1-9]|1[0-2])))?[。.]?$/u.exec(
        text,
      );
    if (!match?.[1]) throw Error("Expected explicit archive roots");
    const sources = Array.from(match[1].matchAll(/「([^「」]+)」/gu), (m) => root(m[1]));
    const dst = root(match[2]),
      first = match[3] ?? previousMonth;
    const paths = [...sources, dst];
    const normalized = paths.map((p) => p.normalize());
    if (
      normalized.some((p, i) =>
        normalized.some((q, j) => i !== j && (p === q || p.startsWith(`${q}/`))),
      ) ||
      !check(paths)
    )
      throw Error("Invalid roots");
    const roots = await Promise.all(
      paths.map(async (path) => ({ path, id: await invoke(["identity", path]) })),
    );
    const identities = roots.map((r) => r.id);
    const destinationId = identities.at(-1);
    if (
      !destinationId ||
      !identities.every((v) => /^-?\d+:\d+:\d+:\d+$/.test(v)) ||
      new Set(identities).size !== paths.length ||
      !check(paths)
    )
      throw Error("Unverified root identity");
    const inputs = roots.slice(0, -1).map((source, i) => ({
      ...source,
      label: sources.length > 1 ? `来源 ${i + 1}` : "来源",
    }));
    return {
      title: "按月份归档报告",
      detail:
        "只移动来源顶层以 YYYY-MM 开头、月份后接空格、短横线、下划线或扩展名的 PDF、DOCX、XLSX、PPTX。按来源顺序归档，按文件名月份建目录。同名、链接和跨卷文件跳过，不覆盖。所有来源合计最多检查 1 万项、匹配 200 份，超限不移动。",
      roots: [
        ...inputs.map(({ path, label }) => ({
          path,
          use: `${label}，列出并移走匹配的原件`,
          recursive: false,
        })),
        { path: dst, use: "目标，新建月份目录并移入", recursive: true },
      ],
      step: first
        ? `仅创建 ${join(dst, first)}，不移动报告。`
        : "仅统计所列来源顶层符合命名的条目总数，不修改文件。",
      modes: ["step", "folders"],
      revise: (next) => prepare(next.startsWith("「") ? `按月归档${next}` : next, check, first),
      async execute(mode, signal) {
        if ((mode !== "folders" && mode !== "step") || signal.aborted || !check(paths))
          return "授权已失效，未执行。";
        if (first) {
          if (!check([dst, join(dst, first)]) || signal.aborted) return "目录未获许可，未执行。";
          const state = await invoke(["mkdir", dst, destinationId, first]);
          if (state !== "made" && state !== "exists") return "月份目录无法核实，未移动文件。";
          if (mode === "step")
            return (
              first + (state === "made" ? " 已创建" : " 已存在") + "。仅处理这一步，没有移动报告。"
            );
        }
        // Inventory all final sources before moving anything. A later source
        // can put the whole request over either of the advertised limits.
        let remaining = 10000;
        const files: { source: (typeof inputs)[number]; name: string; id: string }[] = [];
        const unavailable: string[] = [];
        for (const source of inputs) {
          if (signal.aborted || !check(paths)) return "已停止，没有移动报告。";
          const result = await invoke(
            ["scan", source.path, source.id, String(remaining)],
            signal,
          ).catch((error) => {
            if (signal.aborted) return "stopped";
            throw error;
          });
          if (signal.aborted) return "已停止，没有移动报告。";
          if (result === "limit") return "超过检查上限，未移动文件。";
          if (["changed", "missing", "unsupported", "denied"].includes(result)) {
            unavailable.push(`${source.label} 无法检查：${reasons[result]}。`);
            continue;
          }
          if (!result.startsWith("{"))
            return "无法检查来源目录，未移动文件。请在 Mac 上复查目录和权限。";
          const batch = inventory(result, remaining);
          remaining -= batch.checked;
          if (files.length + batch.files.length > 200) return "超过检查上限，未移动文件。";
          for (const file of batch.files) files.push({ source, ...file });
        }
        const warnings = unavailable.join("\n");
        if (unavailable.length === inputs.length)
          return `${warnings}\n未移动文件。请在 Mac 上复查目录和权限。`;
        if (mode === "step")
          return [
            `已检查的来源中符合命名的条目有 ${files.length} 项。仅统计，没有移动报告。`,
            ...unavailable,
          ].join("\n");
        if (!files.length)
          return warnings
            ? `${warnings}\n其余来源没有匹配的报告，未移动文件。`
            : "没有匹配的报告，未移动文件。";
        let done = 0;
        const notes = [...unavailable];
        const skipped: string[] = [];
        for (const { source, name, id } of files) {
          if (signal.aborted || !check(paths)) {
            notes.push("已停止，剩余文件未处理。");
            break;
          }
          const target = join(dst, name.slice(0, 7), name);
          const allowed = check([join(source.path, name), target]);
          if (signal.aborted) {
            notes.push("已停止，剩余文件未处理。");
            break;
          }
          let state: string;
          try {
            state = !id
              ? "unsafe"
              : !allowed
                ? "rule"
                : await invoke(["move", source.path, source.id, dst, destinationId, name, id]);
          } catch {
            state = "uncertain";
          }
          if (state === "moved") done++;
          else if (Object.hasOwn(reasons, state)) {
            const label = inputs.length > 1 ? `${source.label} · ` : "";
            skipped.push(`${label}${allowed ? redact(name) : "受限文件"} · ${reasons[state]}`);
          } else {
            notes.push("有一项结果无法核实，已停止，未自动重试。请检查原目录和目标目录。");
            break;
          }
        }
        return report(done, skipped, notes);
      },
    };
  }
  // A folder revision is bound to prepare() and cannot turn into an edit.
  const planner: PrepareGrant = async (text, check, project) => {
    if (text.startsWith("修改文案")) return prepareEdit(text, check, project);
    if (project) throw Error("Only a literal edit can use a project permission");
    return prepare(text, check);
  };
  planner.projectIdentity = async (path) => {
    const value = await invoke(["project-id", root(path)]);
    if (!/^-?\d+:\d+:\d+:\d+$/.test(value)) throw Error("Unverified project");
    return value;
  };
  planner.compareText = async (project, target, reference, check) => {
    const base = root(project.root);
    const file = root(target);
    const draft = root(reference);
    const paths = [base, dirname(file), file, dirname(draft), draft];
    if (
      !file.startsWith(base + "/") ||
      draft === base ||
      draft.startsWith(base + "/") ||
      !/^-?\d+:\d+:\d+:\d+$/.test(project.identity) ||
      [file, draft].some((path) => protectedText(path) || redact(path) !== path) ||
      !check(paths)
    )
      throw Error("Ineligible comparison");
    const args = ["compare-text", base, project.identity];
    for (const path of [file, draft]) {
      const dir = dirname(path),
        name = basename(path);
      const info = await textInfo(dir, name);
      if (!check(paths)) throw Error("The comparison scope changed");
      args.push(dir, name, info);
    }
    return async (signal) => {
      if (signal.aborted || !check(paths)) throw Error("Expired comparison");
      const result = await invoke(args, signal);
      if (signal.aborted || !check(paths) || (result !== "same" && result !== "different"))
        throw Error("Cannot verify the comparison");
      return result;
    };
  };
  return planner;
}
export const prepareFileGrant = filePlanner(packaged);
