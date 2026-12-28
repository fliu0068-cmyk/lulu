// Tencent's MIT plugin owns QR login, polling and replies. Only its OpenClaw
// account lookup and verbose on-disk logger are replaced in this process.
import { createHash, randomBytes } from "node:crypto";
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
const { encryptAesEcb } = await import(new URL("cdn/aes-ecb.js", base));
const { buildCdnUploadUrl } = await import(new URL("cdn/cdn-url.js", base));
const { MessageItemType, UploadMediaType } = await import(new URL("api/types.js", base));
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

// Keep the original and credentials in memory. A CDN ticket can only identify
// an upload on the SDK's fixed host. It never gets a session token or a retry.
export async function uploadPersonalOriginal({ api = nativeTransport, account, original, current, signal }) {
  const { title, kind, bytes, length, digest } = original;
  const extension = { html: "html", document: "md", attachment: "bin" }[kind];
  if (!extension || typeof title !== "string" || !title.trim() || title !== title.trim() ||
      /[\p{Cc}\p{Cf}<>:"/\\|?*]|^\.|\.$/u.test(title) || Buffer.byteLength(title) > 200 ||
      !(bytes instanceof Uint8Array) || bytes.length !== length || !length || length > 8 * 1024 * 1024 ||
      createHash("sha256").update(bytes).digest("hex") !== digest)
    throw Error("invalid original");
  const name = title.includes(".") ? title : `${title}.${extension}`;
  const allowed = { document: /\.(?:txt|md)$/iu, html: /\.html?$/iu,
    attachment: /\.(?:pdf|docx|pptx|xlsx|txt|md|png|jpe?g|csv|bin)$/iu };
  if (!allowed[kind].test(name) || signal.aborted || !current()) throw Error("unavailable original");
  const key = randomBytes(16);
  const filekey = randomBytes(16).toString("hex");
  const encrypted = encryptAesEcb(bytes, key);
  const ticket = await api.getUploadUrl({
    baseUrl: account.baseUrl, token: account.token, timeoutMs: 7000, filekey,
    media_type: UploadMediaType.FILE, to_user_id: account.owner,
    rawsize: length, rawfilemd5: createHash("md5").update(bytes).digest("hex"),
    filesize: encrypted.length, no_need_thumb: true, aeskey: key.toString("hex"),
  });
  if (signal.aborted || !current() || !ticket || ticket.ret || ticket.errcode || ticket.error || ticket.errmsg ||
      (ticket.upload_full_url !== undefined ? typeof ticket.upload_full_url !== "string" || !ticket.upload_full_url :
        typeof ticket.upload_param !== "string" || !ticket.upload_param))
    throw Error("upload unavailable");
  const cdn = "https://novac2c.cdn.weixin.qq.com";
  const url = new URL(ticket.upload_full_url || buildCdnUploadUrl({
    cdnBaseUrl: `${cdn}/c2c`, uploadParam: ticket.upload_param, filekey,
  }));
  if (url.origin !== cdn || url.pathname !== "/c2c/upload" || url.username || url.password || url.hash)
    throw Error("invalid upload target");
  const response = await (api.uploadFetch ?? fetch)(url, {
    method: "POST", redirect: "error", credentials: "omit", headers: { "Content-Type": "application/octet-stream" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(18000)]), body: encrypted,
  });
  const param = response.headers.get("x-encrypted-param");
  await response.body?.cancel();
  if (response.status !== 200 || !param || param.length > 8192 || signal.aborted || !current())
    throw Error("upload unconfirmed");
  return { type: MessageItemType.FILE, file_item: {
    media: { encrypt_query_param: param, aes_key: Buffer.from(key.toString("hex")).toString("base64"), encrypt_type: 1 },
    file_name: name, len: String(length),
  } };
}
