# Layer-10 compute client (W05, `lulu.compute.v1`)

`src/compute` is the host-side adapter for the pinned Python 3.12 worker in
`../../compute/`. W06 (interest), W08 (research) and W09 (experience) call it;
the worker only returns **advice** and never has write, model, network,
credential or delivery authority. W05 does not wire the client into the
preview `Service`, plugin JSON, config or any existing store path.

## Public API

```ts
import { ComputeClient } from "./compute/index.ts";

const client = new ComputeClient({
  directory: "/private/state/lulu/compute", // base for 0700 per-child workdirs
  idleMs: 300_000,                         // default 5 min
  taskTimeoutMs: 2_000,                    // default 2 s host cap
  handshakeTimeoutMs: 5_000,               // default 5 s
  maxQueue: 8,                             // waiting requests; one in-flight
  // python: "/pinned/python3.12",         // else LULU_PYTHON, python3.12, /opt/homebrew/bin/python3.12
  // log: (event, fields) => logger.info("lulu:" + event), // stable names/numbers only
});

const started = await client.start(); // spawn + hello, idempotent; {ok, hello?, capabilities?, missing?, reason?}
const result = await client.submit({
  jobId: "job-abc",                 // opaque host id
  operation: "interest.reduce",
  generation: 3,                    // host claim generation, echoed only
  expectedVersions: { topic: 4, evidence: 7 },
  deadline: Date.now() + 1_500,     // absolute host wall deadline
  payload: {
    as_of: 1_800_000_000_000, topic_ref: "t1", stage: "tentative",
    signals: [{ root: "e7", kind: "practice", day: "d1" }],
  },
  guard: () => currentClaimStillValid(), // optional scope/generation recheck
});
```

`submit` never throws for protocol, interpreter, timeout, cancellation or child
failures. It resolves to:

```ts
type ComputeResult<Op> =
  | { status: "ok"; requestId; jobId; operation; generation; expectedVersions;
      payload: OperationOutput[Op]; usedRoots: string[] }
  | { status: "invalid" | "unavailable" | "timed_out" | "stale";
      requestId; jobId; operation; generation; expectedVersions; reason: ComputeReason };
```

Other methods:

| Method | Use |
| --- | --- |
| `hello(): ComputeHelloInfo | null` | Last negotiated hello (capabilities, modules, dependency summary, limits). |
| `available(operation)` | Whether hello declared that capability. |
| `start()` | Explicit spawn + handshake; returns `{ok:false, reason}` when unavailable; idempotent. |
| `health()` | `{state, pid, capabilities, missing, queueDepth, inFlight, lastExit, lastFault}`; no input text. |
| `diagnostics()` | Counters and last stable reason/exit/stderr category only; never payload, paths or environment values. |
| `close(): Promise<void>` | Stop accepting, reject queued/in-flight with `shutting_down`, reap the child. Idempotent and shared: every concurrent/later caller awaits the same shutdown promise, so a second close cannot resolve before the child is reaped. |

The client is safe for one host service and serialises work: at most one
child and one in-flight task, with a bounded FIFO queue (`queue_full` when it
is full). `deadline` is enforced with the host clock; the effective timeout is
`min(deadline - now, taskTimeoutMs)`. A task that misses the deadline is
`timed_out` with `task_timeout` (host cap) or `deadline_exceeded` (deadline).
None of these paths retry automatically.

`submit` validates the request and then takes an owned snapshot of its payload
before queueing. A caller that keeps/reuses the original payload object after
submission cannot alter what is eventually sent to the worker; the queued task
uses only the validated submit-time copy.

## What the host and caller must still check

The client cannot know business state, so **the caller owns the final write
decision and the transaction**:

1. **Scope/generation.** Pass `guard` when a claim or scope can change while
   the task runs. It is called before sending and again when a reply arrives.
   Returning false produces `status: "stale"` and the reply is discarded. A
   guard exception is treated as false. Always re-check scope in the same
   transaction that would write.
2. **Versions.** `expectedVersions` is echoed and compared byte-for-byte with
   the request; a mismatch is rejected. That only proves the worker echoed the
   request. Re-read the objects, grants, evidence and configuration versions in
   the store transaction before applying anything. A newer version makes the
   old result unusable; never overwrite with it.
3. **Time.** The host enforces deadlines and task timeouts; also re-check the
   business time/expiry immediately before a write.
4. **Actual dependencies.** `used_roots` is checked to be a duplicate-free
   subset of the roots supplied in the request (and, for `evidence.review`,
   only found and aligned snippets). Still re-check those roots are current,
   not revoked and in scope at write time. `used_roots` is advice metadata, not
   an authorization list.
5. **Controls first.** W03 stop/pause/forget/correct and W06/W08/W09 gates run
   before and after compute. An `ok` result can never lift a restriction,
   create a grant, schedule a message or publish.
6. **No fallback on protocol failure.** Use `fallbackCompute` (below) only for
   `unavailable` results (missing interpreter/capability/closed service) or to
   pause the dependent module. Never use a fallback to bypass `invalid`,
   `stale`, `timed_out` or a denied control; never replay a model, network or
   delivery step.

