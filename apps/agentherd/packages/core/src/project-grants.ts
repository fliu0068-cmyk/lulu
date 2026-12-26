// An owner may remember bounded actions for one verified directory.
// The database describes it. A private, per-decision receipt outside the DB
// keeps a restored database or an edited row from re-enabling a revoked grant.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { redact } from "@agentherd/rules";
import type { HerdContext } from "./herd-context.ts";
import type { OwnerInputSource } from "./inbox.ts";
import { prepareCheck, savedCheck } from "./project-check.ts";
import type { GrantPlan, ScopeCheck } from "./request-grants.ts";

export interface ProjectRoot {
  root: string;
  identity: string;
}
export interface ProjectPermission {
  code: string;
  root: string;
  source: "desktop" | "weixin";
  created: number;
  active: boolean;
  test?: string[];
  testActive?: boolean;
}
interface RecordRow extends ProjectRoot {
  id: string;
  subject: string;
  action: string;
  source: ProjectPermission["source"];
  created: number;
}
type Comparison = NonNullable<GrantPlan["comparison"]>;
const compareStep =
  "在本机按字节核对下列两份 UTF-8 文案（各至多 1 MiB）。不修改文件、不运行测试，只报告是否一致。";
const compareFailed = "未完成核对，未保存新的项目许可。请检查文件、配对和权限。";
const hash = (fields: unknown[]) =>
  createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const inside = (path: string, root: string) => path === root || path.startsWith(root + "/");
const overlaps = (a: string, b: string) => inside(a, b) || inside(b, a);
const fields = (r: RecordRow) => [
  r.id,
  r.subject,
  r.root,
  r.identity,
  r.action,
  r.source,
  r.created,
];

export class ProjectGrantStore {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }
  rows(subject: string): RecordRow[] {
    return this.db
      .prepare("SELECT * FROM project_grants WHERE subject = ? ORDER BY created, id")
      .all(subject) as unknown as RecordRow[];
  }
  add(row: RecordRow, staleId?: string) {
    // A restore can leave an inert row without its receipt. Replace only
    // that exact revision after a fresh owner decision.
    const result = this.db
      .prepare(
        `INSERT INTO project_grants(id,subject,root,identity,action,source,created) VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(subject,root) DO UPDATE SET
       id=excluded.id, identity=excluded.identity, action=excluded.action,
       source=excluded.source, created=excluded.created WHERE project_grants.id=?`,
      )
      .run(...fields(row), staleId ?? null);
    if (result.changes !== 1) throw Error("The project decision changed");
  }
  remove(subject: string, id: string) {
    return (
      this.db.prepare("DELETE FROM project_grants WHERE subject = ? AND id = ?").run(subject, id)
        .changes === 1
    );
  }
}

function visibleRoot(path: string, ctx: HerdContext) {
  return (
    path.startsWith("/") &&
    path.length <= 700 &&
    !/[\p{C}\p{Zl}\p{Zp}「」]/u.test(path) &&
    !path
      .slice(1)
      .split("/")
      .some((part) => !part || part.startsWith(".") || part.trim() !== part) &&
    redact(path, ctx.opts.secrets) === path
  );
}

/** The paired host is the only writer. Checks and the start of a mutation share one JS turn. */
export class ProjectGrants {
  private readonly ctx: HerdContext;
  private readonly live: () => boolean;
  private readonly check: ScopeCheck;
  private readonly testAllowed: ScopeCheck;
  private readonly checks = new Map<string, AbortController>();
  private readonly offers = new Map<string, string>();
  constructor(ctx: HerdContext, live: () => boolean, check: ScopeCheck, testAllowed: ScopeCheck) {
    this.ctx = ctx;
    this.live = live;
    this.check = check;
    this.testAllowed = testAllowed;
  }

