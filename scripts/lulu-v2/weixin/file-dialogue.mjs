import { createHash } from "node:crypto";
import { workFiles } from "../../../apps/agentherd/packages/host/src/lulu-workspace.ts";

// A list is a snapshot of names, not permission to upload. A selection always
// goes through workspace's fresh size/hash preview and the separate confirmation.
export function fileDialogue(home, valid, now, preview) {
	let menu, lastAttempt;
	const files = workFiles(home);
	const pageSize = 8;
	async function handle(raw, at) {
		const previous = menu;
		menu = undefined;
		if (!valid) return;
		const text = raw
			.trim()
			.replace(/[。！!？?]+$/u, "")
			.trim();
		const direct =
			text.match(
				/^(?:请|帮我)?(?:把|将)?\s*[`「“"]?([\p{L}\p{N}_. -]+\.(?:txt|md|csv|json|pdf|docx|pptx|png|jpe?g|webp))[`」”"]?\s*(?:再)?(?:发给我|发我|发过来|传给我|传过来|回传)$/iu,
			) ??
			text.match(
				/^(?:请|帮我)?(?:再)?(?:发给我|发我|给我发|回传|传给我)\s*[`「“"]?([\p{L}\p{N}_. -]+\.(?:txt|md|csv|json|pdf|docx|pptx|png|jpe?g|webp))[`」”"]?$/iu,
			);
		const list =
			/^(?:请|帮我)?(?:查看|看看|列出|显示|查一下)?(?:工作文件|工作目录(?:里|下|中)?(?:的文件|有什么文件|有哪些文件)|文件列表|有哪些文件|可以回传哪些文件|最近的文件|任务文件)$/u.test(
				text,
			);
		const ask =
			/^(?:请|帮我)?(?:把|将)?(?:刚才的?|上次的?|最新的?|生成的?|做好的?|任务的?)?(?:文件|附件|成果|结果文件|报告)(?:再)?(?:发我|发给我|传给我|发过来|回传|重发)(?:一份|一次)?$|^(?:我)?(?:还)?没收到(?:文件|附件)$/u.test(
				text,
			);
		const retry =
			/^(?:(?:我|手机|微信)?(?:还|还是|一直)?没(?:有)?收到(?:文件|附件)?[，, ]*)?(?:请|麻烦|帮我)?(?:再发|重发|重新发|再传|再给我发|重新发送)(?:给我|我)?(?:一遍|一次|一份|一下|下)?(?:吧|可以吗)?$|^(?:我|手机|微信)?(?:还|还是|一直)?没(?:有)?收到(?:文件|附件)?$/u.test(
				text,
			);
		const pick =
			previous &&
			text.match(
				/^(?:发|选|要|给我发)?第?([1-8一二三四五六七八])(?:个|份|项)?(?:文件)?(?:发给我)?$/u,
			);
		const navigate = previous && /^(上一页|下一页|取消|不用了)$/u.test(text);
		if (!direct && !list && !ask && !retry && !pick && !navigate) return;
		if (!(await valid())) return "请先连接本人微信和桌宠。";
		if (retry && lastAttempt && now() < lastAttempt.until)
			return preview("/回传 " + lastAttempt.name, lastAttempt.digest);
		if (direct) return preview("/回传 " + direct[1].trim());
		if (previous && (pick || navigate)) {
			if (
				previous.sent === undefined ||
				!Number.isSafeInteger(at) ||
				at <= previous.sent ||
				at > now() ||
				now() > previous.until
			)
				return "文件列表已失效，请说「查看工作文件」。";
			if (text === "取消" || text === "不用了") return "已取消，未发送文件。";
			if (pick) {
				const position =
					(Number(pick[1]) || " 一二三四五六七八".indexOf(pick[1])) - 1;
				const name = previous.names[previous.offset + position];
				if (!name) return "没有这个选项，请说「查看工作文件」。";
				return preview("/回传 " + name);
			}
		}
		try {
			const names = navigate ? previous.names : files.list();
			if (!names.length)
				return "微信工作目录暂无可选文件。可问「任务怎么样了」查看进度。";
			const offset = navigate
				? Math.max(
						0,
						Math.min(
							previous.offset + (text === "下一页" ? pageSize : -pageSize),
							Math.floor((names.length - 1) / pageSize) * pageSize,
						),
					)
				: 0;
			const message =
				"微信工作目录（第" +
				(offset / pageSize + 1) +
				"/" +
				Math.ceil(names.length / pageSize) +
				"页）\n" +
				names
					.slice(offset, offset + pageSize)
					.map((name, i) => i + 1 + ". " + name)
					.join("\n") +
				"\n回复「第一个」等序号查看发送确认。" +
				(offset ? "可回「上一页」。" : "") +
				(offset + pageSize < names.length ? "可回「下一页」。" : "");
			menu = { names, offset, message, until: now() + 300000 };
			return message;
		} catch {
			return "无法读取微信工作目录，请在电脑检查。";
		}
	}
	// Remember an attempt, never infer receipt or retain the attachment bytes.
	handle.attempted = ({ name, data }) => {
		lastAttempt = {
			name,
			digest: createHash("sha256").update(data).digest("hex"),
			until: now() + 1800000,
		};
	};
	handle.delivered = (reply) => {
		if (menu?.message === reply) menu.sent = now();
	};
	handle.clear = () => {
		menu = undefined;
	};
	return handle;
}
