import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

// A 16 MiB offline exercise contains at most 4096 fixed 4 KiB blocks.
export const imageLimit = 16 * 1024 * 1024;
const blockSize = 4096;
const magic = Buffer.from("LULUP2D1", "ascii");
const headerSize = 76;
const changeLimit = headerSize + imageLimit + (imageLimit / blockSize) * 4;

export const checksum = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");

export function readBounded(path: string, kind: "image" | "changes"): Buffer {
  return readRecoveryFile(path, kind === "image" ? imageLimit : changeLimit);
}

export function readRecoveryFile(path: string, limit: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1 || file.size < 1 || file.size > limit)
      throw Error("Invalid recovery file or size");
    const bytes = Buffer.alloc(file.size);
    let position = 0;
    while (position < bytes.length) {
      const count = readSync(fd, bytes, position, bytes.length - position, null);
      if (!count) throw Error("Interrupted recovery read");
      position += count;
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, null)) throw Error("Recovery file changed");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export interface RecoveryProof {
  base: string;
  changes: string;
  updated: string;
}

export function encodeChanges(base: Buffer, updated: Buffer) {
  const header = Buffer.alloc(headerSize);
  magic.copy(header);
  const baseHash = checksum(base);
  const updatedHash = checksum(updated);
  header.write(baseHash, 8, 32, "hex");
  header.write(updatedHash, 40, 32, "hex");
  header.writeUInt32BE(updated.length, 72);
  const pieces: Buffer[] = [header];
  let blocks = 0;
  for (let start = 0; start < updated.length; start += blockSize) {
    const end = Math.min(start + blockSize, updated.length);
    const block = updated.subarray(start, end);
    if (base.subarray(start, end).equals(block)) continue;
    const index = Buffer.alloc(4);
    index.writeUInt32BE(start / blockSize);
    pieces.push(index, block);
    blocks++;
  }
  const bytes = Buffer.concat(pieces);
  return {
    bytes,
    blocks,
    proof: { base: baseHash, changes: checksum(bytes), updated: updatedHash },
  };
}

export function rebuild(base: Buffer, changes: Buffer, proof: RecoveryProof): Buffer {
  if (
    checksum(base) !== proof.base ||
    checksum(changes) !== proof.changes ||
    changes.length < headerSize ||
    !changes.subarray(0, 8).equals(magic) ||
    changes.toString("hex", 8, 40) !== proof.base ||
    changes.toString("hex", 40, 72) !== proof.updated
  )
    throw Error("Recovery checkpoint mismatch");

  const length = changes.readUInt32BE(72);
  if (length < 512 || length > imageLimit) throw Error("Invalid recovery image size");
  const target = Buffer.alloc(length);
  base.copy(target);
  let previous = -1;
  let offset = headerSize;
  while (offset < changes.length) {
    if (offset + 4 > changes.length) throw Error("Incomplete recovery block");
    const index = changes.readUInt32BE(offset);
    const start = index * blockSize;
    const count = Math.min(blockSize, length - start);
    offset += 4;
    if (index <= previous || count <= 0 || offset + count > changes.length)
      throw Error("Invalid recovery block");
    changes.copy(target, start, offset, offset + count);
    offset += count;
    previous = index;
  }
  if (checksum(target) !== proof.updated) throw Error("Restored image mismatch");
  return target;
}
