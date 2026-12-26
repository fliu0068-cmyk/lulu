import { existsSync, lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Plugin } from "vite";
import { localRests, previewAsset } from "../src/renderer/src/pet/local-rests";

// Validate the container before publishing a local preview. Chromium checks the pixels on load.
export function checkRest(data: Buffer, pose: (typeof localRests)[number]) {
  function check(ok: boolean) {
    if (!ok) throw new Error(`Invalid local resting pose or timing: ${pose.file}`);
  }
  const tag = (offset: number) => data.toString("ascii", offset, offset + 4);
  const uint24 = (offset: number) => data.readUIntLE(offset, 3);
  check(data.length >= 30 && tag(0) === "RIFF" && tag(8) === "WEBP");
  check(data.readUInt32LE(4) + 8 === data.length);
  check(tag(12) === "VP8X" && data.readUInt32LE(16) === 10 && (data[20] & 0x12) === 0x12);
  check(uint24(24) === 191 && uint24(27) === 191);
  let animation = false;
  let frames = 0;
  for (let offset = 30; offset < data.length; ) {
    check(offset + 8 <= data.length);
    const size = data.readUInt32LE(offset + 4);
    const end = offset + 8 + size + (size % 2);
    check(end <= data.length);
    if (tag(offset) === "ANIM") {
      check(!animation && size === 6 && data.readUInt16LE(offset + 12) === 0);
      animation = true;
    } else if (tag(offset) === "ANMF") {
      check(animation && size >= 24);
      check(uint24(offset + 20) === (frames === 0 ? pose.first : pose.step));
      frames++;
    }
    offset = end;
  }
  check(frames === pose.frames);
}

// The normal build never reads this directory, even when the environment variable is set.
export function localRestPreview(): Plugin {
  let files: { file: string; data: Buffer }[] = [];
  return {
    name: "lulu-local-rest-preview",
    apply: (_, env) => env.command === "build" && env.mode === "lulu-rest-preview",
    config() {
      const dir = process.env.LULU_REST_PREVIEW_DIR;
      if (!dir || !isAbsolute(dir)) throw new Error("Set an absolute LULU_REST_PREVIEW_DIR");
      files = [];
      for (const pose of localRests) {
        const path = join(dir, pose.file);
        if (!existsSync(path)) continue;
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.size > 8 * 1024 * 1024)
          throw new Error("Invalid local pose file");
        const data = readFileSync(path);
        checkRest(data, pose);
        files.push({ file: pose.file, data });
      }
      if (!files.length) throw new Error("No local resting poses found");
      return { define: { __LULU_LOCAL_RESTS__: JSON.stringify(files.map((f) => f.file)) } };
    },
    generateBundle() {
      for (const { file, data } of files) {
        this.emitFile({ type: "asset", fileName: previewAsset(file), source: data });
      }
    },
  };
}
