import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { documentEvidence } from "../src/evidence.ts";
import type { ImportSnapshot, MappingProof, SourceRecord } from "../src/import.ts";
import { originalsAt } from "../src/originals.ts";
import { inventoryHistory, PersonalService, reconcileHistory } from "../src/run.ts";
import { withDatabase } from "./migration/database.ts";
import { legacyWithdrawals } from "./migration/legacy-withdrawals.ts";
import { file, ref, snapshot } from "./migration/snapshot.ts";

const owner = "private-owner";
const first = snapshot(owner);
const second = { ...first, profile: "private-second-profile" };
const budget = {
  metadataBytes: 80,
  indexBytes: 20,
  uploadPeakBytes: 40,
  growthBytes: 30,
  cutoverCopyBytes: 100,
  offsiteBackupBytes: 200,
};
const batch = (...rows: SourceRecord[]): ImportSnapshot => ({ ...first, rows });
const document = {
  ...file("document", "private-id", Buffer.from("private-body")),
  sourceMessage: undefined,
};

it("MG01–02: inventories two profiles without writes, then agrees with isolated imports and replays", () => {
  const conversation = vi.fn();
  const service = new PersonalService({ path: ":memory:", now: () => 1000, conversation });
  try {
    const db = service.store.db;
    const notify = vi.fn();
    service.store.subscribe(notify);
    const read = () =>
      db
        .prepare(`SELECT total_changes() AS changes,
      (SELECT count(*) FROM pi_records) AS records,
      (SELECT count(*) FROM personal_messages) AS messages,
      (SELECT count(*) FROM personal_actions) AS actions,
      (SELECT count(*) FROM personal_inbox) AS intake,
      (SELECT count(*) FROM personal_delivery) AS delivery`)
        .get();
    const before = read();
    const source = JSON.stringify([first, second]);
    db.exec("PRAGMA query_only=ON");
    const report = inventoryHistory(owner, [first, second], budget);
    expect(read()).toEqual(before);
    expect(notify).not.toHaveBeenCalled();
    expect(JSON.stringify([first, second])).toEqual(source);
    expect(report.complete).toBe(true);
    expect(report.gaps).toEqual([]);
    expect(Object.keys(report.ledger)).toHaveLength(8);
    expect(report.items).toHaveLength(44);
    expect(report.ledger.documents).toMatchObject({ rows: 6, unique: 4, duplicates: 2, ready: 4 });
    expect(report.ledger.preferences.deleted).toBe(2);
    expect(report.items.filter((item) => item.status === "ready")).toHaveLength(42);
    const docs = report.items.filter((item) => item.type === "document");
    expect(new Set(docs.map((item) => item.profile)).size).toBe(2);
    expect(new Set(docs.map((item) => item.target)).size).toBe(4);
    expect(new Set(docs.map((item) => item.digest)).size).toBe(1);
    const bytes = Buffer.byteLength("Draft") * 2 + 4 + Buffer.byteLength("<p>Archived result</p>");
    expect(report.capacity).toEqual({
      ...budget,
      originalBytes: 2 * bytes,
      deduplicatedBytes: bytes - 5,
      unknownOriginals: 0,
      localPeakBytes: 2 * bytes + 270,
      totalBytes: 2 * bytes + 470,
    });
    expect(JSON.stringify(report)).not.toMatch(
      /private-|Weekly|Draft|keep this draft|Archived result|old-pickup/,
    );
    db.exec("PRAGMA query_only=OFF");
    const audit: MappingProof[] = [];
    for (const source of [first, second]) {
      const imported = service.importHistory(owner, source);
      expect(imported.complete).toBe(true);
      expect(service.importHistory(owner, source).added).toEqual({
        records: 0,
        messages: 0,
        versions: 0,
      });
      audit.push(...service.archive.audit(owner, source.profile));
    }
    db.exec("PRAGMA query_only=ON");
    const after = read();
    notify.mockClear();
    expect(reconcileHistory(report, audit.reverse())).toEqual({ matches: true, differences: [] });
    expect(read()).toEqual(after);
    expect(notify).not.toHaveBeenCalled();
    expect(after).toMatchObject({ records: 44, messages: 6, actions: 0, intake: 0, delivery: 0 });
    expect(conversation).not.toHaveBeenCalled();
  } finally {
    service.close();
  }
});

