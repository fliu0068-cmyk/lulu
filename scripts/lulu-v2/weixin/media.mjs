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
