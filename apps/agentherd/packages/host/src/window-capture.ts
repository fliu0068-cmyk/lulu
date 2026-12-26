// Only the private channel may retain a window handle or the returned PNG.
// The packaged helper has no general desktop or file API.
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { crc32 } from "node:zlib";
import { redact } from "@agentherd/rules";

const run = promisify(execFile);
type Invoke = (args: string[], signal?: AbortSignal) => Promise<unknown>;
type Row = { id: string; label: string };
const key = /^[a-f0-9]{64}$/u;
const max = 8 * 1024 * 1024;
const stopped = { error: "无法核实原窗口，已停止。请在 Mac 检查应用和窗口。" };
const errors = new Map([
  [
    "denied",
    "缺少辅助功能权限。请在 Mac「系统设置 → 隐私与安全性 → 辅助功能」核对噜噜的权限，再重新请求。",
  ],
  [
    "screen-denied",
    "缺少屏幕录制权限。请在 Mac「系统设置 → 隐私与安全性 → 屏幕录制」核对噜噜的权限，再重新请求。",
  ],
  ["locked", "Mac 已锁屏，未截图。请解锁后重新发起。"],
  ["unknown-app", "找不到这个应用。请先在 Mac 打开应用并让窗口可见。"],
  ["ambiguous-app", "无法区分同名应用。请使用完整的应用标识。"],
  ["no-window", "没有可以核对的窗口。请让目标窗口可见后再试。"],
  ["ambiguous", "无法区分这些窗口。请先在 Mac 上移开重叠的窗口，或只保留一个可见窗口。"],
  ["stale", "窗口已关闭或发生变化，已停止。请重新指定。"],
  ["unsupported", "当前运行环境不支持核实单窗截图。请在 Mac 上使用带单窗组件的本地构建。"],
  ["capture-failed", "未能取得指定窗口图像，未改截其他窗口。"],
]);
async function native(args: string[], signal?: AbortSignal): Promise<unknown> {
  const binary = fileURLToPath(new URL("../../../../trial/LuluWindow", import.meta.url));
  if (
    process.platform !== "darwin" ||
    !binary.endsWith(".app/Contents/Resources/trial/LuluWindow") ||
    (await realpath(binary)) !== binary
  )
    return { state: "unsupported" };
  const { stdout } = await run(binary, args, {
    timeout: 12000,
    maxBuffer: args[0] === "capture" ? 12 * 1024 * 1024 : 8192,
    signal,
    env: { PATH: "/usr/bin:/bin" },
  });
  return JSON.parse(stdout);
}
function record(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}
function status(x: unknown) {
  if (record(x) && Object.keys(x).length === 1 && typeof x.state === "string") {
    const error = errors.get(x.state);
    if (error) return { error };
  }
  return stopped;
}
function validApp(app: string) {
  return (
    !!app &&
    app.length <= 96 &&
    app === app.trim() &&
    !/[\\/\p{C}\p{Zl}\p{Zp}「」]/u.test(app) &&
    redact(app) === app
  );
}
function position(row: Record<string, unknown>): string | undefined {
  const numbers = [row.x, row.y, row.width, row.height];
  if (
    !numbers.every(
      (n): n is number => typeof n === "number" && Number.isSafeInteger(n) && Math.abs(n) <= 100000,
    )
  )
    return;
  const [x, y, width, height] = numbers;
  if (!width || !height || width < 100 || height < 80) return;
  return "左上角 (" + x + ", " + y + ")，" + width + " × " + height;
}
// Check the entire bounded envelope. A prefix or a truncated PNG cannot leave the Host.
function png(text: unknown) {
  if (
    typeof text !== "string" ||
    text.length > Math.ceil(max / 3) * 4 ||
    !text.startsWith("iVBORw0KGgo")
  )
    return;
  const data = Buffer.from(text, "base64");
  if (data.length > max || data.toString("base64") !== text) return;
  let pixels = false;
  for (let i = 8; i + 12 <= data.length; ) {
    const size = data.readUInt32BE(i);
    const end = i + 8 + size;
    if (end + 4 > data.length || crc32(data.subarray(i + 4, end)) !== data.readUInt32BE(end))
      return;
    const type = data.toString("latin1", i + 4, i + 8);
    if (i === 8) {
      if (type !== "IHDR" || size !== 13) return;
      const w = data.readUInt32BE(i + 8);
      const h = data.readUInt32BE(i + 12);
      if (!w || !h || w > 2048 || h > 2048) return;
    } else if (type === "IHDR") return;
    if (type === "IDAT" && size) pixels = true;
    if (type === "IEND") return pixels && size === 0 && end + 4 === data.length ? data : undefined;
    i = end + 4;
  }
}

export function windowCapture(invoke: Invoke = native) {
  return {
    async list(app: string, signal?: AbortSignal): Promise<{ windows: Row[] } | { error: string }> {
      if (!validApp(app) || signal?.aborted) return stopped;
      try {
        const result = await invoke(["list", app], signal);
        if (
          !record(result) ||
          Object.keys(result).sort().join(",") !== "state,windows" ||
          result.state !== "windows" ||
          !Array.isArray(result.windows) ||
          !result.windows.length ||
          result.windows.length > 9 ||
          signal?.aborted
        )
          return status(result);
        const windows: Row[] = [];
        for (const row of result.windows) {
          if (
            !record(row) ||
            Object.keys(row).sort().join(",") !== "height,id,width,x,y" ||
            typeof row.id !== "string" ||
            !key.test(row.id)
          )
            return stopped;
          const label = position(row);
          if (!label || windows.some((w) => w.id === row.id || w.label === label)) return stopped;
          windows.push({ id: row.id, label });
        }
        return { windows };
      } catch {
        return stopped;
      }
    },
    async capture(
      app: string,
      id: string,
      signal?: AbortSignal,
    ): Promise<{ data: Buffer } | { error: string }> {
      if (!validApp(app) || !key.test(id) || signal?.aborted) return stopped;
      try {
        const result = await invoke(["capture", app, id], signal);
        if (
          !record(result) ||
          Object.keys(result).sort().join(",") !== "id,png,state" ||
          result.state !== "image" ||
          result.id !== id ||
          signal?.aborted
        )
          return status(result);
        const data = png(result.png);
        return data ? { data } : stopped;
      } catch {
        // Do not leak exec errors (argv, stderr or partial stdout) into a message or log.
        return stopped;
      }
    },
  };
}
