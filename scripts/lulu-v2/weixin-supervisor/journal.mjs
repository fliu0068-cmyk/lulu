import { randomUUID, createHash } from "node:crypto";
const hash = (x) => createHash("sha256").update(x).digest("hex");
// One DB per binding. No raw files, model transcripts, auth tokens or raw receipts.
export function journal(db, now, clean) {
	db.exec(`CREATE TABLE IF NOT EXISTS operations(
 id TEXT PRIMARY KEY, parent TEXT, kind TEXT NOT NULL, state TEXT NOT NULL,
 stamp INTEGER NOT NULL, data TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS op_state ON operations(kind,state,stamp);
 CREATE TABLE IF NOT EXISTS owner_memory(id TEXT PRIMARY KEY, content TEXT NOT NULL, stamp INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS proposals(id TEXT PRIMARY KEY, target TEXT UNIQUE, sent INTEGER, expires INTEGER, body TEXT);
 DELETE FROM proposals;
 UPDATE operations SET state='interrupted' WHERE state IN ('planning','attempting','prepared');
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
		db.prepare("INSERT OR REPLACE INTO proposals VALUES(?,?,?,?,?)").run(
			randomUUID(),
			target,
			p.sent,
			p.expires,
			JSON.stringify(p),
		);
	}
	function take(p) {
		return (
			!!p?.nonce &&
			db
				.prepare("DELETE FROM proposals WHERE id=? AND expires>?")
				.run(p.nonce, now()).changes === 1
		);
	}
	function prune() {
		db.prepare(
			"DELETE FROM operations WHERE stamp<? AND state NOT IN ('planning','attempting','prepared')",
		).run(now() - 7 * 86400000);
	}
	prune();
	const memories = () =>
		db
			.prepare(
				"SELECT id,content FROM owner_memory ORDER BY stamp DESC LIMIT 32",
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
	const recent = (kind, n = 5) =>
		db
			.prepare(
				"SELECT state,stamp,data FROM operations WHERE kind=? ORDER BY stamp DESC,rowid DESC LIMIT ?",
			)
			.all(kind, n)
			.map((r) => ({ ...JSON.parse(r.data), state: r.state, at: r.stamp }));
	return {
		write,
		move,
		offer,
		list,
		take,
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
	switch (record.status ?? record.state) {
		case "accepted":
			return label + "的发送请求已被微信接口受理，无法确认手机是否收到。";
		case "upload_failed":
			return label + "上传失败，没有发出。";
		case "prepared":
			return label + "已准备好，还没有发送回执。";
		default:
			return label + "的发送结果未确认，未自动重发。";
	}
}
