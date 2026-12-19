// The listener holds the exclusive channel database lock. The desktop reads only
// this binding marker, never the login record, messages or cursor.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

type Account = { owner: string; bot: string; since: number };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export function previewName(account: Pick<Account, "owner" | "bot">): string {
  if (!account?.owner || !account.bot) throw Error("未绑定");
  return ".lulu-wx-" + hash(JSON.stringify([account.owner, account.bot])).slice(0, 24);
}

export function desktopLink(home: string, account: Account): string {
  return hash(JSON.stringify([resolve(home), account.owner, account.bot, account.since]));
}

export function detachShared(dir: string): void {
  rmSync(join(dir, "shared.link"), { force: true });
}

export function attachShared(dir: string, home: string, account: Account): string {
  const profile = previewName(account);
  const link = desktopLink(home, account);
  if (
    !Number.isSafeInteger(account.since) ||
    readFileSync(join(dir, "desktop.link"), "utf8") !== link
  )
    throw Error("未绑定预览");
  const session = randomUUID();
  const tmp = join(dir, "shared-" + session + ".tmp");
  const marker = { profile, link, session, owner: hash(account.owner), bot: hash(account.bot) };
  writeFileSync(tmp, JSON.stringify(marker), { mode: 0o600, flag: "wx" });
  renameSync(tmp, join(dir, "shared.link"));
  return session;
}

export function readSharedLink(userHome: string, home: string) {
  const dir = join(userHome, "Library", "Application Support", "MiniHarness-Lulu-Weixin");
  try {
    const { profile, link, session, owner, bot } = JSON.parse(
      readFileSync(join(dir, "shared.link"), "utf8"),
    );
    if (
      typeof profile !== "string" ||
      !/^\.lulu-wx-[a-f0-9]{24}$/.test(profile) ||
      resolve(home) !== resolve(userHome, profile) ||
      ![owner, bot, link].every((v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)) ||
      typeof session !== "string" ||
      !/^[a-f0-9-]{36}$/.test(session) ||
      readFileSync(join(dir, "desktop.link"), "utf8") !== link
    )
      return;
    return { owner: owner as string, bot: bot as string, link: link as string, session };
  } catch {
    return;
  }
}
