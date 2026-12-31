# WeChat D reliability harness and Lulu-side boundary

Synthetic E1/E2 only. No real WeChat account, phone, personal data, model/API,
external network or production switch is used. The harness runs the locked
OpenClaw `2026.12.23` real `postSessionNotice` and real persistent delivery
queue with a test-only fake channel, a loopback transport and synthetic
accounts. The C harness and C evidence are untouched.

## Files

- `fake-transport.mjs` — loopback HTTP transport that records every channel
  call and injects normal, suppressed, missing-id, pre-connect failure and
  ambiguous outcomes.
- `host.mjs` — creates a fresh temporary OpenClaw profile per test, start/stop/
  crash control, queue/transcript reads and RPC helpers. `LULU_OPENCLAW_CLI`
  (or the `cli` option) selects the host entry; default is the locked package.
- `plugin/` — test-only plugin with the production Lulu plugin id `lulu`
  (so the isolated host gate can recognize Lulu provenance) and the synthetic
  channel `wechat-d-fake`.
- `plugin-other/` — test-only non-Lulu plugin `wechat-d-other` used to prove
  the gate does not affect other plugin notices.
- `host-fixed.test.mjs` — fixed-host observations (X11/X12/J3 evidence).
- `host-patched.test.mjs` — isolated patched-host gate tests (needs an external
  isolated copy; see below).
- `tencent.test.mjs` — real compiled Tencent `2.4.10` adapter against a
  loopback fake WeChat API.
- `guard.test.mjs` — pure Lulu guard/evidence/reference rules.
- `policy.test.mjs` — reusable fake X14/X15 policy hooks and driver.
- `../../src/wechat/evidence.ts` — separate dimension evidence (`host`,
  `channel.called`, `channel.accepted`, `receipt`, segments, `phone`,
  `visibility`, `attribution`, unanswered). Unknown stays explicit.
- `../../src/wechat/guard.ts` — handoff guard/claim adapter
  (`HandoffGuard`, `MemoryAttemptStore`, `evaluateLatest`).
- `../../src/wechat/tencent.ts` — boundary adapter preserving whatever the
  upstream returns and marking dropped/unknown fields.
- `../../src/wechat/policy.ts` — pure X14/X15 decision functions and
  `FakeOpeningDriver`. Host/product wiring is NOT done here.

## Commands (from repository root)

```sh
node --test apps/lulu-openclaw/integration/wechat-d/guard.test.mjs
node --test apps/lulu-openclaw/integration/wechat-d/policy.test.mjs
node --test apps/lulu-openclaw/integration/wechat-d/tencent.test.mjs
node --test apps/lulu-openclaw/integration/wechat-d/host-fixed.test.mjs

# Isolated experiment copy, outside the repository. Never use the shared
# node_modules or a product profile for this. The copy is made by the operator;
# PATCH.md there records originals, diffs, hashes, before/after and rollback.
LULU_D_PATCHED_CLI=<isolated-copy>/openclaw/openclaw.mjs \
  node --test apps/lulu-openclaw/integration/wechat-d/host-patched.test.mjs

npm --prefix apps/lulu-openclaw run typecheck
```

The patched-host tests are skipped when `LULU_D_PATCHED_CLI` is unset. They
must not be pointed at a shared installation. The isolated copy for this
workstream is documented in `work/w11/d-wechat-host-patch/PATCH.md`; it is not
part of the repository commit and is not loaded by any product profile.

## Isolated host gate

Enable only in the isolated copy's process environment:

```sh
OPENCLAW_LULU_NOTICE_SAFE_RECOVERY=enabled
```

Unset or any other value is the original locked-host behavior (default OFF).
The gate matches only:

- queue recovery: `deliveryCompletion.kind === "plugin-notice"`, plugin id
  `lulu`, and queue id prefix `plugin-notice:lulu:`;
- explicit same-key reuse of such a pending entry.

Behavior with the gate ON:

- Automatic recovery of a queued Lulu notice is skipped without a channel call;
  the row remains pending/frozen for audit. It does not defer the whole
  recovery lane, so non-Lulu entries can still recover.
- Explicit same-key `postSessionNotice` reuse of that pending Lulu entry is
  refused before any channel call. Old queued content is never routed to a new
  account.
- A fresh Lulu attempt with a new idempotency key is a new queue entry and
  follows the normal live delivery path after Lulu's guard revalidates it.
- Non-Lulu plugin notices, reminders and normal replies (`pending-final` /
  conversation deliveries) keep the original behavior; the patched-host test
  proves this with the fake transport.

Host wiring contract for d-host/W11: call `HandoffGuard.handoff(attemptId,
invoke)` where `invoke` is the real `postSessionNotice` call for that attempt;
never call the host directly for a recorded attempt. After
`recover() === "fresh-attempt"`, Lulu must create a fresh attempt/key and call
`handoff` for it. A `reconcile-only` result must never call the host again and
must not re-call the notice to backfill a transcript. The provenance identity
must remain plugin id `lulu`; renaming it makes the gate not match (gate stays
off for that name, so the old-host recovery risk remains).

## Evidence limits (what this does and does not prove)

- Proves with real locked-host code and fake transport: host returns only
  `{status, delivered}`; queue/receipt/channel context do not expose queue id
  value, attempt key, server id or segment receipts; suppression/missing
  `messageId` can still yield `delivered=true`; fixed host auto-recovers queued
  notices to stale queued routes; same-key retry keeps the stale route;
  identity-less/ambiguous sends are not blindly replayed by the fixed host.
- Proves Lulu-side pure guard behavior: last-moment revalidation against
  authorization revision, permission, binding/account, route, session, pending
  input, withdrawal, expiry, mute, policy/content version; stale/unknown state
  blocks; handed/unknown attempts are reconcile-only; a valid unhanded record
  gets a fresh attempt with a new key; old content is never redirected to a
  new account; the guard store survives snapshot/restore.
- Proves with real compiled Tencent `2.4.10` and a loopback fake API:
  `send.js` computes `serverMessageId`, the channel outer returns only the
  client id; the Lulu adapter preserves server id/segments/suppression when
  supplied and marks them unknown when dropped. Inbound `svr_id` precedence and
  conflict collapse are recorded; Lulu does not guess between candidates.
- X14/X15: only reusable fake policy hooks/driver decisions are tested
  (permission, capability, availability, pet online/offline/unknown, unique/
  duplicate listener, one-way health, login, backlog withdrawal/rebind/expiry/
  mute, handed/unknown, no probe send, independent reminder flag). Product
  synchronization and host wiring are pending lead/d-host/d-sync; these tests
  do not claim X14/X15 E2 product acceptance.
- Not proven / out of scope: real WeChat/phone receipt, actual visibility,
  reliable display/unanswered counting, accurate quoting without server ids,
  real model/API/network, live profile switches, automatic reconciliation
  against Tencent, W15/E3/E4, and any automatic cleanup of frozen queue rows.
  Phone and visibility remain null/unknown; without display evidence nothing
  is counted unanswered. `delivered=true`, client ids, duplicate text and time
  are never upgraded to acceptance, receipt, visibility or attribution.
