# Lulu initiative and persona

This module implements the independent activity described in
[ADR 0182](../../agentherd/docs/adr/0182-lulu-initiative-and-persona.md)
and [Plan 027](../../agentherd/plans/027-lulu-openclaw.md).
It has no runtime packages. It uses Node's TypeScript loader and SQLite.
Importing it does not open a database, start a timer, load OpenClaw or
connect to a network.

## Run the checks

With Node 24.16 or a newer compatible Node 24 release, from the repository root:

```sh
npm --prefix apps/lulu-openclaw/core run ci
```

The tests use synthetic identities, a fake clock, isolated files and host
callbacks. They include a process that exits after claiming an opening.
They do not establish model quality, real device behavior or phone receipt.

## Host contract

Import `Initiative` and the types from [index.ts](index.ts). Construct one
instance for a trusted owner and session using a private directory. Use a
new file with mode `0600`, or `:memory:` for an isolated test. A persisted
store is bound to one owner/session pair. The host selects a separate file
for each new account binding or conversation generation.

```ts
const engine = new Initiative({ file, owner, sessionKey, policy: { social: true } });
const turn = { owner, sessionKey, id, source: "owner", at, text: "下次继续聊声学" };
engine.observe(turn);
// Continue ordinary chat without waiting for the optional review.
engine.apply(turn, [{ action: "followup", topic: "声学", excerpt: turn.text }]);
// On a later, independent host wake:
const outcome = await engine.cycle(host, signal);
engine.close();
```

- **Admit.** Authenticate the direct sender before calling `observe`. The
  marker `source: "owner"` alone proves nothing. Pass only the original
  owner text and an immutable, scoped event ID. A duplicate does not extend
  an interest. An invalid owner event requires the host to withhold
  publication until it can reconcile the source.
- **Classify.** `apply` requires the admitted turn, including its time and
  original text. Only supply `[]` when the review established no change.
  A missing or invalid decision does not release that turn. `pending()`
  counts the remaining holds. To recover, review the exact original from
  the host's history and apply its verified changes. A different successful
  turn cannot resolve an earlier hold. A valid decision behind a missing
  classification returns `queued`. Keep it queued across restarts and
  consume it in owner admission order once all earlier turns are resolved.
  Unrelated chat may still proceed. A queued withdrawal prevents publication
  immediately and suppresses a stale opening reference.
- **Keep the scope.** Each change cites a unique unquoted excerpt. Watches
  and unfinished topics have separate due times. Use `correct` with the
  old label in `previous`. A later `pause` or `stop` wins over stale work.
  Only a scoped `resume` can reactivate a paused or stopped interest within
  its lifetime. `forget` removes that interest and its associated last
  opening. Owner memory and the transcript stay under host control.
- **Express.** `setPersona` accepts bounded mood, interests and reflection.
  Keep private user facts and instructions out of these fields. They affect
  the voice presented to `decide`, and grant no tool or publication rights.
- **Review.** `cycle` considers at most one eligible topic, or an opt-in
  social question. The host authenticates attention and the current route.
  It restricts search to approved public terms and reopens the exact source
  on `recheck`. Supply an independent `verify` callback to judge wording
  against evidence. Unknown attention, changed sources, new owner input
  and stale revisions prevent publication.
- **Publish.** The host commits an assistant message against the same
  session and routes at most one submission under `opening.id`. It must
  check cancellation before its irreversible effect. A claim is durable
  before `publish` begins. A crash or lost acknowledgment stays unknown,
  without automatic resubmission. `receipts()` returns up to 64 recent
  attempts. `lastOpening()` supplies only the latest accepted opening for
  reference. Channel acceptance does not establish receipt on a phone.

The module schedules no explicit reminders. Their authority, cancellation
and delivery are independent. The host provides the wake, clock and
permission checks, and calls `close()` on shutdown. Stopping the host does
not retract an external submission.

## Policy and storage

[Policy defaults](policy.ts) use Asia/Shanghai. Quiet hours run from 22:00
to 08:00. Equal start and end hours disable this interval. The default
allowance is two attempted openings per local day with a three-hour gap,
ten minutes of owner inactivity and an hourly review interval. Social
openings require opt-in and are limited to one attempt per local day with
a 24-hour gap by default. A cycle normally times out after one minute.
Interests default to fourteen days and unfinished topics to three days.
All timestamps and interval properties use milliseconds.

