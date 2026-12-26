const maxFile = 8 * 1024 * 1024;
import { decryptAesEcb } from "./node_modules/@tencent-weixin/openclaw-weixin/dist/src/cdn/aes-ecb.js";
import { buildCdnDownloadUrl } from "./node_modules/@tencent-weixin/openclaw-weixin/dist/src/cdn/cdn-url.js";

const cdn = "https://novac2c.cdn.weixin.qq.com/c2c";
export async function download(item, fetcher) {
	const m = item.media;
	const url = new URL(
		m.full_url || buildCdnDownloadUrl(m.encrypt_query_param || "", cdn),
	);
	if (
		url.origin !== new URL(cdn).origin ||
		url.username ||
		url.password ||
		url.pathname !== "/c2c/download" ||
		(!m.full_url && !m.encrypt_query_param)
	)
		throw Error();
	const response = await fetcher(url, {
		redirect: "error",
		signal: AbortSignal.timeout(18000),
	});
	if (
		!response.ok ||
		Number(response.headers.get("content-length")) > maxFile + 16
	) {
		await response.body?.cancel();
		throw Error();
	}
	const chunks = [];
	let length = 0;
	for await (const chunk of response.body) {
		length += chunk.length;
		if (length > maxFile + 16) throw Error();
		chunks.push(chunk);
	}
	const buf = Buffer.concat(chunks);
	if (!item.aeskey && !m.aes_key) return buf;
	let key = item.aeskey
		? Buffer.from(item.aeskey, "hex")
		: Buffer.from(m.aes_key, "base64");
	if (key.length === 32 && /^[a-f0-9]{32}$/iu.test(key.toString()))
		key = Buffer.from(key.toString(), "hex");
	if (key.length !== 16) throw Error();
	return decryptAesEcb(buf, key);
}
export function imageExt(buf) {
	if (buf.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return ".png";
	if (buf.subarray(0, 3).toString("hex") === "ffd8ff") return ".jpg";
	if (
		buf.subarray(0, 4).toString() === "RIFF" &&
		buf.subarray(8, 12).toString() === "WEBP"
	)
		return ".webp";
	throw Error();
}

// Use the SDK's wire format with an in-memory, already verified payload.
// Never reopen a model-provided path, follow a redirect, or retry a write.
import { createHash, randomBytes } from "node:crypto";
import { encryptAesEcb } from "./node_modules/@tencent-weixin/openclaw-weixin/dist/src/cdn/aes-ecb.js";
import { buildCdnUploadUrl } from "./node_modules/@tencent-weixin/openclaw-weixin/dist/src/cdn/cdn-url.js";
import { MessageItemType, UploadMediaType } from "./node_modules/@tencent-weixin/openclaw-weixin/dist/src/api/types.js";

export function uploadPage(options) {
  return upload(options, UploadMediaType.FILE);
}

export function uploadWindow(options) {
  if (!Buffer.isBuffer(options.data) || options.data.length > maxFile || imageExt(options.data) !== ".png")
    throw Error("invalid image");
  return upload(options, UploadMediaType.IMAGE);
}

async function upload({api, account, name, data, current, signal}, type) {
  if (!current() || signal.aborted) throw Error("delivery expired");
  const key = randomBytes(16);
  const filekey = randomBytes(16).toString("hex");
  const encrypted = encryptAesEcb(data, key);
  const ticket = await api.getUploadUrl({
    baseUrl: account.baseUrl, token: account.token, timeoutMs: 7000,
    filekey, media_type: type, to_user_id: account.owner,
    rawsize: data.length, rawfilemd5: createHash("md5").update(data).digest("hex"),
    filesize: encrypted.length, no_need_thumb: true, aeskey: key.toString("hex"),
  });
  if (!current() || !ticket || ticket.ret || ticket.errcode || ticket.error ||
      (!ticket.upload_full_url && !ticket.upload_param)) throw Error("upload unavailable");
  const url = new URL(ticket.upload_full_url || buildCdnUploadUrl({
    cdnBaseUrl: cdn, uploadParam: ticket.upload_param, filekey,
  }));
  if (url.origin !== new URL(cdn).origin || url.pathname !== "/c2c/upload" ||
      url.username || url.password || url.hash) throw Error("invalid upload target");
  const response = await (api.uploadFetch ?? fetch)(url, {
    method: "POST", redirect: "error", headers: {"Content-Type":"application/octet-stream"},
    signal: AbortSignal.any([signal, AbortSignal.timeout(18000)]), body: encrypted,
  });
  const param = response.headers.get("x-encrypted-param");
  await response.body?.cancel();
  if (response.status !== 200 || !param || !current()) throw Error("upload unconfirmed");
  const media = { encrypt_query_param: param, aes_key: Buffer.from(key.toString("hex")).toString("base64"), encrypt_type: 1 };
  if (type === UploadMediaType.IMAGE)
    return { type: MessageItemType.IMAGE, image_item: { media, mid_size: encrypted.length } };
  return {
    type: MessageItemType.FILE,
    file_item: {
      media,
      file_name: name, len: String(data.length),
    },
  };
}