it("MG03: keeps unbound, mismatched and disputed profiles outside the requested owner", () => {
  const one = batch(document);
  const unknown = { ...one, verifiedOwner: undefined };
  const other = { ...one, verifiedOwner: "another-private-owner" };
  const valid = inventoryHistory(owner, [one]);
  for (const sources of [[unknown], [other], [one, other], [{ ...one, binding: 0 }]]) {
    const report = inventoryHistory(owner, sources, budget);
    expect(report.complete).toBe(false);
    expect(report.items).toHaveLength(sources.length);
    for (const item of report.items) {
      expect(item.status).toBe("unverified");
      expect(item.target).toBeUndefined();
      expect(item.source).not.toBe(valid.items[0].source);
      expect(item.digest).toBeUndefined();
    }
    expect(report.gaps.every((gap) => gap.reason === "unverified-owner")).toBe(true);
    expect(report.capacity.totalBytes).toBeNull();
    expect(JSON.stringify(report)).not.toMatch(/private-|Weekly/);
    expect(reconcileHistory(report, []).matches).toBe(false);
  }
  const separate = inventoryHistory(owner, [one, unknown]);
  expect(separate.ledger.documents).toMatchObject({ ready: 1, unverified: 1, unique: 2 });
});

it("MG04: preserves every deletion marker across versions and never promotes a conflicting ID", () => {
  const older = { ...document, version: 1 };
  const newer = { ...document, version: 2 };
  const removed = { ...ref("document", document.id, 3), at: 42, deleted: true };
  const report = inventoryHistory(owner, [batch(newer, older, removed)]);
  expect(report.ledger.documents).toMatchObject({ deleted: 3, ready: 0 });
  expect(report.items.every((item) => !item.target && !item.digest)).toBe(true);
  expect(report.capacity.originalBytes).toBe(0);
  const prefix = { ...older, bytes: older.bytes?.subarray(0, 3) };
  const joined = inventoryHistory(owner, [batch(prefix, older, newer)]);
  expect(joined.ledger.documents).toMatchObject({ unique: 2, duplicates: 1, ready: 2 });
  for (const changed of [
    { ...older, title: "Another" },
    { ...older, bytes: Uint8Array.of(42) },
  ]) {
    const dispute = inventoryHistory(owner, [batch(older, changed), batch(changed)]);
    expect(dispute.ledger.documents).toMatchObject({
      rows: 3,
      duplicates: 1,
      conflicts: 1,
      conflictingRows: 1,
      ready: 0,
    });
    expect(dispute.items[0]).toMatchObject({ status: "conflict" });
    expect(dispute.items[0].target).toBeUndefined();
    expect(dispute.items[0].locations).toEqual([
      { batch: 1, row: 1 },
      { batch: 1, row: 2 },
      { batch: 2, row: 1 },
    ]);
    expect(dispute.gaps.map((gap) => gap.reason)).toEqual(["source-conflict"]);
    expect(dispute.complete).toBe(false);
  }
});

it("MG06: verifies exact revisions, source links, byte lengths, digest and missing originals", () => {
  const absent = {
    ...document,
    id: "absent",
    bytes: undefined,
    length: undefined,
    path: "/private-path",
  };
  const broken = { ...document, id: "broken", bytes: Buffer.from("PRIVATE-BODY") };
  const short = { ...document, id: "short", bytes: document.bytes?.subarray(0, 3) };
  const oversized = { ...document, id: "long", length: 2 };
  const linked = {
    ...ref("message", "reply"),
    at: 1,
    text: "private-message",
    role: "owner" as const,
    links: [ref("document", document.id, 2)],
  };
  const report = inventoryHistory(
    owner,
    [batch(absent, broken, short, oversized, linked, document)],
    budget,
  );
  expect(report.gaps.map((gap) => gap.reason).sort()).toEqual([
    "invalid-original",
    "invalid-original",
    "missing-original",
    "missing-reference",
    "upload-pending",
  ]);
  expect(report.complete).toBe(false);
  expect(report.capacity).toMatchObject({
    unknownOriginals: 5,
    originalBytes: null,
    deduplicatedBytes: null,
    localPeakBytes: null,
    totalBytes: null,
  });
  expect(JSON.stringify(report)).not.toMatch(/private-|Weekly|PRIVATE-BODY/);
  expect(
    inventoryHistory(owner, [batch(linked, document, { ...document, version: 2 })]).complete,
  ).toBe(true);
  expect(() => inventoryHistory(owner, [batch({ ...document, version: 0 })])).toThrow(/reference/);
});

