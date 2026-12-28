import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { ArtifactStore } from "../src/artifacts.ts";
import { HistoryImport, type ImportSnapshot, type SourceRecord } from "../src/import.ts";
import { PersonalStore } from "../src/store.ts";
import { Timeline } from "../src/timeline.ts";
import { withDatabase } from "./migration/database.ts";
import { file, ref, snapshot } from "./migration/snapshot.ts";

const owner = "owner";
const sample = snapshot(owner);
const { profile } = sample;
const other = "other";
const delta = (...rows: SourceRecord[]): ImportSnapshot => ({ ...sample, position: 2, rows });

it("MG01–02: reconciles all eight groups twice, keeping separate identities and exact references", () => {
  const db = new DatabaseSync(":memory:");
  const archive = new HistoryImport(db);
  const artifacts = new ArtifactStore(db);
  const result = archive.run(owner, sample);
  expect(result.complete).toBe(true);
  expect(result.gaps).toEqual([]);
  expect(Object.keys(result.ledger)).toHaveLength(8);
  for (const counts of Object.values(result.ledger)) {
    expect(counts.rows).toBeGreaterThan(0);
    expect(counts.rows - counts.duplicates).toBe(counts.unique);
    expect(counts.imported + counts.deleted + counts.missing + counts.unverified).toBe(
      counts.unique,
    );
  }
  expect(result.ledger.documents).toMatchObject({ rows: 3, duplicates: 1, unique: 2, imported: 2 });
  expect(result.ledger.preferences.deleted).toBe(1);
  expect(result.added).toEqual({ records: sample.rows.length - 1, messages: 3, versions: 4 });
  const repeat = archive.run(owner, sample);
  expect(repeat.ledger).toEqual(result.ledger);
  expect(repeat.added).toEqual({ records: 0, messages: 0, versions: 0 });
  expect(JSON.stringify(result)).not.toContain("Weekly");
  const [first, second, third] = archive.history(owner);
  expect(archive.history(owner)).toHaveLength(3);
  expect([first.at, second.at, third.at]).toEqual([10, 20, 30]);
  expect(second.replyTo).toBe(first.id);
  const a = archive.resolve(owner, profile, "message", "M1", 1);
  const b = archive.resolve(owner, profile, "message", "M3", 1);
  if (!a || !b) throw Error("Fixture did not resolve");
  expect(archive.resolve(owner, profile, "message", "M2", 1)).toEqual(a);
  expect(a.artifactId).not.toBe(b.artifactId);
  expect(a.digest).toBe(b.digest);
  expect(a.sourceMessage).toBe(first.id);
  expect(
    artifacts.save(owner, {
      requestId: "new",
      sourceMessage: first.id,
      kind: "document",
      title: "Weekly",
      bytes: Buffer.from("Revision"),
      artifactId: a.artifactId,
      baseVersion: 1,
    }).version,
  ).toBe(2);
  expect(archive.resolve(owner, profile, "message", "M1", 1)).toEqual(a);
  expect(artifacts.list(owner, b.artifactId)).toEqual([b]);
  expect(archive.resolve(owner, profile, "document", "D2", 2)).toBeUndefined();
  expect(archive.run(owner, sample).added.versions).toBe(0);
  expect(artifacts.list(owner)).toHaveLength(5);
  db.close();
});

