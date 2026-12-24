// Two distinct one-request choices. An unavailable restricted run cannot
// fall back to the account's authority, even when the owner allowed it before.
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import type { GrantPlan, PrepareGrant, ScopeCheck } from "@agentherd/core";
import { redact } from "@agentherd/rules";
import {
  inspectTest,
  packagedRuntime,
  runTestStep,
  type TestExit,
  type TestRuntime,
  type TestSpec,
} from "./macos-exec.ts";

function location(path: string | undefined): string {
  if (
    !path?.startsWith("/") ||
    path.length > 700 ||
    /[\p{C}\p{Zl}\p{Zp}「」]/u.test(path) ||
    path
      .slice(1)
      .split("/")
      .some((name) => !name || name.startsWith(".") || name !== name.trim()) ||
    /^\/(?:System|Applications|Library|usr|bin|sbin|etc|dev|cores)(?:\/|$)/iu.test(path)
  )
    throw Error("Expected a dedicated absolute path");
  return path;
}

function parse(text: string, revised = false): TestSpec {
  if (redact(text) !== text) throw Error("Sensitive task");
  const full = /^(安装依赖并测试|整机运行测试)\s*「([^「」]+)」[。.]?$/u.exec(text);
  if (full)
    return {
      action: full[1] === "安装依赖并测试" ? "install" : "test",
      project: location(full[2]),
      names: ["package.json"],
    };
  const match =
    /^运行受限测试\s*「([^「」]+)」(?:\s*只读\s*(「[^「」]+」(?:\s*、\s*「[^「」]+」){0,7}))?(?:\s*缓存\s*「([^「」]+)」)?[。.]?$/u.exec(
      text,
    );
  const file = location(match?.[1]);
  const project = location(dirname(file));
  const files = [
    file,
    ...Array.from((match?.[2] ?? "").matchAll(/「([^「」]+)」/gu), (m) => location(m[1])),
  ];
  if (
    !file.endsWith(".test.cjs") ||
    files.some(
      (path) =>
        (!revised && dirname(path) !== project) ||
        !path.endsWith(".cjs") ||
        /(?:^|[._ -])(?:secret|credential|password|token|key)s?(?:[._ -]|$)/iu.test(basename(path)),
    ) ||
    new Set(files.map((path) => path.normalize())).size !== files.length
  )
    throw Error("Expected named CommonJS files");
  return {
    action: "restricted",
    project,
    names: files.map((path) => (dirname(path) === project ? basename(path) : path)),
    cache: location(match?.[3] ?? project),
  };
}

interface Selection {
  spec: TestSpec;
  ids: string[];
}

// The launcher appends one directory identity per non-local module after
// the file identities. Match retained files by path even when reordered.
function versions({ spec, ids }: Selection) {
  let parent = 4 + spec.names.length;
  return new Map(
    spec.names.map((name, i) => [
      name,
      [ids[4 + i], name.startsWith("/") ? ids[parent++] : ids[0]].join("|"),
    ]),
  );
}

function verifyRevision(before: Selection, after: Selection) {
  const previous = versions(before);
  if (
    [0, 1, 3, 4].some((i) => before.ids[i] !== after.ids[i]) ||
    (before.spec.cache === after.spec.cache && before.ids[2] !== after.ids[2])
  )
    throw Error("Changed test or runtime");
  for (const [name, version] of versions(after))
    if (previous.has(name) && previous.get(name) !== version)
      throw Error("A retained input changed");
}

function result(label: string, exit: TestExit) {
  if (exit.stop) {
    const why = {
      expired: "已超时",
      shutdown: "服务已停止",
      policy: "权限已变化",
      revoked: "已撤销",
    }[exit.stop];
    return label + (exit.started ? "已启动，" : "未确认启动，") + why + "。";
  }
  if (!exit.started && exit.code === null) return label + "启动情况未确认，不自动重试。";
  if (!exit.started) return label + "未启动，不能确认项目身份、运行环境或限制条件。";
  if (exit.code === null) return label + "已启动，退出结果未确认。";
  // Exit zero is observable. A script can swallow a denied operation or
  // skip every assertion, and we deliberately do not parse project output.
  return label + (exit.code === 0 ? "正常退出" : "未通过") + "（退出码 " + exit.code + "）。";
}

