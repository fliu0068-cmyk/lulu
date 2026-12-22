import { createHash } from "node:crypto";
import { resolve } from "node:path";

type Account = { owner: string; bot: string; since: number };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export function previewName(account: Pick<Account, "owner" | "bot">): string {
  if (!account?.owner || !account.bot) throw Error("未绑定");
  return ".lulu-wx-" + hash(JSON.stringify([account.owner, account.bot])).slice(0, 24);
}

export function desktopLink(home: string, account: Account): string {
  return hash(JSON.stringify([resolve(home), account.owner, account.bot, account.since]));
}