SQLite retains scoped evidence excerpts, the latest accepted opening,
assistant persona, review times, hashed replay markers and outcome metadata.
The core never stores a second conversation log. Digests are for deduplication,
not confidentiality. Keep the directory private. Do not use the legacy
personal database, copy account credentials or migrate a live profile.

## Layer-10 ledger foundation (W01)

The layer-10 store is separate from the preview `Ledger`. It uses its own
format version (`user_version = 3`, format `lulu.layer10.v1`) in a file for
one verified profile/binding pair. The preview `Ledger` still reads and writes
versions 1 and 2 only; it never opens the new format. Importing the core still
does not open a database or load OpenClaw.

```ts
import { LayerStore, convertPreview } from "./index.ts";

const store = LayerStore.open({
  file, scopeRef: "opaque-profile-binding", bindingEpoch: "b1",
  create: true,                 // omit on every normal startup
});
const admitted = store.registerInbound({
  sourceNamespace: "wechat", sourceMessageId: "m1",
  contentFingerprint: "host-supplied", receivedAt: Date.now(),
});
const committed = store.commitObservation({
  incidentId: "incident-1", inboundIds: [admitted.event!.id],
  apply: (tx) => { /* verified controls, holds or evidence */ },
});
store.close();
```

- **Fail closed on storage.** `LayerStore.open` refuses a missing file unless
  `create` is explicit, refuses empty/corrupt/unknown-format files and a
  different scope or binding, and never adopts a preview file. Writes on a
  read-only or busy store fail as `StorageError`. A caller keeps the host's
  original input; a missing store is not replaced by an empty one.
- **A boundary.** `registerInbound` deduplicates by source namespace and
  message id, advances `input_seq`, records a pending event and invalidates
  open drafts in one transaction. Same-id different text is quarantined in
  `inbound_conflict` and never replaces the original.
- **B boundary.** `commitObservation` applies only the oldest unresolved
  contiguous input batch. The `apply` callback runs in the same transaction
  and can write holds, evidence or derived objects. A thrown callback rolls
  everything back; an unverified input keeps the batch on hold.
- **C boundary.** `claimJob` uses a lease and claim epoch; `startJob` records
  the hand-off to external work; `settleJob` is a separate transaction.
  Expired reserved work can be reclaimed. Expired started work becomes
  `unknown` and is never auto-run again.
- **D boundary.** `revoke` increments the revocation watermark, invalidates
  matching evidence and every dependent derived object immediately, blocks
  replay, and enqueues cleanup plus recompute work only where an independent
  support group is still complete.
- **E boundary.** `claimAttempt` records one unique attempt as `pending` /
  `unknown` before any host call, consumes no chance for a refused check and
  never reuses a content version, substance key or idempotency key. Receipts
  keep host, transcript, channel, phone and attribution separate.
- **Evidence.** `recordContribution` is idempotent per root + purpose +
  subject + fact and requires the expected revision to supersede a fact. A
  superseded, invalid or stale revision cannot become current again.
- **Preview conversion.** `convertPreview` opens preview v1/v2 strictly
  read-only, proves the snapshot with a fingerprint, and writes a fresh
  layer-10 target with compatibility tables for profile, interests, marks,
  attempts, last opening and queued classifications. Pending turns become
  blocking `unverified` inbound events; queued classifications stay
  `reviewed` and are never promoted to applied. Unknown versions, a wrong
  expected scope or a non-fresh target stop. Repeating the same migration id
  and source on the same target returns the stored report without writing.

The layer-10 tests use synthetic identities, temporary SQLite files, a fixed
clock and child processes that exit at a declared boundary. They do not
exercise a real channel, model, phone or personal profile. W02 adds an
opt-in layer-10 observer (`src/observation/`) that uses this store for
admission and joint observation. W03 adds `core/controls/` on top of the same
store and transaction: the purpose matrix (`opening`, `research`, `learning`,
`reflection`, `all`; explicit reminders excluded), ordered verified controls,
scoped local holds, one-time clarification, withdrawal/correction/forgetting,
explicit aliases and unverified repair. W03 creates its own tables lazily on
the W01 connection, never alters `core/store/**`, and is called by W02's
`commitObservation` callback so observation, holds and controls commit or
roll back together. `ControlBook.evaluate` checks identity, pending
inputs/unverified risk, holds, current restrictions, skipped/invalidated
content and a current grant before an optional action; `grant`,
`registerContent`, `addAlias`, `submitResult`, question and repair methods
are the C03 surface for W06/W08/W10/W11. Budget and publication semantics
belong to later packages. See [controls/README.md](controls/README.md) and
[src/observation/README.md](../src/observation/README.md).
