# Lulu managed compute worker (W05, `lulu.compute.v1`)

This directory contains the pinned Python 3.12 child-process worker for layer-10
C06. The host TypeScript client lives in `../src/compute/`. The worker returns
structured **advice only**; it cannot write storage, call a model, read a
credential, open a listening port or use the network.

## Files and pins

| File | Purpose |
| --- | --- |
| `worker.py` | Clean-room, standard-library-only protocol and pure reference handlers. |
| `manifest.json` | Machine-readable interpreter/dependency/limit/source/checksum manifest. |
| `README.md` | This document. |

Pinned runtime:

- CPython **3.12.16** exactly (`PINNED_PYTHON` in `src/compute/runtime.ts`).
- Interpreter resolution order: explicit `LULU_PYTHON` (authoritative, no
  fallback), `python3.12` on `PATH`, then `/opt/homebrew/bin/python3.12`.
  A different 3.12 patch or another implementation is rejected as
  `interpreter_version_mismatch` and never silently substituted.
- Launch arguments are fixed: `-I -S -B -u <pinned worker.py>`. `-I` ignores
  `PYTHON*` environment variables, user site and the script directory; `-S`
  skips `site`/`site-packages`; `-B` forbids bytecode writes; `-u` keeps stdio
  unbuffered.
- No third-party Python packages, no `pip`, no runtime installs. The worker
  imports only `json`, `os`, `re`, `sys`, `time` (and `__future__`).
- Worker checksum: `sha256(worker.py)` must equal both
  `manifest.json.checksums["worker.py"]` and `PINNED_WORKER_SHA256` in
  `src/compute/runtime.ts`. The current value is recorded in the manifest and
  the delivery report.

When changing the worker, update the checksum in both places and rerun
`test/compute.test.ts`. The test fails when the manifest, TypeScript pin and
actual file drift.

## Protocol

UTF-8, one JSON object per line, at most 256 KiB per frame including the
newline. The host writes the hello frame first; no task is delivered before a
successful handshake. The host enforces the 5 s handshake budget and the 2 s
pure-compute budget; the idle exit default is 5 minutes. Frames use the exact
field sets below (extra or missing fields are rejected).

Hello request:

```json
{"protocol":"lulu.compute.v1","type":"hello","protocol_major":1,
 "expected_capabilities":["interest.reduce","research.plan","evidence.review","experience.reduce","timing.features"],
 "expected_modules":{"lulu.compute.worker":"1.0.0"}}
```

Hello response (`status` is `ok`; a rejected hello uses
`{"protocol","type":"hello","status":"invalid","reason"}`):

```json
{"protocol":"lulu.compute.v1","type":"hello","status":"ok","protocol_major":1,
 "capabilities":["interest.reduce","research.plan","evidence.review","experience.reduce","timing.features"],
 "modules":{"lulu.compute.worker":"1.0.0"},
 "dependency_summary":{"python":"3.12.16","stdlib_only":true,"modules":["json","os","sys","time"]},
 "limits":{"max_frame_bytes":262144,"task_timeout_ms":2000,"idle_exit_ms":300000}}
```

Task request (exactly these eight fields):

```json
{"protocol":"lulu.compute.v1","request_id":"r7","job_id":"j4",
 "operation":"interest.reduce","generation":3,
 "expected_versions":{"topic":4,"evidence":7},"deadline":1800000002000,
 "payload":{"as_of":1800000000000,"topic_ref":"t1","stage":"tentative",
            "signals":[{"root":"e7","kind":"practice","day":"d1"}]}}
```

Success reply (exactly these eight fields):

```json
{"protocol":"lulu.compute.v1","request_id":"r7","job_id":"j4",
 "operation":"interest.reduce","generation":3,
 "expected_versions":{"topic":4,"evidence":7},"status":"ok",
 "payload":{"topic_ref":"t1","suggested_stage":"tentative","used_roots":["e7"]}}
```

Failure reply (exactly these eight fields; `status` is `invalid`,
`unavailable` or `timed_out`; `reason` is a stable code, never exception or
input text):

```json
{"protocol":"lulu.compute.v1","request_id":"r7","job_id":"j4",
 "operation":"interest.reduce","generation":3,
 "expected_versions":{"topic":4,"evidence":7},"status":"invalid","reason":"unknown_field"}
```

`ok` must return `used_roots` as a duplicate-free subset of the roots supplied
by the operation payload. The host rejects a reply whose ids, operation,
generation or expected versions do not echo the in-flight request, and rejects
any duplicate, oversized, malformed or unexpected frame. The child is stopped
after a protocol violation and is started again only by a later explicit
request. No timed-out or failed request is replayed automatically.

### Operations

All five operations have exact input/output shapes, opaque id fields, bounded
lists and unknown-reference checks. The TypeScript definitions in
`../src/compute/operations.ts` are the client-facing source of truth; the
worker mirrors them.