  private subject(): string {
    const { opts } = this.ctx;
    if (
      !this.live() ||
      !opts.prepareGrant?.projectIdentity ||
      !opts.followUpScope ||
      !/^[0-9a-f]{64}$/.test(opts.followUpScope) ||
      !opts.binding.ownerId
    )
      throw Error("No current paired profile");
    const home = realpathSync(opts.home);
    const s = lstatSync(home, { bigint: true });
    if (!s.isDirectory()) throw Error("Missing installation");
    return hash([
      home,
      String(s.dev),
      String(s.ino),
      String(s.birthtimeNs),
      opts.binding.ownerId,
      opts.followUpScope,
    ]);
  }

  private receipt(row: RecordRow, create = false) {
    const area = join(this.ctx.opts.home, "project-grants");
    if (create) mkdirSync(area, { recursive: true, mode: 0o700 });
    const dir = lstatSync(area);
    if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0)
      throw Error("Unverified grant directory");
    return join(area, hash(fields(row)));
  }

  private intact(row: RecordRow): boolean {
    try {
      const proof = lstatSync(this.receipt(row));
      return (
        proof.isFile() &&
        proof.nlink === 1 &&
        proof.size === 0 &&
        proof.uid === process.getuid?.() &&
        (proof.mode & 0o077) === 0 &&
        (row.action === "edit-v1" || !!savedCheck(row.action)) &&
        (row.source === "desktop" || row.source === "weixin") &&
        /^[0-9a-f]{32}$/.test(row.id) &&
        Number.isSafeInteger(row.created) &&
        row.created > 0 &&
        /^-?\d+:\d+:\d+:\d+$/.test(row.identity) &&
        visibleRoot(row.root, this.ctx)
      );
    } catch {
      return false;
    }
  }

  private current(row: RecordRow) {
    return (
      this.live() &&
      this.subject() === row.subject &&
      this.intact(row) &&
      this.ctx.store.projects.rows(row.subject).some((r) => hash(fields(r)) === hash(fields(row)))
    );
  }

  private async identify(root: string) {
    const { opts } = this.ctx;
    const user = resolve(opts.userHome);
    const profile = realpathSync(opts.home);
    if (
      !visibleRoot(root, this.ctx) ||
      !this.check([root]) ||
      overlaps(profile, root) ||
      inside(user, root) ||
      inside(root, join(user, "Library")) ||
      ["Desktop", "Documents", "Downloads", "Pictures", "Music", "Movies", "Public"].some(
        (name) => root === join(user, name),
      ) ||
      /^\/(?:System|Library|Applications|bin|sbin|usr|etc|dev|cores)(?:\/|$)/iu.test(root)
    )
      throw Error("Expected a dedicated project folder");
    const identity = await opts.prepareGrant?.projectIdentity?.(root);
    if (!identity || !/^-?\d+:\d+:\d+:\d+$/.test(identity)) throw Error("Unverified directory");
    return identity;
  }

  private async prepareComparison(project: ProjectRoot, pair: Comparison, current: () => boolean) {
    const { target, reference } = pair;
    const { opts } = this.ctx;
    const prepare = opts.prepareGrant?.compareText;
    if (
      !prepare ||
      !current() ||
      !visibleRoot(target, this.ctx) ||
      !visibleRoot(reference, this.ctx) ||
      !target.startsWith(project.root + "/") ||
      overlaps(project.root, reference) ||
      overlaps(realpathSync(opts.home), reference) ||
      inside(reference, join(resolve(opts.userHome), "Library")) ||
      /^\/(?:System|Library|Applications|bin|sbin|usr|etc|dev|cores)(?:\/|$)/iu.test(reference)
    )
      throw Error("Expected a separate reference file");
    const read = await prepare(
      project,
      target,
      reference,
      (paths) => current() && this.check(paths),
    );
    return async (signal: AbortSignal) => {
      try {
        if (signal.aborted || !current()) return;
        const result = await read(signal);
        if (signal.aborted || !current()) return;
        if (result === "same") return "两份文案一致。";
        if (result === "different") return "两份文案不同。";
      } catch {
        // The binding or the file changed while the helper was running.
        return;
      }
    };
  }

  /** A saved project identifies the first file. Both reads need a new one-time decision. */
  async compareOnce(
    pair: Comparison,
    message: object,
    source: OwnerInputSource,
  ): Promise<GrantPlan> {
    const rows = this.ctx.store.projects
      .rows(this.subject())
      .filter((r) => this.intact(r) && inside(pair.target, r.root));
    const row = rows[0];
    const at = source === "channel" ? this.ctx.opts.ownerSentAt?.(message) : undefined;
    if (
      rows.length !== 1 ||
      !row ||
      (source === "channel" &&
        (at === undefined || !Number.isSafeInteger(at) || at <= row.created)) ||
      (await this.identify(row.root)) !== row.identity
    )
      throw Error("Expected one current project");
    const current = () => this.current(row) && this.check([row.root]);
    const compare = await this.prepareComparison(row, pair, current);
    if (!current()) throw Error("The project changed");
    return {
      title: "只核对这两份文案？",
      step: compareStep,
      detail: "项目许可不包含读取参考稿。这次只读下面两个文件，不扩大原有许可。",
      roots: [
        { path: pair.target, use: "仅本次只读的项目文案", file: true, recursive: false },
        { path: pair.reference, use: "参考稿仅本次只读", file: true, recursive: false },
      ],
      modes: ["step"],
      execute: async (mode, signal) =>
        (mode === "step" && (await compare(signal))) || compareFailed,
    };
  }

  async offer(
    root: string,
    names?: string[],
    comparison?: GrantPlan["comparison"],
  ): Promise<GrantPlan> {
    const subject = this.subject();
    const rows = () => this.ctx.store.projects.rows(subject);
    const available = () => !rows().some((r) => overlaps(r.root, root) && this.intact(r));
    const staleId = rows().find((r) => r.root === root && !this.intact(r))?.id;
    if (!available()) throw Error("Overlapping project");
    const token = randomUUID();
    this.offers.set(root, token);
    const identity = await this.identify(root);
    const current = () =>
      this.live() &&
      this.offers.get(root) === token &&
      this.subject() === subject &&
      this.check([root]) &&
      available();
    const inspect = async () =>
      names
        ? (
            await prepareCheck(
              this.ctx.opts.prepareTest,
              { root, identity },
              names,
              (paths) => current() && this.testAllowed(paths),
            )
          ).action
        : "edit-v1";
    const action = await inspect();
    const compare = comparison
      ? await this.prepareComparison({ root, identity }, comparison, current)
      : undefined;
    if (!current()) throw Error("Project changed");
    const scope =
      "仅限你本人每次单独发来的精确文案指令，含子目录。每次只改一个已有的普通 .md 或 .txt 文件中唯一匹配的一处，最多 1 MiB。";
    return {
      title: comparison
        ? "核对两份文案并记住项目许可？"
        : names
          ? "长期允许项目文案修改和指定受限测试？"
          : "长期允许这个项目修改文案？",
      detail: names
        ? scope +
          "\n仅在明确要求并完成修改后运行「" +
          names[0] +
          "」。" +
          (names.length > 1 ? "只读模块「" + names.slice(1).join("」、「") + "」。" : "") +
          "\n测试能列出项目顶层名称，只读上述脚本和模块，可启动受限 Node 子进程。仅在项目内使用本次临时缓存（8 MiB）。不读取文案，不安装依赖，不联网。更改测试或模块要重新授权。"
        : scope + "不含归档、命令、联网或外发。",
      step: comparison ? compareStep : "只保存项目许可，不修改任何文件。仅在以后明确交办时使用。",
      ...(comparison ? { comparison } : {}),
      roots: [{ path: root, use: "长期允许精确修改文案", recursive: true }],
      modes: comparison ? ["step", "project"] : ["project"],
      execute: async (mode, signal, source) => {
        let result = "";
        if (comparison) {
          if (!compare || (mode !== "step" && (mode !== "project" || !source)))
            return compareFailed;
          const outcome = await compare(signal);
          if (!outcome) return compareFailed;
          result = outcome + "\n";
          if (mode === "step") return result + "仅核对这一次，未保存项目许可。";
        }
        if (
          mode !== "project" ||
          !source ||
          signal.aborted ||
          !current() ||
          (await this.identify(root)) !== identity ||
          (await inspect()) !== action ||
          signal.aborted ||
          !current()
        )
          return result + "项目或授权已变化，未保存。请重新指定项目。";
        this.offers.delete(root);
        const row: RecordRow = {
          id: randomUUID().replaceAll("-", ""),
          root,
          identity,
          subject,
          action,
          source: source === "local" ? "desktop" : "weixin",
          created: this.ctx.clock.now().getTime(),
        };
        const receipt = this.receipt(row, true);
        writeFileSync(receipt, "", { mode: 0o600, flag: "wx" });
        try {
          this.ctx.store.projects.add(row, staleId);
        } catch (error) {
          unlinkSync(receipt);
          throw error;
        }
        this.ctx.opts.projectPermissionsChanged?.();
        return (
          result +
          `已授权项目内的精确文案修改，含子目录。${names ? "\n受限测试及模块：" + names.join("、") : ""}\n${root}\n发「撤销项目授权 ${row.id.slice(0, 8)}」可随时撤销。`
        );
      },
    };
  }

  async list(): Promise<ProjectPermission[]> {
    const subject = this.subject();
    const result: ProjectPermission[] = [];
    for (const row of this.ctx.store.projects.rows(subject)) {
      if (!this.intact(row)) continue;
      const identity = await this.identify(row.root).catch(() => undefined);
      const saved = savedCheck(row.action);
      const active = identity === row.identity && this.check([row.root]);
      const testActive =
        saved && active
          ? await this.recheck(row, saved.names).then(
              () => true,
              () => false,
            )
          : false;
      if (this.current(row))
        result.push({
          code: row.id.slice(0, 8),
          root: row.root,
          source: row.source,
          created: row.created,
          active: active && this.check([row.root]),
          ...(saved ? { test: saved.names, testActive } : {}),
        });
    }
    if (subject !== this.subject()) throw Error("Binding changed");
    return result;
  }

  revoke(code: string) {
    if (!/^[a-f0-9]{8}$/i.test(code)) return false;
    const subject = this.subject();
    const matches = this.ctx.store.projects
      .rows(subject)
      .filter((r) => r.id.startsWith(code.toLowerCase()) && this.intact(r));
    const row = matches[0];
    if (!row || matches.length !== 1) return false;
    this.offers.delete(row.root);
    // Remove the receipt first. Even a failed DB cleanup cannot reinstate the decision.
    unlinkSync(this.receipt(row));
    this.checks.get(row.id)?.abort("revoked");
    const removed = this.ctx.store.projects.remove(subject, row.id);
    this.ctx.opts.projectPermissionsChanged?.();
    return removed;
  }

  stop() {
    for (const run of this.checks.values()) run.abort("shutdown");
  }

  private async recheck(row: RecordRow, names: string[], current = () => this.current(row)) {
    const { action, plan } = await prepareCheck(
      this.ctx.opts.prepareTest,
      row,
      names,
      (paths) => current() && this.testAllowed(paths),
    );
    if (action !== row.action || !current()) throw Error("The selected test changed");
    return plan;
  }

  /** Capture the exact revision before the first await. A later grant cannot rescue this request. */
  edit(
    text: string,
    message: object,
    source: OwnerInputSource,
    accepted?: () => void,
  ): Promise<string> | undefined {
    const file = /^修改文案\s*「([^「」]+)」/u.exec(text)?.[1];
    const { opts, clock } = this.ctx;
    if (
      !file ||
      !opts.prepareGrant?.projectIdentity ||
      !opts.followUpScope ||
      !/^[a-f0-9]{64}$/.test(opts.followUpScope) ||
      !this.check([file])
    )
      return;
    const at = source === "local" ? clock.now().getTime() : opts.ownerSentAt?.(message);
    if (at === undefined || !Number.isSafeInteger(at)) return;
    const matches = this.ctx.store.projects
      .rows(this.subject())
      .filter((r) => this.intact(r) && inside(file, r.root));
    const row = matches[0];
    if (!row || matches.length !== 1 || (source === "channel" && at <= row.created)) return;
    const suffix = /\s*并运行已授权测试[。.]?$/u;
    if (!suffix.test(text)) return this.execute(row, text, file, at, accepted);
    const saved = savedCheck(row.action);
    if (!saved) return Promise.resolve("当前项目只允许修改文案，未修改，测试未启动。");
    if (this.checks.has(row.id)) return Promise.resolve("本项目已有修改和检查在进行，未重复执行。");
    const run = new AbortController();
    this.checks.set(row.id, run);
    const deadline = clock.after(Math.max(0, at + 300_000 - clock.now().getTime()), () =>
      run.abort("expired"),
    );
    return this.execute(row, text.replace(suffix, ""), file, at, accepted, run.signal).finally(
      () => {
        deadline.cancel();
        this.checks.delete(row.id);
      },
    );
  }

  private async execute(
    row: RecordRow,
    text: string,
    file: string,
    at: number,
    accepted?: () => void,
    signal?: AbortSignal,
  ) {
    const { opts, clock } = this.ctx;
    const stopped =
      "项目授权、文件或配对已变化，未修改。请查看项目授权。" + (signal ? "测试未启动。" : "");
    const allowed: ScopeCheck = (paths) => {
      try {
        const age = clock.now().getTime() - at;
        return (
          !signal?.aborted &&
          age >= 0 &&
          age < 300_000 &&
          this.current(row) &&
          paths.every((p) => inside(p, row.root)) &&
          this.check([row.root, ...paths])
        );
      } catch {
        // A detached profile or closed store also invalidates a held plan.
        return false;
      }
    };
    if (!allowed([file]) || (await this.identify(row.root)) !== row.identity || !allowed([file]))
      return stopped;
    const saved = savedCheck(row.action);
    const check =
      signal && saved
        ? await this.recheck(row, saved.names, () => allowed([file])).catch(() => undefined)
        : undefined;
    if (signal && !check) return "已授权测试或权限已变化，未修改，测试未启动。请重新核对项目授权。";
    const plan = await opts.prepareGrant?.(text, allowed, row);
    if (
      plan?.project !== row ||
      plan.roots.length !== 1 ||
      !plan.roots[0]?.file ||
      plan.roots[0].path !== file ||
      plan.modes.length !== 1 ||
      plan.modes[0] !== "step" ||
      !allowed([file])
    )
      return stopped;
    if (signal) {
      if (!check || !plan.edit) return stopped;
      accepted?.();
      let result: Awaited<ReturnType<NonNullable<GrantPlan["edit"]>>> | undefined;
      try {
        result = await plan.edit(signal);
      } catch {
        // A failed response cannot establish whether the native edit committed.
      }
      if (!result || typeof result.summary !== "string" || typeof result.changed !== "boolean")
        return "文案修改结果未确认，测试未启动。请核对原文件。";
      if (!result.changed) return result.summary + "\n测试未启动。";
      if (!allowed([file])) return result.summary + "\n授权已失效，测试未启动。";
      // The restricted helper compares the held plan with its inputs again
      // at launch. It cannot change the selected entry or add another root.
      try {
        const outcome = await check.execute("restricted", signal);
        return result.summary + "\n" + outcome;
      } catch {
        return result.summary + "\n受限测试结果未确认，未自动重试。";
      }
    }
    accepted?.();
    // The Host checks allowed() again immediately before spawning its single native mutation.
    // Once started, that operation finishes its own identity checks and reports its outcome.
    try {
      return await plan.execute("step", AbortSignal.timeout(300_000));
    } catch {
      return "项目文案修改结果未确认，未自动重试。请核对原文件。";
    }
  }
}
