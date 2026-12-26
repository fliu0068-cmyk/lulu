// Read-only subscriptions have no task id, working folder, or access to the worker scheduler.
import { randomUUID } from "node:crypto";
import type { Clock } from "./clock.ts";
import type { FollowUps } from "./follow-up.ts";
import type { PrView } from "./github-watch.ts";
import { type NoticeKind, noticeLevel } from "./notices.ts";
import type { Store } from "./store.ts";

type Link = { repo: string; number: number; url: string };
type Read = (repo: string, number: number) => Promise<PrView>;
interface Watch extends Link {
  id: string;
  createdAt: string;
  activeAt: string;
  paused: boolean;
  generation: string;
  state: PrView["state"];
  seen: string[];
  failed: string;
}
export function watchId(p: Pick<Link, "repo" | "number">) {
  return "pr:" + p.repo.toLowerCase() + "#" + p.number;
}
function cursor(pr: PrView) {
  if (!["OPEN", "CLOSED", "MERGED"].includes(pr.state) || !pr.headSha)
    throw Error("Incomplete PR response");
  return {
    state: pr.state,
    seen: pr.activity.map((a) => a.id),
    failed:
      pr.state === "OPEN" && !pr.pending && pr.failed.length
        ? pr.headSha + ":" + [...pr.failed].sort().join(",")
        : "",
  };
}
export class ReadOnlyPrs {
  private readonly key: string;
  private readonly store: Store;
  private readonly follow: FollowUps;
  private readonly clock: Clock;
  private readonly read: Read;
  private stopped = false;
  constructor(scope: string, store: Store, follow: FollowUps, clock: Clock, read: Read) {
    this.key = "lulu.watches.v1:" + scope;
    this.store = store;
    this.follow = follow;
    this.clock = clock;
    this.read = read;
    follow.refreshPr = async (id) => {
      const update = follow.current().find((u) => u.id === id);
      if (update && noticeLevel(store, update.change as NoticeKind) === "off") {
        follow.resolve(id, update.key);
        return false;
      }
      return this.refresh(id);
    };
  }
  stop() {
    this.stopped = true;
  }
  list(): Watch[] {
    return this.store.getState<Watch[]>(this.key) ?? [];
  }
  active(id: string) {
    return this.list().some((w) => w.id === id && !w.paused);
  }
  private save(next: Watch) {
    this.store.setState(this.key, [...this.list().filter((w) => w.id !== next.id), next]);
  }
  async review(id: string) {
    const watch = this.list().find((w) => w.id === id && !w.paused);
    if (!watch) throw Error("No active read-only watch");
    const pr = await this.read(watch.repo, watch.number);
    if (this.stopped || !this.list().some((w) => w.generation === watch.generation))
      throw Error("Watch changed");
    return JSON.stringify({
      state: pr.state,
      failed: pr.failed.length,
      feedback: pr.activity
        .filter((a) => !a.bot)
        .slice(-4)
        .map((a) => ({ state: a.state, body: this.store.followSummary(a.body) })),
    });
  }
  async watch(url: string) {
    const match = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/.exec(url);
    if (
      !match ||
      !Number.isSafeInteger(Number(match[2])) ||
      [".", ".."].includes(match[1]!.split("/")[1]!)
    )
      throw Error("Use the exact GitHub PR URL");
    const link = { repo: match[1]!, number: Number(match[2]), url };
    const id = watchId(link);
    const old = this.list().find((w) => w.id === id);
    if (old) {
      if (old.paused) throw Error("Watch paused. Resume it in Watches.");
      return id;
    }
    const pr = await this.read(link.repo, link.number);
    if (this.stopped) throw Error("Inactive profile");
    const at = this.clock.now().toISOString();
    if (!this.list().some((w) => w.id === id))
      this.save({
        ...link,
        id,
        ...cursor(pr),
        createdAt: at,
        activeAt: at,
        paused: false,
        generation: randomUUID(),
      });
    return id;
  }
  pause(id: string, paused: boolean) {
    const w = this.list().find((w) => w.id === id);
    if (!w) throw Error("No such PR watch");
    this.save({ ...w, paused, generation: randomUUID() });
    if (paused) this.follow.resolve(id);
  }
  remove(id: string) {
    this.store.setState(
      this.key,
      this.list().filter((w) => w.id !== id),
    );
    this.follow.resolve(id);
  }
  async refresh(id: string, read: Read = this.read): Promise<boolean> {
    const w = this.list().find((w) => w.id === id);
    if (!w || w.paused || this.stopped) return false;
    const pr = await read(w.repo, w.number);
    if (this.stopped || !this.list().some((x) => x.id === id && x.generation === w.generation))
      return false;
    const now = cursor(pr);
    const fresh = pr.activity.filter(
      (a) =>
        !a.bot &&
        !w.seen.includes(a.id) &&
        (a.body.trim() || a.state === "CHANGES_REQUESTED" || a.state === "APPROVED"),
    );
    const changed = now.state !== w.state;
    const failed = now.failed !== w.failed;
    if (!changed && !failed && now.seen.join() === w.seen.join()) return true;
    const next = {
      ...w,
      ...now,
      activeAt: this.clock.now().toISOString(),
      generation: randomUUID(),
    };
    const kind: NoticeKind = changed
      ? pr.state === "MERGED"
        ? "pr-merged"
        : pr.state === "CLOSED"
          ? "pr-closed"
          : "pr-reopened"
      : fresh.length && fresh.every((a) => a.state === "APPROVED")
        ? "pr-approved"
        : "pr-follow-up";
    const news: string[] = [];
    if (changed)
      news.push(pr.state === "MERGED" ? "已合并" : pr.state === "CLOSED" ? "已关闭" : "已重新打开");
    if (pr.state === "OPEN" && failed && now.failed) news.push("检查失败，需核对");
    if (fresh.length && !changed)
      news.push(kind === "pr-approved" ? "评审通过" : "有新评审或评论，可以让我拟回复");
    if (!news.length || noticeLevel(this.store, kind) === "off") {
      this.save(next);
      if (changed || failed) this.follow.resolve(id);
      return true;
    }
    const summary = w.repo + " #" + w.number + " · " + news.join("。");
    await this.follow.publish(
      { id, turn: next.generation, change: kind, summary },
      { kind: "text", text: summary },
      () => {
        if (!this.list().some((x) => x.id === id && x.generation === w.generation)) return false;
        this.save(next);
        return true;
      },
    );
    return true;
  }
}
