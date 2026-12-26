// The owner must choose both effects on one card. Never borrow a standing grant.
import { basename, dirname } from "node:path";
import { prepareCheck } from "./project-check.ts";
import type { ProjectRoot } from "./project-grants.ts";
import type { GrantPlan, PrepareGrant, ScopeCheck } from "./request-grants.ts";

interface Sequence {
  edit: string;
  file: string;
  task: string;
  root: string;
  install: boolean;
  names?: string[];
}

export function editAndTest(text: string): Sequence | undefined {
  const match =
    /^(修改文案\s*「([^「」]+)」\s*把\s*「[^「」]+」\s*改为\s*「[^「」]+」)\s*[,，]\s*然后\s*(.+?)[。.]?$/u.exec(
      text,
    );
  if (!match) return;
  const [, edit, file, task] = match;
  if (!edit || !file || !task) return;
  const command = /^(安装依赖并测试|整机运行测试)\s*「([^「」]+)」$/u.exec(task);
  const check =
    /^运行受限测试\s*「([^「」]+\.test\.cjs)」(?:\s*只读\s*「[^「」]+」(?:\s*、\s*「[^「」]+」){0,7})?$/u.exec(
      task,
    );
  const root = check?.[1] ? dirname(check[1]) : command?.[2];
  if (!root?.startsWith("/")) return;
  if (!file.startsWith(root + "/")) throw Error("The edit must be inside the named project");
  const request = { edit, file, task, root, install: command?.[1] === "安装依赖并测试" };
  if (!check) return request;
  const names = Array.from(task.matchAll(/「([^「」]+)」/gu), ([, path]) => {
    if (!path || path !== root + "/" + basename(path)) throw Error("Expected a project input");
    return basename(path);
  });
  return { ...request, names };
}

// Reuse the named-input checks for a fixed test. Keep its evidence in memory
// for this decision only. The outer card has no test-only or revision action.
async function prepareRun(
  request: Sequence,
  project: ProjectRoot,
  tests: PrepareGrant,
  canRun: ScopeCheck,
) {
  if (request.names) {
    const { plan } = await prepareCheck(tests, project, request.names, canRun);
    const current = plan.restrictedInputs?.current;
    if (!current || plan.machineInputs || plan.project) throw Error("Unverified restricted check");
    return { task: plan, current };
  }
  const task = await tests(request.task, canRun);
  const snapshot = task.machineInputs;
  if (
    task.task !== "machine" ||
    task.modes.length !== 1 ||
    task.modes[0] !== "machine" ||
    task.revise ||
    task.roots.length !== 1 ||
    task.roots[0]?.path !== project.root ||
    !task.roots[0].recursive ||
    task.roots[0].file ||
    !snapshot ||
    snapshot.root !== project.root ||
    snapshot.install !== request.install ||
    snapshot.identity !== project.identity
  )
    throw Error("Unverified project or machine request");
  return { task, current: snapshot.current };
}

export async function prepareSequence(
  request: Sequence,
  files: PrepareGrant,
  tests: PrepareGrant,
  canEdit: ScopeCheck,
  canRun: ScopeCheck,
): Promise<GrantPlan> {
  const { root, file, install } = request;
  const editPaths = [root, file];
  if (!files.projectIdentity || !canEdit(editPaths) || !canRun([root]))
    throw Error("No authority to prepare a combined request");
  const project = { root, identity: await files.projectIdentity(root) };
  if (!/^-?\d+:\d+:\d+:\d+$/.test(project.identity)) throw Error("Unverified project");
  const { task, current } = await prepareRun(request, project, tests, canRun);
  const limited = !!request.names;
  const choice = limited ? "checked" : "machine";
  const edit = await files(request.edit, canEdit, project);
  const apply = edit.edit;
  if (
    edit.project !== project ||
    !apply ||
    edit.modes.length !== 1 ||
    edit.modes[0] !== "step" ||
    edit.task ||
    edit.revise ||
    edit.roots.length !== 1 ||
    edit.roots[0]?.path !== file ||
    !edit.roots[0].file ||
    edit.roots[0].recursive ||
    !canEdit(editPaths) ||
    !canRun([root])
  )
    throw Error("Expected one verified literal edit");

  const skipped = install ? "安装和测试未启动。" : "测试未启动。";
  return {
    title: limited
      ? "如何修改文案并运行受限测试？"
      : install
        ? "如何修改文案、安装依赖并测试？"
        : "如何修改文案并测试？",
    detail: [
      edit.detail,
      "「仅允许本步」只修改文案，到此结束。",
      limited
        ? "「修改并运行受限测试」先修改文案，确认写入后在原项目" + task.step
        : "「本次整机全权」先修改文案，确认写入后在原项目运行 " + task.step,
      task.detail,
      limited
        ? "测试不能读取文案，写入由本机单独核对。不会自动回滚或重试。"
        : "已写入的文案不会自动回滚。脚本也能改动该文件。不会自动重试。",
    ].join("\n"),
    step: edit.step,
    roots: [...edit.roots, ...task.roots],
    modes: ["step", choice],
    task: limited ? "edit-restricted" : "edit-machine",
    async execute(mode, signal) {
      const permitted = () => {
        try {
          return !signal.aborted && canEdit(editPaths) && (mode === "step" || canRun([root]));
        } catch {
          return false;
        }
      };
      const refused = "项目或权限已变化，未修改。" + skipped;
      if ((mode !== choice && mode !== "step") || !permitted()) return refused;
      if (mode === choice) {
        try {
          if (!(await current()) || !permitted()) return refused;
        } catch {
          return refused;
        }
      }

      let write: Awaited<ReturnType<typeof apply>> | undefined;
      try {
        write = await apply(signal);
      } catch {
        // Losing the helper after dispatch does not prove that the file is unchanged.
      }
      if (!write || typeof write.changed !== "boolean" || typeof write.summary !== "string")
        return "文案修改结果未确认，请核对文件。" + skipped;
      const first = write.summary + "\n";
      if (!write.changed) return first + skipped;
      if (mode === "step") return first + "仅允许本步，" + skipped;
      if (!permitted()) return first + "授权已失效，" + skipped;
      try {
        // The launcher also checks the original snapshot at every spawn.
        const result = await task.execute(limited ? "restricted" : "machine", signal);
        if (limited) return first + result;
        return first + result + "\n文案在写入时已核对，命令结束后未再次核对。";
      } catch {
        return first + "项目命令结果未确认，已停止后续步骤，未自动重试。";
      }
    },
  };
}
