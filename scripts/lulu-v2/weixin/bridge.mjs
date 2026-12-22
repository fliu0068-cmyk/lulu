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
 CREATE TABLE IF NOT EXISTS watches(home TEXT, n INTEGER, payload TEXT, PRIMARY KEY(home,n));
 CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY,at INTEGER,state TEXT);
 CREATE TABLE IF NOT EXISTS native_sends(id TEXT PRIMARY KEY,at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY,at INTEGER);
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
				detachShared(dir);
				db.exec(
					"DELETE FROM receipts; DELETE FROM watches; DELETE FROM remote_tasks; DELETE FROM native_sends",
				);
				db.prepare(
					"INSERT OR REPLACE INTO binding(id,auth,since) VALUES(1,?,?)",
				).run(JSON.stringify(auth), since);
			},
			clear() {
				detachShared(dir);
				db.exec(
					"BEGIN;DELETE FROM seen;DELETE FROM binding; DELETE FROM receipts; DELETE FROM watches; DELETE FROM remote_tasks; DELETE FROM native_sends;COMMIT;",
				);
			},
			pendingWatches(home) {
				return db
					.prepare("SELECT n,payload FROM watches WHERE home=?")
					.all(home)
					.map(({ n, payload }) => [n, JSON.parse(payload)]);
			},
			saveWatch(home, n, value) {
				if (value)
					db.prepare("INSERT OR REPLACE INTO watches VALUES(?,?,?)").run(
						home,
						n,
						JSON.stringify(value),
					);
				else
					db.prepare("DELETE FROM watches WHERE home=? AND n=?").run(home, n);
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
			seen(id) {
				return !!db.prepare("SELECT 1 FROM seen WHERE id=?").get(id);
			},
			pendingClaims(limit = 10) {
				return db
					.prepare(
						"SELECT id,at,state,evidence FROM receipts WHERE state IN ('claimed','handled','unknown') ORDER BY at DESC,rowid DESC LIMIT ?",
					)
					.all(limit);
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
			reserveNative(id, at) {
				return db.prepare("INSERT OR IGNORE INTO native_sends VALUES(?,?)")
					.run(id, at).changes === 1;
			},
			advance(cursor, now) {
				db.prepare("UPDATE binding SET cursor=?").run(cursor);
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

export function inbound(
	m,
	account,
	now,
	allowMedia = false,
	reportLong = false,
) {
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
		(!reportLong && text.length > 3000)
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
	if (!media && text.length > 3000) return { id, at, tooLong: true };
	return media ? { id, media: item, at } : { id, text: text.trim(), at };
}

// Never dispatch queued commands or attachments from before startup.
export function startupGuard(answer, since) {
	let warned = false;
	const guarded = Object.assign((text, at) => answer(text, at), answer);
	guarded.reject = (input) => {
		if (input.at < since - 2000) {
			if (warned) return null;
			warned = true;
			answer.interrupt?.();
			return "噜噜刚恢复连接，已跳过重启前积压的消息。请先核对任务进度和待审批，再重发未提交的需求或附件。";
		}
		if (input.tooLong) {
			answer.interrupt?.();
			return "这条消息超过 3000 字，未执行。请缩短后重发。";
		}
	};
	guarded.failure = () => {
		answer.interrupt?.();
		return "这次处理出了问题，执行结果不确定，未自动重试。请先核对任务进度或文件，再决定是否重发。";
	};
	return guarded;
}

function evidenceOf(result) {
	if (result?.error || result?.errmsg) return "unknown";
	const codes = [result?.ret, result?.errcode].filter((x) => x !== undefined);
	if (!codes.length || codes.some((x) => x !== 0)) return "unknown";
	if (result.hasServerId === true) return "server_id";
	return result.acceptedOnly === true ? "empty" : "code_only";
}

function expired(result) {
	return result?.ret === -14 || result?.errcode === -14;
}

// The recipient and transport configuration always come from the live binding.
export async function dispatchReply(
	state,
	api,
	answer,
	reply,
	{
		account: expected,
		input,
		received,
		contextToken,
		signal,
		log = console.log,
	},
) {
	const account = state.get();
	const currentBinding = () => {
		const live = state.get();
		return (
			!signal?.aborted &&
			live &&
			expected &&
			live.owner === expected.owner &&
			live.bot === expected.bot &&
			live.since === expected.since
		);
	};
	if (!account || !currentBinding()) return "stop";
	const opts = { baseUrl: account.baseUrl, token: account.token };
	let evidence = "unknown",
		sendingAttachment = false,
		accepted = false;
	try {
		let outgoing;
		if (typeof reply === "string")
			outgoing = {
				type: 1,
				text_item: {
					text:
						answer.beforeReply && !(await answer.beforeReply(reply))
							? "授权或任务状态已变化，未发送报告。"
							: reply,
				},
			};
		else {
			if (!Buffer.isBuffer(reply.data) || !(await answer.valid?.())) return;
			if (reply.recheck && !(await reply.recheck())) throw Error("changed");
			if (!currentBinding()) return "stop";
			answer.attempted?.(reply);
			try {
				outgoing = await attachmentItem(reply, account.owner, opts, api.upload);
			} catch {
				// No attachment message has been dispatched yet. Do not retry the upload.
				reply.uploadFailed?.();
				log("附件上传未完成，改为提示本人手动取回。");
				outgoing = {
					type: 1,
					text_item: {
						text: reply.lookupResult
							? reply.lookupResult + "\n附件上传未完成，未重试。"
							: "附件上传未完成，未自动重试。可说「" +
								(reply.uploadFailed ? "重发上一份附件" : "再发一次") +
								"」核对并重发，或说「查看工作文件」选择回传。",
					},
				};
			}
			if (outgoing.type === 4) reply.uploaded?.();
			if (!currentBinding()) return "stop";
			if (!(await answer.valid())) throw Error("changed");
			if (reply.recheck && outgoing.type === 4 && !(await reply.recheck()))
				throw Error("changed");
		}
		if (!currentBinding()) return "stop";
		if (outgoing.type === 4) {
			reply.sending?.();
			sendingAttachment = true;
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
					context_token: contextToken,
				},
			},
		});
		if (expired(result)) return "expired";
		// Arrival delta includes transport delay. Never log the account, body or raw receipt.
		const fields = ["ret", "errcode"].filter(
			(key) => result?.[key] !== undefined,
		);
		log(
			`回执字段 ${fields.join(",") || "无"}，接收时间差 ${input ? received - input.at : 0} ms。`,
		);
		if (!currentBinding()) return "stop";
		if (
			sendingAttachment &&
			[result?.ret, result?.errcode].some(
				(code) => Number.isSafeInteger(code) && code !== 0,
			)
		) {
			evidence = "rejected";
			throw Error("rejected");
		}
		evidence = evidenceOf(result);
		if (evidence === "unknown" || evidence === "empty")
			throw Error("unconfirmed");
		if (input) state.receipt?.(input.id, "accepted", evidence);
		accepted = true;
		if (typeof reply === "string")
			answer.delivered?.(outgoing.text_item.text, evidence);
		else if (outgoing.type === 4) reply.receipt?.("accepted", evidence);
		else reply.receipt?.("upload_failed", "upload_failed", evidence);
		log(
			result.hasServerId
				? "微信接口返回消息编号，手机送达未知。"
				: "微信接口只返回成功码，手机送达未知。",
		);
	} catch (error) {
		// Local callback failures cannot invalidate a persisted transport receipt.
		if (accepted) {
			log("微信接口已受理，本机回执处理异常，未重发。");
			return;
		}
		// The SDK throws on nonzero sendMessage ret. Never log its raw error.
		if (
			error instanceof Error &&
			/^sendMessage ret=-14(?:\s|$)/u.test(error.message)
		)
			return "expired";
		if (!currentBinding()) return "stop";
		if (
			sendingAttachment &&
			(evidence === "rejected" ||
				(error instanceof Error &&
					/^sendMessage ret=-?[1-9]\d*(?:\s|$)/u.test(error.message)))
		) {
			if (input) state.receipt?.(input.id, "rejected", "rejected");
			reply.receipt?.("rejected", "rejected");
			log("微信接口拒绝附件消息，未重发。");
			return;
		}
		if (input) state.receipt?.(input.id, "unknown", evidence);
		reply?.receipt?.("unknown", evidence);
		log("回复结果未确认，不自动重发。");
	}
}

