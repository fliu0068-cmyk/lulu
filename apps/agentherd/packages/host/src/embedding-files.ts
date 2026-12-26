// ModelScope and Hugging Face publish the same four files. Pin them together
// so a partial download or a mirror error cannot change the embedding space.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const EMBED_MODEL = "Xenova/bge-small-zh-v1.5";
const roots = [
  `https://modelscope.cn/models/${EMBED_MODEL}/resolve/master`,
  `https://huggingface.co/${EMBED_MODEL}/resolve/main`,
  `https://hf-mirror.com/${EMBED_MODEL}/resolve/main`,
];
// Xenova/bge-small-zh-v1.5 at 75c43b069aac4d136ba6bc1122f995fedcfd2781.
const files = {
  "config.json": "d4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f",
  "tokenizer_config.json": "e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a",
  "tokenizer.json": "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26",
  "onnx/model_quantized.onnx": "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc",
};
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export async function ensureEmbeddingFiles(
  dir: string,
  log: (line: string) => void,
  request = fetch,
  signal?: AbortSignal,
): Promise<void> {
  const pending = new Map(Object.entries(files));
  for (const [name, expected] of pending) {
    const bytes = await readFile(join(dir, name)).catch(() => undefined);
    if (bytes && hash(bytes) === expected) pending.delete(name);
  }
  for (const root of roots) {
    if (!pending.size) return;
    try {
      for (const [name, expected] of pending) {
        signal?.throwIfAborted();
        const timeout = AbortSignal.timeout(name.endsWith(".onnx") ? 60000 : 10000);
        const response = await request(`${root}/${name}`, {
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (!response.ok) throw Error(`HTTP ${response.status}`);
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (hash(bytes) !== expected) throw Error(`invalid checksum for ${name}`);
        const path = join(dir, name);
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const temp = `${path}.${randomUUID()}.part`;
        try {
          await writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
          await rename(temp, path);
        } finally {
          await rm(temp, { force: true });
        }
        pending.delete(name);
      }
    } catch (error) {
      signal?.throwIfAborted();
      log(`[memory] ${new URL(root).hostname}: ${(error as Error).message}`);
    }
  }
  if (pending.size) throw Error("verified vector model unavailable");
}