it("T10: distinguishes an unknown allowance from zero and rejects unsafe calculations", () => {
  const report = inventoryHistory(owner, [batch(document)]);
  expect(report.capacity).toMatchObject({
    originalBytes: document.length,
    growthBytes: null,
    totalBytes: null,
  });
  expect(
    inventoryHistory(owner, [batch(document)], { ...budget, growthBytes: 0 }).capacity.totalBytes,
  ).toBe(452);
  expect(inventoryHistory(owner, []).complete).toBe(false);
  for (const growthBytes of [-1, 1.5, NaN, Number.MAX_SAFE_INTEGER]) {
    expect(() => inventoryHistory(owner, [batch(document)], { ...budget, growthBytes })).toThrow(
      /capacity/i,
    );
  }
});

it("T11: reports altered mappings, missing or extra objects and duplicate audit rows without raw fields", () => {
  const service = new PersonalService({ path: ":memory:", now: () => 1000 });
  try {
    const report = inventoryHistory(owner, [first]);
    service.importHistory(owner, first);
    const audit = service.archive.audit(owner, first.profile);
    const original = audit.find((item) => item.type === "document");
    if (!original) throw Error("Expected a document");
    const rest = audit.filter((item) => item !== original);
    for (const change of [
      { targetVersion: 2 },
      { sourceVersion: 2 },
      { target: "private-mapping" },
      { length: 1 },
      { digest: "private-digest" },
      { recordDigest: "changed" },
      { references: [] },
      { type: "html" as const },
      { outcome: "deleted" as const },
    ]) {
      const result = reconcileHistory(report, [...rest, { ...original, ...change }]);
      expect(result).toEqual({
        matches: false,
        differences: [{ source: original.source, reason: "changed" }],
      });
    }
    expect(reconcileHistory(report, rest).differences[0].reason).toBe("absent");
    expect(reconcileHistory(report, [...audit, original]).differences[0].reason).toBe("duplicate");
    const extra = reconcileHistory(report, [...audit, { ...original, source: "private-extra" }]);
    expect(extra.differences[0].reason).toBe("unexpected");
    expect(JSON.stringify(extra)).not.toContain("private-extra");
  } finally {
    service.close();
  }
});

it("reconciles a late deletion and detects a changed message body at the original ID and version", () => {
  const service = new PersonalService({ path: ":memory:", now: () => 1000 });
  try {
    const removed = batch({ ...ref("document", "D1", 2), at: 40, deleted: true });
    const report = inventoryHistory(owner, [first, removed]);
    service.importHistory(owner, first);
    service.importHistory(owner, removed);
    const check = () => reconcileHistory(report, service.archive.audit(owner, first.profile));
    expect(check().matches).toBe(true);
    expect(report.ledger.documents).toMatchObject({ ready: 1, deleted: 2 });
    service.store.db
      .prepare(
        "UPDATE pi_records SET item=json_set(item, '$.text', ?) WHERE type='message' AND source='M1'",
      )
      .run("private-altered-text");
    const changed = check();
    expect(changed.matches).toBe(false);
    expect(changed.differences).toEqual([{ source: report.items[0].source, reason: "changed" }]);
    expect(JSON.stringify(changed)).not.toContain("private-altered-text");
  } finally {
    service.close();
  }
});

it("does not borrow a missing revision from a different profile or an unverified batch", () => {
  const linked = batch({
    ...ref("message", "reply"),
    at: 1,
    text: "private-link",
    role: "owner",
    links: [ref("document", document.id)],
  });
  const foreign = { ...batch(document), profile: second.profile };
  const unverified = { ...batch(document), verifiedOwner: undefined };
  const report = inventoryHistory(owner, [linked, foreign, unverified]);
  expect(report.gaps.map((gap) => gap.reason).sort()).toEqual([
    "missing-reference",
    "unverified-owner",
  ]);
  expect(report.items[0].references).toEqual([report.gaps[0].key]);
  expect(report.items.slice(1).map((item) => item.source)).not.toContain(report.gaps[0].key);
  expect(report.capacity.originalBytes).toBeNull();
});