// The SDK needs the owner's current conversation token for delayed replies.
// Keep it in memory only, and never carry it across a binding change.
const replyContexts = new WeakMap();
export async function poll(state, api, answer, log = console.log, signal) {
	const account = state.get();
	if (!account) throw Error("unbound");
	const opts = { baseUrl: account.baseUrl, token: account.token };
	const sameBinding = () => {
		const live = state.get();
		return (
			live &&
			live.owner === account.owner &&
			live.bot === account.bot &&
			live.since === account.since
		);
	};
	const r = await api.getUpdates({
		...opts,
		get_updates_buf: account.cursor,
		timeoutMs: 25000,
		abortSignal: signal,
	});
	if (!sameBinding()) return "stop";
	if (expired(r)) return "expired";
	if (r.ret || r.errcode) throw Error("poll");
	for (const m of r.msgs ?? []) {
		if (signal?.aborted) return "stop";
		const received = Date.now();
		const input = inbound(
			m,
			account,
			received,
			!!answer.media,
			!!answer.reject,
		);
		if (!input || !state.claim(input.id, input.at)) continue;
		answer.processing?.(input, m.item_list?.[0]?.text_item?.text);
		if (m.context_token)
			replyContexts.set(state, {
				owner: account.owner,
				bot: account.bot,
				since: account.since,
				token: m.context_token,
			});
		// Claim before either external call. Never replay an uncertain send.
		let reply;
		try {
			reply = answer.reject?.(input);
			if (reply === undefined)
				reply = input.media
					? await answer.media(input.media, input.at)
					: await answer(input.text, input.at);
		} catch {
			log("消息处理异常，未重试。");
			reply = answer.failure?.();
		}
		if (!sameBinding()) return "stop";
		state.receipt?.(input.id, reply ? "handled" : "silent");
		if (!reply) continue;
		if (signal?.aborted) return "stop";
		const status = await dispatchReply(state, api, answer, reply, {
			account,
			input,
			received,
			contextToken: m.context_token,
			signal,
			log,
		});
		if (status) return status;
	}
	if (!sameBinding()) return "stop";
	if (r.get_updates_buf) state.advance(r.get_updates_buf, Date.now());
	// Keep notices out of the middle of a request/response or approval batch.
	if (answer.notice && !r.msgs?.length && !signal?.aborted) {
		const notice = await answer.notice();
		const text = typeof notice === "string" ? notice : notice?.text;
		let acknowledged = false;
		try {
			if (text && !signal?.aborted && (await answer.valid?.())) {
				const current = state.get();
				if (
					!current ||
					current.owner !== account.owner ||
					current.bot !== account.bot ||
					current.since !== account.since ||
					signal?.aborted
				)
					return "stop";
				try {
					const ctx = replyContexts.get(state);
					const token =
						ctx?.since === account.since &&
						ctx?.owner === account.owner &&
						ctx?.bot === account.bot
							? ctx.token
							: undefined;
					let evidence;
					const validNow = async () => {
						if (!(await answer.valid?.())) return false;
						const live = state.get();
						return (
							!signal?.aborted &&
							live?.owner === account.owner &&
							live?.since === account.since &&
							live?.bot === account.bot
						);
					};
					const send = async (item) => {
						if (!(await validNow())) return "stop";
						const result = await api.sendMessage({
							...opts,
							body: {
								msg: {
									from_user_id: "",
									to_user_id: account.owner,
									client_id: randomUUID(),
									message_type: 2,
									message_state: 2,
									item_list: [item],
									context_token: token,
								},
							},
						});
						if (expired(result)) return "expired";
						if (!(await validNow())) return "stop";
						evidence = evidenceOf(result);
						if (evidence === "unknown" || evidence === "empty")
							throw Error("unconfirmed");
					};
					let failure = "";
					for (const file of notice.files ?? []) {
						if (!(await validNow())) return "stop";
						try {
							const item = await attachmentItem(
								file,
								account.owner,
								opts,
								api.upload,
							);
							const stop = await send(item);
							if (stop) return stop;
						} catch (e) {
							if (/^sendMessage ret=-14(?:\s|$)/u.test(e?.message))
								return "expired";
							failure += "\n" + file.name + " 发送未确认，可从工作文件中取回。";
						}
					}
					const stop = await send({
						type: 1,
						text_item: { text: text + failure },
					});
					if (stop) return stop;
					answer.delivered?.(text + failure, evidence);
					acknowledged = !failure;
					log("任务通知已提交，手机送达未知。");
				} catch (error) {
					if (
						error instanceof Error &&
						/^sendMessage ret=-14(?:\s|$)/u.test(error.message)
					)
						return "expired";
					log("任务通知结果未确认，不重复发送。");
				}
			}
		} finally {
			if (text && !acknowledged) answer.noticeUnconfirmed?.(text);
		}
	}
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
