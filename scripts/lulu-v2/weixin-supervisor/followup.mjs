// Capture a version before the legacy watcher removes it. Retry observations only.
// A crash after a handoff is ambiguous: never repeat it automatically.
export function followup(db, now) {
	db.exec(`CREATE TABLE IF NOT EXISTS followup(
 task TEXT NOT NULL, version TEXT NOT NULL, n INTEGER NOT NULL,
 phase TEXT NOT NULL, created INTEGER NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL,
 PRIMARY KEY(task,version));
 UPDATE followup SET phase='unknown' WHERE phase IN ('dispatch','sending');`);
	if (
		!db
			.prepare("PRAGMA table_info(followup)")
			.all()
			.some((x) => x.name === "evidence")
	)
		db.exec("ALTER TABLE followup ADD COLUMN evidence TEXT");
	db.prepare(
		"DELETE FROM followup WHERE created<? AND phase NOT IN ('unknown','expired','pending')",
	).run(now() - 7 * 86400000);
	const capture = ({ completed, version, n }) => {
		if (!completed || !version || !Number.isSafeInteger(n)) return false;
		db.prepare(
			"INSERT OR IGNORE INTO followup(task,version,n,phase,created,due,attempts) VALUES(?,?,?,'pending',?,?,0)",
		).run(completed, version, n, now(), now());
		return true;
	};
	function transition(r, from, to, evidence = null) {
		return (
			db
				.prepare(
					"UPDATE followup SET phase=?,evidence=? WHERE task=? AND version=? AND phase=?",
				)
				.run(to, evidence, r.completed, r.version, from).changes === 1
		);
	}
	function expire() {
		db.prepare(
			"UPDATE followup SET phase='expired' WHERE phase='pending' AND created<?",
		).run(now() - 21600000);
	}
	function pendingReview(limit = 10) {
		expire();
		return db
			.prepare(
				"SELECT task,version,n,phase,evidence FROM followup WHERE phase IN ('unknown','expired') OR evidence='empty' ORDER BY created DESC,rowid DESC LIMIT ?",
			)
			.all(limit);
	}
	function next() {
		expire();
		const row = db
			.prepare(
				"SELECT task AS completed,version,n,attempts,created FROM followup WHERE phase='pending' AND due<=? ORDER BY due,rowid LIMIT 1",
			)
			.get(now());
		if (row)
			db.prepare(
				"UPDATE followup SET due=?,attempts=attempts+1 WHERE task=? AND version=?",
			).run(
				now() + Math.min(120000, 3000 * 2 ** Math.min(row.attempts, 6)),
				row.completed,
				row.version,
			);
		return row;
	}
	function status(task, version) {
		return db
			.prepare("SELECT phase FROM followup WHERE task=? AND version=?")
			.get(task, version)?.phase;
	}
	return { capture, next, transition, status, pendingReview };
}
export function activity(entries) {
	const current = entries.slice(
		entries.findLastIndex((x) => x.role === "prompt") + 1,
	);
	const tools = current.filter((x) => x.role === "tool");
	return {
		attempts: tools.length,
		completed: tools.filter((x) => x.status === "completed").length,
		failed: tools.filter((x) => x.status === "failed").length,
		reported: current.some((x) => x.role === "agent" && x.text?.trim()),
		last: tools.at(-1)?.status,
	};
}