it("MG03–04: a new binding retains the same owner's history, never a claimant's or expired pickup", () => {
  const db = new DatabaseSync(":memory:");
  const archive = new HistoryImport(db);
  const artifacts = new ArtifactStore(db);
  archive.run(owner, sample);
  archive.run(other, snapshot(other));
  const old = archive.resolve(owner, profile, "document", "D1", 1);
  if (!old) throw Error("Expected an archived document");
  expect(archive.run(owner, { ...sample, binding: 2 }).added.records).toBe(0);
  expect(archive.resolve(owner, profile, "document", "D1", 1)).toEqual(old);
  expect(archive.current(owner, profile, "topic", "topic")?.state).toBe("stopped");
  expect(archive.current(owner, profile, "pickup", "old-pickup")?.state).toBe("expired");
  expect(archive.resolve(owner, profile, "pickup", "old-pickup", 1)).toBeUndefined();
  expect(archive.resolve(other, profile, "document", "D1", 1)).toBeUndefined();
  expect(artifacts.read(other, old.artifactId, old.version)).toBeUndefined();
  const hidden = { ...sample, profile: "undecided", verifiedOwner: undefined };
  expect(archive.run(other, { ...sample, verifiedOwner: other }).complete).toBe(false);
  const report = archive.run(owner, hidden);
  expect(report.complete).toBe(false);
  expect(report.ledger.documents.unverified).toBe(2);
  expect(report.gaps.every((gap) => gap.reason === "unverified-owner")).toBe(true);
  expect(archive.history(owner)).toHaveLength(3);
  expect(artifacts.list(owner)).toHaveLength(4);
  expect(archive.resolve(owner, hidden.profile, "message", "M1", 1)).toBeUndefined();
  expect(archive.run(owner, { ...hidden, verifiedOwner: owner }).complete).toBe(true);
  expect(archive.history(owner)).toHaveLength(6);
  expect(archive.history(other)).toHaveLength(3);
  db.close();
});