it("retires the same message and original revisions across batches, including old snapshot replay", () => {
  const message = {
    ...ref("message", "X", 2),
    at: 40,
    role: "owner" as const,
    text: "private-revision",
    links: [ref("document", document.id, 2)],
  };
  const original = { ...document, version: 2, sourceMessage: ref("message", "X", 2) };
  const live = batch(message, original);
  const removed = batch(
    { ...ref("message", "X", 2), at: 50, deleted: true },
    { ...ref("document", document.id, 2), at: 51, deleted: true },
  );
  const service = new PersonalService({ path: ":memory:", now: () => 1000 });
  try {
    const inputs = [live, removed, live];
    for (const input of inputs) service.importHistory(owner, input);
    const report = inventoryHistory(owner, inputs);
    expect(report.complete).toBe(true);
    expect(report.gaps).toEqual([]);
    for (const group of ["messages", "documents"] as const) {
      expect(report.ledger[group]).toMatchObject({
        rows: 3,
        unique: 1,
        duplicates: 1,
        supersededRows: 1,
        deleted: 1,
        ready: 0,
        conflicts: 0,
        conflictingRows: 0,
      });
    }
    for (const [index, item] of report.items.entries()) {
      expect(item.status).toBe("deleted");
      expect(item.locations).toEqual([1, 2, 3].map((batch) => ({ batch, row: index + 1 })));
      expect(item.target).toBeUndefined();
      expect(item.references).toEqual([]);
    }
    const audit = service.archive.audit(owner, first.profile);
    expect(reconcileHistory(report, audit)).toEqual({ matches: true, differences: [] });
    expect(reconcileHistory(inventoryHistory(owner, [removed, live]), audit).matches).toBe(true);
    expect(service.archive.resolve(owner, first.profile, "message", "X", 2)).toBeUndefined();
    expect(
      service.archive.resolve(owner, first.profile, "document", document.id, 2),
    ).toBeUndefined();
    for (const collision of [
      [batch(message, removed.rows[0])],
      [live, removed, batch(removed.rows[0], message)],
      [live, batch({ ...message, text: "other revision" }), removed],
      [live, batch({ ...original, bytes: Buffer.from("PRIVATE-BODY") }), removed],
    ]) {
      const disputed = inventoryHistory(owner, collision);
      expect(disputed.complete).toBe(false);
      expect(disputed.gaps.some((gap) => gap.reason === "source-conflict")).toBe(true);
    }
  } finally {
    service.close();
  }
});

for (const type of ["message", "document"] as const) {
  it(`fails the audit when only a ${type} lookup key or opaque identity changes`, () => {
    const service = new PersonalService({ path: ":memory:", now: () => 1000 });
    try {
      service.importHistory(owner, first);
      const db = service.store.db;
      const id = type === "message" ? "M1" : "D1";
      const resolve = () => service.archive.resolve(owner, first.profile, type, id, 1);
      const audit = () => service.archive.audit(owner, first.profile);
      const report = inventoryHistory(owner, [first]);
      for (const [column, replacement] of [
        ["type", type === "message" ? "trace" : "attachment"],
        ["source", "private-shifted"],
        ["version", 7],
        ["object", "a".repeat(64)],
      ] as const) {
        expect(resolve()).toBeDefined();
        expect(reconcileHistory(report, audit()).matches).toBe(true);
        db.exec("SAVEPOINT shift_key");
        try {
          db.prepare(`UPDATE pi_records SET ${column}=? WHERE type=? AND source=?`).run(
            replacement,
            type,
            id,
          );
          if (column !== "object") expect(resolve()).toBeUndefined();
          expect(audit).toThrow(/^Archive mapping failed integrity check$/);
        } finally {
          db.exec("ROLLBACK TO shift_key; RELEASE shift_key");
        }
      }
    } finally {
      service.close();
    }
  });
}

