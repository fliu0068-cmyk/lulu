// AH owns the preference. Never persist or replay a cached value on reconnect.
import { recordedReplyStyle } from "../../../apps/agentherd/packages/herder/src/lulu-memory.ts";
import { verifiedSnapshot } from "./style-outbox.mjs";
import { phoneMemory } from "../weixin/phone-memory.mjs";
import { supervisor } from "../weixin/supervisor.mjs";

const styles = new Set(["简短", "详细", "分点", "先说结论"]);
const sharedRecord = /^跨端回答方式：(简短|详细|分点|先说结论)，更新于 \S+$/u;
function compareStyle(reply, notes) {
	const match = sharedRecord.exec(reply);
	if (
		!match &&
		reply !== "跨端回答方式未设置。" &&
		reply !== "电脑端有独立设置，未共享内容。"
	)
		return "暂时无法核对回答方式，没有修改。";
	const entries = new Map();
	for (const { content, stamp } of notes) {
		const value = recordedReplyStyle(content);
		if (
			value &&
			Number.isSafeInteger(stamp) &&
			stamp >= 0 &&
			stamp <= 8640000000000000 &&
			(!entries.has(value) || stamp > entries.get(value))
		)
			entries.set(value, stamp);
	}
	if (!entries.size) return reply + "\n微信本地没有可明确识别的旧回答偏好。";
	const local = [...entries]
		.map(([value, time]) => value + "（" + new Date(time).toISOString() + "）")
		.join("、");
	const decision =
		match && entries.size === 1 && entries.has(match[1])
			? "两端一致。"
			: match
				? "两端记录有差异，待你澄清。"
				: "未恢复微信旧偏好。";
	return (
		reply +
		"\n微信旧记录：" +
		local +
		"。" +
		decision +
		"未修改或迁移任何记录。"
	);
}

export function sharedPreferences({
	home,
	sharedSession,
	localNotes = () => [],
	styleCall,
	outbox,
	canSync = () => true,
	valid,
	signal,
	capabilities,
	now = Date.now,
	request = supervisor(home, { sharedSession, signal, timeoutMs: 2500 }),
}) {
	let style,
		checked,
		reading,
		generation = 0,
		editing = false;
	const online = () =>
		!signal.aborted && (!capabilities || capabilities().tasks === "ready");
	const visible = () =>
		online() && style && !outbox?.status() && now() - checked < 15000
			? [{ content: "回答方式：" + style, source: "shared" }]
			: [];
	async function refresh() {
		if (!online()) {
			generation++;
			style = checked = undefined;
			return;
		}
		if (editing || reading || now() - checked < 10000) return reading;
		const epoch = generation;
		reading = (async () => {
			if (!(await valid()) || epoch !== generation || !online() || !canSync())
				return;
			let reply = styleCall ? await styleCall() : await request("查看回答方式");
			if ((await valid()) && epoch === generation && online()) {
				if (outbox && styleCall) {
					const fresh = () => epoch === generation && online() && canSync();
					if (!fresh()) return;
					// The binding can change while an offline edit is in flight.
					// Leave the attempt unresolved until an owner-bound read confirms it.
					reply = await outbox.reconcile(
						reply,
						async (edit) => {
							const result = await styleCall(edit);
							if (await valid()) return result;
						},
						fresh,
					);
					if (!fresh()) return;
				}
				style = styleCall
					? verifiedSnapshot(reply) &&
						["current", "applied"].includes(reply.state)
						? reply.value
						: undefined
					: styles.has(reply)
						? reply
						: undefined;
				checked = now();
			}
		})().finally(() => {
			reading = undefined;
		});
		return reading;
	}
	async function handle(text, at = now()) {
		const action = phoneMemory(text);
		if (!action || action.reply) return action?.reply;
		const comparing = /^核对回答方式[。！!？?]?$/u.test(action.command.trim());
		if (editing) return "上一条共享记忆仍在核对，这次未提交。";
		editing = true;
		const epoch = ++generation;
		style = checked = undefined;
		try {
			if (
				signal.aborted ||
				!(await valid()) ||
				epoch !== generation ||
				signal.aborted
			)
				return "暂时无法核对共享记忆，未提交。恢复后请重新确认。";
			const value = /^忘掉(?:我的)?回答方式[。！!]?$/u.test(
				action.command.trim(),
			)
				? null
				: recordedReplyStyle(action.command);
			if (!online()) {
				if (
					outbox &&
					styleCall &&
					value !== undefined &&
					at <= now() &&
					!["unbound", "configuration"].includes(capabilities?.().reason) &&
					outbox.stage(value, at)
				)
					return (
						"已在微信端暂存" +
						(value === null
							? "删除回答偏好的请求"
							: "回答方式「" + value + "」") +
						"。重连后仅在版本未变时同步。"
					);
				return "暂时无法核对共享记忆，未提交。恢复后请重新确认。";
			}
			if (styleCall && value !== undefined) {
				if (
					outbox &&
					(!Number.isSafeInteger(at) ||
						at > now() ||
						at <= (outbox.load()?.at ?? 0))
				)
					return "这条偏好消息早于已处理的记录，未提交。";
				const pending = outbox?.load();
				if (pending?.state === "pending") outbox.conflict({ ...pending, at });
				const before = await styleCall();
				if (!(await valid()) || epoch !== generation || !online())
					return "共享记忆连接已变化，未提交。";
				if (before?.state === "private")
					return "已有单独设置的回答方式，请在电脑记忆页修改。";
				if (!verifiedSnapshot(before) || before.state !== "current")
					return "无法核对回答方式的版本，未提交。";
				outbox?.attempt(before.revision, value, at);
				const result = await styleCall({ revision: before.revision, value });
				if (!(await valid()) || epoch !== generation || !online())
					return "共享记忆操作未确认，请核对后再修改。";
				if (result?.state === "private" || result?.state === "conflict") {
					outbox?.conflict({ revision: before.revision, at });
					return "电脑端回答方式已变化，没有覆盖。请发「核对回答方式」查看后再决定。";
				}
				if (
					!verifiedSnapshot(result) ||
					result.state !== "applied" ||
					result.value !== value
				)
					return "共享记忆操作未确认，请核对后再修改。";
				outbox?.base(result, at);
				style = result.value;
				checked = now();
				return value === null
					? "已清空两端的回答偏好。"
					: "已记住，电脑和微信都会按这个方式回答：" + value + "。";
			}
			const reply = await request(action.command);
			if ((await valid()) && epoch === generation && online()) {
				if (comparing) {
					style = sharedRecord.exec(reply)?.[1];
					checked = now();
					return [compareStyle(reply, localNotes()), outbox?.status()]
						.filter(Boolean)
						.join("\n");
				}
				return reply;
			}
		} catch {
		} finally {
			editing = false;
		}
		return "共享记忆操作未确认，请核对后再修改。";
	}
	// Shared settings are authoritative. A stale phone note cannot resurrect a deletion.
	function facts() {
		return [
			...localNotes()
				.filter((r) => !recordedReplyStyle(r.content))
				.map(({ id, content }) => ({ id, content })),
			...visible(),
		];
	}
	return {
		visible,
		refresh,
		handle,
		facts,
		status: () => outbox?.status() ?? "",
	};
}
