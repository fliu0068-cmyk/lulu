import { crc32, deflateSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { windowCapture } from "../src/window-capture.ts";

const id = "a".repeat(64);
const other = "b".repeat(64);
const row = { id, x: 17, y: -42, width: 600, height: 400 };
const windows = { state: "windows", windows: [row] };

it("lists only unambiguous bounded rows and no chat titles or native identifiers for display", async () => {
  const invoke = vi.fn().mockResolvedValue(windows);
  expect(await windowCapture(invoke).list("Example")).toEqual({
    windows: [{ id, label: "左上角 (17, -42)，600 × 400" }],
  });
  expect(invoke).toHaveBeenCalledExactlyOnceWith(["list", "Example"], undefined);
});
it.each([
  null,
  {},
  { ...windows, unexpected: "private" },
  { ...windows, windows: [] },
  { ...windows, windows: [{ ...row, title: "private" }] },
  { ...windows, windows: [row, { ...row, id: other }] },
  { ...windows, windows: [row, { ...row, x: 900 }] },
  { ...windows, windows: [{ ...row, x: Number.NaN }] },
  { ...windows, windows: [{ ...row, height: 0 }] },
  { ...windows, windows: [{ ...row, id: "short" }] },
  { ...windows, windows: Array(10).fill(row) },
  { state: "denied", png: "private" },
  { state: "image", png: "private" },
])("fails closed on incomplete and mixed native responses %#", async (value) => {
  const list = await windowCapture(async () => value).list("Example");
  expect(list).toHaveProperty("error", expect.stringContaining("核实"));
  expect(JSON.stringify(list)).not.toContain("private");
});
it.each([
  ["locked", "锁屏"],
  ["screen-denied", "屏幕录制"],
  ["denied", "辅助功能"],
  ["unknown-app", "找不到"],
  ["ambiguous", "区分"],
  ["stale", "变化"],
  ["unsupported", "构建"],
])("explains %s without asking for another read", async (state, expected) => {
  const invoke = vi.fn().mockResolvedValue({ state });
  const result = await windowCapture(invoke).list("Example");
  expect(result).toHaveProperty("error", expect.stringContaining(expected));
  expect(invoke).toHaveBeenCalledTimes(1);
});
it("never passes an invalid application, path, handle or cancelled operation to the helper", async () => {
  const run = vi.fn();
  const helper = windowCapture(run);
  for (const app of ["", " ", "Example\n", "x\u202Ey", "/example", "a".repeat(97), "a」\n「b"]) {
    await helper.list(app);
    await helper.capture(app, id);
  }
  await helper.capture("Example", "x");
  await helper.capture("Example", id, AbortSignal.abort());
  await helper.list("Example", AbortSignal.abort());
  expect(run).not.toHaveBeenCalled();
});
function png(width = 1) {
  const n = (value: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(value);
    return b;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    return Buffer.concat([n(data.length), body, n(crc32(body))]);
  };
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([n(width), n(1), Buffer.from([8, 2, 0, 0, 0])])),
    chunk("IDAT", deflateSync(Buffer.from([0, 25, 90, 100]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
it("accepts one matching bounded PNG and stops on corruption, switched handles and private errors", async () => {
  const valid = { state: "image", id, png: png().toString("base64") };
  expect(await windowCapture(async () => valid).capture("Example", id)).toEqual({ data: png() });
  const corrupt = png();
  corrupt[20] = 7;
  for (const result of [
    { ...valid, id: other },
    { ...valid, path: "/private" },
    { ...valid, png: valid.png + " " },
    ...[
      png(2049),
      png(0),
      png().subarray(0, 10),
      png().subarray(0, -1),
      Buffer.concat([png(), Buffer.from("private")]),
      corrupt,
    ].map((b) => ({ ...valid, png: b.toString("base64") })),
  ]) {
    expect(await windowCapture(async () => result).capture("Example", id)).toHaveProperty("error");
  }
  const helper = windowCapture(async () => {
    throw Error("private");
  });
  for (const result of [await helper.list("Example"), await helper.capture("Example", id)])
    expect(JSON.stringify(result)).not.toContain("private");
});
