import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkRest } from "../scripts/local-rest-preview";
import { localRests } from "../src/renderer/src/pet/local-rests";

// Exercise the real WebP container parser with a stock file, never a private preview.
const stock = readFileSync(
  join(import.meta.dirname, "../src/renderer/src/pet/figures/lulu/resting-12024.webp"),
);
const frameOffsets: number[] = [];
for (let i = 12; i < stock.length; ) {
  const size = stock.readUInt32LE(i + 4);
  if (stock.toString("ascii", i, i + 4) === "ANMF") frameOffsets.push(i);
  i += 8 + size + (size % 2);
}
function fixture(index: number) {
  const pose = localRests[index];
  const header = stock.subarray(0, frameOffsets[0]);
  const frame = stock.subarray(frameOffsets[0], frameOffsets[1]);
  const data = Buffer.concat([header, ...Array.from({ length: pose.frames }, () => frame)]);
  data.writeUInt32LE(data.length - 8, 4);
  for (let i = 0; i < pose.frames; i++) {
    data.writeUIntLE(i ? pose.step : pose.first, header.length + i * frame.length + 20, 3);
  }
  return data;
}
describe("Local resting WebP envelope", () => {
  it.each([0, 1])("requires the exact frame count and per-frame clock for pose %i", (index) => {
    const pose = localRests[index];
    const bytes = fixture(index);
    expect(() => checkRest(bytes, pose)).not.toThrow();
    expect(() => checkRest(bytes, localRests[1 - index])).toThrow();
    for (const at of [0, 4, 20, 24, 27, frameOffsets[0] + 20, frameOffsets[1] + 20]) {
      const copy = Buffer.from(bytes);
      if (at === 20) copy[at] = 0;
      else copy[at] ^= 1;
      expect(() => checkRest(copy, pose)).toThrow(/Invalid local/);
    }
    expect(() => checkRest(bytes.subarray(0, -1), pose)).toThrow();
    expect(() => checkRest(Buffer.alloc(0), pose)).toThrow();
  });
});
