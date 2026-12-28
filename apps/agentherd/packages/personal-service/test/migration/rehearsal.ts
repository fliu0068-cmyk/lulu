import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { addModelUsage } from "../../src/host-model.ts";
import type { Account, Batch } from "../../src/inbox.ts";
import { OfflineHandover, type WriterLease } from "../../src/offline-handover.ts";
import { importOffline, readArchiveHistory, readHerderTurns } from "../../src/offline-import.ts";
import { captureArchive, restoreArchive, transferArchive } from "../../src/offline-recovery.ts";
import { inventoryHistory, PersonalService, reconcileHistory } from "../../src/run.ts";
import { file, ref, snapshot } from "./snapshot.ts";

export const owner = "synthetic";
export const account: Account = {
  owner,
  bot: "synthetic-bot",
  sender: "synthetic-sender",
  generation: 1,
};
export const primary: WriterLease = { side: "primary", term: 1 };
export const standby: WriterLease = { side: "standby", term: 2 };
export const returned: WriterLease = { side: "primary", term: 3 };
export function page(previous: string, next: string): Batch {
  return { ...account, previous, next, continuous: true, messages: [] };
}

export function prepareAction(service: PersonalService, id: string) {
  const input = service.inbox.desktop(owner, id, id);
  assert(input);
  service.inbox.resolve(owner, input.seq, "unrelated");
  return service.actions.prepare(owner, {
    source: input.id,
    step: "sample",
    target: "synthetic",
    object: id,
    version: 1,
    mandate: id,
    revision: 1,
  });
}