The worker is restarted on the next explicit request after timeout,
cancellation, child exit or a protocol violation. The client never resends the
failed request. The worker has no model, network or delivery capability, so a
restart cannot replay such a step.

## Failure mapping

| Situation | Result |
| --- | --- |
| Bad major, wrong module, handshake failure | `unavailable` (`protocol_major_mismatch`, `module_version_mismatch`, `handshake_timeout`, ...). Child is stopped. |
| Missing declared capability | `unavailable` / `missing_capability`; other declared operations still work. |
| Invalid payload / unknown operation / extra field (caught in TS before send) | `invalid` with `unknown_operation`, `unknown_field`, `missing_field`, `invalid_type`, `invalid_value`, `limit_exceeded`, `unknown_reference`. |
| Worker-declared `invalid` / `unavailable` / `timed_out` in a valid envelope | Same status and stable reason; child stays usable. |
| Oversized, malformed, unexpected, duplicate or id/version-mismatched reply | `invalid` with a stable reason (`frame_too_large`, `wrong_request_id`, `wrong_job_id`, `wrong_operation`, `stale_generation`, `versions_mismatch`, `duplicate_reply`, `protocol_violation`, ...). Child is stopped. |
| Output violates the operation contract (references, roots, shape) | `invalid` (`invalid_output`, `used_roots_invalid`, ...). Child is stopped. |
| Guard false when the reply arrives | `stale` / `stale_generation`; reply discarded, child stays usable. |
| Timeout, cancellation, child exit | `timed_out` / `unavailable` with `task_timeout`/`deadline_exceeded`, `cancelled`, `child_exit`; no automatic retry. |
| Interpreter absent/wrong patch | `unavailable` / `interpreter_unavailable` or `interpreter_version_mismatch`; no child is started. |
| Client closed | `unavailable` / `closed`, `shutting_down` or `cancelled`. |

`COMPUTE_REASONS` is the closed whitelist. Unknown worker reasons are mapped to
`protocol_violation`; worker stderr is reduced to at most a module/category/
duration diagnostic and never stored raw.

## Operations and validation

`operations.ts` defines typed inputs/outputs for all five operations and
strict validators used on both sides of the process boundary:

- `interest.reduce`: verified candidate roots/kinds/day, old stage, evaluation
  time → deduped roots and a conservative lifecycle suggestion. A `paused`,
  `stopped` or `forgotten` stage is returned unchanged; scores never revive it.
- `research.plan`: claims, gaps, excluded hypotheses, tool attempts and
  remaining budget → a checkable next step/expected gain/exit condition, or a
  pause/stop when no feasible approved step exists.
- `evidence.review`: host-verified snippet items, found/aligned snippet flags
  and actual dependencies → per-item and aggregate support/refute/partial/
  unknown; missing or misaligned snippets are never accepted.
- `experience.reduce`: comparable task outcomes, current stage and revoked
  bases → trial/stable/narrowed/degraded/expired advice; no gain without a
  comparable baseline.
- `timing.features`: allowed activity windows and attributable invitation
  results → active/busy windows and acceptance counts; it never schedules a
  message.

Limits (from `operations.ts` and mirrored in the manifest): 32 signals, 8
claims/gaps/excluded, 16 attempts/items/snippets/dependencies/comparisons/
revocations, 48 windows, 64 invitations, 32 version keys, 256 KiB frames.
Unknown operations and extra fields are rejected everywhere.

## Fallback for missing Python

`fallbackCompute(operation, payload)` runs the same clean-room reference logic
in TypeScript and returns `{ok:true, operation, payload}` or
`{ok:false, reason}`. It performs no I/O and never calls a model or network.
The individual functions (`interestReduceFallback`, `researchPlanFallback`,
`evidenceReviewFallback`, `experienceReduceFallback`, `timingFeaturesFallback`)
are also exported. Tests compare these with the real worker outputs for all
five operations.

Use a fallback only when the Python result is `unavailable` and the host policy
allows local computation; otherwise pause the dependent module. Controls, chat
and explicit reminders must remain available regardless. With the current
clean-room handlers the fallback is deliberately equivalent; do not let it
bypass an `invalid`, `stale` or `timed_out` outcome or a W03 restriction.

## W06/W08/W09 integration sketch

```ts
const result = await client.submit({ ...request, guard: () => isCurrent(claim) });
if (result.status === "ok") {
  // Inside one W01/W03 transaction:
  //   re-read current versions/grants/evidence; check every usedRoot still valid;
  //   re-check business time; apply advice only as a suggestion.
} else if (result.status === "unavailable") {
  // Pause dependent learning/research/sorting, or:
  // const local = fallbackCompute("interest.reduce", payload);
  // if (local.ok) applyLocalAdvice(local.payload);
} else {
  // invalid / stale / timed_out: discard; do not write and do not auto-retry.
}
```

W06 should pass its topic/evidence versions and a guard that checks the claim
generation. W08 should supply only approved gaps and budgets and treat a
`pause`/`stop` result as no further research. W09 should treat a missing
baseline or a revoked basis as no promotion. All three must keep the current
W03 control checks and never treat compute output as authority.

