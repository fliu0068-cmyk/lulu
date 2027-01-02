# WeChat reliability E2 harness (L10-1231-C / C4)

This directory is test-only. It runs the locked OpenClaw `2026.12.23` host
(`f21b3e0`) on an isolated temporary profile and drives its real
`postSessionNotice` path, real persistent delivery queue and real transcript
append. The channel is a synthetic plugin (`wechat-c-probe` / `wechat-c-fake`)
whose outbound adapter talks only to a loopback HTTP transport in the test
process. The second test imports the locked Tencent `2.4.10` compiled adapter
and answers its loopback HTTP calls with a synthetic server. No real WeChat,
phone, account, model, paid provider, external network or personal profile is
used. Each test removes its own temporary profile/state directory.

## Files

| File | Purpose |
|---|---|
| `plugin/` | Test-only OpenClaw plugin package: registers the fake channel and gateway methods `wechat-c.notice`, `wechat-c.capture`, `wechat-c.ping`. `wechat-c.notice` calls the locked runtime `postSessionNotice` inside the plugin's active runtime scope. |
| `fake-transport.mjs` | Loopback transport that records every `/send` call and returns per-scenario accepted/suppressed/error results. `/entered` records that the channel adapter was invoked but deliberately withholds the transport call. |
| `host.mjs` | Temporary profile builder/launcher, gateway RPC, session-delivery fixture, and read-only SQLite probes for the host queue/transcript. |
| `host.test.mjs` | 9 E2 scenarios: normal/idempotent notice, suppressed or missing identity, pre-connect failure and stale-route recovery, ambiguous failure, transcript failure and same-key retry, plugin disabled before recovery, channel binding guard, identifier/receipt/duplicate-text observations, same-key route change. |
| `tencent-adapter.test.mjs` | Real Tencent `2.4.10` compiled `send`/`channel`/`inbound` evidence against a synthetic loopback API: server id is retained internally and dropped at the channel return; inbound quote fields and conflicts. |

Run from the worktree root:

```sh
node --test apps/lulu-openclaw/integration/wechat-c/host.test.mjs
node --test apps/lulu-openclaw/integration/wechat-c/tencent-adapter.test.mjs
node --test apps/lulu-weixin/test/*.test.mjs
```

The harness uses `consoleLevel: "info"` like the Lulu profile. In an early
probe, `consoleLevel: "warn"` waited on the host plugin lifecycle lease; that is
a harness startup observation, not a WeChat result.

## Confirmed host facts

- The persistent queue is `delivery_queue_entries` in the OpenClaw state
  SQLite DB (`state/state/openclaw.sqlite`), queue name
  `outbound-session-generation-v1`, id
  `plugin-notice:<pluginId>:<idempotencyKey>`.
- A completed notice is retained as `completed_bounded` with no channel,
  target or platform message id. A pending/failed notice retains channel,
  target, account, prepared payload, session generation, completion metadata
  and retry state.
- `postSessionNotice` returns only `{status:"posted", delivered:boolean}`,
  `{status:"skipped", reason:"session-changed"}`, or
  `{status:"failed", stage:"delivery"|"transcript", error}`. The boolean is the
  host route signal, not channel acceptance, visibility or phone receipt.
- The channel adapter context has `deliveryPartIndex`/`deliveryPartCount` but
  `deliveryQueueId` is present as an unset value; no idempotency key or attempt
  id is passed to the channel. The adapter's returned `messageId`, extra
  `serverMessageId` and `receipt` parts are not returned by `postSessionNotice`
  or retained in the completed queue row.
- Pre-connect delivery failure leaves a pending queue item with
  `onlyUnsentFailures:true`. Startup recovery can deliver it even after the
  session was rebound/route changed, using the queued old route and without a
  transcript mirror; the original caller had already received
  `failed/delivery`. With the same idempotency key and a live retry after a
  route change, the host also still uses the queued old route.
- Suppressed/identity-less channel results (`messageId:""` or missing) return
  `posted, delivered:true`, append the transcript mirror, and leave a pending
  `unknown_after_send` queue item. After backoff, recovery refuses blind replay
  and settles it as failed.
