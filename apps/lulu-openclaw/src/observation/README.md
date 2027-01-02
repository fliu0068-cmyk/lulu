# Layer-10 observation (W02, opt-in)

This directory wires the W01 `LayerStore` into the OpenClaw plugin for the
layer-10 admission and joint-observation work package (C01/C02). It is
**default off**: without the explicit options below the preview
`Initiative`/`Ledger` path, the preview classifier and all existing storage are
unchanged. Nothing here applies control, interest, feedback or publication
authority. W03/W04/W05/W06/W11/W12 semantics are not implemented here.

## Enabling it

**Embedders/tests** pass a third constructor argument (or the equivalent
`ServiceOptions`):

```ts
const service = new Service(config, port, {
  layer10: {
    root: "/private/path/lulu-layer10", // or `file` for one exact store
    create: false,                      // true only for deliberate provisioning
    catalog,                            // program-issued targets (W03/W07 replace it)
  },
});
```

`Service.layer10State()` exposes counts, batch boundaries, scheduler delay and
store health for tests and diagnostics; it never returns owner text.

**Ordinary plugin entry is deliberately not wired yet.** `index.ts` does not
read `LULU_LAYER10*` environment variables and does not pass a `layer10`
option to `Service`. A stray `LULU_LAYER10=0` value, a pre-created store
directory, or a residual provisioning flag therefore cannot select the new
observer, open/create its store, or suppress the preview classifier. W12 owns
the formal capability configuration and host wiring; until then only explicit
`ServiceOptions.layer10` injection in an embedder or test enables W02. Without
that explicit option no layer-10 store is opened and no layer-10 job is
scheduled.

## Store identity and open rules

The store is one W01 `LayerStore` file per verified profile/binding. The
binding is derived from `ownerId`, `deviceId` and the configured Weixin
`channel/accountId/senderId`. `scopeRef` and `bindingEpoch` are opaque hashes
of those values and the file is `<root>/<bindingEpoch>.db`. A changed binding
therefore resolves to a different file/identity and can never write the old
binding's records. Inputs are keyed by a source namespace derived from the
endpoint (`pet` or `weixin`) and the platform message id.

`LayerStore.open` is called with the W01 defaults and `create` only when the
caller passed `create: true`. A missing, corrupt, unknown-format, wrong-scope
or wrong-binding file closes only this optional path: the log records
`lulu:layer10-store-<kind>`, foreground chat and reminders continue, and no
empty replacement store is created. `busyTimeoutMs` defaults to 50 ms so a
busy store cannot hold the foreground hook for long.

## Hooks and lifecycle

| Hook / entry | Layer-10 action |
| --- | --- |
| `before_dispatch` → `Service.stage` | Trusted configured-Weixin staging that passes account/sender/group checks may call `invalidateDrafts("staged_input")` for a new source key. Webchat staging carries no verified device identity, so it only keeps an in-memory join candidate and **never** changes persistent drafts or the store. The staged body is not persisted. |
| `before_prompt_build` → `Service.prepare` | Authenticated owner input calls `registerInbound` (dedupe, `input_seq`, `session_epoch`, `registered` status, draft invalidation in one W01 A transaction); verified webchat drafts are invalidated here as `new_input`. A new source key in a changed host session calls `beginSession`. An existing source key is checked for pure replay/conflict before any session epoch change, so an old-session replay cannot interrupt current work. Missing source id/text or an oversized input leaves a protective hold instead of forging an event. No model, network or Python is awaited. |
| `agent_end` → `Service.finish` | After the existing successful-completion/anchor checks, the event becomes `ready` and its completion anchor is recorded. Failed or incomplete turns leave it `registered` (protected). No automatic foreground replay. |
| `before_reset` → `Service.reset` | Aborts the in-flight observation, calls `beginSession` with a new generation and holds ready inputs from the old generation as `unverified` (`session_reset`). |
| service `stop` → `Service.close` | Aborts in-flight work and closes the store. The store is not bumped on shutdown; a same-session restart keeps the parent-free session state. |
| Scheduler | One `lulu-layer10-batch` job (mode `replace`) is scheduled through the existing host scheduler. On startup, ready inputs without resident text are held as `unverified` (`original_text_unavailable`) instead of being observed from a guessed transcript. |
| `postSessionNotice` | Unchanged preview publication path with its existing owner, session generation and route checks. Layer-10 attempts/receipts belong to W11. |

