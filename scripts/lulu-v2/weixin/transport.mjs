// Tencent's MIT plugin owns QR login, polling and replies. Only its OpenClaw
// account lookup and verbose on-disk logger are replaced in this process.
import { realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import qr from "qrcode";

// Node loads dependencies by their real URL, including when a release reuses a locked SDK.
const sdk = new URL("./node_modules/@tencent-weixin/openclaw-weixin/dist/src/", import.meta.url);
const base = pathToFileURL(realpathSync(sdk) + "/");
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
const { sendMessage, getUploadUrl, apiPostFetch, buildBaseInfo, parseWeixinApiJson } =
	await import(new URL("api/api.js", base));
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
	getUploadUrl,
};
// The personal listener needs the raw receipt, including explicit rejection codes.
// The normal desktop sendMessage path and its error handling stay unchanged.
export async function sendPersonalText({ baseUrl, token, body, abortSignal }) {
  const raw = await apiPostFetch({
    baseUrl, token, endpoint: "ilink/bot/sendmessage",
    body: JSON.stringify({ ...body, base_info: buildBaseInfo() }),
    timeoutMs: 7000, abortSignal, label: "sendMessage",
  });
  return parseWeixinApiJson(raw);
}

export async function login(showQr) {
	const deadline = setTimeout(() => {
		console.log("扫码超时，请重新运行。");
		process.exit(1);
	}, 165000);
	try {
		const { qrcodeUrl, sessionKey } = await startWeixinLoginWithQr({});
		if (!qrcodeUrl) throw Error();
		showQr(await qr.toDataURL(qrcodeUrl, { width: 420, margin: 4 }));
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
	}
}