| Operation | Input (limits) | Output | Supplied roots |
| --- | --- | --- | --- |
| `interest.reduce` | `as_of, topic_ref, stage, signals[{root,kind,day}]` (≤32 signals) | `topic_ref, suggested_stage, used_roots` | `signals[].root` |
| `research.plan` | `as_of, question_ref, claims[≤8], gaps[≤8], excluded[≤8], attempts[≤16], remaining_budget{external_read,research_model}` | `question_ref, action, gap_ref, target_ref, expected_gain, exit_condition, used_roots` | none (`used_roots` must be empty) |
| `evidence.review` | `as_of, claim_ref, items[≤16], snippets[≤16], dependencies[≤16]` | `claim_ref, verdict, item_verdicts[], used_roots` | `snippets[].snippet_ref` |
| `experience.reduce` | `as_of, experience_ref, version, current_stage, scope_ref, comparisons[≤16], revocations[≤16]` | `experience_ref, suggested_stage, reason, used_roots` | `comparisons[].task_ref` |
| `timing.features` | `as_of, windows[≤48], invitations[≤64]` | `as_of, active_windows[], busy_windows[], acceptance[], used_roots` | `windows[].window_ref` |

The worker implements deterministic, clean-room reference logic for all five:
root/evidence dedupe and conservative lifecycle suggestions for
`interest.reduce`, gap selection and budget pauses for `research.plan`,
snippet alignment and combination for `evidence.review`, comparison-based stage
suggestions for `experience.reduce`, and activity/acceptance aggregation for
`timing.features`. These are **not** complete upstream components and make no
claim of upstream model quality. They are deliberately small so the protocol,
isolation and failure boundaries can be verified before any licensed crop is
considered.

## Launch isolation

- The host fixes the interpreter, entry file, arguments, working directory and
  environment. Nothing in a task payload can select a command, module, path,
  account, database or recipient.
- Environment is built from scratch, not inherited: `LANG`, `LC_ALL`, `HOME`
  (private workdir), `TMPDIR` (private workdir), and nothing else. A `PATH`
  entry, product database path, model key or delivery token in the host
  process is not passed. On macOS, CPython/CoreFoundation may add its own
  `__CF_USER_TEXT_ENCODING` after launch; the host did not supply it.
- Each child gets a fresh `mkdtemp` directory with mode `0700` as its working
  directory, `HOME` and `TMPDIR`; it is removed after the child exits. The
  shipped worker writes no files.
- `worker.py` imports no network, database, subprocess or credential modules.
  In addition it installs a `sys.addaudithook` guard at startup that blocks
  socket operations, subprocess/exec/fork, `ctypes` loading, `sqlite3.connect`,
  reads outside the Python installation/worker file and all file writes. This
  is a defence-in-depth in-process fence, **not** an OS sandbox.
- Fixed launch flags `-I -S -B` keep environment-variable injection, user
  site-packages and bytecode writes out of the child.
- There is no HTTP server, no listening port and no listening socket API in the
  worker. The host communicates only over the child's stdin/stdout pipes. Stderr
  is never stored raw: only `compute.worker fatal class=<Name> duration_ms=<n>`
  lines are reduced to a module/category/duration diagnostic.
- No runtime installation: `manifest.json.python.runtime_install` is `false`;
  no pip, no package manager and no network access are invoked by the host or
  the worker.

### What E1 proves, and what only E2/W13 can prove

`test/compute.test.ts` runs at E1 with synthetic tasks and local files. It
proves: protocol validation and fault handling; the real worker on the pinned
CPython 3.12.16; the exact launched environment and 0700 working directory
(observed from inside a probe child); that the shipped worker's import list is
limited; that its audit guard blocks writes, external reads, sockets,
subprocess, sqlite and blocked imports; idle exit, restart and reaping; and
that W03 controls remain effective while compute times out or exits.

E1 does **not** prove OS-level isolation. A process that can run arbitrary
Python code would still be constrained only by the audit guard and the host
launch configuration; a determined change to the worker could remove the guard.
The following remain for E2/W13 (or a later packaged deployment):

- an OS sandbox/container identity without network namespace, listening
  sockets, product database bind mounts, credential files or host env;
- package-level proof that the deployed worker equals the checksummed file and
  that the locked host still uses the pinned interpreter;
- long-running resource limits (CPU, memory, file descriptors), signal and
  crash-recovery behavior under the real host supervisor;
- real profile/credential absence and real network egress attempts at the
  target environment;
- integration with W06/W08/W09 scheduling, budgets and single-writer rules.

## License and source boundary

The root repository has no separate `LICENSE` file at this commit. The worker
is original clean-room code written for W05 from the public C06 contract in
`outputs/Lulu-接口与数据契约.md` and the W05 handoff. No upstream source,
prompt template or fixture was copied. Upstream crops listed in the design
(Soul 2.6.0, OpenBiliClaw 0.3.242, LIA 7.2.0, LDR 2.1.1, Solvi SourceTrust
1.6.0, Muse 0.5.4) are **not** shipped; no Hermes/LIA/LDR service, vector
database or rule engine is vendored. Only standard-library modules are used
under their existing Python license; they are not redistributed here.

`manifest.json.source.upstream_crops` is empty and the test asserts it. Any
future licensed crop must record its source, license and checksum in this
manifest and update the checksum pins; until then, only this clean-room
implementation is eligible.

## Running the tests

From the repository root:

```sh
npm --prefix apps/lulu-openclaw ci --ignore-scripts --no-audit --no-fund
node --test apps/lulu-openclaw/test/compute.test.ts
npm --prefix apps/lulu-openclaw run typecheck
npm --prefix apps/lulu-openclaw test
```

The tests locate the pinned interpreter through `LULU_PYTHON`, `python3.12` on
`PATH`, then `/opt/homebrew/bin/python3.12`. If no CPython 3.12.16 is available
the Python-dependent tests are skipped with the recorder reason
`pinned CPython 3.12.16 unavailable: ...`; they do not silently use another
version. The pure TypeScript protocol/fallback tests still run.
