import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { ArtifactStore } from "../src/artifacts.ts";
import { withDatabase } from "./migration/database.ts";

const owner = "one";
const draft = {
  requestId: "request",
  title: "周报",
  kind: "document" as const,
  bytes: Buffer.from("First draft"),
  sourceMessage: "message",
};
const bytes = Buffer.from([0, 1, 255, 0, 128, 10]);
const upload = {
  ...draft,
  kind: "attachment" as const,
  length: bytes.length,
  digest: createHash("sha256").update(bytes).digest("hex"),
};

it("keeps source identity, content and names independent without Git", () => {
  const db = new DatabaseSync(":memory:");
  const store = new ArtifactStore(db);
  const a = store.save(owner, draft);
  const b = store.save(owner, { ...draft, requestId: "b", title: "周报.md" });
  const c = store.save(owner, { ...draft, requestId: "c" });
  expect(new Set([a.artifactId, b.artifactId, c.artifactId]).size).toBe(3);
  const edit = {
    ...draft,
    requestId: "edit",
    title: "Another name",
    bytes: Buffer.from("New draft"),
    artifactId: a.artifactId,
    baseVersion: 1,
  };
  const v2 = store.save(owner, edit);
  expect(v2).toMatchObject({
    artifactId: a.artifactId,
    version: 2,
    baseVersion: 1,
    conflict: false,
  });
  expect(store.save(owner, edit)).toEqual(v2);
  expect(store.save(owner, draft)).toEqual(a);
  expect(() => store.save(owner, { ...edit, bytes: draft.bytes })).toThrow(/request/i);
  expect(store.read(owner, a.artifactId, 1)?.bytes).toEqual(new Uint8Array(draft.bytes));
  expect(store.read(owner, a.artifactId, 2)?.bytes).toEqual(new Uint8Array(edit.bytes));
  expect(store.read(owner, a.artifactId, 3)).toBeUndefined();
  expect(store.read(owner, a.title, 1)).toBeUndefined();
  expect(store.list(owner, a.artifactId)).toEqual([a, v2]);
  expect(store.list("other")).toEqual([]);
  expect(store.read("other", a.artifactId, 1)).toBeUndefined();
  expect(() => store.save("other", edit)).toThrow();
  expect(() => store.save(owner, { ...edit, requestId: "unknown", baseVersion: 99 })).toThrow();
  expect(() =>
    store.save(owner, { ...edit, requestId: "missing", baseVersion: undefined }),
  ).toThrow();
  expect(() =>
    store.save(owner, { ...draft, bytes: Buffer.alloc(0), requestId: "empty" }),
  ).toThrow();
  expect(() => store.save("", draft)).toThrow();
  db.close();
});

it("T11: keeps both edits when two devices start from the same version", () => {
  const db = new DatabaseSync(":memory:");
  const phone = new ArtifactStore(db);
  const desktop = new ArtifactStore(db);
  const original = phone.save(owner, draft);
  const shared = { ...draft, artifactId: original.artifactId, baseVersion: 1 };
  const first = phone.save(owner, { ...shared, requestId: "phone", bytes: Buffer.from("A") });
  const second = { ...shared, requestId: "desktop", bytes: Buffer.from("B") };
  const copy = desktop.save(owner, second);
  expect(copy).toMatchObject({ conflict: true, conflictOf: original.artifactId, baseVersion: 1 });
  expect(copy.artifactId).not.toBe(original.artifactId);
  expect(phone.save(owner, second)).toEqual(copy);
  expect(desktop.read(owner, first.artifactId, 2)?.bytes).toEqual(new Uint8Array([65]));
  expect(phone.read(owner, copy.artifactId, 1)?.bytes).toEqual(new Uint8Array([66]));
  db.close();
});

it("reopens a private partial upload, rejects gaps and bad chunks and publishes once", () => {
  withDatabase((open) => {
    const db = open();
    const store = new ArtifactStore(db);
    expect(store.begin(owner, upload).received).toBe(0);
    const prefix = bytes.subarray(0, 3);
    store.append(owner, upload.requestId, 0, prefix);
    expect(store.append(owner, upload.requestId, 0, prefix).received).toBe(3);
    expect(() => store.append(owner, upload.requestId, 0, bytes.subarray(1, 4))).toThrow();
    expect(() => store.append(owner, upload.requestId, 4, prefix)).toThrow();
    expect(() => store.append("other", upload.requestId, 3, prefix)).toThrow();
    expect(() => store.finish(owner, upload.requestId)).toThrow();
    expect(store.list(owner)).toEqual([]);
    db.close();
    const next = open();
    const resumed = new ArtifactStore(next);
    expect(resumed.begin(owner, upload)).toMatchObject({ received: 3, state: "pending" });
    expect(() => resumed.append(owner, upload.requestId, 3, prefix)).toThrow(/integrity/i);
    expect(resumed.begin(owner, upload).received).toBe(3);
    resumed.append(owner, upload.requestId, 3, bytes.subarray(3));
    const receipt = resumed.finish(owner, upload.requestId);
    expect(resumed.finish(owner, upload.requestId)).toEqual(receipt);
    expect(resumed.save(owner, { ...upload, bytes })).toEqual(receipt);
    expect(resumed.read(owner, receipt.artifactId, 1)?.bytes).toEqual(new Uint8Array(bytes));
    expect(resumed.list(owner)).toEqual([receipt]);
    next.close();
  });
});

it("rolls back a failed readback and composes with the caller's transaction", () => {
  const db = new DatabaseSync(":memory:");
  const store = new ArtifactStore(db);
  db.exec(`CREATE TRIGGER corrupt AFTER INSERT ON pa_versions
    BEGIN UPDATE pa_versions SET bytes=zeroblob(length(bytes)); END`);
  expect(() => store.save(owner, draft)).toThrow(/integrity/i);
  expect(store.list(owner)).toEqual([]);
  db.exec("DROP TRIGGER corrupt; BEGIN");
  store.save(owner, draft);
  db.exec("ROLLBACK");
  expect(store.list(owner)).toEqual([]);
  const receipt = store.save(owner, draft);
  db.exec("UPDATE pa_versions SET bytes=zeroblob(1)");
  expect(() => store.read(owner, receipt.artifactId, 1)).toThrow(/integrity/i);
  expect(() => store.save(owner, draft)).toThrow(/integrity/i);
  db.close();
});

it("repairs a corrupt staging prefix only from the complete verified original", () => {
  const db = new DatabaseSync(":memory:");
  const store = new ArtifactStore(db);
  store.begin(owner, upload);
  store.append(owner, upload.requestId, 0, Uint8Array.of(7, 9, 0));
  expect(() => store.save(owner, { ...upload, bytes: Uint8Array.of(7, 9, 0, 4, 5, 6) })).toThrow(
    /request/i,
  );
  expect(store.list(owner)).toEqual([]);
  const receipt = store.save(owner, { ...upload, bytes });
  expect(store.read(owner, receipt.artifactId, 1)?.bytes).toEqual(new Uint8Array(bytes));
  db.close();
});
