// Tencent's MIT plugin owns QR login, polling and replies. Only its OpenClaw
// account lookup and verbose on-disk logger are replaced in this process.
import { registerHooks } from "node:module";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import qr from "qrcode";

const base = new URL(
	"./node_modules/@tencent-weixin/openclaw-weixin/dist/src/",
	import.meta.url,
);
const local = new Map([
	[
		new URL("auth/accounts.js", base).href,
		'export const listIndexedWeixinAccountIds=()=>[],loadWeixinAccount=()=>undefined,loadConfigRouteTag=()=>undefined,loadConfigBotAgent=()=>"Lulu/0.1";',
	],
	[
		new URL("util/logger.js", base).href,
		"export const logger={debug(){},info(){},warn(){},error(){}};",
	],
]);
const hooks = registerHooks({
	load(url, ctx, next) {
		return local.has(url)
			? { format: "module", shortCircuit: true, source: local.get(url) }
			: next(url, ctx);
	},
});
const { startWeixinLoginWithQr, waitForWeixinLogin } = await import(
	new URL("auth/login-qr.js", base)
);
const { getUpdates, sendMessage, apiPostFetch, buildBaseInfo, parseWeixinApiJson } =
	await import(new URL("api/api.js", base));
const { uploadFileAttachmentToWeixin } = await import(
	new URL("cdn/upload.js", base)
);
hooks.deregister();
// getUpdates in SDK 2.4.10 turns a client AbortError into a successful empty
// result. Use the same SDK request and lossless parser one level below it so
// only an actual response can refresh the Dock's connected indicator.
export const nativeTransport = {
	async getUpdates({ baseUrl, token, get_updates_buf, timeoutMs, abortSignal }) {
		const raw = await apiPostFetch({
			baseUrl,
			token,
			endpoint: "ilink/bot/getupdates",
			body: JSON.stringify({
				get_updates_buf: get_updates_buf ?? "",
				base_info: buildBaseInfo(),
			}),
			timeoutMs,
			abortSignal,
			label: "getUpdates",
		});
		return parseWeixinApiJson(raw);
	},
	sendMessage,
};
export const transport = {
	getUpdates,
	async sendMessage(options) {
		// SDK 2.4.10 parses a successful HTTP response. Default-valued
		// protobuf fields can all be absent. Never infer success on exceptions.
		const response = await sendMessage(options);
		if (
			!response ||
			Object.getPrototypeOf(response) !== Object.prototype ||
			(response.ret !== undefined && response.ret !== 0) ||
			(response.errcode !== undefined && response.errcode !== 0)
		)
			return response;
		const id = response.message_id;
		if (
			((typeof id === "string" && id.trim() && id !== "0") ||
				(Number.isSafeInteger(id) && id > 0)) &&
			!response.errmsg &&
			!response.error
		)
			return { ret: 0, acceptedOnly: true, hasServerId: true };
		return Object.keys(response).length === 0
			? { ret: 0, acceptedOnly: true }
			: response;
	},
	upload: uploadFileAttachmentToWeixin,
};

export async function login(dir, showQr) {
	const file = join(dir, "微信扫一扫-噜噜.png");
	const clean = () => { if (!showQr) rmSync(file, { force: true }); };
	process.once("exit", clean);
	const deadline = setTimeout(() => {
		console.log("扫码超时，请重新运行。");
		process.exit(1);
	}, 165000);
	try {
		const { qrcodeUrl, sessionKey } = await startWeixinLoginWithQr({});
		if (!qrcodeUrl) throw Error();
		if (showQr) showQr(await qr.toDataURL(qrcodeUrl, { width: 420, margin: 4 }));
		else {
			await qr.toFile(file, qrcodeUrl, { width: 420, margin: 4 });
			console.log(
				"请用微信扫描预览中的二维码。如提示替换其他绑定，请先取消。配对码仅在本机输入。",
			);
			execFileSync("open", ["-a", "Preview", file]);
		}
		const auth = await waitForWeixinLogin({ sessionKey, timeoutMs: 140000 });
		if (!auth.connected || !auth.botToken || !auth.userId || !auth.accountId)
			throw Error();
		const url = new URL(auth.baseUrl || "https://ilinkai.weixin.qq.com");
		if (url.protocol !== "https:" || !url.hostname.endsWith(".weixin.qq.com"))
			throw Error();
		return {
			owner: auth.userId,
			bot: auth.accountId,
			baseUrl: url.origin,
			token: auth.botToken,
		};
	} finally {
		clearTimeout(deadline);
		clean();
		process.off("exit", clean);
	}
}