const running = new Set<string>();
export function testPlanner(runtime: TestRuntime): PrepareGrant {
  async function prepare(
    spec: TestSpec,
    check: ScopeCheck,
    original?: Selection,
  ): Promise<GrantPlan> {
    const { project, action, cache } = spec;
    const limited = action === "restricted";
    const files = spec.names.map((name) => (name.startsWith("/") ? name : join(project, name)));
    const paths = [project, ...files, ...(cache ? [cache] : [])];
    if (!check(paths)) throw Error("Denied test");
    const ids = await inspectTest(runtime, spec);
    if (original) verifyRevision(original, { spec, ids });
    const key = ids[0];
    if (!key || !check(paths)) throw Error("Unverified project");
    const install = action === "install";
    return {
      title: limited ? "在原项目运行受限测试？" : "仅本次允许整机运行项目脚本？",
      detail: limited
        ? "运行点名的 .test.cjs 及它引用的已选模块。可列出项目顶层名称，只读点名文件和 Node 所需的系统运行库。仅允许 Node 子进程，不能联网。临时缓存最多 8 MiB，关闭后不保留。"
        : "高风险。脚本按你的普通账户运行，能读取和改动项目外的文件、使用本机缓存、联网并发送数据。请只对可信项目选择。撤销不能收回已发送的数据，脱离进程组的程序可能继续运行。这项授权不包含另行发布项目。",
      step: limited
        ? "使用 Node 运行 " + spec.names[0] + "，不安装依赖。"
        : install
          ? "npm install --ignore-scripts --no-save --no-audit --no-fund --fetch-retries=0，成功后 npm test。可能下载依赖并改变依赖目录。"
          : "npm test（包括项目定义的前后脚本），不先安装依赖。",
      roots: [
        {
          path: project,
          use: limited ? "原工作目录，仅列顶层名称" : "启动目录，整机权限不限于此目录",
          recursive: !limited,
        },
        ...(limited
          ? files.map((path, i) => ({
              path,
              use: i ? "只读模块，可能作为代码执行" : "只读测试入口",
              file: true,
              recursive: false,
            }))
          : []),
        ...(cache ? [{ path: cache, use: "仅新建本次临时缓存", recursive: false }] : []),
      ],
      modes: limited ? ["restricted"] : ["machine"],
      task: limited ? "restricted" : "machine",
      ...(!limited
        ? {
            machineInputs: {
              root: project,
              identity: key,
              install,
              async current() {
                if (running.has(key) || !check(paths)) return false;
                const now = await inspectTest(runtime, spec);
                return (
                  !running.has(key) &&
                  check(paths) &&
                  now.length === ids.length &&
                  now.every((id, index) => id === ids[index])
                );
              },
            },
          }
        : {}),
      ...(limited &&
      cache === project &&
      ids[2] === key &&
      !spec.names.some((name) => name.startsWith("/"))
        ? {
            restrictedInputs: {
              identity: key,
              names: spec.names.slice(),
              fingerprint: createHash("sha256")
                .update(JSON.stringify([spec.names, ids]))
                .digest("hex"),
            },
          }
        : {}),
      ...(limited
        ? {
            async revise(text: string, kind?: "folders" | "cache" | "inputs") {
              if (kind === "inputs") {
                if (
                  !/^(?:只读|不读模块\s*缓存)/u.test(text) ||
                  !/缓存\s*「[^「」]+」[。.]?$/u.test(text)
                )
                  throw Error("List all modules and one scratch location");
                const next = parse(
                  "运行受限测试「" + files[0] + "」" + text.replace(/^不读模块/u, ""),
                  true,
                );
                return prepare(next, check, { spec, ids });
              }
              const value = /^「([^「」]+)」$/u.exec(text)?.[1];
              return prepare({ ...spec, cache: location(value) }, check, { spec, ids });
            },
          }
        : {}),
      async execute(mode, signal) {
        const allowed = () => {
          try {
            return check(paths);
          } catch {
            return false;
          }
        };
        if (mode !== (limited ? "restricted" : "machine") || signal.aborted || !allowed())
          return "授权已失效，未运行项目命令。";
        if (running.has(key)) return "此项目已有测试在运行，未重复启动。";
        running.add(key);
        const report = [
          "项目「" + basename(project) + "」" + (limited ? " · 「" + spec.names[0] + "」" : ""),
        ];
        let phase = install ? "安装" : limited ? "受限测试" : "项目测试";
        const changes = install
          ? "依赖目录或项目文件可能已改动，未逐项核对。保留已有改动，不自动重试。"
          : "未核对文件改动，保留已有改动，不自动重试。";
        try {
          if (install) {
            const step = await runTestStep(runtime, spec, ids, signal, allowed);
            report.push(result("安装", step));
            if (!step.started || step.code !== 0 || step.stop)
              return [
                ...report,
                "测试未启动。",
                ...(step.started || step.code === null ? [changes] : []),
              ].join("\n");
            if (signal.aborted || !allowed())
              return [...report, "测试未启动，后续授权已失效。", changes].join("\n");
            phase = "项目测试";
          }
          const test = await runTestStep(
            runtime,
            { ...spec, action: limited ? "restricted" : "test" },
            ids,
            signal,
            allowed,
          );
          report.push(result(phase, test));
          if (test.started && test.code === 0 && !test.stop)
            report.push("未核实脚本中的断言。脚本可以自行忽略错误。");
          if (!limited && (install || test.started || test.code === null)) report.push(changes);
          return report.join("\n");
        } catch {
          report.push(phase + "结果未确认，已停止后续步骤。");
          if (phase === "安装") report.push("测试未启动。");
          report.push(limited ? "不自动重试。" : changes);
          return report.join("\n");
        } finally {
          running.delete(key);
        }
      },
    };
  }
  return async (text, check) => prepare(parse(text), check);
}

export const prepareProjectTest: PrepareGrant = (text, check) =>
  testPlanner(packagedRuntime())(text, check);