While the capability is enabled, the preview per-turn classifier is **not**
scheduled (so a successful turn produces at most one observation). Preview
opening selection code is unchanged, but with `proactive` on the preview
ledger's own inputs remain unresolved because its classifier is bypassed; W10/
W11 own the layer-10 candidate gate.

## Batching, limits and the model call

Only contiguous `ready` inputs from the same binding/session generation and
the oldest unresolved input are considered. The window is:

- 1.5 s of silence after the last ready input (first ready input alone);
- a third ready input triggers immediately;
- never later than 5 s after the first ready input;
- a host-injected `urgent` predicate can end the window early, but inputs are
  never reordered.

The actual submit time minus the eligible time is recorded as
`scheduledDelayMs` on each batch record and in the log/metrics snapshot.

At most 3 messages go into one call. The total owner-text bound is
`maxBatchChars` (default 8,192 code units). An over-large batch is shrunk to a
fitting prefix; excluded inputs stay `ready` and protected for the next batch.
A single input larger than the whole bound becomes `unverified`
(`input_too_large`) without truncating or sending it. Text is never shortened
and a trailing withdrawal is never cut out of a batch. Ready inputs are
remembered only in memory (up to 512 entries) and only for the current process.

One observation call is made per qualifying batch through the existing
`port.model` path, which keeps the preview 20 s timeout, 768 output tokens and
8,192-character output bound. The prompt is `LULU_JOINT_OBSERVE_V1` and the
parser is `parseObservationV1`; the legacy `{ changes, feedback? }` prompt and
parser in `src/model.ts` are a separate version and are not mixed with it.
`uncertain` and unknown outer fields are rejected. Before calling the model the
observer claims and starts a W01 `job` (`stepId: "observe"`, `meter:
"observation"`, 30 s lease), so a crash cannot cause a second automatic call.
It then reserves and starts one W04 `observation_model` unit
(`stepId: "observe"`, kind `observation_batch`). If that meter is disabled or
at its limit (`observationModel: 0` or finite), the inputs become `unverified`
and the provider is never called. A failed provider call settles the W04 unit
as `failed`; a returned response settles it as `accepted` before parsing, so a
rejected payload is not silently refunded.
There is no classifier call for an empty queue or a pure platform duplicate
(same source key, message id and text), including a replay after a failed
observation or a restart. Identical text under a new source id, or from another
endpoint without a trusted mapping, is a new input: it is observed so its new
controls, amends and unresolved protective holds are not swallowed, but its
interests/feedback do not become a second independent learning basis.

Observation counters are reported separately and are never charged against the
planned research/opening quotas. W04 `observation_model` usage is tracked in
its own meter/day and, when configured to a finite limit, enforced before the
call. In formal configuration the independent `learning` switch also gates
the W06 ingest: with `observation: true, learning: false` the protective
controls and inert observation proposal still commit, while interests,
contributions and feedback are not written.

## Strict `observation.v1` rules

- Outer object: only `format` and `items`; `format === "observation.v1"`.
- Exactly one item per expected event id, each id once, no other id; at most 3
  items and eight entries per array (`controls`, `interests`, `feedback`,
  `amends`, `unresolved`).
- An interest entry may carry optional `experience: {mode, ref?, corrects?}`.
  The program supplies a bounded, same-owner `interestCandidates` list in the
  prompt (`id`, label/date/merge state); `continue` requires one candidate
  `ref`; `merge`/`split` require distinct `ref` and `corrects` candidates;
  `new` carries no reference. Unknown or model-invented candidate ids are
  dropped with a reason. Candidate ids are opaque W06 experience ids, never
  inferred from keywords or accepted from model-invented ids.
- Every item must contain all five arrays. Every quote must be a unique,
  verbatim owner span of that event, at most 400 characters and outside
  quotations/code (`ownerSpan`).
- Unknown/missing/duplicate ids, wrong outer shape, wrong array sizes, unknown
  fields and any quote violation fail the **whole batch**: every event becomes
  `unverified`, the model is not called again and protection is retained.
- A corrupt `controls`, `amends` or `unresolved` item makes its event
  `unverified` (even if another item in that event is valid). A corrupt
  `interest` or `feedback` item is dropped with a recorded reason; the event
  and independently verifiable controls still commit.