## Files

- `client.ts` — public `ComputeClient`, queue, timers, stale-guard and shutdown.
- `worker.ts` — one managed child: spawn, hello, one request, framing, stderr
  sanitisation, violation handling, idle/stop reaping.
- `protocol.ts` — wire frames, framing, hello and reply matching.
- `operations.ts` — strict input/output contracts for the five operations.
- `runtime.ts` — pinned manifest/checksum verification, interpreter resolution,
  private workdir and fixed spawn spec.
- `fallback.ts` — TypeScript reference fallbacks.
- `reasons.ts` — stable reason whitelist.
- `factory.ts` — service-level `ComputeRuntime` / `createComputeRuntime`
  assembly, preflight, opt-in fallback, host compute port and diagnostics.
- `../compute/worker.py` and `../compute/manifest.json` — shipped worker and
  pins; see `../compute/README.md` for protocol, isolation, license/cut
  boundary and E1 versus E2/W13 limits.

W05 does not modify `src/service.ts`, `index.ts`, config, plugin JSON, the
W01–W04 modules or any lockfile. Wiring a concrete W06/W08/W09 flow, config and
scheduling belongs to those packages and W12; until then this client is an
opt-in library and the preview/control/reminder paths are unchanged.

## Runtime assembly factory (W13 wiring entry point)

`createComputeRuntime(options)` in `factory.ts` is the service-level
bootstrap for the pinned runtime. It first verifies the shipped manifest and
worker checksum (`loadComputeBundle`) and resolves the pinned CPython 3.12.16
interpreter (`resolveInterpreter`). Only when both checks pass does it
construct and `start()` the existing `ComputeClient`; a failed preflight never
spawns a child. The returned runtime is always a `ComputeRuntime` (the call
does not reject for a missing/broken Python); inspect `health()` /
`diagnostics()` or the returned `start()` result.

```ts
import { createComputeRuntime } from "./compute/index.ts";

const compute = await createComputeRuntime({
  directory: join(stateDir, "lulu", "compute"), // private 0700 child workdirs
  idleMs: 300_000,
  taskTimeoutMs: 2_000,
  // python: "/pinned/python3.12",             // optional authoritative override
  fallback: "unavailable",                     // opt-in clean-room TS degradation; default "never"
  // fallbackOperations: ["research.plan", "evidence.review"],
  // log: (event, fields) => logger.info("lulu:" + event),
});

// W08: `ResearchBook({ compute: compute.port, ... })`
// W09: `ReflectionBook({ compute: compute.port, ... })`
// W06/custom caller:
const advice = await compute.port.submit({
  operation: "interest.reduce", jobId: "job-1", generation: 3,
  expectedVersions: { topic: 4, evidence: 7 },
  deadline: Date.now() + 1_500, payload,
  guard: () => claimStillCurrent(), signal,
});
// Host shutdown:
await compute.close();
```

`ComputeRuntime.port` (`HostComputePort`) covers all five operations:
`available(operation)` and `submit({ operation, jobId, generation,
expectedVersions, deadline?, payload, guard?, signal? })`. It is structurally
assignable to the core `ResearchComputePort` and `ReflectionComputePort`
(type-checked in `test/compute.test.ts`). `deadline` defaults to
`now() + taskTimeoutMs`; the client still applies the host cap, FIFO queue
bound, cancellation and shutdown semantics. `result.source` is `"managed"`,
`"fallback"` or `"none"`; `managedReason` records the managed failure that
fallback replaced. `runtime.health()` and `runtime.diagnostics()` expose only
stable enums/numbers/counters (no prompts, payloads, environment values,
interpreter paths or secrets).

Fallback policy:

- It is opt-in per runtime (`fallback: "unavailable"`) and per operation
  (`fallbackOperations`, default all five). `fallback: "never"` fails closed.
- Only managed `unavailable` results with an availability reason in
  `COMPUTE_FALLBACK_REASONS` (missing/mismatched interpreter, manifest/checksum
  rejection, spawn/handshake failure, missing capability, worker/child exit,
  ...) may use `fallbackCompute`. `invalid`, `stale` and `timed_out` are never
  replaced. `cancelled`, `closed`, `shutting_down` and `queue_full` are not
  replaced either.
- Input validation happens before any fallback, so an invalid payload is
  `invalid` even when Python is unavailable. A stale guard is `stale`.
- The fallback is the pure clean-room TS function; it makes no model, network,
  database or delivery call and does not retry anything. The factory never
  automatically retries a failed Python request: the next explicit `submit`
  may cause the existing client to start a fresh child, exactly as before.

W13/service wiring steps (outside this package's write scope): construct the
runtime once during service start with a private state directory; pass
`compute.port` to `ResearchBook` and `ReflectionBook` instead of the
prototype `fallbackResearchCompute`; log only stable diagnostics; call
`compute.close()` in service shutdown before closing the store. The Python
worker remains exactly the W05 pinned worker: fixed entry, `-I -S -B -u`,
minimal allowlisted environment, private 0700 workdir, no DB/credentials/
network/listener. No config/plugin JSON or lockfile change is made here.
