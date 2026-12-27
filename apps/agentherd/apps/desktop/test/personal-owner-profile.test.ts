import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, onTestFinished } from "vitest";
import { bootstrap, ownerProfile } from "../src/personal/owner-profile.ts";

const connection = { connectionDirectory: "/synthetic", fingerprint: "b".repeat(64) };
const pipe = (value: string) => bootstrap(new PassThrough().end(value));
it("accepts single private frames only, with a deadline even on a quiet pipe", async () => {
  expect(await pipe('{"connectionDirectory":"/synthetic"}\n')).toEqual({
    connectionDirectory: "/synthetic",
  });
  const legacy = { origin: "https://localhost:1234", token: "a".repeat(43) };
  expect(await pipe(JSON.stringify(legacy))).toEqual(legacy);
  for (const frame of [
    "{}",
    '{"connectionDirectory":"relative"}',
    JSON.stringify(connection),
    "x".repeat(4097),
    "{}\n{}",
  ]) {
    await expect(pipe(frame)).rejects.toThrow("invalid");
  }
  expect(await bootstrap(new PassThrough(), 5)).toBeUndefined();
});

it("keeps settings private and refuses links, extra fields and group access", () => {
  const root = mkdtempSync(join(tmpdir(), "settings-"));
  onTestFinished(() => rmSync(root, { recursive: true }));
  const path = join(root, "owner", "connection.json");
  const settings = ownerProfile(root);
  expect(settings.read()).toBeUndefined();
  settings.write(connection);
  expect(settings.read()).toEqual(connection);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(join(root, "owner")).mode & 0o777).toBe(0o700);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(connection);
  chmodSync(path, 0o640);
  expect(settings.read).toThrow();
  chmodSync(path, 0o600);
  writeFileSync(path, JSON.stringify({ ...connection, key: "unexpected" }));
  expect(settings.read).toThrow();
  settings.clear();
  symlinkSync(join(root, "unrelated"), path);
  expect(settings.read).toThrow();
  expect(() => settings.write(connection)).toThrow();
});