- `controls` targets must be program-issued (`catalog.targets`,
  `globalTargets`, or `newSlots` with `new_label` for `watch`). `previous` is
  required only for `correct`; `until` must be a future safe timestamp.
- `amends.prior_event` must be an earlier event in the same store/session
  generation. `unresolved.targets` must be a subset of the catalog (empty means
  risk cannot be bounded and creates a wildcard hold).
- A per-event corrupt/critical item stops the ordered run at that event: the
  verified prefix commits, the bad event becomes `unverified`, and later good
  events become `reviewed` (status only; W02 does not persist their validated
  payload, so they must be reconciled/re-observed by W03 or a replay).

## Exact store writes

All layer-10 writes go through the W01 `LayerStore`; `core/store` is unchanged.
The observer writes only:

1. `invalidateDrafts("staged_input")` at trusted Weixin stage for a new source
   key; unverified webchat stage never writes. A verified webchat new input
   invalidates through `registerInbound` at prepare (`new_input`).
2. `registerInbound` at prepare; `beginSession` only for a new source key when
   the host session changes; pure replay/conflict does not switch the epoch.
   Then `setInboundStatus(..., "ready")` plus `recordContribution` at finish.
3. `recordContribution` for the completion anchor:
   `rootType: "inbound"`, `rootId: <event>`, purpose `observation.completion`,
   subject `host`, signal `completion_anchor`, no quote/excerpt.
4. `claimJob` / `startJob` / `settleJob` for the observation call under meter
   `observation`.