it("withdraws archived content without turning an action receipt into a deletion", () => {
  const service = new PersonalService({ path: ":memory:" });
  try {
    const message: SourceRecord = {
      ...ref("message", "draft"),
      at: 10,
      role: "owner",
      text: "withdrawn body",
      links: [ref("document", document.id)],
    };
    const live = batch(message, document);
    const withdrawal = batch(
      { ...message, at: 20, state: "withdrawn" },
      { ...document, at: 21, state: "withdrawn" },
      { ...ref("action", "send"), at: 22, state: "withdrawn" },
    );
    service.importHistory(owner, live);
    const [original] = service.artifacts.list(owner);
    expect(service.archive.history(owner)).toHaveLength(1);
    const sources = [live, withdrawal, live];
    const report = inventoryHistory(owner, sources);
    expect(report.complete).toBe(true);
    service.importHistory(owner, withdrawal);
    expect(service.importHistory(owner, live).added).toEqual({
      messages: 0,
      versions: 0,
      records: 0,
    });
    expect(service.archive.history(owner)).toEqual([]);
    expect(service.timeline.search(owner, "withdrawn body", 100)).toEqual([]);
    expect(service.artifacts.read(owner, original.artifactId, 1)).toBeUndefined();
    expect(service.archive.current(owner, first.profile, "action", "send")).toMatchObject({
      state: "withdrawn",
    });
    expect(service.archive.current(owner, first.profile, "message", "draft")).toEqual({
      ...ref("message", "draft"),
      at: 10,
      deleted: true,
      state: "withdrawn",
    });
    expect(reconcileHistory(report, service.archive.audit(owner, first.profile)).matches).toBe(
      true,
    );
    expect(service.actions.list(owner)).toEqual([]);
  } finally {
    service.close();
  }
});

it("keeps unpublished originals verifiable but out of history links and all device reads", () => {
  const service = new PersonalService({ path: ":memory:" });
  try {
    const source = batch(
      {
        ...ref("message", "published"),
        at: 11,
        role: "assistant",
        text: "A published message",
        links: [ref("document", document.id)],
      },
      { ...document, state: "unpublished" },
      { ...document, version: 2, state: "saved" },
      { ...document, id: "partial", state: "unpublished", bytes: document.bytes?.slice(0, 1) },
    );
    const { token } = service.devices.pair(service.devices.invite(owner));
    service.importHistory(owner, source);
    const audit = service.archive.audit(owner, first.profile);
    const original = audit.find((item) => item.type === "document" && item.sourceVersion === 1);
    if (!original?.target) throw Error("missing archive proof");
    expect(original.digest).toBe(document.digest);
    expect(service.archive.references(owner)).toEqual([]);
    expect(
      service.archive.resolve(owner, first.profile, "document", document.id, 1),
    ).toBeUndefined();
    expect(service.devices.read(token, original.target, 1)).toBeUndefined();
    expect(service.devices.read(token, original.target, 2)?.bytes).toEqual(
      new Uint8Array(Buffer.from("private-body")),
    );
    expect(service.devices.list(token).map((item) => item.version)).toEqual([2]);
    expect(service.devices.catalog(token)).toEqual({
      originals: [expect.objectContaining({ version: 2 })],
      pending: [],
    });
    const input = service.inbox.desktop(owner, "find", "Weekly");
    if (!input) throw Error("missing query");
    expect(originalsAt(service.store, input).map((item) => item.version)).toEqual([2]);
    const evidence = documentEvidence(service.store, service.artifacts, {
      owner,
      through: input.seq,
      signal: new AbortController().signal,
    });
    expect(evidence.rows.map((item) => item.version)).toEqual([2]);
    expect(evidence.omitted).toBe(false);
    const complete = batch(...source.rows.slice(0, -1), {
      ...document,
      id: "partial",
      state: "unpublished",
    });
    service.importHistory(owner, complete);
    expect(service.importHistory(owner, source).added).toEqual({
      messages: 0,
      versions: 0,
      records: 0,
    });
    expect(
      reconcileHistory(
        inventoryHistory(owner, [source, complete]),
        service.archive.audit(owner, first.profile),
      ).matches,
    ).toBe(true);
    expect(service.devices.list(token).map((item) => item.version)).toEqual([2]);
  } finally {
    service.close();
  }
});

