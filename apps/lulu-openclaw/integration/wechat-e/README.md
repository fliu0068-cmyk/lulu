# WeChat E handoff/recovery harness

Synthetic E0–E2 only. No real model/API/network/WeChat/phone/personal data,
no real account and no product switch. The harness boots the real Lulu plugin
through the real locked OpenClaw host with a temporary profile, a test-only
channel plugin that registers the production channel id `openclaw-weixin`,
and a loopback fake transport. Production external delivery stays closed.

## Files

- `host.mjs` — fresh temporary profile (real Lulu plugin + synthetic channel),
  test clock/policy seam (`LULU_TEST_CONTROL_PORT`, `LULU_TEST_CONTROL_NOW`,
  `LULU_TEST_CHANNEL_POLICY_FILE`, `LULU_TEST_EXTERNAL_DELIVERY=1`), gateway
  RPC helpers, session delivery patch, queue/transcript reads and direct W10
  candidate seeding. `bindingEpoch` includes the synthetic Weixin identity.
- `plugin-channel/` — test-only channel plugin (`wechat-e-fake`) registering
  channel id `openclaw-weixin`; outbound `sendText` posts only to the loopback
  transport URL in `LULU_E_TRANSPORT_URL`. No real adapter is loaded.
- `fake-transport.mjs` — loopback fake transport recording every actual call;
  can inject normal, ambiguous and other outcomes. Never inferred as phone
  receipt/visibility.
- `support.mjs` — `bootE()` (first start provisions the store, session delivery
  is patched, candidates are seeded, second start runs the scenario).
- `first-send.test.mjs` — valid first send through enqueue→barrier→guard→
  exactly one transport call; nine between-enqueue-and-transport state changes
  each with zero calls; two same-text openings; default production closed.
- `recovery.test.mjs` — crash before transport and restart: startup W12 cleanup
  removed the consumed proposal, so the guard blocks safely with zero calls;
  rebind before restart blocks with zero calls and never redirects; ambiguous
  outcome after a call is reconcile-only across restart.
- `scope.test.mjs` — reuses the D harness read-only to prove the E gate is
  Lulu-only: missing hook fails closed for a Lulu notice, non-Lulu plugin
  notices / normal replies / explicit reminders keep original behavior.

## Commands (from repository root)

```sh
node --test apps/lulu-openclaw/integration/wechat-e/first-send.test.mjs
LULU_E_PATCHED_CLI=<work/w11/e-wechat-host-patch>/openclaw/openclaw.mjs \
  node --test apps/lulu-openclaw/integration/wechat-e/recovery.test.mjs
LULU_E_PATCHED_CLI=<work/w11/e-wechat-host-patch>/openclaw/openclaw.mjs \
  node --test apps/lulu-openclaw/integration/wechat-e/scope.test.mjs
```

`LULU_E_OPENCLAW_CLI` (or `createEHost({cli})`) selects the host entry. Gate
tests require the isolated E-patched CLI; without `LULU_E_PATCHED_CLI` those
tests skip. The isolated copy lives outside the repository and is documented
in `work/w11/e-wechat-host-patch/PATCH.md`.

## Test-only seams

- `LULU_TEST_CONTROL_PORT` loopback test control (`/set`, `/run`,
  `/channel-policy`, `/state`); `LULU_TEST_CHANNEL_POLICY_FILE` enables the
  synthetic policy facts; `LULU_TEST_EXTERNAL_DELIVERY=1` allows the harness to
  request external delivery. Production without these env vars keeps the
  conservative `not_requested` policy and `externalDelivery: "closed"`.
- `LULU_TEST_HANDOFF_BARRIER` absolute temp directory: the real Lulu
  pre-delivery hook writes `<dir>/entered` and waits for `<dir>/release` only
  for dispatch-phase Lulu notices. This lets a test change authority/DB state
  between the durable enqueue and the transport gate. It is not set in
  production.
- The hook `globalThis.__luluPreDeliveryCheck` is registered by `index.ts` only
  when the loopback test control seam is on; the isolated host gate reads it.

## Evidence limits

- `delivered=true`, client ids, equal text and elapsed time are never upgraded
  to channel acceptance, server id, phone receipt or visibility. The host still
  returns only `{status, delivered}`.
- A restart removes consumed opening proposals by the locked W12 cleanup. The
  guard therefore blocks (content-unknown/expired) instead of resending old
  content. A valid unhanded attempt is recoverable only while its proposal still
  exists (E1 `publication-e.test.ts` covers that same-process/fresh-instance
  path). Fixing cross-restart recovery needs a W12 data-retention change or a
  W11-owned content copy, both outside this batch's locks/authorization.
