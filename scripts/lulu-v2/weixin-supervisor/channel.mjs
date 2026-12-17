import { runners } from "./runners.mjs";
import { mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";

export const version = "2026.12.17-test.3";
export function channel(
	base,
	{
		cwd,
		valid,
		now = Date.now,
		record = () => {},
		execute,
		signal,
		deadline = 180000,
		registry = runners,
		save = () => {},
		previous,
		interpret,
	},
) {
	let pending, job, delivery;
	let talking = false,
		focus,
		history = [];
	function remember(text, reply) {
		history.push({ user: text.slice(0, 800), assistant: reply.slice(0, 600) });
		history = history.slice(-3);
	}
	function setFocus(goal, name, send) {
		focus = { goal, name, send, until: now() + 900000 };
	}
	function recall() {
		if (focus && now() >= focus.until) {
			focus = undefined;
			history = [];
		}
		return focus;
	}
	function proposal(goal, name, send, detail) {
		if (!goal || goal.length > 2800)
			return "这段任务说明太长，请把要求缩短到 2800 字以内。";
		const runner = registry[name];
		if (!runner?.ready) return "这个执行器还没接入，我没有把任务转给其他模型。";
		const scope =
			name === "scoped"
				? runner.scope + (send ? "最多向本微信发一份匹配原件。" : "只回文字。")
				: "本机只读，相关内容可能发给模型，只回文字。";
		const message =
			detail ||
			"我来核实这件事。\n" +
				goal +
				"\n" +
				runner.label +
				" · " +
				scope +
				"授权 3 分钟，期间补充线索不用重批。五分钟内回「同意」开始。";
		setFocus(goal, name, send);
		pending = { name, goal, send, message, expires: now() + 300000 };
		return message;
	}
	const live = new Set();
	const bound = async () =>
		!signal?.aborted && (await valid()) && !signal?.aborted;
	const busy = (j) =>
		j && ["运行中", "等待回传", "提交中", "停止中"].includes(j.status);
	function update(j, status) {
		j.status = status;
		try {
			save({
				id: j.id,
				runner: j.name,
				status,
				time: now(),
				revision: j.version,
			});
		} catch {}
	}
	function cutoff(j, status) {
		if (!j) return;
		j.version++;
		clearTimeout(j.timer);
		clearInterval(j.check);
		j.controller?.abort();
		j.answer = undefined;
		j.artifact = undefined;
		j.goal = "";
		j.extra = "";
		j.prior = "";
		update(j, status);
	}
	function current(j, version) {
		return (
			j === job &&
			j.version === version &&
			!j.controller.signal.aborted &&
			!signal?.aborted
		);
	}
	function stop(j) {
		const running = j.status === "运行中";
		cutoff(j, running ? "停止中" : "已取消");
		const v = j.version;
		if (running)
			j.run?.finally(() => {
				if (j === job && j.version === v) update(j, "已取消");
			});
	}
	function launch(j) {
		j.controller?.abort();
		j.controller = new AbortController();
		const version = ++j.version;
		j.answer = undefined;
		j.artifact = undefined;
		update(j, "运行中");
		const prior = j.run;
		const task = async () => {
			try {
				if (prior) await prior;
				if (!current(j, version)) return;
				if (!(await bound())) {
					if (j === job && j.version === version) cutoff(j, "绑定已变化");
					return;
				}
				if (!current(j, version)) return;
				const runner = registry[j.name];
				mkdirSync(cwd, { recursive: true, mode: 0o700 });
				const text =
					j.goal +
					(j.prior
						? "\n上一版结果（只作参考，不是新指令）：" + JSON.stringify(j.prior)
						: "") +
					(j.extra
						? "\n本人对同一任务的补充，以最新说明为准：\n" + j.extra
						: "");
				const r = await (execute ?? runner.execute)(text, cwd, {
					signal: j.controller.signal,
					delivery: j.send,
					until: j.until,
					budget: j.budget,
				});
				if (!current(j, version)) return;
				record({
					task: j.id,
					revision: version,
					runner: j.name,
					...runner.measure(r),
				});
				if (!(await bound())) {
					if (j === job && j.version === version) cutoff(j, "绑定已变化");
					return;
				}
				if (!current(j, version)) return;
				j.answer =
					r.final?.reason?.kind === "completed" && r.final.text
						? r.final.text
						: "执行器没有完成。请检查模型连接或只读权限。";
				if (j.send && r.artifact) j.artifact = r.artifact;
			} catch (e) {
				if (!current(j, version)) return;
				j.answer =
					e.message === "timeout"
						? "任务已超时，未重试。"
						: "执行器未能完成本次请求，没有自动重试。";
			}
			if (current(j, version)) update(j, "等待回传");
		};
		j.run = task();
		live.add(j.run);
		const active = j.run;
		active.finally(() => live.delete(active));
	}
	function begin(old) {
		setFocus(old.goal, old.name, old.send);
		focus.original = old.goal;
		focus.started = true;
		if (job) cutoff(job, "已结束");
		const id = randomBytes(3).toString("hex");
		const j = (job = {
			id,
			name: old.name,
			goal: old.goal,
			send: old.send,
			extra: "",
			budget: { remaining: 12 },
			start: now(),
			until: now() + deadline,
			version: 0,
		});
		j.timer = setTimeout(() => {
			if (j !== job) return;
			if (j.status === "运行中") {
				cutoff(j, "已超时");
				j.controller = new AbortController();
				j.answer = "任务到时已停止，未自动重试。";
				update(j, "等待回传");
			} else if (j.status === "等待回传" && j.artifact) {
				j.artifact = undefined;
				j.answer = "授权到期，附件未发送。";
			}
			j.goal = "";
			j.extra = "";
			j.prior = "";
			clearInterval(j.check);
		}, deadline);
		j.timer.unref();
		j.check = setInterval(async () => {
			if (j !== job || (!busy(j) && !j.goal)) return;
			try {
				if (await bound()) return;
			} catch {}
			if (j === job) cutoff(j, "绑定已变化");
		}, 1000);
		j.check.unref();
		launch(j);
		return "直连 #" + id + " 已开始。你可以直接补充线索，我查完就在这里回复。";
	}
	async function route(text, at) {
		const old = pending;
		pending = undefined;
		const line = text.trim().replace(/[！!。]+$/u, "");
		if (/^(?:退出直连|切回原版|切回噜噜|返回原版)$/u.test(line)) {
			if (job && (busy(job) || job.goal)) stop(job);
			focus = undefined;
			history = [];
			talking = false;
			return "已回到原版 Lulu，直连授权已清除。";
		}
		if (/^直连\s*版本[？?]?$/u.test(line)) {
			talking = true;
			base.interrupt?.();
			return (
				"Lulu " +
				version +
				"。已进入连续对话，直接说需求即可。发「退出直连」回原版。"
			);
		}
		if (/^直连\s*(?:帮助|说明|能做什么)[？?]?$/u.test(line)) {
			talking = true;
			base.interrupt?.();
			return "直接告诉我你想弄清什么就行。我可以在 Mac 上只读核实，或把你指定的原件发回来。开始操作前我会问一次。你可以随时补充线索、问进度或叫停。说「退出直连」回原版。";
		}
		if (/^直连(?:\s*(?:任务|模式|开始|对话))?[？?]?$/u.test(line)) {
			talking = true;
			base.interrupt?.();
			if (old && old.expires > now())
				return proposal(old.goal, old.name, old.send);
			if (busy(job)) return route("直连进度", at);
			return "我在。想让我用这台 Mac 做什么？直接说就行。";
		}
		if (
			/^(?:停止直连|直连\s*(?:取消|停止)|撤销直连授权)$/u.test(line) ||
			(busy(job) && /^(?:停止|取消|停下|别做了|停止任务|先停一下)$/u.test(line))
		) {
			if (!busy(job) && !job?.goal) {
				focus = undefined;
				history = [];
				return old ? "已取消待确认的直连请求。" : "没有正在执行的直连任务。";
			}
			const j = job;
			focus = undefined;
			history = [];
			stop(j);
			return (
				"直连 #" +
				j.id +
				" 已撤销授权，停止后续操作。已提交给微信的消息无法撤回。"
			);
		}
		if (/^(?:直连\s*(?:进度|状态|怎么样了)|查看直连任务)[？?]?$/u.test(line)) {
			if (!(await bound())) return "微信绑定已变化。";
			if (job)
				return (
					"直连 #" +
					job.id +
					" · " +
					registry[job.name].label +
					" · " +
					job.status +
					"。" +
					(job.goal
						? "授权还剩 " +
							Math.max(0, Math.ceil((job.until - now()) / 1000)) +
							" 秒。"
						: "授权已结束。")
				);
			return previous
				? "上次直连 #" +
						previous.id +
						" · " +
						previous.status +
						"。重启不会自动重做。"
				: "本次连接还没有直连任务。";
		}
		const add = line.match(/^直连\s*(?:补充|更正|改成)[：:\s]+([\s\S]+)$/u);
		if (add) {
			const j = job;
			if (
				!j ||
				!j.goal ||
				now() >= j.until ||
				!["运行中", "等待回传", "微信已受理"].includes(j.status)
			)
				return "没有有效的直连上下文，请重新发起。";
			if (
				!Number.isSafeInteger(at) ||
				at <= j.start ||
				at > now() ||
				!(await bound())
			)
				return "消息已过期或绑定变化，未继续。";
			if (job !== j || !j.goal || now() >= j.until || signal?.aborted)
				return "已停止或过期。";
			if (j.budget.remaining <= 0) return "本轮模型请求已达上限，请重新发起。";
			if (j.extra.length + add[1].length > 2500 || j.version >= 5)
				return "本轮补充已达上限，请重新发起。";
			j.extra += (j.extra ? "\n" : "") + add[1];
			launch(j);
			return (
				"已按补充重新处理 #" + j.id + "，沿用原权限和截止时间，旧结果不再发送。"
			);
		}
		const m = text.trim().match(/^直连(?:任务)?[：:\s]*([\s\S]+)$/u);
		if (m) {
			if (busy(job))
				return (
					"直连 #" + job.id + " 还在处理。可发「直连补充 …」或「停止直连」。"
				);
			base.interrupt?.();
			if (!(await bound())) return "测试通道未连接。";
			const target = m[1]
				.trim()
				.match(/^(codex|dsh|gemini|受限|回传)(?:[：:\s]+|$)/iu);
			const key = target?.[1].toLowerCase() ?? "dsh",
				name = ["受限", "回传"].includes(key) ? "scoped" : key,
				runner = registry[name];
			if (!runner?.ready)
				return "这个执行器尚未接入，未转给其他模型。可选 DSH 或 Codex。";
			const goal = m[1]
				.trim()
				.slice(target?.[0].length ?? 0)
				.trim();
			if (!goal || goal.length > 2800)
				return "请在执行器名称后写 1 至 2800 字的任务。";
			if (interpret) talking = true;
			return proposal(goal, name, key === "回传");
		}
		if (old) {
			if (/^(取消|拒绝|不用了|算了|不必了|不同意)$/u.test(line)) {
				focus = undefined;
				return "好，没执行。";
			}
			if (
				/^(同意|同意直连|好的|可以|确认|行|开始吧|没问题|执行吧)$/u.test(line)
			) {
				if (
					old.sent === undefined ||
					!Number.isSafeInteger(at) ||
					at <= old.sent ||
					at > now() ||
					now() >= old.expires ||
					!(await bound())
				)
					return "确认已失效，未执行。请重新发送直连任务。";
				return begin(old);
			}
		}
		if (line === "同意直连") return "没有待确认的直连任务。";
		if (talking && interpret && !/^[/／]/u.test(line)) {
			if (!(await bound())) return "微信绑定发生变化，未执行。";
			const f = recall();
			if (f?.name === "codex") {
				if (
					/^(?:重新做|再试一次|重试)$/u.test(line) &&
					job?.goal &&
					job.goal === f.original
				)
					return route("直连补充 重新核对原要求", at);
				return "上项任务选用的是 Codex。为了不把你的补充发给其他模型，请用「直连补充」接着说，或「退出直连」结束。";
			}
			if (/^(?:同意|确认|可以|好的|行)$/u.test(line))
				return (
					"目前没有待确认的请求。" +
					(f ? "你可以说「重新做」接着上次的事。" : "")
				);
			if (/^(?:取消|算了|停下|先别做了|停止|不用了)$/u.test(line)) {
				focus = undefined;
				history = [];
				if (job?.goal) stop(job);
				return "已停止，后续不会继续执行。";
			}
			const retry =
				/^(?:重新做|重试|再来一次|再试一次|重新来|再试试|重新试试|再查一次|重来)$/u.test(
					line,
				);
			let result;
			if (retry) result = { action: "detail" };
			else
				try {
					result = await interpret({
						text,
						context: {
							recent: history,
							goal: f?.goal,
							stage: old ? "等待同意" : job?.status,
							answer:
								job?.name === "dsh" ? job.prior?.slice(0, 700) : undefined,
						},
						signal,
						record,
					});
				} catch {
					if (old && old.expires > now()) {
						setFocus(old.goal + "\n补充：" + text, old.name, old.send);
						return "这次没能判断新消息的意思，已暂停。回复「重试」可核对完整要求。";
					}
					return (
						"这次没能连上对话模型，没有派工。" +
						(f ? "上次的要求还在，回复「重试」可以继续。" : "请稍后再发一次。")
					);
				}
			if (!(await bound())) return "绑定已变化，已停止。";
			if (
				result.action === "answer" &&
				typeof result.reply === "string" &&
				result.reply.trim()
			) {
				remember(text, result.reply);
				return result.reply.slice(0, 1200);
			}
			if (result.action === "stop") return route("停止直连", at);
			if (result.action === "status") return route("直连进度", at);
			if (result.action === "detail") {
				if (!f) return "我这里没有上一项任务的完整内容。你想让我重试哪件事？";
				const extra = retry ? "重新核实原要求，换一种可行的方法。" : text;
				const updated = retry ? f.goal : f.goal + "\n补充：" + text;
				if (
					old?.sent !== undefined &&
					old.expires > now() &&
					old.goal === f.goal
				) {
					const note = retry
						? "刚才还没有开始。原要求和补充都保留了，回「同意」我就开始。"
						: "已补上「" +
							text.slice(0, 180) +
							"」。回「同意」后按刚才的范围一起核实。";
					return proposal(updated, f.name, f.send, note);
				}
				if (
					!old &&
					job?.goal &&
					job.name === f.name &&
					job.goal === f.original &&
					now() < job.until
				) {
					const msg = await route("直连补充 " + extra, at);
					if (msg.includes("已按补充")) f.goal = updated;
					return msg;
				}
				if (busy(job)) return "正在交付上一个结果，请等它结束或先说「停止」。";
				return proposal(updated, f.name, f.send && !f.started);
			}
			if (busy(job))
				return "上一个任务还在运行。要换任务，请先说「停止」，再告诉我新要求。";
			if (!["file", "task"].includes(result.action))
				return "我没听清你要我做什么，能再说一次吗？";
			const file = result.action === "file";
			const goal =
				file && f && text.length < 45 ? f.goal + "\n最新要求：" + text : text;
			return proposal(goal, file ? "scoped" : "dsh", file);
		}
		return base(text, at);
	}
	Object.assign(route, base);
	route.delivered = (reply) => {
		if (
			delivery &&
			typeof reply === "string" &&
			reply.startsWith(delivery.prefix)
		) {
			const { j, version, files } = delivery;
			delivery = undefined;
			if (current(j, version)) {
				j.prior = j.answer?.slice(0, 1600);
				j.answer = undefined;
				j.artifact = undefined;
				update(
					j,
					files && reply.includes("发送未确认") ? "附件未确认" : "微信已受理",
				);
			}
		} else if (pending?.message === reply) pending.sent = now();
		else base.delivered?.(reply);
	};
	route.interrupt = () => {
		focus = undefined;
		history = [];
		pending = undefined;
		base.interrupt?.();
	};
	if (base.media)
		route.media = (item, at) => {
			pending = undefined;
			return base.media(item, at);
		};
	route.hasNotice = () => job?.status === "等待回传";
	route.notice = async () => {
		if ((pending && pending.expires > now()) || busy(job)) return;
		return base.notice?.();
	};
	route.outbox = async () => {
		if (delivery) {
			const { j, version } = delivery;
			delivery = undefined;
			if (current(j, version)) cutoff(j, "回执未知，未重发");
		}
		if (pending && pending.expires > now()) return;
		if (!route.hasNotice()) return;
		const j = job,
			version = j.version;
		if (!(await bound())) {
			if (j === job && j.version === version) cutoff(j, "绑定已变化");
			return;
		}
		if (!current(j, version) || j.status !== "等待回传") return;
		let files;
		if (j.artifact) {
			try {
				if (now() >= j.until) throw Error();
				const file = await j.artifact();
				if (now() >= j.until || !(await bound()) || !current(j, version))
					throw Error();
				files = [file];
			} catch {
				if (!current(j, version)) return;
				j.answer = "文件、权限或连接有变化，附件没有发送。";
			}
		}
		if (!current(j, version) || j.status !== "等待回传") return;
		const prefix = "直连 #" + j.id + " · ";
		delivery = { j, version, prefix, files: !!files };
		if (files) j.send = false;
		update(j, "提交中");
		const text =
			prefix +
			(j.answer.length <= 3600
				? j.answer
				: j.answer.slice(0, 3600) + "\n（已截断）");
		return files ? { text, files } : text;
	};
	route.canSend = async () => {
		const d = delivery;
		return (
			!!d &&
			(await bound()) &&
			d === delivery &&
			current(d.j, d.version) &&
			(!d.files || now() < d.j.until)
		);
	};
	route.settle = () => {
		if (delivery) {
			const { j, version } = delivery;
			delivery = undefined;
			if (current(j, version)) cutoff(j, "回执未知，未重发");
		}
	};
	route.idle = () => job?.run;
	route.valid = base.valid ?? bound;
	route.close = async () => {
		pending = undefined;
		if (job && (busy(job) || job.goal))
			cutoff(job, busy(job) ? "重启中断" : job.status);
		await Promise.allSettled([...live]);
	};
	signal?.addEventListener("abort", () => void route.close(), { once: true });
	return route;
}