it("preserves both edits when a private archive edition occupies the next version", () => {
  const service = new PersonalService({ path: ":memory:" });
  try {
    const source = batch(document, { ...document, version: 2, state: "unpublished" });
    service.importHistory(owner, source);
    const [visible] = service.artifacts.list(owner);
    expect(visible.version).toBe(1);
    const query = service.inbox.desktop(owner, "current-published", "Weekly");
    if (!query) throw Error("missing current edition query");
    expect(
      originalsAt(service.store, query, { current: true }).map((item) => item.version),
    ).toEqual([1]);
    const edit = service.artifacts.save(owner, {
      requestId: "new-edit",
      title: visible.title,
      kind: visible.kind,
      artifactId: visible.artifactId,
      baseVersion: visible.version,
      sourceMessage: "new-owner-turn",
      bytes: Buffer.from("new body"),
    });
    expect(edit).toMatchObject({ conflict: true, conflictOf: visible.artifactId });
    expect(service.artifacts.read(owner, edit.artifactId, edit.version)?.bytes).toEqual(
      new Uint8Array(Buffer.from("new body")),
    );
    expect(service.artifacts.read(owner, visible.artifactId, 2)).toBeUndefined();
    expect(
      reconcileHistory(
        inventoryHistory(owner, [source]),
        service.archive.audit(owner, first.profile),
      ).matches,
    ).toBe(true);
  } finally {
    service.close();
  }
});

it("repairs the old writer's withdrawn lineages and projected bodies before any replay", () => {
  withDatabase((_open, dir) => {
    const path = join(dir, "legacy.sqlite");
    const { token, profile, artifactId } = legacyWithdrawals(path, owner);
    for (const run of [1, 2]) {
      const s = new PersonalService({ path });
      try {
        const page = s.devices.history(token, 0);
        expect(page.latest).toBe(5);
        expect(page.messages.map((m) => m.text).filter(Boolean)).toEqual(["keep"]);
        expect(page.messages.find((m) => m.text === "keep")?.replyTo).toBeUndefined();
        expect(s.timeline.search(owner, "hidden", page.latest)).toEqual([]);
        expect(s.timeline.context(owner, page.latest).map((m) => m.text)).toEqual(["keep"]);
        expect(s.devices.list(token)).toEqual([]);
        for (const revision of [1, 2])
          expect(s.devices.read(token, artifactId, revision)).toBeUndefined();
        expect(s.archive.current(owner, profile, "action", "receipt")?.state).toBe("withdrawn");
        expect(s.archive.audit(owner, profile).filter((r) => r.outcome === "deleted")).toHaveLength(
          4,
        );
        expect(s.actions.list(owner)).toEqual([]);
        if (run === 1) s.importHistory(owner, batch({ ...ref("trace", "new"), at: 15 }));
      } finally {
        s.close();
      }
    }
  });
});

it.each([3, 12])("leaves peak unknown when a retired original has %i retained bytes", (size) => {
  const s = new PersonalService({ path: ":memory:" });
  try {
    const present = batch({ ...document, bytes: document.bytes?.slice(0, size) });
    const retired = batch({ ...ref("document", document.id), at: 20, state: "withdrawn" });
    for (const source of [present, retired]) s.importHistory(owner, source);
    const retained = s.store.db
      .prepare(`SELECT
      coalesce((SELECT sum(length(bytes)) FROM pa_versions),0) AS complete,
      coalesce((SELECT sum(length(bytes)) FROM pa_parts),0) AS staged`)
      .get();
    expect(retained).toEqual({ complete: size === 12 ? 12 : 0, staged: size === 3 ? 3 : 0 });
    expect(inventoryHistory(owner, [present, retired], budget).capacity).toMatchObject({
      originalBytes: 0,
      localPeakBytes: null,
      totalBytes: null,
    });
  } finally {
    s.close();
  }
});

it("does not expose or partly retire legacy history when one withdrawal proof is invalid", () => {
  withDatabase((open, dir) => {
    const path = join(dir, "legacy.sqlite");
    legacyWithdrawals(path, owner);
    const db = open("legacy.sqlite");
    db.exec("UPDATE pi_records SET proof='changed' WHERE type='document' AND version=2");
    db.close();
    expect(() => new PersonalService({ path })).toThrow("withdrawal failed integrity");
    const check = open("legacy.sqlite");
    expect(check.prepare("SELECT 1 FROM pi_records WHERE deleted=1").get()).toBeUndefined();
    expect(check.prepare("SELECT 1 FROM pa_retired").get()).toBeUndefined();
    expect(check.prepare("SELECT count(*) AS n FROM personal_messages").get()?.n).toBe(3);
  });
});