function readLegacy() {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE herder_turns(id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL,
      role TEXT NOT NULL,text TEXT NOT NULL,task_id TEXT);
      INSERT INTO herder_turns(at,role,text) VALUES
      ('2026-01-01T10:00:00Z','owner','Original question'),('2026-01-01T10:00:01Z','herder','Original reply'),
      ('2026-01-01T10:00:02Z','event','Archived result');
      PRAGMA query_only=ON`);
    return readHerderTurns(db, { profile: "synthetic-legacy", verifiedOwner: owner, binding: 1 });
  } finally {
    db.close();
  }
}

function readPersonal() {
  const source = new PersonalService({ path: ":memory:" });
  try {
    const sample = snapshot(owner);
    source.importHistory(owner, {
      ...sample,
      rows: [
        ...sample.rows,
        {
          ...ref("message", "candidate"),
          at: 60,
          role: "assistant",
          text: "Not published",
          state: "unpublished",
        },
        { ...ref("action", "withdrawn"), at: 61, state: "withdrawn" },
      ],
    });
    source.store.db.exec("PRAGMA query_only=ON");
    return readArchiveHistory(source.store.db, owner, sample.profile);
  } finally {
    source.close();
  }
}

/** No arguments can select an account, a live database, a provider or an output location. */
export async function rehearseArchive() {
  const root = mkdtempSync(join(tmpdir(), "lulu-rehearsal-"));
  const path = (name: string) => join(root, name);
  const key = randomBytes(32);
  const service = new PersonalService({ path: path("source.sqlite") });
  let handover: OfflineHandover | undefined;
  let outbound = 0;
  try {
    const first = readPersonal();
    const legacy = readLegacy();
    const loaded = importOffline(service, owner, [first, legacy]);
    assert(!service.archive.history(owner).some((row) => row.text === "Not published"));
    const old = service.archive.resolve(owner, first.profile, "message", "M1", 1);
    assert(old);
    const sourceMessage = old.sourceMessage;
    service.inbox.bind(account, 0);
    const oldDevice = service.devices.pair(service.devices.invite(owner));
    addModelUsage(service.store.db);
    service.store.db.prepare("INSERT INTO personal_model_usage VALUES(?,?)").run(owner, 9001);
    service.inbox.receive(page("", "initial"));
    const attachment = Buffer.alloc(17 * 1024 * 1024 + 19, 0x61);
    attachment.write("Synthetic attachment");
    const large = file("attachment", "large", attachment);
    const addition = { ...first, position: 2, rows: [large] };
    assert(service.importHistory(owner, addition).complete);
    const base = await captureArchive(service.store, owner, path("base"), key);
    assert(base.imageBytes > 16 * 1024 * 1024);
    const part = transferArchive(base, path("remote-base"), key, { maxChunks: 2 });
    assert(!part.complete);
    const copied = transferArchive(base, path("remote-base"), key, { resume: true });
    assert(copied.complete && copied.copied === base.totalChunks - 2);
    const accepted = prepareAction(service, "accepted");
    const unknown = prepareAction(service, "unknown");
    const waiting = prepareAction(service, "pending");
    await service.actions.submit(owner, accepted, async () => ({
      state: "accepted",
      receipt: "recorded",
    }));
    await service.actions.submit(owner, unknown, async () => ({ state: "unknown" }));
    service.inbox.desktop(owner, "stop-before", "Stop", undefined, true);
    const removal = {
      ...first,
      position: 3,
      rows: [{ ...ref("message", "M3"), deleted: true, at: 62 }],
    };
    service.importHistory(owner, removal);
    const updated = await captureArchive(service.store, owner, path("delta"), key, base);
    assert(updated.changedChunks > 0 && updated.changedChunks < updated.totalChunks);
    const remote = transferArchive(updated, path("remote-delta"), key);
    assert(remote.complete);
    const chain = [copied.directory, remote.directory];
    const receipt = path("detached-checkpoint.json");
    writeFileSync(receipt, JSON.stringify(updated.checkpoint), {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    const check = restoreArchive(
      chain,
      JSON.parse(readFileSync(receipt, "utf8")),
      path("isolated"),
      key,
    );
    const recovered = new PersonalService({ path: check.path });
    let proofCount = 0;
    try {
      assert.throws(() => recovered.devices.identity(oldDevice.token));
      const audit = [
        ...recovered.archive.audit(owner, first.profile),
        ...recovered.archive.audit(owner, legacy.profile),
      ];
      proofCount = audit.length;
      const inventory = inventoryHistory(owner, [first, legacy, addition, removal]);
      assert(reconcileHistory(inventory, audit).matches);
      assert.equal(recovered.store.head(owner).seq, service.store.head(owner).seq);
      assert.deepEqual(recovered.actions.list(owner), service.actions.list(owner));
      assert.equal(recovered.actions.get(owner, waiting).state, "cancelled");
      assert.equal(recovered.actions.get(owner, accepted).receipt, "recorded");
      assert.equal(recovered.actions.get(owner, unknown).state, "unknown");
      assert.equal(
        recovered.archive.current(owner, first.profile, "action", "withdrawn")?.state,
        "withdrawn",
      );
      const file = recovered.archive.resolve(owner, first.profile, "attachment", "large", 1);
      assert(file);
      assert(
        Buffer.from(recovered.artifacts.read(owner, file.artifactId, 1)?.bytes ?? []).equals(
          attachment,
        ),
      );
      assert.equal(recovered.archive.current(owner, first.profile, "message", "M3")?.deleted, true);
      const provider = async () => {
        outbound++;
        return { state: "unknown" as const };
      };
      for (const row of recovered.actions.list(owner))
        await recovered.actions.submit(owner, row.id, provider);
      await recovered.delivery.flush(account, { available: () => true, send: provider });
      for (const batch of [first, legacy, addition, removal])
        assert.deepEqual(recovered.importHistory(owner, batch).added, {
          records: 0,
          messages: 0,
          versions: 0,
        });
      assert.equal(recovered.store.head(owner).seq, check.position.sequence);
      assert.equal(outbound, 0);
    } finally {
      recovered.close();
    }
    service.inbox.receive(page("initial", "final"));
    handover = new OfflineHandover(service, account, 17, updated);
    const final = await handover.pause(primary, path("final-delta"), key);
    const forward = transferArchive(final, path("remote-final"), key);
    chain.push(forward.directory);
    const stopPage: Batch = {
      ...page("final", "backlog"),
      more: true,
      messages: [
        {
          id: "55",
          at: Date.now(),
          sender: account.sender,
          bot: account.bot,
          direct: true,
          text: "停止",
        },
      ],
    };
    const takeover = handover.takeOver({
      lease: standby,
      chain,
      key,
      directory: path("standby"),
      readerMax: Number.MAX_SAFE_INTEGER,
      pages: [stopPage, page("backlog", "settled")],
    });
    assert(takeover.after.stopped > takeover.before.stopped);
    const draft = handover.read(standby, old.artifactId, old.version);
    assert(draft && Buffer.from(draft.bytes).toString() === "Draft");
    const edit = handover.save(standby, {
      requestId: "post-switch",
      title: old.title,
      sourceMessage,
      kind: "document",
      artifactId: old.artifactId,
      baseVersion: 1,
      bytes: Buffer.from("After switch"),
    });
    const unsent = handover.prepareUnsent(standby, "after-switch");
    const cancelled = handover.stop(standby, "withdraw-after-switch");
    assert(cancelled);
    const rollbackStart = performance.now();
    const reverse = await handover.pause(standby, path("reverse"), key);
    const reverseCopy = transferArchive(reverse, path("remote-reverse"), key);
    chain.push(reverseCopy.directory);
    const rollback = handover.takeOver({
      lease: returned,
      chain,
      key,
      directory: path("compatible-reader"),
      readerMax: Number.MAX_SAFE_INTEGER,
      pages: [page("settled", "returned")],
    });
    const rollbackMs = performance.now() - rollbackStart;
    assert.equal(rollback.after.stopped, cancelled);
    assert.equal(rollback.after.receipts, rollback.before.receipts);
    assert.equal(rollback.after.messages, rollback.before.messages);
    assert.equal(rollback.after.versions, rollback.before.versions);
    const restoredEdit = handover.read(returned, edit.artifactId, edit.version);
    assert(restoredEdit && Buffer.from(restoredEdit.bytes).toString() === "After switch");
    assert.deepEqual(handover.read(returned, old.artifactId, 1)?.bytes, draft.bytes);
    const actions = handover.status(returned).actions;
    assert.equal(actions.find((row) => row.id === accepted)?.receipt, "recorded");
    assert.equal(actions.find((row) => row.id === unknown)?.state, "unknown");
    assert.equal(actions.find((row) => row.id === unsent)?.state, "cancelled");
    assert.throws(() => handover?.stop(standby, "old-writer"));
    const points = [base, updated, final, reverse];
    return {
      synthetic: true,
      environment: { node: process.version, platform: process.platform, sameMachine: true },
      profiles: 2,
      loaded,
      proofCount,
      attachmentBytes: attachment.length,
      archive: points.map((p) => ({
        ordinal: p.checkpoint.ordinal,
        sequence: p.checkpoint.position.sequence,
        imageBytes: p.imageBytes,
        encryptedBytes: p.encryptedBytes,
        totalChunks: p.totalChunks,
        changedChunks: p.changedChunks,
      })),
      stagedPeakBytes: Math.max(...points.map((p) => p.imageBytes + p.encryptedBytes)),
      verifiedBeforeResume: part.verified,
      restoreMs: check.elapsedMs,
      takeoverMs: takeover.elapsedMs,
      rollbackMs,
      transitions: handover.transitions.map(({ side, term, phase, sequence, stopped }) => ({
        side,
        term,
        phase,
        sequence,
        stopped,
      })),
      recoveredSequence: rollback.after.sequence,
      validatedOldAndNewVersions: [old.version, edit.version],
      preservedActionStates: actions.map((row) => row.state).sort(),
      replayProviderCalls: outbound,
    };
  } finally {
    handover?.close();
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
}
