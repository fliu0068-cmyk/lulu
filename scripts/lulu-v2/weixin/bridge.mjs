import { attachmentItem } from "./media.mjs";
import { detachShared } from "../../../apps/agentherd/packages/herder/src/lulu-link.ts";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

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
 CREATE TABLE IF NOT EXISTS remote_tasks(seq INTEGER PRIMARY KEY,home TEXT NOT NULL,id TEXT NOT NULL,UNIQUE(home,id));
 CREATE TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY,at INTEGER);
 COMMIT;`);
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
				detachShared(dir);
				db.exec("DELETE FROM remote_tasks");
				db.prepare(
					"INSERT OR REPLACE INTO binding(id,auth,since) VALUES(1,?,?)",
				).run(JSON.stringify(auth), since);
			},
			clear() {
				detachShared(dir);
				db.exec(
					"BEGIN;DELETE FROM seen;DELETE FROM binding; DELETE FROM remote_tasks;COMMIT;",
				);
			},
			taskIds(home) {
				return db
					.prepare("SELECT id FROM remote_tasks WHERE home=? ORDER BY seq")
					.all(home)
					.map((r) => r.id);
			},
			rememberTask(home, id) {
				db.prepare("INSERT INTO remote_tasks(home,id) VALUES(?,?)").run(
					home,
					id,
				);
			},
			claim(id, at) {
				return (
					db.prepare("INSERT OR IGNORE INTO seen VALUES(?,?)").run(id, at)
						.changes === 1
				);
			},
			advance(cursor, now) {
				db.prepare("UPDATE binding SET cursor=?").run(cursor);
				db.prepare("DELETE FROM seen WHERE at < ?").run(now - 86400000);
			},
		};
	} catch (e) {
		db.close();
		throw e;
	}
}

export function inbound(m, account, now, allowMedia = false) {
	if (
		m?.from_user_id !== account.owner ||
		m.group_id ||
		m.room_id ||
		m.message_type !== 1 ||
		m.item_list?.length !== 1
	)
		return;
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
		text.length > 3000
	)
		return;
	const at = Number(m.create_time_ms);
	if (
		!Number.isSafeInteger(at) ||
		at < Math.max(account.since - 2000, now - 600000) ||
		at > now + 60000
	)
		return;
	const id = createHash("sha256")
		.update(
			JSON.stringify([account.bot, m.message_id || m.client_id || [at, text]]),
		)
		.digest("hex");
	return media ? { id, media: item, at } : { id, text: text.trim(), at };
}

function expired(result) {
	return result?.ret === -14 || result?.errcode === -14;
}

export async function poll(state, api, answer, log = console.log, signal) {
	const account = state.get();
	if (!account) throw Error("unbound");
	const opts = { baseUrl: account.baseUrl, token: account.token };
	const r = await api.getUpdates({
		...opts,
		get_updates_buf: account.cursor,
		timeoutMs: 25000,
		abortSignal: signal,
	});
	if (expired(r)) return "expired";
	if (r.ret || r.errcode) throw Error("poll");
	for (const m of r.msgs ?? []) {
		if (signal?.aborted) return "stop";
		const received = Date.now();
		const input = inbound(m, account, received, !!answer.media);
		if (!input || !state.claim(input.id, input.at)) continue;
		// Claim before either external call. Never replay an uncertain send.
		let reply;
		try {
			reply = input.media
				? await answer.media(input.media, input.at)
				: await answer(input.text, input.at);
		} catch {
			log("模型请求失败，未重试。");
			continue;
		}
		if (!reply) continue;
		if (signal?.aborted) return "stop";
		try {
			let outgoing;
			if (typeof reply === "string")
				outgoing = { type: 1, text_item: { text: reply } };
			else {
				if (!Buffer.isBuffer(reply.data) || !(await answer.valid?.())) continue;
				outgoing = await attachmentItem(reply, account.owner, opts, api.upload);
				if (signal?.aborted || !(await answer.valid())) continue;
			}
			const result = await api.sendMessage({
				...opts,
				body: {
					msg: {
						from_user_id: "",
						to_user_id: account.owner,
						client_id: randomUUID(),
						message_type: 2,
						message_state: 2,
						item_list: [outgoing],
						context_token: m.context_token,
					},
				},
			});
			if (expired(result)) return "expired";
			// Arrival delta includes transport delay. Never log the account, body or raw receipt.
			const fields = ["ret", "errcode"].filter(
				(key) => result?.[key] !== undefined,
			);
			log(
				`回执字段 ${fields.join(",") || "无"}，接收时间差 ${received - input.at} ms。`,
			);
			const codes = [result?.ret, result?.errcode].filter(
				(code) => code !== undefined,
			);
			if (!codes.length || codes.some((code) => code !== 0)) throw Error();
			if (typeof reply === "string") answer.delivered?.(reply);
			log("已回复一条本人私聊。");
		} catch (error) {
			// The SDK throws on nonzero sendMessage ret. Never log its raw error.
			if (
				error instanceof Error &&
				/^sendMessage ret=-14(?:\s|$)/u.test(error.message)
			)
				return "expired";
			log("回复结果未确认，不自动重发。");
		}
	}
	if (r.get_updates_buf) state.advance(r.get_updates_buf, Date.now());
	return "ok";
}

export async function listen(
	state,
	api,
	answer,
	signal,
	log = console.log,
	wait = sleep,
) {
	let failures = 0;
	while (!signal.aborted) {
		let delay = 500;
		try {
			const status = await poll(state, api, answer, log, signal);
			if (status === "expired") {
				log("绑定已失效。请运行 login 重新扫码。");
				return;
			}
			if (status === "stop") return;
			if (failures) log("微信连接已恢复。");
			failures = 0;
		} catch (e) {
			if (signal.aborted) return;
			if (e.code === "ERR_SQLITE_ERROR") throw e;
			delay = Math.min(30000, 1000 * 2 ** Math.min(failures++, 5));
			if (failures === 1) log("连接中断，正在重连。");
		}
		await wait(delay, undefined, { signal }).catch((e) => {
			if (!signal.aborted) throw e;
		});
	}
}