for (const available of [true, false]) {
  it(
    available
      ? "MG05: restores a snapshot plus delta, then resumes the incomplete file"
      : "MG06: restores the original reference and just one gap when the source is gone",
    () => {
      withDatabase((open, dir) => {
        const db = open();
        const original = new HistoryImport(db);
        original.run(owner, sample);
        db.prepare("VACUUM INTO ?").run(join(dir, "recovered.db"));
        const binary = Uint8Array.of(2, 0, 3, 255, 4);
        const attachment = file("attachment", "A2", binary);
        const partial = { ...attachment, bytes: binary.subarray(0, 3) };
        const changes = [
          { ...ref("action", "later", 2), at: 55, state: "withdrawn" as const },
          {
            ...ref("message", "M4"),
            at: 56,
            role: "owner" as const,
            text: "The new attachment.",
            links: [ref("attachment", "A2")],
          },
          partial,
        ];
        original.run(owner, delta(...changes));
        db.close();
        const target = open("recovered.db");
        const restored = new HistoryImport(target);
        const first = restored.run(owner, delta(...changes));
        expect(first.gaps).toEqual([expect.objectContaining({ reason: "upload-pending" })]);
        expect(restored.resolve(owner, profile, "message", "M4", 1)).toBeUndefined();
        expect(restored.current(owner, profile, "message", "M4")?.links).toEqual([
          ref("attachment", "A2"),
        ]);
        target.close();
        const reopened = open("recovered.db");
        const archive = new HistoryImport(reopened);
        const next = delta({ ...attachment, bytes: available ? binary : undefined });
        const report = archive.run(owner, next);
        expect(report.complete).toBe(available);
        expect(archive.run(owner, next).added).toEqual({ records: 0, messages: 0, versions: 0 });
        const receipt = archive.resolve(owner, profile, "message", "M4", 1);
        if (available) {
          if (!receipt) throw Error("Original unavailable");
          expect(receipt.digest).toBe(attachment.digest);
          for (const device of [new ArtifactStore(reopened), new ArtifactStore(reopened)]) {
            expect(device.read(owner, receipt.artifactId, receipt.version)?.bytes).toEqual(binary);
          }
        } else {
          expect(receipt).toBeUndefined();
          expect(archive.run(owner, next).gaps).toEqual([
            expect.objectContaining({ reason: "missing-original" }),
          ]);
          expect(archive.current(owner, profile, "message", "M4")?.links).toEqual([
            ref("attachment", "A2"),
          ]);
        }
        archive.run(owner, sample);
        expect(archive.position(owner, profile)).toBe(2);
        expect(archive.current(owner, profile, "action", "sent")?.state).toBe("sent");
        expect(archive.current(owner, profile, "action", "unknown")?.state).toBe("unknown");
        expect(archive.current(owner, profile, "action", "later")?.state).toBe("withdrawn");
        expect(archive.current(owner, profile, "topic", "topic")?.state).toBe("stopped");
        expect(archive.history(owner)).toHaveLength(4);
        expect(reopened.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
      });
    },
  );
}

it("rejects changed source identities atomically and never resurrects removed versions", () => {
  const db = new DatabaseSync(":memory:");
  const archive = new HistoryImport(db);
  const artifacts = new ArtifactStore(db);
  archive.run(owner, sample);
  const changed = file("document", "D1", Buffer.from("Changed"));
  const fresh = file("document", "D3", Buffer.from("Unpublished"));
  expect(() => archive.run(owner, delta(fresh, changed))).toThrow(/conflict/i);
  expect(archive.resolve(owner, profile, "document", "D3", 1)).toBeUndefined();
  expect(artifacts.list(owner)).toHaveLength(4);
  const first = archive.resolve(owner, profile, "document", "D1", 1);
  if (!first) throw Error("Fixture missing");
  archive.run(owner, delta({ ...changed, version: 2 }));
  expect(archive.resolve(owner, profile, "document", "D1", 2)).toMatchObject({
    artifactId: first.artifactId,
    version: 2,
  });
  archive.run(
    owner,
    delta(
      { ...ref("document", "D1", 3), at: 50, deleted: true },
      { ...ref("message", "M3", 2), at: 51, deleted: true },
    ),
  );
  archive.run(owner, sample);
  expect(archive.history(owner)).toHaveLength(2);
  expect(archive.resolve(owner, profile, "message", "M1", 1)).toBeUndefined();
  expect(artifacts.read(owner, first.artifactId, 1)).toBeUndefined();
  expect(artifacts.list(owner, first.artifactId)).toEqual([]);
  db.close();
});

it("keeps broken links explicit, refuses bad originals and never imports raw channel fields", () => {
  const db = new DatabaseSync(":memory:");
  const archive = new HistoryImport(db);
  const messages = {
    ...ref("message", "foreign"),
    role: "owner" as const,
    at: 5,
    text: "Read this",
    links: [ref("attachment", "not-found")],
  };
  const row = { ...ref("binding", "past"), at: 5, token: "forbidden-field", text: "discard-me" };
  const original = file("attachment", "bad", Uint8Array.of(1, 2));
  const bad = { ...original, sourceMessage: undefined, bytes: Uint8Array.of(2, 1) };
  const report = archive.run(owner, delta(messages, row, bad));
  expect(report.complete).toBe(false);
  expect(report.gaps.map((gap) => gap.reason).sort()).toEqual([
    "invalid-original",
    "missing-reference",
  ]);
  expect(archive.current(owner, profile, "binding", "past")).toEqual({
    ...ref("binding", "past"),
    at: 5,
  });
  expect(archive.resolve(owner, profile, "attachment", "bad", 1)).toBeUndefined();
  expect(new ArtifactStore(db).list(owner)).toEqual([]);
  db.close();
});

it("fills a missing older version without changing the current version or splitting identity", () => {
  const db = new DatabaseSync(":memory:");
  const archive = new HistoryImport(db);
  const artifacts = new ArtifactStore(db);
  const v1 = file("document", "Late", Buffer.from("Earlier"), 1);
  const v2 = file("document", "Late", Buffer.from("Current"), 2);
  archive.run(owner, sample);
  const result = archive.run(owner, delta(v2, { ...v1, bytes: undefined }));
  expect(result.gaps).toHaveLength(1);
  expect(archive.resolve(owner, profile, "document", "Late", 1)).toBeUndefined();
  const later = archive.resolve(owner, profile, "document", "Late", 2);
  if (!later) throw Error("Expected imported version");
  expect(later.version).toBe(2);
  expect(archive.run(owner, delta(v1)).complete).toBe(true);
  const earlier = archive.resolve(owner, profile, "document", "Late", 1);
  expect(earlier?.artifactId).toBe(later.artifactId);
  expect(artifacts.list(owner, later.artifactId).map((item) => item.version)).toEqual([1, 2]);
  expect(
    artifacts.save(owner, {
      artifactId: later.artifactId,
      baseVersion: 2,
      requestId: "current",
      kind: "document",
      sourceMessage: "live",
      title: "Live",
      bytes: Buffer.from("New"),
    }),
  ).toMatchObject({ version: 3, conflict: false });
  expect(() =>
    archive.run(owner, delta(file("document", "Late", Buffer.from("Third"), 3))),
  ).toThrow(/conflict/i);
  expect(artifacts.read(owner, later.artifactId, 3)?.bytes).toEqual(
    new Uint8Array(Buffer.from("New")),
  );
  db.close();
});

it("removes a message and a partial file even when the source has no deletion revision", () => {
  const db = new DatabaseSync(":memory:");
  const archive = new HistoryImport(db);
  archive.run(owner, sample);
  const id = archive.history(owner)[0].id;
  const original = file("attachment", "removed", Uint8Array.of(8, 9, 10));
  archive.run(owner, delta({ ...original, bytes: Uint8Array.of(8) }));
  archive.run(
    owner,
    delta(
      { ...ref("message", "M1"), at: 11, deleted: true },
      { ...ref("attachment", "removed"), at: 12, deleted: true },
    ),
  );
  archive.run(owner, sample);
  archive.run(owner, delta(original));
  expect(archive.removed(owner)).toEqual([id]);
  expect(archive.removed(other)).toEqual([]);
  expect(archive.history(owner)[0].replyTo).toBeUndefined();
  expect(archive.resolve(owner, profile, "attachment", "removed", 1)).toBeUndefined();
  expect(archive.gaps(owner)).toEqual([]);
  db.close();
});

it("checks each mapped original and blocks a swapped mapping even with matching names and bytes", () => {
  const db = new DatabaseSync(":memory:");
  const archive = new HistoryImport(db);
  archive.run(owner, sample);
  const audit = archive.audit(owner, profile);
  expect(audit).toHaveLength(sample.rows.length - 1);
  expect(archive.audit(other, profile)).toEqual([]);
  expect(JSON.stringify(audit)).not.toContain("Weekly");
  const documents = audit.filter((row) => row.type === "document");
  expect(documents[0].digest).toBe(documents[1].digest);
  expect(documents[0].target).not.toBe(documents[1].target);
  const links = audit.filter((row) => row.type === "message").map((row) => row.references[0]);
  expect(links).toEqual([documents[0].source, documents[0].source, documents[1].source]);
  db.prepare("UPDATE pi_records SET artifact=? WHERE owner=? AND object=?").run(
    documents[1].target ?? "",
    owner,
    documents[0].source,
  );
  expect(() => archive.audit(owner, profile)).toThrow(/integrity/i);
  expect(() => archive.resolve(owner, profile, "message", "M1", 1)).toThrow(/integrity/i);
  expect(() => archive.run(owner, sample)).toThrow(/integrity/i);
  db.close();
});

it("shares an outer transaction with the timeline without creating live actions, intake or delivery", () => {
  const service = new PersonalStore({ path: ":memory:" });
  const archive = new HistoryImport(service.db);
  const timeline = new Timeline(service);
  service.ensure(owner);
  service.db
    .prepare(`INSERT INTO personal_bindings(owner,sender,bot,generation,since,checked)
    VALUES(?,?,?,2,0,0)`)
    .run(owner, "synthetic-owner", "synthetic-channel");
  const project = () => {
    archive.run(owner, sample);
    for (const row of archive.history(owner)) {
      timeline.append(owner, { ...row, source: "history", eventKey: row.id });
    }
  };
  expect(() =>
    service.write(() => {
      project();
      throw Error("Abort projection");
    }),
  ).toThrow("Abort projection");
  expect(archive.history(owner)).toEqual([]);
  expect(new ArtifactStore(service.db).list(owner)).toEqual([]);
  for (let i = 0; i < 2; i++) service.write(project);
  expect(timeline.page(owner, 0).messages.map((row) => row.id)).toEqual(
    archive.history(owner).map((row) => row.id),
  );
  expect(
    service.db
      .prepare(`SELECT
    (SELECT count(*) FROM personal_actions) AS actions,
    (SELECT count(*) FROM personal_inbox) AS intake,
    (SELECT count(*) FROM personal_delivery) AS delivery`)
      .get(),
  ).toEqual({ actions: 0, intake: 0, delivery: 0 });
  service.close();
});