- Ambiguous transport failure (`ECONNRESET` after the request reached the
  transport) leaves `send_attempt_started`; restart recovery refuses blind
  replay, and a same-key live retry is refused with `Stable delivery intent is
  already queued`.
- A transcript append failure after channel acceptance (`failed/transcript`)
  leaves the queue completed. A same-key retry appends the transcript mirror
  once and does not call the channel again.
- If the posting plugin is disabled before restart, recovery rejects the
  queued notice (`plugin ... is no longer active`) without a channel call. A
  channel-side current-binding guard also rejects a stale queued route before
  the transport, but only because the synthetic channel applies that guard;
  the host itself attempts the channel call.

## Tencent 2.4.10 findings

- `send.ts` returns `{messageId: clientId, serverMessageId}` internally and
  caches the outbound body under the server id in the quote store.
- `channel.ts` `outbound.sendText` returns only
  `{channel:"openclaw-weixin", messageId: clientId}`; the trusted server id is
  dropped at that boundary. The test confirms with a long opaque server id
  (`7321215900123456789012345`) that no numeric conversion or injection into
  the outer result occurs.
- Inbound `ref_msg.svr_id` is preferred over `ref_msg.message_item.msg_id` and
  is forwarded by the host as `replyToId`; if both exist with different values
  only `svr_id` is visible (no second candidate field). A quote body without
  an id still marks `ReplyToIsQuote` but has no id. No quote has no reply
  fields.
- Therefore an exact quote of a bot opening carries a server id which Lulu
  never receives; text/time pairing is not used. The Lulu bridge already
  returns upstream outbound results unchanged (regression test in
  `apps/lulu-weixin/test/bridge.test.mjs`), so it would preserve a receipt if
  upstream supplied one, but Tencent `2.4.10` currently does not.

## Contract coverage

| Case | E2 evidence here | Contract status |
|---|---|---|
| X11 | skip/session-changed, suppressed and identity-less `delivered:true`, normal `delivered:true/false`, failed delivery vs transcript, missing/long ids, receipt parts, queue ids and no second handoff on ambiguous/suppressed | **blocked** overall: host-side behavior observed, but channel acceptance/queue/attempt ids are not exposed to Lulu, and phone/visibility are unknown |
| X12 | queue persistence, pre-connect failure, ambiguous failure, transcript failure, plugin disabled, channel binding guard, route change (recovery and live same-key retry) | **blocked** on fixed host: stale queued route is auto-delivered (and same-key retry uses old route). Isolated host gate below closes those two paths with an env opt-in; Lulu pre-channel revalidation wiring is still absent |
| X13 | duplicate same-text notices become distinct queue ids; Tencent `svr_id`/`msg_id`/host `replyToId` fields; no reliable server-id mapping to Lulu; no display/window/phone probe | **blocked** for exact quote/response attribution; no W10 invitation learning evidence |
| X14 | host `delivered:true/false`, receipt loss/unknown no replay, plugin-inactive no call | **not_run** at W11 permission/pet/availability decision layer (needs W11/W12 wiring outside these locks) |
| X15 | none beyond host recovery basics; no listener/relogin/reconnect harness | **not_run** |
| J3 | same-text distinct queues, transcript interruption/retry, route-change recovery, quote field audit | **blocked** for a complete continuous sequence (no W10 invitation state/phone) |

## Isolated host patch experiment

The reproducible recovery gap was exercised with a two-point, opt-in host
patch in an isolated copy outside this worktree:
`work/w11/c-wechat-host-patch/` (see its `PATCH.md`, `*-before.log` and
`*-after.log`). With `OPENCLAW_LULU_PLUGIN_NOTICE_RECOVERY=disabled`, automatic
recovery skips plugin notices (requiring owner revalidation), and a live
same-key retry of a pending plugin notice uses the caller's current route
instead of the queued stale route. With the variable unset the copy matches
the original host. Shared `node_modules`, product config and defaults were not
modified. The patch is an experiment, not a delivered product change.
