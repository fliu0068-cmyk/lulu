import { randomUUID, createHash } from "node:crypto";
const hash = (x) => createHash("sha256").update(x).digest("hex");
// One DB per binding. No raw files, model transcripts, auth tokens or raw receipts.
export function journal(db, now, clean, unresolved = new Set()) {
	db.exec(`CREATE TABLE IF NOT EXISTS operations(
 id TEXT PRIMARY KEY, parent TEXT, kind TEXT NOT NULL, state TEXT NOT NULL,
 stamp INTEGER NOT NULL, data TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS op_state ON operations(kind,state,stamp);
 CREATE TABLE IF NOT EXISTS owner_memory(id TEXT PRIMARY KEY, content TEXT NOT NULL, stamp INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS proposals(id TEXT PRIMARY KEY, target TEXT UNIQUE, sent INTEGER, expires INTEGER, body TEXT);
 CREATE TABLE IF NOT EXISTS goal_tasks(goal TEXT NOT NULL,task TEXT NOT NULL,PRIMARY KEY(goal,task));
 CREATE INDEX IF NOT EXISTS delivery_digest ON operations(json_extract(data,'$.digest'),json_extract(data,'$.ref')) WHERE kind='delivery';
 CREATE INDEX IF NOT EXISTS goal_input ON operations(parent,kind);
 DELETE FROM proposals;
 UPDATE operations SET state='interrupted' WHERE state IN ('planning','attempting','prepared','uploaded','sending','fallback');
 `);
	const write = (kind, state, data = {}, parent = null) => {
		const id = randomUUID();
		db.prepare("INSERT INTO operations VALUES(?,?,?,?,?,?)").run(
			id,
			parent,
			kind,
			state,
			now(),
			JSON.stringify(data),
		);
		return id;
	};
	const move = (id, state, from) =>
		db
			.prepare("UPDATE operations SET state=?,stamp=? WHERE id=? AND state=?")
			.run(state, now(), id, from).changes === 1;
	function list() {
		db.prepare("DELETE FROM proposals WHERE expires<=?").run(now());
		return db
			.prepare("SELECT * FROM proposals ORDER BY sent DESC,rowid DESC LIMIT 10")
			.all()
			.map((v) => ({ ...JSON.parse(v.body), sent: v.sent, nonce: v.id }));
	}
	function offer(p) {
		if (!p?.natural || !p.sent || p.expires <= now()) return;
		const target = hash(
			JSON.stringify([p.op, p.ref || p.id || p.app?.path || p.prompt]),
		);
		const nonce = randomUUID();
		db.prepare("INSERT OR REPLACE INTO proposals VALUES(?,?,?,?,?)").run(
			nonce,
			target,
			p.sent,
			p.expires,
			JSON.stringify(p),
		);
		return nonce;
	}
	function take(p) {
		return (
			!!p?.nonce &&
			db
				.prepare("DELETE FROM proposals WHERE id=? AND expires>?")
				.run(p.nonce, now()).changes === 1
		);
	}
	// Consume only the displayed offer. A revision records lineage, never approval.
	function reviseDelivery(p, goal) {
		if (!p?.nonce || p.op !== "delivery" || !goal) return false;
		db.exec("SAVEPOINT revise_delivery");
		try {
			const current = db
				.prepare(
					"SELECT data FROM operations WHERE id=? AND kind='goal' AND state='planning'",
				)
				.get(goal);
			const offer = db
				.prepare("SELECT body FROM proposals WHERE id=? AND expires>?")
				.get(p.nonce, now());
			if (!current || !offer) return false;
			const { origin, ref, digest, op } = JSON.parse(offer.body);
			if (op !== "delivery" || ref !== p.ref || digest !== p.digest || !take(p))
				return false;
			const old =
				origin &&
				db
					.prepare("SELECT data FROM operations WHERE id=? AND kind='goal'")
					.get(origin);
			if (old) {
				const version = (JSON.parse(old.data).version ?? 1) + 1;
				db.prepare(
					"UPDATE operations SET data=json_set(data,'$.previousGoal',?,'$.version',?) WHERE id=?",
				).run(origin, version, goal);
				if (
					!db
						.prepare(
							"SELECT 1 FROM proposals WHERE json_extract(body,'$.origin')=?",
						)
						.get(origin)
				)
					move(origin, "superseded", "proposed");
			}
			write("delivery_revision", "withdrawn", { ref, digest }, goal);
			return true;
		} catch (error) {
			db.exec("ROLLBACK TO revise_delivery");
			throw error;
		} finally {
			db.exec("RELEASE revise_delivery");
		}
	}
	function prune() {
		// A retained attempt needs both its original request and its confirmation.
		// Follow only goal ancestry. UNION terminates even on cyclic legacy data.
		db.prepare(`WITH RECURSIVE keep(id) AS (
			SELECT id FROM operations WHERE stamp>=?
				OR state IN ('planning','attempting','prepared','uploaded','sending','fallback','interrupted','uncertain','unknown')
				OR (kind='goal' AND parent IN (SELECT value FROM json_each(?)))
			UNION
			SELECT o.parent FROM keep k JOIN operations o ON o.id=k.id
				WHERE o.parent IS NOT NULL AND (o.kind IN ('delivery','dispatch')
					OR o.state IN ('interrupted','uncertain','unknown'))
			UNION
			SELECT g.id FROM keep k JOIN operations o ON o.id=k.id
				JOIN operations g ON g.id=json_extract(o.data,'$.confirmationGoal')
				WHERE o.kind IN ('delivery','dispatch') AND g.kind='goal'
			UNION
			SELECT g.id FROM keep k JOIN operations o ON o.id=k.id
				JOIN operations g ON g.id=json_extract(o.data,'$.previousGoal')
				WHERE o.kind='goal' AND g.kind='goal'
		)
		DELETE FROM operations WHERE id NOT IN (SELECT id FROM keep)`).run(
			now() - 7 * 86400000,
			JSON.stringify([...unresolved]),
		);
	}
	prune();
	db.exec(
		"DELETE FROM goal_tasks WHERE goal NOT IN (SELECT id FROM operations WHERE kind='goal')",
	);
	// The original ingress id is already a digest, scoped to this binding.
	function pending(limit = 10) {
		return db
			.prepare(`SELECT id,parent,kind,state,stamp,data FROM operations
			WHERE state IN ('unknown','interrupted','uncertain') AND kind IN ('goal','delivery','dispatch')
			ORDER BY stamp DESC,rowid DESC LIMIT ?`)
			.all(limit)
			.map(({ id, parent, kind, state, stamp, data }) => ({
				...JSON.parse(data),
				id,
				parent,
				kind,
				state,
				at: stamp,
			}));
	}
	// Only a prior process can leave an interrupted claim. A live turn (including
	// this query) may still be preparing a response in the other lane.
	function reviewInputs(rows, startup = unresolved) {
		let missing = 0,
			interrupted = 0,
			empty = 0,
			unknown = 0;
		for (const row of rows) {
			if (row.state === "unknown") {
				if (row.evidence === "empty") empty++;
				else unknown++;
			} else if (startup.has(row.id)) {
				if (row.state === "claimed" && !forInput(row.id)) missing++;
				else if (row.state === "handled" || row.state === "claimed")
					interrupted++;
			}
		}
		return [
			missing &&
				"有 " + missing + " 条中断消息未查到目标记录，未重放。请核对后再交办。",
			interrupted &&
				"有 " +
					interrupted +
					" 条消息在处理或回复时中断，未自动重试。请先核对执行结果。",
			empty &&
				"有 " + empty + " 条回复的接口回执为空，未确认发送，未自动重发。",
			unknown && "有 " + unknown + " 条回复的发送结果未知，未自动重发。",
		].filter(Boolean);
	}
	function link(goal, task) {
		if (!goal || !task) return false;
		return (
			db
				.prepare(`INSERT OR IGNORE INTO goal_tasks(goal,task)
			SELECT id,? FROM operations WHERE kind='goal' AND id=?`)
				.run(task, goal).changes === 1
		);
	}
	// Only evidence links survive a restart. They carry no consent or capability.
	function resolveDispatch(id, from, task) {
		if (!task || !["attempting", "interrupted", "unknown"].includes(from))
			return false;
		db.exec("SAVEPOINT resolve_dispatch");
		try {
			const row = db
				.prepare(
					"SELECT parent,data FROM operations WHERE kind='dispatch' AND id=? AND state=?",
				)
				.get(id, from);
			if (!row || !move(id, "queued", from)) return false;
			const { confirmationGoal } = JSON.parse(row.data);
			link(row.parent, task);
			link(confirmationGoal, task);
			if (row.parent) move(row.parent, "dispatched", "proposed");
			return true;
		} catch (e) {
			db.exec("ROLLBACK TO resolve_dispatch");
			throw e;
		} finally {
			db.exec("RELEASE resolve_dispatch");
		}
	}
	function forInput(id) {
		const row = db
			.prepare(
				"SELECT id,state,data FROM operations WHERE kind='goal' AND parent=? ORDER BY rowid DESC LIMIT 1",
			)
			.get(id);
		return (
			row && {
				...JSON.parse(row.data),
				id: row.id,
				state: row.state,
				tasks: tasks(row.id),
			}
		);
	}
	const tasks = (goal) =>
		db
			.prepare("SELECT task FROM goal_tasks WHERE goal=? ORDER BY rowid")
			.all(goal)
			.map((x) => x.task);
	function evidence(id, value) {
		if (
			![
				"server_id",
				"code_only",
				"empty",
				"unknown",
				"rejected",
				"upload_failed",
			].includes(value)
		)
			return false;
		return (
			db
				.prepare(
					"UPDATE operations SET data=json_set(data,'$.evidence',?) WHERE id=?",
				)
				.run(value, id).changes === 1
		);
	}
	const memories = () =>
		db
			.prepare(
				"SELECT id,content,stamp FROM owner_memory ORDER BY stamp DESC LIMIT 32",
			)
			.all();
	function remember(text, replace) {
		if (!text || text.length > 160 || clean(text) !== text) return false;
		if (replace && !memories().some((r) => r.id === replace)) return false;
		db.prepare("INSERT OR REPLACE INTO owner_memory VALUES(?,?,?)").run(
			replace || hash(text).slice(0, 12),
			text,
			now(),
		);
		db.exec(
			"DELETE FROM owner_memory WHERE id NOT IN(SELECT id FROM owner_memory ORDER BY stamp DESC,rowid DESC LIMIT 32)",
		);
		return true;
	}
	function forget(id) {
		return (
			db.prepare("DELETE FROM owner_memory WHERE id=?").run(id).changes === 1
		);
	}
	function deliveryStep(id, from, to) {
		const field = {
			attempting: "uploadStarted",
			uploaded: "uploaded",
			sending: "sendStarted",
			fallback: "uploadFailed",
		}[to];
		if (!field) return false;
		const at = now();
		return (
			db
				.prepare(
					"UPDATE operations SET state=?,stamp=?,data=json_set(data,?,?, '$.lastPhase',?) WHERE id=? AND kind='delivery' AND state=?",
				)
				.run(to, at, "$." + field, at, to, id, from).changes === 1
		);
	}
	function delivery(ref, digest) {
		const row = db
			.prepare(
				"SELECT id,parent,state,stamp,data FROM operations WHERE kind='delivery' AND json_extract(data,'$.digest')=? AND json_extract(data,'$.ref')=? ORDER BY rowid DESC LIMIT 1",
			)
			.get(digest, ref);
		if (row)
			return {
				...JSON.parse(row.data),
				id: row.id,
				parent: row.parent,
				state: row.state,
				at: row.stamp,
			};
	}
	function seenBytes(digest) {
		return !!db
			.prepare(
				"SELECT 1 FROM operations WHERE kind='delivery' AND json_extract(data,'$.digest')=? LIMIT 1",
			)
			.get(digest);
	}
	function prepareDelivery(data, parent, allowCopy) {
		db.exec("SAVEPOINT prepare_delivery");
		try {
			const last = delivery(data.ref, data.digest);
			if (
				last
					? !data.retryOf ||
						data.retryFeedbackVersion !==
							(last.feedbackInputAt ?? last.feedbackAt ?? 0) ||
						data.retryOf !== last.actionId ||
						data.actionId === last.actionId ||
						![
							"accepted",
							"unknown",
							"interrupted",
							"rejected",
							"upload_failed",
						].includes(last.state)
					: data.retryOf || (!allowCopy && seenBytes(data.digest))
			)
				return;
			const id = write("delivery", "prepared", data, parent);
			if (parent) move(parent, "attachment", "proposed");
			return id;
		} catch (e) {
			db.exec("ROLLBACK TO prepare_delivery");
			throw e;
		} finally {
			db.exec("RELEASE prepare_delivery");
		}
	}
	function feedback(actionId, outcome, inputAt) {
		if (
			!/^[0-9a-f]{64}$/u.test(actionId ?? "") ||
			!["missing", "received", "opened"].includes(outcome) ||
			!Number.isSafeInteger(inputAt) ||
			inputAt > now()
		)
			return false;
		db.exec("SAVEPOINT owner_feedback");
		try {
			const row = db
				.prepare(
					"SELECT id,data,stamp FROM operations WHERE kind='delivery' AND json_extract(data,'$.actionId')=? ORDER BY rowid DESC LIMIT 1",
				)
				.get(actionId);
			if (!row) return false;
			const data = JSON.parse(row.data);
			if (
				inputAt <=
				Math.max(row.stamp, data.feedbackInputAt ?? data.feedbackAt ?? 0)
			)
				return false;
			if (data.feedback !== outcome)
				write("delivery_feedback", outcome, { inputAt }, row.id);
			db.prepare(
				"UPDATE operations SET data=json_set(data,'$.feedback',?,'$.feedbackAt',?,'$.feedbackInputAt',?) WHERE id=?",
			).run(outcome, now(), inputAt, row.id);
			return true;
		} catch (e) {
			db.exec("ROLLBACK TO owner_feedback");
			throw e;
		} finally {
			db.exec("RELEASE owner_feedback");
		}
	}
	function fallbackReceipt(id, value) {
		if (!["server_id", "code_only", "empty", "unknown"].includes(value)) return;
		db.prepare(
			"UPDATE operations SET data=json_set(data,'$.noticeEvidence',?) WHERE kind='delivery' AND state='fallback' AND id=?",
		).run(value, id);
	}
	function clearDelivery(ref, digest) {
		db.prepare(
			"DELETE FROM proposals WHERE json_extract(body,'$.op')='delivery' AND json_extract(body,'$.ref')=? AND json_extract(body,'$.digest')=?",
		).run(ref, digest);
	}
	const recent = (kind, n = 5) =>
		db
			.prepare(
				"SELECT state,stamp,data FROM operations WHERE kind=? ORDER BY stamp DESC,rowid DESC LIMIT ?",
			)
			.all(kind, n)
			.map((r) => ({ ...JSON.parse(r.data), state: r.state, at: r.stamp }));
	return {
		write,
		pending,
		reviewInputs,
		link,
		resolveDispatch,
		tasks,
		evidence,
		deliveryStep,
		delivery,
		seenBytes,
		prepareDelivery,
		feedback,
		fallbackReceipt,
		clearDelivery,
		forInput,
		move,
		offer,
		list,
		take,
		reviseDelivery,
		clear: () => db.exec("DELETE FROM proposals"),
		memories,
		remember,
		forget,
		recent,
	};
}
export function deliveryReport(record) {
	if (!record) return "没有查到这份文件的发送记录，不能确认发出。";
	const label = "「" + record.name + "」";
	const status = record.status ?? record.state;
	if (record.feedback) {
		const transport =
			status === "rejected"
				? "微信接口拒绝附件消息"
				: status === "accepted"
					? "微信接口已受理"
					: status === "upload_failed"
						? "当时上传失败"
						: "接口结果未确认";
		const observed = {
			missing: "未收到",
			received: "已收到",
			opened: "已收到并打开",
		}[record.feedback];
		if (observed)
			return (
				label + "的发送记录为「" + transport + "」。你反馈" + observed + "。"
			);
	}
	if (status === "interrupted" && record.lastPhase === "fallback")
		return label + "上传失败，提示消息的回执未核实。";
	if (status === "interrupted" && record.lastPhase === "uploaded")
		return label + "已上传，未确认提交附件消息，未自动重发。";
	switch (status) {
		case "accepted":
			if (record.evidence === "empty")
				return label + "的接口回执为空，发送结果未确认，未自动重发。";
			if (record.evidence === "code_only")
				return (
					label +
					"的发送请求已被微信接口受理，只返回成功码，没有消息编号，无法确认手机是否收到。"
				);
			if (record.evidence === "server_id")
				return (
					label + "的发送请求已被微信接口受理并返回编号，无法确认手机是否收到。"
				);
			return label + "的发送请求已被微信接口受理，无法确认手机是否收到。";
		case "rejected":
			return label + "微信接口拒绝附件消息，未自动重发。";
		case "upload_failed":
			return label + "上传失败，没有发出。";
		case "prepared":
			return label + "已准备好，还没有发送回执。";
		default:
			return label + "的发送结果未确认，未自动重发。";
	}
}
