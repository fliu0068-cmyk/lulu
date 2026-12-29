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