5. Inside `commitObservation` (the W01 B boundary):
   - `recordContribution` per validated proposal, always `rootType: "inbound"`
     and `rootId: <event>`:
     - `observation.control` (signal = control kind),
     - `observation.interest` (signal = interest signal, expires after 7 days
       from the owner's received time),
     - `observation.feedback` (signal = axis:value, expires after 7 days),
     - `observation.amend` (signal `amend`),
     - `observation.unresolved` (signal `unresolved`).
     Each uses the validated quote as `quoteSpan`; no full excerpt or
     transcript is stored.
   - `addDerived` of type `lulu.observation.proposal.v1`, id = the inbound
     event id, payload = the validated proposal arrays plus dropped reasons,
     support group = the evidence rows above.
   - `putHold` placeholders: `verified_control:<kind>` for independently
     verified tightening controls (`stop`, `pause`, `forget`, `correct`) on
     their `(target, purpose)`; `conflicting_control_proposals` when the same
     target and purpose have more than one kind; `verified_control:amend` on
     `(target, "all")`; `unresolved:<reason>` on each target, or on target `*`
     when the scope is unbounded. A valid `globalTargets` alias is normalized
     to the same `*` hold scope as the literal wildcard; the raw alias is kept
     only as the proposal/log source target.
   - W03 `applyObservationControls(tx, ...)` with the validated controls,
     unresolved items, amends and verified owner text (and optional
     `contentInstance` / `ambiguity` context from `Layer10Options`). The
     ambiguity question/content context belongs to the first unresolved target;
     a later target or unresolved item gets its own pending question and an
     unresolved hold, never the first target's skip content key. W03
     lazily creates its own `control_*` tables on the same W01 connection,
     writes real purpose grants/restrictions/holds/questions and bumps
     `control_revision` only for real control state changes. The W02 evidence,
     derived proposal and placeholder holds remain for audit; W03 tables are
     authoritative for purpose checks. A placeholder is ignored by
     `ControlBook.evaluate` once a matching W03 control was applied for that
     incident.
6. `putHold` with `(target "*", purpose "all")` for never-completed
   registration gaps (`owner_input_missing_source_id`, `owner_input_missing_text`,
   `owner_input_too_large`, `ambiguous_owner_admission`, `admission_overflow`).

Events with identical text (same content fingerprint) are isolated by source
key at admission. A pure replay under the same source key and message id is
deduplicated before observation, never remembers its text again, and cannot
change a previously failed/unverified event. New ids (same endpoint) and
identical cross-endpoint text without a trusted mapping are observed as new
inputs: their controls, amends and unresolved protections are applied, while
only the earliest identical-text event supplies interest/feedback evidence.
One message, its summaries and a replay therefore never become a second
independent learning basis, and identical text alone is not a trusted
cross-endpoint correlation.

The observer itself never decides or writes authority from model output. It
passes only parsed, owner-literal verified proposals to W03 inside the same
B transaction; W03 applies grants/restrictions only where its own purpose,
scope and evidence checks hold. The observer still never writes opening
attempts, publications, lifecycle/deletion or the preview `Ledger`; W03 never
opens, researches, publishes or touches explicit reminders.

## Known gaps (owned by later packages)

- W03 is implemented in `core/controls/` (purpose matrix, ordered controls,
  scoped holds, one-time clarification, `resume`/`skip_once`, forget/correct,
  aliases and unverified repair). Its `contentInstance` and `ambiguity`
  callbacks are opt-in `Layer10Options`; W10/W11 must supply real content
  instances and W12 must expose the formal configuration surface.
- W04: observation budget tracking/limits are enforced on `observation_model`;
  no planned research/opening quota is consumed here.
- W05: Python is not required or called. Unresolved risk is still held.
- W06: interest/feedback interpretation, retention and independent-support
  counting; W02 only records quote evidence and derived proposals (with a
  7-day cap on inferred interest/feedback quotes).
- W11: implemented in `src/publication/` (`PublicationBook`, layered
  receipts, trusted references). The observer exposes the shared W01 store via
  `storeHandle()`, forwards host-verified reply metadata to the W11 reference
  hook and reports publication counts in its snapshot. `postSessionNotice`
  stays on the preview path for the preview; the opt-in W11 publisher reuses
  the same host port with its own attempt/idempotency key. External WeChat
  delivery stays closed; real host queue/receipt proof is W13, phone is W15.
- W12: real configuration surface (the environment variables above are
  temporary), full retention/deletion and recovery from the host transcript.
- The program-issued candidate catalog defaults to empty, so in production
  without a catalog a model cannot name a concrete control target; the
  placeholder `urgent` predicate default is false. W03/W07 should supply both.
- Recovery after a restart does not read owner text from the transcript; such
  ready inputs are held `unverified` and need a host replay or W03/W12
  reconciliation.

## Checks

```sh
npm --prefix apps/lulu-openclaw run typecheck
node --test apps/lulu-openclaw/test/observation-protocol.test.ts \
  apps/lulu-openclaw/test/observation.service.test.ts
npm --prefix apps/lulu-openclaw test
npm --prefix apps/lulu-openclaw/core run ci
```

All tests use synthetic identities and a scripted model against temporary
SQLite; they do not establish real model quality, a real channel or phone
receipt.

## 2.1 / C02: `observation.v2` and restricted main-session tools

The formal host path (`index.ts` -> `Service` -> `Layer10Observer`) speaks
`observation.v2`: prompt `LULU_JOINT_OBSERVE_V2` and `parseObservationV2` are
one versioned unit. Each item keeps `event, controls, interests, feedback,
amends, unresolved` and adds a required `requests` array. A request is either
`delegate {kind,target,purpose,quote,term,new_label?,time_quote?,source_quote?}`
or `answer {kind,question_ref,expected_version,quote,direction}`. Unknown
fields, missing/duplicate/unknown event ids, invalid/ambiguous quotes, multiple
meanings for the same target+purpose and extra authority fields (URL, query,
recipient, platform id, timestamp, authorization boolean or command) reject the
batch or hold the event. Absolute times, final permission, target slot mapping,
dedupe and durability stay in W03; the observation path only verifies the
owner-literal proposal and calls `applyObservationControls` with `delegations`
and `answers` in the same W01 B transaction.

The old `observation.v1` prompt/parser remain exported and separate for direct
E1 tests; a mixed prompt/response version fails the batch and preserves the
protected input. The legacy `{ changes, feedback? }` adapter in `model.ts` is
unchanged and cannot mint new authority.

Three restricted tools are registered through `api.registerTool` and allowlisted
by the profile generator only when `layer10.observation` is true:
`lulu_request_delegation`, `lulu_answer_clarification` and `lulu_owner_status`.
They re-check the current admitted owner turn (verified owner, binding, session,
run and owner-literal evidence; quotes/tool results/assistant text cannot
authorize). The delegation/answer tools return `op_id, outcome, reason,
current_revision, next_condition, registration_state` and only the status tool
is read-only (no renewal, rebuild, unblock, network or opening). Foreground and
background proposals share the same validators and W03 stable keys, so a
missed tool call can be backfilled and dual proposals dedupe.
