import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";

export function openState(dir) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, "channel.sqlite");
	const db = new DatabaseSync(path);
	try {
		chmodSync(path, 0o600);
		// Keep the exclusive lock across commits. Never let two pollers answer.
		db.exec(`PRAGMA locking_mode=EXCLUSIVE; PRAGMA secure_delete=ON;
 BEGIN EXCLUSIVE;
 CREATE TABLE IF NOT EXISTS binding(id INTEGER PRIMARY KEY CHECK(id=1),auth TEXT NOT NULL,cursor TEXT DEFAULT '',since INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY,at INTEGER,state TEXT);
 CREATE TABLE IF NOT EXISTS native_sends(id TEXT PRIMARY KEY,at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY,at INTEGER);
 CREATE TABLE IF NOT EXISTS page_transfers(version TEXT PRIMARY KEY,at INTEGER,state TEXT NOT NULL);
 UPDATE page_transfers SET state='unknown' WHERE state='sending';
 COMMIT;`);
		if (
			!db
				.prepare("PRAGMA table_info(receipts)")
				.all()
				.some((x) => x.name === "evidence")
		)
			db.exec("ALTER TABLE receipts ADD COLUMN evidence TEXT");
		return {
			close: () => db.close(),
			get() {
				const row = db.prepare("SELECT * FROM binding").get();
				return (
					row && {
						...JSON.parse(row.auth),
						cursor: row.cursor,
						since: row.since,
					}
				);
			},
			bind(auth, since) {
				db.prepare(
					"INSERT INTO binding(id,auth,since) VALUES(1,?,?)",
				).run(JSON.stringify(auth), since);
			},
			receipt(id, status, evidence = null) {
				db.prepare("UPDATE receipts SET state=?,evidence=? WHERE id=?").run(
					status,
					evidence,
					id,
				);
			},
			claim(id, at) {
				db.exec("BEGIN IMMEDIATE");
				try {
					const ok =
						db.prepare("INSERT OR IGNORE INTO seen VALUES(?,?)").run(id, at)
							.changes === 1;
					if (ok)
						db.prepare(
							"INSERT OR REPLACE INTO receipts(id,at,state) VALUES(?,?,?)",
						).run(id, at, "claimed");
					db.exec("COMMIT");
					return ok;
				} catch (e) {
					db.exec("ROLLBACK");
					throw e;
				}
			},
			// Version fingerprints only. A crash during transfer cannot be retried by recovery.
			pageAttempt(version) {
				return db.prepare("SELECT state FROM page_transfers WHERE version=?").get(version)?.state;
			},
			recordPage(version, at, state) {
				db.prepare("INSERT OR REPLACE INTO page_transfers VALUES(?,?,?)").run(version, at, state);
			},
			reserveNative(id, at) {
				return db.prepare("INSERT OR IGNORE INTO native_sends VALUES(?,?)")
					.run(id, at).changes === 1;
			},
			advance(cursor, now) {
				db.prepare("UPDATE binding SET cursor=?").run(cursor);
				db.prepare("DELETE FROM page_transfers WHERE at < ?").run(now - 86400000);
				db.prepare(
					"DELETE FROM receipts WHERE at < ? AND state NOT IN ('claimed','handled','unknown')",
				).run(now - 86400000);
				db.prepare(
					"DELETE FROM seen WHERE at < ? AND id NOT IN (SELECT id FROM receipts)",
				).run(now - 86400000);
			},
		};
	} catch (e) {
		db.close();
		throw e;
	}
}

// Authenticate the envelope separately. A direct owner message may have no usable text.
export function directOwnerTime(m, account, now) {
	if (m?.from_user_id !== account.owner || m.group_id || m.room_id || m.message_type !== 1)
		return;
	const at = Number(m.create_time_ms);
	if (
		!Number.isSafeInteger(at) ||
		at < Math.max(account.since - 2000, now - 600000) ||
		at > now + 60000
	)
		return;
	return at;
}

export function inbound(
	m,
	account,
	now,
	allowMedia = false,
	reportLong = false,
) {
	const at = directOwnerTime(m, account, now);
	if (at === undefined || !Array.isArray(m.item_list) || m.item_list.length !== 1) return;
	const item = m.item_list[0];
	const media =
		allowMedia &&
		((item?.type === 2 && item.image_item) ||
			(item?.type === 3 && item.voice_item) ||
			(item?.type === 4 && item.file_item));
	const text = media ? "media:" + item.type : item?.text_item?.text;
	if (
		(!media && item?.type !== 1) ||
		typeof text !== "string" ||
		!text.trim() ||
		(!reportLong && text.length > 3000)
	)
		return;
	const id = createHash("sha256")
		.update(
			JSON.stringify([account.bot, m.message_id || m.client_id || [at, text]]),
		)
		.digest("hex");
	if (!media && text.length > 3000) return { id, at, tooLong: true };
	return media ? { id, media: item, at } : { id, text: text.trim(), at };
}

export const serverId = (x) =>
  typeof x === "string" && /^[1-9]\d{0,19}$/.test(x)
    ? x
    : Number.isSafeInteger(x) && x > 0
      ? String(x)
      : undefined;
// The SDK may supply either ID or both. An explicit invalid value cannot be
// dropped in favour of a different field when deciding an approval.
export function quoteId(ref) {
  const record = (v) =>
    v !== null && typeof v === "object" && !Array.isArray(v);
  if (!record(ref)) return;
  const item = ref.message_item;
  if (Object.hasOwn(ref, "message_item") && !record(item)) return;
  const direct = serverId(ref.svr_id);
  if (Object.hasOwn(ref, "svr_id") && !direct) return;
  if (!item || !Object.hasOwn(item, "msg_id")) return direct;
  const nested = serverId(item.msg_id);
  if (direct && direct !== nested) return;
  return nested;
}
