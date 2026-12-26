// An owner may remember one bounded action for one verified directory.
// The database describes it. A private, per-decision receipt outside the DB
// keeps a restored database or an edited row from re-enabling a revoked grant.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { redact } from "@agentherd/rules";
import type { HerdContext } from "./herd-context.ts";
import type { OwnerInputSource } from "./inbox.ts";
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
}
interface RecordRow extends ProjectRoot {
  id: string;
  subject: string;
  action: "edit-v1";
  source: ProjectPermission["source"];
  created: number;
}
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
  private readonly offers = new Map<string, string>();
  constructor(ctx: HerdContext, live: () => boolean, check: ScopeCheck) {
    this.ctx = ctx;
    this.live = live;
    this.check = check;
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
        row.action === "edit-v1" &&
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

  async offer(root: string): Promise<GrantPlan> {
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
    if (!current()) throw Error("Project changed");
    return {
      title: "长期允许这个项目修改文案？",
      detail:
        "仅限你本人每次单独发来的精确文案指令，含子目录。每次只改一个已有的普通 .md 或 .txt 文件中唯一匹配的一处，最多 1 MiB。不含归档、命令、联网或外发。",
      step: "只保存项目许可，不修改任何文件。仅在以后明确交办时使用。",
      roots: [{ path: root, use: "长期允许精确修改文案", recursive: true }],
      modes: ["project"],
      execute: async (mode, signal, source) => {
        if (
          mode !== "project" ||
          !source ||
          signal.aborted ||
          !current() ||
          (await this.identify(root)) !== identity ||
          signal.aborted ||
          !current()
        )
          return "项目或授权已变化，未保存。请重新指定项目。";
        this.offers.delete(root);
        const row: RecordRow = {
          id: randomUUID().replaceAll("-", ""),
          root,
          identity,
          subject,
          action: "edit-v1",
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
        return `已授权项目内的精确文案修改，含子目录。\n${root}\n发「撤销项目授权 ${row.id.slice(0, 8)}」可随时撤销。`;
      },
    };
  }

  async list(): Promise<ProjectPermission[]> {
    const subject = this.subject();
    const result: ProjectPermission[] = [];
    for (const row of this.ctx.store.projects.rows(subject)) {
      if (!this.intact(row)) continue;
      const identity = await this.identify(row.root).catch(() => undefined);
      if (this.current(row))
        result.push({
          code: row.id.slice(0, 8),
          root: row.root,
          source: row.source,
          created: row.created,
          active: identity === row.identity && this.check([row.root]),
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
    const removed = this.ctx.store.projects.remove(subject, row.id);
    this.ctx.opts.projectPermissionsChanged?.();
    return removed;
  }

  /** Capture the exact revision before the first await. A later grant cannot rescue this request. */
  edit(text: string, message: object, source: OwnerInputSource): Promise<string> | undefined {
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
    return this.execute(row, text, file, at);
  }

  private async execute(row: RecordRow, text: string, file: string, at: number) {
    const { opts, clock } = this.ctx;
    const stopped = "项目授权、文件或配对已变化，未修改。请查看项目授权。";
    const allowed: ScopeCheck = (paths) => {
      const age = clock.now().getTime() - at;
      return (
        age >= 0 &&
        age < 300_000 &&
        this.current(row) &&
        paths.every((p) => inside(p, row.root)) &&
        this.check([row.root, ...paths])
      );
    };
    if (!allowed([file]) || (await this.identify(row.root)) !== row.identity || !allowed([file]))
      return stopped;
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
    // The Host checks allowed() again immediately before spawning its single native mutation.
    // Once started, that operation finishes its own identity checks and reports its outcome.
    try {
      return await plan.execute("step", AbortSignal.timeout(300_000));
    } catch {
      return "项目文案修改结果未确认，未自动重试。请核对原文件。";
    }
  }
}
