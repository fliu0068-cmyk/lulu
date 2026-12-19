// One slot per owner database. Only the owner's normalized edit is queued.
// Never cache a remote preference here or put a queued value in a prompt.
const styles = new Set(["简短", "详细", "分点", "先说结论"]);
const validValue = (value) => value === null || styles.has(value);
const revision = (value) =>
	typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
export function verifiedSnapshot(result) {
	return (
		result &&
		["current", "applied", "conflict"].includes(result.state) &&
		revision(result.revision) &&
		validValue(result.value)
	);
}

export function styleOutbox(db) {
	const read = db.prepare("SELECT v FROM prefs WHERE k='styleEdit.v1'");
	const write = db.prepare(
		"INSERT OR REPLACE INTO prefs(k,v) VALUES('styleEdit.v1',?)",
	);
	function load() {
		const raw = read.get()?.v;
		if (!raw) return;
		const item = JSON.parse(raw);
		if (!revision(item.revision) || !Number.isSafeInteger(item.at)) return;
		if (item.state === "base" || item.state === "conflict") return item;
		if (["pending", "attempted"].includes(item.state) && validValue(item.value))
			return item;
	}
	function save(item) {
		write.run(JSON.stringify(item));
	}
	function base(result, at = load()?.at ?? 0) {
		const prior = load();
		if (
			prior?.state === "base" &&
			prior.revision === result.revision &&
			prior.at === at
		)
			return;
		if (verifiedSnapshot(result))
			save({ state: "base", revision: result.revision, at });
	}
	function stage(value, at) {
		const item = load();
		if (
			!item ||
			!["base", "pending"].includes(item.state) ||
			(item.state === "pending" && item.value === null && value !== null) ||
			!validValue(value) ||
			!Number.isSafeInteger(at) ||
			at <= item.at
		)
			return false;
		save({ revision: item.revision, state: "pending", value, at });
		return true;
	}
	function status() {
		switch (load()?.state) {
			case "pending":
				return "微信回答偏好待同步，尚未写入电脑。";
			case "attempted":
				return "回答偏好的写入结果待核对，不会自动重试。";
			case "conflict":
				return "回答偏好有冲突，已暂停同步。请核对后重新说明回答方式或发「忘掉回答方式」。";
			default:
				return "";
		}
	}
	function attempt(revision, value, at) {
		save({ state: "attempted", revision, value, at });
	}
	function conflict(item) {
		save({ state: "conflict", revision: item.revision, at: item.at });
	}
	// No retry after a possibly successful call, even across process restart.
	async function reconcile(current, call, valid) {
		const item = load();
		if (!item || item.state === "base") {
			if (current?.state === "current") base(current);
			return current;
		}
		if (item.state === "conflict") return;
		if (current?.state === "private") {
			conflict(item);
			return;
		}
		if (!verifiedSnapshot(current) || current.state !== "current") return;
		if (current.value === item.value) {
			base(current, item.at);
			return current;
		}
		if (item.state === "attempted" || current.revision !== item.revision) {
			conflict(item);
			return;
		}
		if (!valid()) return;
		attempt(item.revision, item.value, item.at);
		const result = await call({ revision: item.revision, value: item.value });
		if (!valid()) return;
		const latest = load();
		if (latest?.state !== "attempted" || latest.at !== item.at) return;
		if (result?.state === "conflict" || result?.state === "private") {
			conflict(item);
			return;
		}
		if (
			verifiedSnapshot(result) &&
			result.state === "applied" &&
			result.value === item.value
		) {
			base(result, item.at);
			return result;
		}
	}
	return { base, stage, status, reconcile, load, conflict, attempt };
}
