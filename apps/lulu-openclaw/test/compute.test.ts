import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import { ControlBook, type ReflectionComputePort, type ResearchComputePort } from "../core/index.ts";
import { newStore } from "../core/test/store-support.ts";
import {
  ComputeClient, COMPUTE_REASONS, FrameTooLargeError, OPERATIONS, PINNED_PYTHON, PINNED_WORKER_SHA256,
  PROTOCOL, WORKER_ENV_KEYS, ComputeRuntime, createComputeRuntime,
  buildHelloRequest, buildTaskRequest, buildWorkerSpawnSpec, createPrivateWorkdir, encodeFrame,
  fallbackCompute, isComputeReason, loadComputeBundle, matchTaskReply, resolveInterpreter,
  validateHelloResponse, validateOperationOutput, validateOperationPayload,
  type ComputeClientOptions, type ComputeOperation, type ComputeRequest, type ComputeResult,
  type ComputeRuntimeOptions, type HostComputeRequest,
  type EvidenceReviewInput,
  type ExperienceReduceInput, type InterestReduceInput, type OperationInput, type ResearchPlanInput,
  type TimingFeaturesInput,
} from "../src/compute/index.ts";

const AS_OF = Date.parse("2027-01-04T02:00:00.000Z");

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function reasonOf(result: ComputeResult): string {
  return result.status === "ok" ? "" : result.reason;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${label}`);
}

function privateDir(t: TestContext, prefix = "lulu-w05-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function requirePython(t: TestContext): Promise<string | null> {
  const resolved = await resolveInterpreter();
  if (!resolved.ok) {
    const found = resolved.found ? ` (found ${resolved.found})` : "";
    t.skip(`pinned CPython ${PINNED_PYTHON.version} unavailable: ${resolved.reason}${found}`);
    return null;
  }
  return resolved.executable;
}

function interestInput(overrides: Partial<InterestReduceInput> = {}): InterestReduceInput {
  return {
    as_of: AS_OF, topic_ref: "t1", stage: "tentative",
    signals: [{ root: "e7", kind: "practice", day: "d1" }],
    ...overrides,
  };
}

function researchInput(): ResearchPlanInput {
  return {
    as_of: AS_OF, question_ref: "q1",
    claims: [{ claim_ref: "c1", status: "unknown" }],
    gaps: [{ gap_ref: "g1", claim_ref: "c1", kind: "primary" }],
    excluded: [], attempts: [],
    remaining_budget: { external_read: 2, research_model: 2 },
  };
}

function evidenceInput(): EvidenceReviewInput {
  return {
    as_of: AS_OF, claim_ref: "c1",
    items: [{ item_ref: "i1", snippet_ref: "s1", verdict: "supports" }],
    snippets: [{ snippet_ref: "s1", found: true, aligned: true }],
    dependencies: [],
  };
}

function experienceInput(): ExperienceReduceInput {
  return {
    as_of: AS_OF, experience_ref: "x1", version: 2, current_stage: "trial", scope_ref: "dom1",
    comparisons: [
      { task_ref: "t1", comparable: true, baseline_ref: "b1", outcome: "better" },
      { task_ref: "t2", comparable: true, baseline_ref: "b2", outcome: "better" },
    ],
    revocations: [],
  };
}

function timingInput(): TimingFeaturesInput {
  return {
    as_of: AS_OF,
    windows: [
      { window_ref: "w1", start: 1_000, end: 2_000, activity: "active" },
      { window_ref: "w2", start: 3_000, end: 4_000, activity: "busy" },
      { window_ref: "w3", start: 5_000, end: 6_000, activity: "idle" },
    ],
    invitations: [
      { invite_ref: "i1", window_ref: "w2", responded: true, accepted: true },
      { invite_ref: "i2", window_ref: "w2", responded: true, accepted: false },
      { invite_ref: "i3", window_ref: "w3", responded: false, accepted: false },
    ],
  };
}

function requestOf<Op extends ComputeOperation>(
  operation: Op,
  payload: OperationInput[Op],
  overrides: Partial<ComputeRequest<Op>> = {},
): ComputeRequest<Op> {
  return {
    jobId: "job-w05", operation, generation: 3,
    expectedVersions: { topic: 4, evidence: 7 },
    deadline: Date.now() + 2_000,
    payload,
    ...overrides,
  };
}

type FakeMode =
  | "ok"
  | "bad_major"
  | "bad_protocol"
  | "missing_capability"
  | "missing_module"
  | "handshake_timeout"
  | "wrong_request_id"
  | "stale_generation"
  | "wrong_versions"
  | "oversized_reply"
  | "oversized_once"
  | "duplicate_reply"
  | "duplicate_once"
  | "timeout_once"
  | "exit_once"
  | "slow"
  | "slow_once"
  | "stderr"
  | "probe";

const FAKE_TEMPLATE = String.raw`import json, os, sys, time

MODE = __MODE__
MARKER = __MARKER__
PROBE = __PROBE__


def send(obj):
    data = (json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


def read_frame():
    line = sys.stdin.buffer.readline(1048576)
    if not line:
        return None
    return json.loads(line.decode("utf-8"))


def first_run():
    if not MARKER:
        return True
    try:
        fd = os.open(MARKER, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.close(fd)
        return True
    except FileExistsError:
        return False


def failure(req, status, reason):
    return {
        "protocol": "lulu.compute.v1", "request_id": req["request_id"], "job_id": req["job_id"],
        "operation": req["operation"], "generation": req["generation"],
        "expected_versions": req["expected_versions"], "status": status, "reason": reason,
    }


hello = read_frame()
if hello is None:
    sys.exit(0)
if MODE == "probe":
    with open(PROBE, "w", encoding="utf-8") as handle:
        json.dump({"cwd": os.getcwd(), "env": {key: os.environ[key] for key in sorted(os.environ)}}, handle)
capabilities = ["interest.reduce", "research.plan", "evidence.review", "experience.reduce", "timing.features"]
modules = {"lulu.compute.worker": "1.0.0"}
protocol = "lulu.compute.v1"
major = 1
if MODE == "bad_major":
    major = 2
elif MODE == "missing_capability":
    capabilities = ["timing.features"]
elif MODE == "missing_module":
    modules = {}
elif MODE == "bad_protocol":
    protocol = "lulu.compute.v2"
if MODE == "handshake_timeout":
    time.sleep(5)
    sys.exit(0)
send({"protocol": protocol, "type": "hello", "status": "ok", "protocol_major": major,
      "capabilities": capabilities, "modules": modules,
      "dependency_summary": {"python": "3.12.16", "stdlib_only": True, "modules": ["json", "sys"]},
      "limits": {"max_frame_bytes": 262144, "task_timeout_ms": 2000, "idle_exit_ms": 300000}})
while True:
    task = read_frame()
    if task is None:
        break
    once = first_run()
    if MODE == "timeout_once" and once:
        time.sleep(5)
        sys.exit(0)
    if MODE == "exit_once" and once:
        sys.exit(3)
    if MODE == "slow" or (MODE == "slow_once" and once):
        time.sleep(0.4)
    if task.get("operation") != "interest.reduce":
        send(failure(task, "invalid", "unknown_operation"))
        continue
    payload = task["payload"]
    roots = sorted({signal["root"] for signal in payload["signals"]})
    reply = {"protocol": "lulu.compute.v1", "request_id": task["request_id"], "job_id": task["job_id"],
             "operation": task["operation"], "generation": task["generation"],
             "expected_versions": task["expected_versions"], "status": "ok",
             "payload": {"topic_ref": payload["topic_ref"], "suggested_stage": payload["stage"],
                         "used_roots": roots}}
    if MODE == "wrong_request_id":
        reply["request_id"] = "r-other"
    elif MODE == "stale_generation":
        reply["generation"] = reply["generation"] - 1
    elif MODE == "wrong_versions":
        reply["expected_versions"] = {"topic": 999}
    elif MODE == "oversized_reply" or (MODE == "oversized_once" and once):
        reply["payload"]["huge"] = "x" * 270000
    elif MODE == "stderr":
        sys.stderr.write("compute.worker fatal class=ValueError duration_ms=3\n")
        sys.stderr.write("raw input " + json.dumps(task.get("payload")) + "\n")
        sys.stderr.flush()
    send(reply)
    if MODE == "duplicate_once" and once:
        send(reply)
    if MODE == "duplicate_reply":
        send(reply)
`;

function fakeWorker(
  t: TestContext,
  mode: FakeMode,
  options: { marker?: boolean; probe?: string } = {},
): { entry: string; marker: string } {
  const dir = privateDir(t, "lulu-w05-fake-");
  const marker = options.marker ? join(dir, "marker") : "";
  const entry = join(dir, "fake-worker.py");
  const source = FAKE_TEMPLATE
    .replace("__MODE__", JSON.stringify(mode))
    .replace("__MARKER__", JSON.stringify(marker))
    .replace("__PROBE__", JSON.stringify(options.probe ?? ""));
  writeFileSync(entry, source);
  return { entry, marker };
}

function fakeClient(
  t: TestContext,
  python: string,
  mode: FakeMode,
  options: {
    marker?: boolean;
    probe?: string;
    client?: Partial<ComputeClientOptions>;
  } = {},
): { client: ComputeClient; entry: string; base: string } {
  const fake = fakeWorker(t, mode, { ...(options.marker ? { marker: true } : {}), ...(options.probe ? { probe: options.probe } : {}) });
  const base = privateDir(t, "lulu-w05-base-");
  const client = new ComputeClient({
    python,
    directory: base,
    testEntry: fake.entry,
    idleMs: 5_000,
    taskTimeoutMs: 1_000,
    handshakeTimeoutMs: 500,
    ...(options.client ?? {}),
  });
  t.after(() => client.close());
  return { client, entry: fake.entry, base };
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface RawResult {
  lines: Record<string, unknown>[];
  stderr: string;
  code: number | null;
}

async function runRaw(python: string, frames: (Buffer | string)[]): Promise<RawResult> {
  const bundle = loadComputeBundle();
  assert.ok(bundle.ok, "compute bundle must load");
  const dir = mkdtempSync(join(tmpdir(), "lulu-w05-raw-"));
  const workdir = createPrivateWorkdir(dir);
  assert.ok(workdir.ok, "private workdir");
  try {
    const spec = buildWorkerSpawnSpec(python, bundle.bundle.workerPath, workdir.path);
    const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, stdio: "pipe" });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.stdin.on("error", () => {});
    for (const frame of frames) {
      try {
        child.stdin.write(frame);
      } catch {
        // The worker may have exited after rejecting an oversized frame.
      }
    }
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 5_000);
      timer.unref();
      child.on("close", (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });
    const lines = stdout.split("\n").filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    return { lines, stderr, code };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function rawTask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: PROTOCOL,
    request_id: "r1",
    job_id: "j1",
    operation: "interest.reduce",
    generation: 3,
    expected_versions: { topic: 4 },
    deadline: Date.now() + 5_000,
    payload: interestInput(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Pure protocol and bundle checks (no Python required)

test("W05 compute: frame, hello, payload and reply matching are strict", () => {
  const input = interestInput();
  const request = buildTaskRequest({
    requestId: "r1", jobId: "j1", operation: "interest.reduce", generation: 3,
    expectedVersions: { topic: 4 }, deadline: Date.now() + 1_000, payload: input,
  });
  const okReply = {
    protocol: PROTOCOL, request_id: "r1", job_id: "j1", operation: "interest.reduce",
    generation: 3, expected_versions: { topic: 4 }, status: "ok",
    payload: { topic_ref: "t1", suggested_stage: "tentative", used_roots: ["e7"] },
  };

  assert.throws(
    () => encodeFrame({ ...okReply, payload: { ...okReply.payload, huge: "x".repeat(262_144) } }),
    FrameTooLargeError,
  );
  assert.equal(matchTaskReply(okReply, request).ok, true);

  const mismatches: [Record<string, unknown>, string][] = [
    [{ ...okReply, request_id: "r2" }, "wrong_request_id"],
    [{ ...okReply, job_id: "j2" }, "wrong_job_id"],
    [{ ...okReply, operation: "timing.features" }, "wrong_operation"],
    [{ ...okReply, generation: 2 }, "stale_generation"],
    [{ ...okReply, expected_versions: { topic: 5 } }, "versions_mismatch"],
    [{ ...okReply, extra: true }, "protocol_violation"],
    [{ ...okReply, protocol: "lulu.compute.v2" }, "protocol_major_mismatch"],
  ];
  for (const [reply, reason] of mismatches) {
    const matched = matchTaskReply(reply, request);
    assert.equal(matched.ok, false, JSON.stringify(reply));
    assert.equal(matched.ok ? "" : matched.reason, reason);
  }
  const failed = {
    protocol: PROTOCOL, request_id: "r1", job_id: "j1", operation: "interest.reduce",
    generation: 3, expected_versions: { topic: 4 }, status: "invalid", reason: "invalid_payload",
  };
  const matchedFailure = matchTaskReply(failed, request);
  assert.equal(matchedFailure.ok, true);
  if (matchedFailure.ok) assert.equal(matchedFailure.reply.status, "invalid");
  assert.equal(
    matchTaskReply({ ...failed, reason: "arbitrary exception text" }, request).ok,
    false,
  );

  assert.equal(validateOperationPayload("interest.reduce", { ...input, extra: 1 }), "unknown_field");
  assert.equal(
    validateOperationPayload("interest.reduce", { ...input, signals: [{ root: "e7", kind: "practice" }] }),
    "missing_field",
  );
  assert.equal(
    validateOperationPayload("interest.reduce", {
      ...input,
      signals: new Array(33).fill({ root: "e7", kind: "practice", day: "d1" }),
    }),
    "limit_exceeded",
  );
  assert.equal(validateOperationPayload("research.plan", {
    ...researchInput(),
    gaps: [{ gap_ref: "g1", claim_ref: "missing", kind: "primary" }],
  }), "unknown_reference");
  assert.equal(validateOperationPayload("timing.features", {
    ...timingInput(),
    invitations: [{ invite_ref: "i9", window_ref: "missing", responded: false, accepted: false }],
  }), "unknown_reference");
  assert.equal(validateOperationPayload("timing.features", {
    ...timingInput(),
    windows: [{ window_ref: "w1", start: 10, end: 5, activity: "active" }],
  }), "invalid_value");

  const output = { topic_ref: "t1", suggested_stage: "tentative", used_roots: ["e7"] };
  assert.equal(validateOperationOutput("interest.reduce", input, output), null);
  assert.equal(validateOperationOutput("interest.reduce", input, { ...output, used_roots: ["not-supplied"] }), "used_roots_invalid");
  assert.equal(validateOperationOutput("interest.reduce", input, { ...output, used_roots: ["e7", "e7"] }), "used_roots_invalid");
  assert.equal(validateOperationOutput("interest.reduce", input, { ...output, topic_ref: "t2" }), "invalid_output");
  assert.equal(validateOperationOutput("interest.reduce", input, { ...output, extra: 1 }), "unknown_field");
});

test("W05 compute: hello parity, pinned manifest, checksum and worker import boundary", () => {
  const okHello = {
    protocol: PROTOCOL, type: "hello", status: "ok", protocol_major: 1,
    capabilities: [...OPERATIONS],
    modules: { "lulu.compute.worker": "1.0.0" },
    dependency_summary: { python: "3.12.16", stdlib_only: true, modules: ["json", "os", "sys", "time"] },
    limits: { max_frame_bytes: 262_144, task_timeout_ms: 2_000, idle_exit_ms: 300_000 },
  };
  const parsed = validateHelloResponse(okHello);
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.deepEqual(parsed.hello.capabilities, [...OPERATIONS]);
  const major = validateHelloResponse({ ...okHello, protocol_major: 2 });
  assert.equal(major.ok, false);
  if (!major.ok) assert.equal(major.reason, "protocol_major_mismatch");
  const partial = validateHelloResponse({ ...okHello, capabilities: ["interest.reduce"] });
  assert.equal(partial.ok, true);
  if (partial.ok) assert.deepEqual(partial.hello.capabilities, ["interest.reduce"]);
  const extra = validateHelloResponse({ ...okHello, extra: true });
  assert.equal(extra.ok, false);
  if (!extra.ok) assert.equal(extra.reason, "protocol_violation");

  const bundle = loadComputeBundle();
  assert.ok(bundle.ok, "manifest and worker checksum must verify");
  const manifest = bundle.bundle.manifest;
  assert.equal(manifest.protocol, PROTOCOL);
  assert.equal(manifest.protocolMajor, 1);
  assert.equal(manifest.python.version, PINNED_PYTHON.version);
  assert.equal(manifest.python.stdlibOnly, true);
  assert.equal(manifest.python.runtimeInstall, false);
  assert.equal(manifest.dependencies.thirdParty.length, 0);
  assert.deepEqual(manifest.operations, [...OPERATIONS]);
  assert.equal(manifest.source.upstreamCrops.length, 0);
  assert.equal(manifest.entry, "worker.py");
  assert.equal(manifest.checksums["worker.py"], PINNED_WORKER_SHA256);
  const source = readFileSync(bundle.bundle.workerPath, "utf8");
  assert.equal(digest(source), PINNED_WORKER_SHA256);
  const imported = [...source.matchAll(/^(?:import|from)\s+([A-Za-z_][A-Za-z0-9_]*)/gm)].map((match) => match[1]);
  assert.deepEqual(
    [...new Set(imported)].sort(),
    ["__future__", "json", "os", "re", "sys", "time"].sort(),
    "the shipped worker imports only allowed Python standard library modules",
  );
  assert.equal(isComputeReason("task_timeout"), true);
  assert.equal(isComputeReason("arbitrary exception text"), false);
  assert.equal(COMPUTE_REASONS.includes("frame_too_large"), true);

  const spawnSpec = buildWorkerSpawnSpec("/pinned/python3.12", bundle.bundle.workerPath, "/private/work");
  assert.equal(spawnSpec.command, "/pinned/python3.12");
  assert.deepEqual(spawnSpec.args, ["-I", "-S", "-B", "-u", bundle.bundle.workerPath]);
  assert.equal(spawnSpec.cwd, "/private/work");
  assert.deepEqual(Object.keys(spawnSpec.env).sort(), [...WORKER_ENV_KEYS].sort());
  assert.equal(spawnSpec.env.HOME, "/private/work");
  assert.equal(spawnSpec.env.TMPDIR, "/private/work");
});

test("W05 compute: fallback rejects unknown operations and invalid payloads", () => {
  const good = fallbackCompute("interest.reduce", interestInput());
  assert.equal(good.ok, true);
  if (good.ok) assert.deepEqual(good.payload, { topic_ref: "t1", suggested_stage: "tentative", used_roots: ["e7"] });
  assert.deepEqual(fallbackCompute("not.an.operation", interestInput()), { ok: false, reason: "unknown_operation" });
  assert.deepEqual(
    fallbackCompute("interest.reduce", { ...interestInput(), extra: 1 }),
    { ok: false, reason: "unknown_field" },
  );
});

// ---------------------------------------------------------------------------
// P09.a: fault injection through fake Python workers (E1, synthetic)

test("P09.a: protocol major mismatch is rejected before any task", async (t) => {
  const python = await requirePython(t);
  if (!python) return;
  for (const mode of ["bad_major", "bad_protocol"] as const) {
    const { client } = fakeClient(t, python, mode, { client: { taskTimeoutMs: 500 } });
    const started = await client.start();
    assert.equal(started.ok, false);
    assert.equal(started.reason, "protocol_major_mismatch");
    const result = await client.submit(requestOf("interest.reduce", interestInput()));
    assert.equal(result.status, "unavailable");
    assert.equal(reasonOf(result), "protocol_major_mismatch");
    const diag = client.diagnostics();
    assert.equal(diag.accepted, 0);
    assert.equal(diag.acceptedReplies, 0);
    assert.equal(diag.childStarts, 0);
    await client.close();
  }
});

test("P09.a: missing capability or module closes only the affected capability", async (t) => {
  const python = await requirePython(t);
  if (!python) return;
  const capability = fakeClient(t, python, "missing_capability");
  const hello = await capability.client.start();
  assert.equal(hello.ok, true);
  assert.deepEqual(hello.capabilities, ["timing.features"]);
  assert.equal(capability.client.available("interest.reduce"), false);
  assert.equal(capability.client.available("timing.features"), true);
  const missing = await capability.client.submit(requestOf("interest.reduce", interestInput()));
  assert.equal(missing.status, "unavailable");
  assert.equal(reasonOf(missing), "missing_capability");
  const routed = await capability.client.submit(requestOf("timing.features", timingInput()));
  assert.equal(routed.status, "invalid", "the still-declared capability reaches the worker");
  assert.equal(reasonOf(routed), "unknown_operation");
  assert.equal(capability.client.health().state, "ready");
  await capability.client.close();

  const moduleClient = fakeClient(t, python, "missing_module");
  const moduleStart = await moduleClient.client.start();
  assert.equal(moduleStart.ok, false);
  assert.equal(moduleStart.reason, "module_version_mismatch");
  const result = await moduleClient.client.submit(requestOf("interest.reduce", interestInput()));
  assert.equal(result.status, "unavailable");
  assert.equal(reasonOf(result), "module_version_mismatch");
  assert.equal(moduleClient.client.diagnostics().acceptedReplies, 0);
  await moduleClient.client.close();
});

test("P09.a: oversized reply is rejected and the child is replaced", async (t) => {
  const python = await requirePython(t);
  if (!python) return;
  const { client } = fakeClient(t, python, "oversized_once", { marker: true });
  const first = await client.submit(requestOf("interest.reduce", interestInput()));
  assert.equal(first.status, "invalid");
  assert.equal(reasonOf(first), "frame_too_large");
  await waitFor(() => client.health().state === "stopped", "oversized child to stop");
  assert.equal(client.diagnostics().accepted, 0);
  assert.equal(client.diagnostics().protocolViolations >= 1, true);
  const second = await client.submit(requestOf("interest.reduce", interestInput()));
  assert.equal(second.status, "ok");
  assert.equal(client.diagnostics().accepted, 1);
  assert.equal(client.diagnostics().childStarts, 2);
  await client.close();
});

test("P09.a: wrong request id, stale generation and wrong versions are rejected", async (t) => {
  const python = await requirePython(t);
  if (!python) return;
  const cases: [FakeMode, string][] = [
    ["wrong_request_id", "wrong_request_id"],
    ["stale_generation", "stale_generation"],
    ["wrong_versions", "versions_mismatch"],
  ];
  for (const [mode, reason] of cases) {
    const { client } = fakeClient(t, python, mode);
    const result = await client.submit(requestOf("interest.reduce", interestInput()));
    assert.equal(result.status, "invalid", `${mode}: ${JSON.stringify(result)}`);
    assert.equal(reasonOf(result), reason);
    const diag = client.diagnostics();
    assert.equal(diag.accepted, 0);
    assert.equal(diag.acceptedReplies, 0);
    assert.equal(diag.protocolViolations >= 1, true);
    await waitFor(() => client.health().state === "stopped", `${mode} child to stop`);
    await client.close();
  }
});

test("P09.a: duplicate reply is accepted once; the second frame is a violation", async (t) => {
  const python = await requirePython(t);
  if (!python) return;
  const { client } = fakeClient(t, python, "duplicate_once", { marker: true });
  let settlements = 0;
  const firstPromise = client.submit(requestOf("interest.reduce", interestInput()));
  firstPromise.then(() => { settlements++; });
  const first = await firstPromise;
  assert.equal(first.status, "ok");
  await waitFor(() => client.diagnostics().protocolViolations >= 1, "duplicate reply violation");
  await sleep(20);
  assert.equal(settlements, 1);
  assert.equal(client.diagnostics().accepted, 1);
  assert.equal(client.diagnostics().acceptedReplies, 1);
  assert.equal(client.diagnostics().rejectedReplies >= 1, true);
  await waitFor(() => client.health().state === "stopped", "duplicate child to stop");
  const second = await client.submit(requestOf("interest.reduce", interestInput()));
  assert.equal(second.status, "ok");
  assert.equal(client.diagnostics().accepted, 2);
  assert.equal(client.diagnostics().acceptedReplies, 2);
  await client.close();
});

test("P09.a: timeout rejects once and a later submit restarts without replay", async (t) => {
  const python = await requirePython(t);
  if (!python) return;
  const { client } = fakeClient(t, python, "timeout_once", {
    marker: true, client: { taskTimeoutMs: 120, handshakeTimeoutMs: 500 },
  });
  const started = Date.now();
  const first = await client.submit(requestOf("interest.reduce", interestInput(), { deadline: Date.now() + 2_000 }));
  assert.equal(first.status, "timed_out");
  assert.equal(reasonOf(first), "task_timeout");
  assert.equal(Date.now() - started >= 100, true, "the timeout really elapsed");
  assert.equal(client.diagnostics().requests, 1, "no automatic retry of the timed-out request");
  await waitFor(() => client.health().state === "stopped", "timed out child to be reaped");
  const second = await client.submit(requestOf("interest.reduce", interestInput()));
  assert.equal(second.status, "ok");
  assert.equal(client.diagnostics().requests, 2);
  assert.equal(client.diagnostics().timeouts, 1);
  assert.equal(client.diagnostics().childStarts, 2);
  await client.close();
});

test("P09.a: deadline expiry rejects, cancellation stops the child, exits degrade once", async (t) => {
  const python = await requirePython(t);
  if (!python) return;

  const deadlineClient = fakeClient(t, python, "ok").client;
  const expired = await deadlineClient.submit(requestOf("interest.reduce", interestInput(), { deadline: Date.now() - 1 }));
  assert.equal(expired.status, "timed_out");
  assert.equal(reasonOf(expired), "deadline_exceeded");
  assert.equal(deadlineClient.diagnostics().childStarts, 0, "an expired request never starts Python");
  await deadlineClient.close();

  const cancel = fakeClient(t, python, "slow_once", { marker: true });
  const controller = new AbortController();
  const pending = cancel.client.submit(requestOf("interest.reduce", interestInput(), {
    deadline: Date.now() + 2_000, signal: controller.signal,
  }));
  await waitFor(() => cancel.client.health().inFlight, "slow request to be in flight");
  controller.abort();
  const cancelled = await pending;
  assert.equal(cancelled.status, "unavailable");
  assert.equal(reasonOf(cancelled), "cancelled");
  await waitFor(() => cancel.client.health().state === "stopped", "cancelled child to be reaped");
  const afterCancel = await cancel.client.submit(requestOf("interest.reduce", interestInput()));
  assert.equal(afterCancel.status, "ok");
  await cancel.client.close();

  const exit = fakeClient(t, python, "exit_once", { marker: true });
  const exited = await exit.client.submit(requestOf("interest.reduce", interestInput()));
  assert.equal(exited.status, "unavailable");
  assert.equal(reasonOf(exited), "child_exit");
  assert.equal(exit.client.diagnostics().requests, 1);
  await waitFor(() => exit.client.health().state === "stopped", "exited child to be cleared");
  const afterExit = await exit.client.submit(requestOf("interest.reduce", interestInput()));
  assert.equal(afterExit.status, "ok");
  assert.equal(exit.client.diagnostics().childStarts, 2);
  await exit.client.close();
});

test("P09.a: handshake timeout, bounded queue and one in-flight task", async (t) => {
  const python = await requirePython(t);
  if (!python) return;

  const handshake = fakeClient(t, python, "handshake_timeout", { client: { handshakeTimeoutMs: 120 } });
  const timedOut = await handshake.client.start();
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.reason, "handshake_timeout");
  const submitted = await handshake.client.submit(requestOf("interest.reduce", interestInput()));
  assert.equal(submitted.status, "unavailable");
  assert.equal(reasonOf(submitted), "handshake_timeout");
  assert.equal(handshake.client.diagnostics().childStarts, 0);
  await handshake.client.close();

  const queue = fakeClient(t, python, "slow_once", {
    marker: true, client: { maxQueue: 1, taskTimeoutMs: 1_000 },
  });
  const first = queue.client.submit(requestOf("interest.reduce", interestInput(), { deadline: Date.now() + 3_000 }));
  await waitFor(() => queue.client.health().inFlight && queue.client.health().queueDepth === 0, "first task in flight");
  const second = queue.client.submit(requestOf("interest.reduce", interestInput(), { deadline: Date.now() + 3_000 }));
  const third = await queue.client.submit(requestOf("interest.reduce", interestInput(), { deadline: Date.now() + 3_000 }));
  assert.equal(third.status, "unavailable");
  assert.equal(reasonOf(third), "queue_full");
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult.status, "ok");
  assert.equal(secondResult.status, "ok");
  assert.equal(queue.client.diagnostics().accepted, 2);
  assert.equal(queue.client.diagnostics().childStarts, 1, "one child and one bounded task at a time");
  await queue.client.close();
});

test("P09.a: host shutdown rejects in-flight work, reaps the child and accepts nothing new", async (t) => {
  const python = await requirePython(t);
  if (!python) return;
  const { client } = fakeClient(t, python, "slow", { client: { taskTimeoutMs: 2_000 } });
  const pending = client.submit(requestOf("interest.reduce", interestInput(), { deadline: Date.now() + 3_000 }));
  await waitFor(() => client.health().inFlight, "slow task in flight");
  const pid = client.health().pid;
  assert.notEqual(pid, null);
  await client.close();
  const result = await pending;
  assert.equal(result.status, "unavailable");
  assert.equal(reasonOf(result), "shutting_down");
  assert.equal(pid === null || !pidAlive(pid), true, "the child must be reaped on shutdown");
  assert.equal(client.health().state, "closed");
  assert.equal(client.health().pid, null);
  const after = await client.submit(requestOf("interest.reduce", interestInput()));
  assert.equal(after.status, "unavailable");
  assert.equal(reasonOf(after), "closed");
});

test("P09.b: a second close waits for the same shutdown and child reap", async (t) => {
  const python = await requirePython(t);
  if (!python) return;
  const { client } = fakeClient(t, python, "slow", { client: { taskTimeoutMs: 2_000 } });
  const pending = client.submit(requestOf("interest.reduce", interestInput(), { deadline: Date.now() + 3_000 }));
  await waitFor(() => client.health().inFlight, "slow task in flight");
  const pid = client.health().pid;
  assert.notEqual(pid, null);
  if (pid === null) return;
  const order: string[] = [];
  const first = client.close().then(() => { order.push("first"); });
  const second = client.close().then(() => { order.push("second"); });
  const result = await Promise.all([first, second, pending]);
  assert.deepEqual(order, ["first", "second"],
    "the second close must await the first shutdown, not resolve before the child exits");
  assert.equal(result[2]!.status, "unavailable");
  assert.equal(reasonOf(result[2]!), "shutting_down");
  assert.equal(pidAlive(pid), false, "both close callers return only after the child is reaped");
  assert.equal(client.health().state, "closed");
});

test("P09.b: queued payload is snapshotted at submit and cannot be changed by caller reuse", async (t) => {
  const python = await requirePython(t);
  if (!python) return;
  const queue = fakeClient(t, python, "slow_once", {
    marker: true, client: { maxQueue: 2, taskTimeoutMs: 1_000 },
  });
  const first = queue.client.submit(requestOf("interest.reduce", interestInput(), { deadline: Date.now() + 3_000 }));
  await waitFor(() => queue.client.health().inFlight && queue.client.health().queueDepth === 0,
    "first task in flight");
  const reused = interestInput();
  const second = queue.client.submit(requestOf("interest.reduce", reused, { deadline: Date.now() + 3_000 }));
  reused.topic_ref = "mutated-topic";
  reused.stage = "active";
  reused.signals.push({ root: "injected-root", kind: "practice", day: "d2" });
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult.status, "ok");
  assert.equal(secondResult.status, "ok", JSON.stringify(secondResult));
  if (secondResult.status === "ok") {
    assert.equal(secondResult.payload.topic_ref, "t1", "the validated submit-time topic is sent");
    assert.equal(secondResult.payload.suggested_stage, "tentative");
    assert.deepEqual(secondResult.payload.used_roots, ["e7"],
      "caller mutations after queuing must not reach the worker");
    assert.deepEqual(secondResult.usedRoots, ["e7"]);
  }
  await queue.client.close();
});

test("P09.a: verified controls stay effective while compute times out or exits", async (t) => {
  const python = await requirePython(t);
  if (!python) return;
  const env = newStore(t);
  const book = new ControlBook(env.store, { now: env.now });
  const seed = (target: string) => {
    const granted = book.grant({
      target, purpose: "opening",
      evidence: { eventId: `seed:${target}`, quote: `授权 ${target} opening` },
      expiresAt: env.clock.at + 45 * 86_400_000,
    });
    assert.equal(granted.result, "applied");
  };
  seed("A");
  seed("B");
  const observed = book.observe({
    sourceNamespace: "pet", sourceMessageId: "m-stop", contentFingerprint: digest("以后别推器材周报"),
    receivedAt: env.clock.at, text: "以后别推器材周报", incidentId: "incident.stop",
    controls: [{ kind: "stop", target: "A", purpose: "opening", quote: "以后别推器材周报" }],
  });
  assert.equal(observed.results[0]!.result, "applied");
  assert.equal(book.evaluate({ target: "A", purpose: "opening", now: env.clock.at }).reason, "restricted:stop");

  for (const mode of ["timeout_once", "exit_once"] as const) {
    const { client } = fakeClient(t, python, mode, {
      marker: true, client: { taskTimeoutMs: 120 },
    });
    const result = await client.submit(requestOf("interest.reduce", interestInput(), { deadline: Date.now() + 1_000 }));
    assert.notEqual(result.status, "ok");
    assert.equal(client.diagnostics().requests, 1, "no automatic retry of a failed compute request");
    assert.equal(book.evaluate({ target: "A", purpose: "opening", now: env.clock.at }).reason, "restricted:stop");
    assert.equal(book.evaluate({ target: "B", purpose: "opening", now: env.clock.at }).allowed, true);
    await client.close();
  }
});

test("P09.a: diagnostics never retain raw stderr or payload text", async (t) => {
  const python = await requirePython(t);
  if (!python) return;
  const marker = "SYNTHETIC_W05_TOPIC_TEXT";
  const { client } = fakeClient(t, python, "stderr");
  const result = await client.submit(requestOf("interest.reduce", interestInput({ topic_ref: marker })));
  assert.equal(result.status, "ok");
  await waitFor(() => client.diagnostics().stderrFaults === 1, "sanitized stderr diagnostic");
  const diag = client.diagnostics();
  assert.equal(diag.stderrFaults, 1);
  assert.deepEqual(diag.lastStderrFault, { module: "compute.worker", category: "ValueError", durationMs: 3 });
  assert.equal(JSON.stringify(diag).includes(marker), false, "diagnostics must not contain payload text");
  await client.close();
});

// ---------------------------------------------------------------------------
// P09.b: the real shipped worker through the pinned CPython 3.12.16

test("P09.b: real worker hello and all five operation contracts compute locally", async (t) => {
  const python = await requirePython(t);
  if (!python) return;
  const base = privateDir(t, "lulu-w05-real-");
  const client = new ComputeClient({ python, directory: base, idleMs: 5_000 });
  t.after(() => client.close());
  const started = await client.start();
  assert.equal(started.ok, true, JSON.stringify(started));
  const hello = client.hello();
  assert.notEqual(hello, null);
  assert.equal(hello?.protocolMajor, 1);
  assert.deepEqual(hello?.capabilities, [...OPERATIONS]);
  assert.equal(hello?.modules["lulu.compute.worker"], "1.0.0");
  assert.equal(hello?.dependencySummary.python, "3.12.16");
  assert.equal(hello?.dependencySummary.stdlibOnly, true);
  assert.equal(hello?.limits.maxFrameBytes, 262_144);
  assert.equal(hello?.limits.taskTimeoutMs, 2_000);
  assert.equal(hello?.limits.idleExitMs, 300_000);

  const fixtures: { operation: ComputeOperation; payload: OperationInput[ComputeOperation] }[] = [
    { operation: "interest.reduce", payload: interestInput() },
    { operation: "research.plan", payload: researchInput() },
    { operation: "evidence.review", payload: evidenceInput() },
    { operation: "experience.reduce", payload: experienceInput() },
    { operation: "timing.features", payload: timingInput() },
  ];
  for (const fixture of fixtures) {
    const result = await client.submit(requestOf(fixture.operation, fixture.payload, {
      expectedVersions: { topic: 4, evidence: 7 },
    }));
    assert.equal(result.status, "ok", `${fixture.operation}: ${JSON.stringify(result)}`);
    if (result.status !== "ok") continue;
    assert.equal(result.operation, fixture.operation);
    assert.equal(result.jobId, "job-w05");
    assert.equal(result.generation, 3);
    assert.deepEqual(result.expectedVersions, { topic: 4, evidence: 7 });
    assert.deepEqual(result.usedRoots, result.payload.used_roots);
    const fallback = fallbackCompute(fixture.operation, fixture.payload);
    assert.equal(fallback.ok, true, `${fixture.operation} fallback`);
    if (fallback.ok) {
      assert.deepEqual(result.payload, fallback.payload, `${fixture.operation} must match the TS reference`);
    }
  }

  const interest = await client.submit(requestOf("interest.reduce", interestInput()));
  assert.equal(interest.status, "ok");
  if (interest.status === "ok") {
    assert.deepEqual(interest.payload, { topic_ref: "t1", suggested_stage: "tentative", used_roots: ["e7"] });
    assert.deepEqual(interest.usedRoots, ["e7"]);
  }
  const timing = await client.submit(requestOf("timing.features", timingInput()));
  assert.equal(timing.status, "ok");
  if (timing.status === "ok") {
    assert.deepEqual(timing.payload.active_windows.map((window) => window.window_ref), ["w1"]);
    assert.deepEqual(timing.payload.busy_windows.map((window) => window.window_ref), ["w2"]);
    assert.deepEqual(timing.payload.acceptance, [
      { window_ref: "w2", responded: 2, accepted: 1 },
      { window_ref: "w3", responded: 0, accepted: 0 },
    ]);
  }
  const extra = await client.submit(requestOf("interest.reduce", { ...interestInput(), extra: 1 } as unknown as InterestReduceInput));
  assert.equal(extra.status, "invalid");
  assert.equal(reasonOf(extra), "unknown_field");
  const unknown = await client.submit(requestOf("not.real" as ComputeOperation, interestInput()));
  assert.equal(unknown.status, "invalid");
  assert.equal(reasonOf(unknown), "unknown_operation");
  assert.equal(client.diagnostics().accepted, 7);
  await client.close();
});

test("P09.b: real worker idle exit, restart and host shutdown remove the child", async (t) => {
  const python = await requirePython(t);
  if (!python) return;
  const base = privateDir(t, "lulu-w05-idle-");
  const client = new ComputeClient({ python, directory: base, idleMs: 100 });
  t.after(() => client.close());
  const first = await client.submit(requestOf("interest.reduce", interestInput()));
  assert.equal(first.status, "ok");
  const firstPid = client.health().pid;
  assert.notEqual(firstPid, null);
  await waitFor(() => client.health().state === "stopped" && client.health().lastExit === "idle_exit"
    && (firstPid === null || !pidAlive(firstPid)), "idle exit and child reap");
  assert.equal(firstPid === null || pidAlive(firstPid), false, "idle child must be reaped");
  assert.equal(client.diagnostics().childStarts, 1);
  const second = await client.submit(requestOf("interest.reduce", interestInput()));
  assert.equal(second.status, "ok");
  const secondPid = client.health().pid;
  assert.notEqual(secondPid, null);
  assert.notEqual(secondPid, firstPid, "a fresh child is started after idle exit");
  assert.equal(client.diagnostics().childStarts, 2);
  const pending = client.submit(requestOf("interest.reduce", interestInput(), { deadline: Date.now() + 2_000 }));
  assert.equal((await pending).status, "ok");
  const pid = client.health().pid;
  await client.close();
  assert.equal(pid === null || pidAlive(pid), false, "host shutdown reaps the child");
  assert.equal(client.health().state, "closed");
});

test("P09.b: missing interpreter degrades to unavailable, TS fallback still computes", async (t) => {
  const base = privateDir(t, "lulu-w05-missing-");
  const missing = join(base, "no-such-python-3.12");
  const client = new ComputeClient({ python: missing, directory: base, idleMs: 50, handshakeTimeoutMs: 200 });
  t.after(() => client.close());
  const started = await client.start();
  assert.equal(started.ok, false);
  assert.equal(started.reason, "interpreter_unavailable");
  const result = await client.submit(requestOf("interest.reduce", interestInput()));
  assert.equal(result.status, "unavailable");
  assert.equal(reasonOf(result), "interpreter_unavailable");
  assert.equal(client.diagnostics().childStarts, 0);
  assert.equal(client.diagnostics().requests, 1);
  assert.equal(client.health().state, "stopped");
  const fallback = fallbackCompute("interest.reduce", interestInput());
  assert.equal(fallback.ok, true);
  if (fallback.ok) {
    assert.deepEqual(fallback.payload, { topic_ref: "t1", suggested_stage: "tentative", used_roots: ["e7"] });
  }
  const resolved = await resolveInterpreter(missing);
  assert.equal(resolved.ok, false);
  if (!resolved.ok) assert.equal(resolved.reason, "interpreter_unavailable");
  await client.close();
});

test("P09.b: an explicit non-pinned interpreter is rejected, never silently substituted", async (t) => {
  const dir = privateDir(t, "lulu-w05-version-");
  const fake = join(dir, "python3.12");
  writeFileSync(
    fake,
    "#!/bin/sh\nprintf '%s\\n' '{\"implementation\":\"cpython\",\"major\":3,\"minor\":12,\"micro\":15,\"executable\":\"fake-python-3.12.15\"}'\n",
  );
  chmodSync(fake, 0o755);
  const resolved = await resolveInterpreter(fake);
  assert.equal(resolved.ok, false);
  if (!resolved.ok) {
    assert.equal(resolved.reason, "interpreter_version_mismatch");
    assert.equal(resolved.found, "3.12.15");
  }
  const client = new ComputeClient({ python: fake, directory: dir, idleMs: 1_000 });
  t.after(() => client.close());
  const started = await client.start();
  assert.equal(started.ok, false);
  assert.equal(started.reason, "interpreter_version_mismatch");
  const result = await client.submit(requestOf("interest.reduce", interestInput()));
  assert.equal(result.status, "unavailable");
  assert.equal(reasonOf(result), "interpreter_version_mismatch");
  assert.equal(client.diagnostics().childStarts, 0);

  const saved = process.env.LULU_PYTHON;
  process.env.LULU_PYTHON = join(dir, "missing-python-override");
  try {
    const envResolved = await resolveInterpreter();
    assert.equal(envResolved.ok, false);
    if (!envResolved.ok) assert.equal(envResolved.reason, "interpreter_unavailable");
  } finally {
    if (saved === undefined) delete process.env.LULU_PYTHON;
    else process.env.LULU_PYTHON = saved;
  }
  await client.close();
});

test("P09.b: child launch uses only the allowlisted environment and a private working directory", async (t) => {
  const python = await requirePython(t);
  if (!python) return;
  const base = privateDir(t, "lulu-w05-env-");
  const probeFile = join(base, "probe.json");
  const saved = new Map<string, string | undefined>();
  const sentinels: Record<string, string> = {
    LULU_LAYER10_STORE_DIR: "/tmp/synthetic-product-database-path",
    LULU_DB_PATH: "/tmp/synthetic-product-database-path",
    LULU_MODEL_API_KEY: "synthetic-credential-value",
    WEIXIN_TOKEN: "synthetic-delivery-token",
  };
  for (const [key, value] of Object.entries(sentinels)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const fake = fakeWorker(t, "probe", { probe: probeFile });
  const client = new ComputeClient({
    python, directory: base, testEntry: fake.entry, idleMs: 5_000, handshakeTimeoutMs: 1_000,
  });
  const result = await client.submit(requestOf("interest.reduce", interestInput()));
  assert.equal(result.status, "ok");
  const probe = JSON.parse(readFileSync(probeFile, "utf8")) as { cwd: string; env: Record<string, string> };
  const envKeys = Object.keys(probe.env).filter((key) => key !== "__CF_USER_TEXT_ENCODING").sort();
  assert.deepEqual(envKeys, [...WORKER_ENV_KEYS].sort(), "host sentinels and PATH must not reach the child");
  assert.equal(realpathSync(probe.env.HOME ?? ""), realpathSync(probe.cwd));
  assert.equal(realpathSync(probe.env.TMPDIR ?? ""), realpathSync(probe.cwd));
  assert.equal(Object.hasOwn(probe.env, "LULU_LAYER10_STORE_DIR"), false);
  assert.equal(Object.hasOwn(probe.env, "LULU_DB_PATH"), false);
  assert.equal(Object.hasOwn(probe.env, "LULU_MODEL_API_KEY"), false);
  assert.equal(Object.hasOwn(probe.env, "WEIXIN_TOKEN"), false);
  assert.equal(Object.hasOwn(probe.env, "PATH"), false);
  assert.equal(probe.cwd.startsWith(realpathSync(base)), true);
  assert.equal(basename(probe.cwd).startsWith("lulu-compute-"), true);
  assert.equal(statSync(probe.cwd).mode & 0o777, 0o700, "private working directory must be mode 0700");
  assert.deepEqual(readdirSync(probe.cwd), [], "worker wrote no files in its working directory");
  await client.close();
  assert.equal(existsSync(probe.cwd), false, "private working directory is removed after shutdown");
});

test("P09.b: shipped worker audit guard blocks writes, external reads, sockets, subprocess and sqlite", async (t) => {
  const python = await requirePython(t);
  if (!python) return;
  const bundle = loadComputeBundle();
  assert.ok(bundle.ok);
  const dir = privateDir(t, "lulu-w05-guard-");
  const probeScript = join(dir, "guard-probe.py");
  const productDb = join(dir, "synthetic-product.db");
  const sentinel = join(dir, "synthetic-secret.txt");
  const outside = join(dir, "guard-output.txt");
  writeFileSync(productDb, "synthetic product database\n");
  writeFileSync(sentinel, "synthetic credential\n");
  const script = String.raw`import importlib.util, json, os, socket, sqlite3, subprocess, sys

spec = importlib.util.spec_from_file_location("lulu_worker", sys.argv[1])
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
worker._install_guard()

out = {}


def attempt(name, fn):
    try:
        fn()
        out[name] = "allowed"
    except PermissionError:
        out[name] = "blocked"
    except Exception as error:
        out[name] = "other:" + type(error).__name__


attempt("open_write", lambda: open(sys.argv[2], "w").write("x"))
attempt("open_read_outside", lambda: open(sys.argv[3], "rb").read())
attempt("socket_new", lambda: socket.socket())
attempt("socket_bind", lambda: socket.socket().bind(("127.0.0.1", 0)))
attempt("subprocess", lambda: subprocess.Popen(["/bin/true"]))
attempt("sqlite", lambda: sqlite3.connect(sys.argv[2]))
attempt("import_ftplib", lambda: __import__("ftplib"))
print(json.dumps(out))
`;
  writeFileSync(probeScript, script);
  const run = spawnSync(
    python,
    ["-I", "-S", "-B", probeScript, bundle.bundle.workerPath, outside, productDb, sentinel],
    { encoding: "utf8", env: { LANG: "C", LC_ALL: "C" }, timeout: 5_000 },
  );
  assert.equal(run.status, 0, `guard probe failed: ${run.stderr}`);
  const result = JSON.parse(run.stdout.trim()) as Record<string, string>;
  for (const [name, value] of Object.entries(result)) {
    assert.equal(value, "blocked", `${name} must be blocked by the worker audit guard`);
  }
  assert.equal(existsSync(outside), false, "the write attempt must not create a file");
});

test("P09.b: raw worker rejects extra fields, unknown operations and oversized frames with stable codes", async (t) => {
  const python = await requirePython(t);
  if (!python) return;
  const hello = encodeFrame(buildHelloRequest());
  const marker = "SYNTHETIC_W05_RAW_TOPIC";
  const extraPayload = { ...interestInput({ topic_ref: marker }), extra: 1 };
  const result = await runRaw(python, [
    hello,
    encodeFrame(rawTask({ request_id: "r1", payload: extraPayload })),
    encodeFrame(rawTask({ request_id: "r2", operation: "not.an.operation" })),
    encodeFrame(rawTask({ request_id: "r3", payload: { ...interestInput(), as_of: "not-a-number" } })),
  ]);
  assert.equal(result.lines.length, 4, result.stderr);
  assert.equal(result.lines[0]!.status, "ok");
  assert.equal(result.lines[1]!.status, "invalid");
  assert.equal(result.lines[1]!.reason, "unknown_field");
  assert.equal(result.lines[2]!.status, "invalid");
  assert.equal(result.lines[2]!.reason, "unknown_operation");
  assert.equal(result.lines[3]!.status, "invalid");
  assert.equal(result.lines[3]!.reason, "invalid_type");
  const failureKeys = [
    "protocol", "request_id", "job_id", "operation", "generation", "expected_versions", "status", "reason",
  ];
  for (const line of result.lines.slice(1)) {
    assert.deepEqual(Object.keys(line).sort(), [...failureKeys].sort(), "failures carry only stable fields");
  }
  assert.equal(JSON.stringify(result.lines.slice(1)).includes(marker), false, "no input text in failures");
  assert.equal(result.stderr.trim(), "", "no exception text or traceback on stderr");

  const oversized = await runRaw(python, [hello, "x".repeat(262_144 + 100) + "\n"]);
  assert.equal(oversized.lines.length, 2, oversized.stderr);
  assert.equal(oversized.lines[1]!.type, "error");
  assert.equal(oversized.lines[1]!.reason, "frame_too_large");
  assert.equal(oversized.stderr.trim(), "");

  const badHello = await runRaw(python, [encodeFrame({ ...buildHelloRequest(), protocol_major: 2 })]);
  assert.equal(badHello.lines.length, 1);
  assert.equal(badHello.lines[0]!.status, "invalid");
  assert.equal(badHello.lines[0]!.reason, "protocol_major_mismatch");

  const wrongProtocol = await runRaw(python, [encodeFrame({ ...buildHelloRequest(), protocol: "lulu.compute.v99" })]);
  assert.equal(wrongProtocol.lines.length, 1);
  assert.equal(wrongProtocol.lines[0]!.reason, "protocol_major_mismatch");
});

// ---------------------------------------------------------------------------
// W05 runtime assembly factory: preflight, fallback, lifecycle and diagnostics

function allOperationFixtures(): { operation: ComputeOperation; payload: OperationInput[ComputeOperation] }[] {
  return [
    { operation: "interest.reduce", payload: interestInput() },
    { operation: "research.plan", payload: researchInput() },
    { operation: "evidence.review", payload: evidenceInput() },
    { operation: "experience.reduce", payload: experienceInput() },
    { operation: "timing.features", payload: timingInput() },
  ];
}

function hostRequest(
  operation: ComputeOperation,
  payload: unknown,
  overrides: Partial<HostComputeRequest> = {},
): HostComputeRequest {
  return {
    operation, payload, jobId: "job-factory", generation: 5,
    expectedVersions: { topic: 4, evidence: 7 },
    deadline: Date.now() + 2_000,
    ...overrides,
  };
}

function fakeRuntime(
  t: TestContext,
  python: string,
  mode: FakeMode,
  options: Partial<ComputeRuntimeOptions> = {},
): ComputeRuntime {
  const fake = fakeWorker(t, mode, { marker: true });
  const runtime = new ComputeRuntime({
    python,
    directory: privateDir(t, "lulu-w05-factory-fake-"),
    idleMs: 5_000,
    taskTimeoutMs: 1_000,
    handshakeTimeoutMs: 500,
    ...options,
    clientFor: (clientOptions) => new ComputeClient({ ...clientOptions, testEntry: fake.entry }),
  });
  t.after(() => runtime.close());
  return runtime;
}

test("W05 runtime factory: real CPython 3.12.16 assembles, runs all five operations on one child, and closes", async (t) => {
  const python = await requirePython(t);
  if (!python) return;
  const base = privateDir(t, "lulu-w05-factory-");
  const runtime = await createComputeRuntime({ python, directory: base, idleMs: 5_000, fallback: "never" });
  t.after(() => runtime.close());
  const health = runtime.health();
  assert.equal(health.state, "ready");
  assert.equal(health.managedAvailable, true);
  assert.equal(health.client?.state, "ready");
  assert.deepEqual(health.capabilities, [...OPERATIONS]);
  assert.deepEqual(health.missing, []);
  for (const operation of OPERATIONS) assert.equal(runtime.available(operation), true, operation);
  const diag = runtime.diagnostics();
  assert.equal(diag.bootstrap.bundle, "ok");
  assert.equal(diag.bootstrap.interpreter, "ok");
  assert.equal(diag.bootstrap.interpreterVersion, "3.12.16");
  assert.equal(diag.bootstrap.manifestVersion, 1);
  assert.equal(diag.bootstrap.protocol, PROTOCOL);
  assert.equal(diag.bootstrap.workerSha256, PINNED_WORKER_SHA256);
  assert.equal(diag.client?.childStarts, 1);
  assert.equal(diag.client?.requests, 0);
  assert.equal(JSON.stringify(diag).includes("no-such"), false);

  for (const fixture of allOperationFixtures()) {
    const result = await runtime.port.submit(hostRequest(fixture.operation, fixture.payload));
    assert.equal(result.status, "ok", `${fixture.operation}: ${JSON.stringify(result)}`);
    assert.equal(result.source, "managed");
    assert.equal(result.operation, fixture.operation);
    assert.equal(result.jobId, "job-factory");
    assert.equal(result.generation, 5);
    assert.deepEqual(result.expectedVersions, { topic: 4, evidence: 7 });
    const fallback = fallbackCompute(fixture.operation, fixture.payload);
    assert.equal(fallback.ok, true);
    if (fallback.ok) {
      assert.deepEqual(result.payload, fallback.payload, `${fixture.operation} matches TS reference`);
      assert.deepEqual(result.usedRoots, fallback.payload.used_roots);
    }
  }
  const afterAll = runtime.diagnostics();
  assert.equal(afterAll.requests, 5);
  assert.equal(afterAll.managedRequests, 5);
  assert.equal(afterAll.managedOk, 5);
  assert.equal(afterAll.fallbackUsed, 0);
  assert.equal(afterAll.client?.childStarts, 1, "all five operations reuse the same child");
  assert.equal(runtime.health().managedAvailable, true);

  // A stale guard and invalid input are structured and never fall back.
  const stale = await runtime.port.submit(hostRequest("interest.reduce", interestInput(), { guard: () => false }));
  assert.equal(stale.status, "stale");
  assert.equal(stale.reason, "stale_generation");
  assert.equal(stale.source, "none");
  assert.equal(stale.payload, undefined);
  const invalid = await runtime.port.submit(hostRequest("interest.reduce", { ...interestInput(), extra: 1 }));
  assert.equal(invalid.status, "invalid");
  assert.equal(invalid.reason, "unknown_field");
  assert.equal(invalid.source, "none");
  assert.equal(runtime.diagnostics().managedRequests, 5, "stale/invalid requests reach no worker");

  // Diagnostics carry no prompt, payload or synthetic secret text.
  const marker = "SYNTHETIC_FACTORY_MARKER";
  const marked = await runtime.port.submit(hostRequest("interest.reduce", interestInput({ topic_ref: marker })));
  assert.equal(marked.status, "ok");
  assert.equal(JSON.stringify(runtime.diagnostics()).includes(marker), false);
  assert.equal(JSON.stringify(runtime.health()).includes(marker), false);
  assert.equal(JSON.stringify(runtime.port).includes(marker), false);

  // Structurally usable by the W08/W09 ports without an adapter cast.
  const researchPort: ResearchComputePort = runtime.port;
  const reflectionPort: ReflectionComputePort = runtime.port;
  assert.equal(researchPort.available("research.plan"), true);
  assert.equal(reflectionPort.available("experience.reduce"), true);

  const pid = runtime.health().client?.pid ?? null;
  assert.notEqual(pid, null);
  await runtime.close();
  assert.equal(runtime.health().state, "closed");
  assert.equal(runtime.health().client, null);
  assert.equal(pid === null || pidAlive(pid), false, "close reaps the child");
  for (const operation of OPERATIONS) assert.equal(runtime.available(operation), false);
  const closed = await runtime.port.submit(hostRequest("interest.reduce", interestInput()));
  assert.equal(closed.status, "unavailable");
  assert.equal(closed.reason, "closed");
  assert.equal(closed.source, "none");
  assert.equal(runtime.diagnostics().fallbackUsed, 0);
  assert.equal((await runtime.start()).reason, "closed");
});

test("W05 runtime factory: missing or mismatched interpreter never spawns; opt-in fallback covers all five operations", async (t) => {
  const base = privateDir(t, "lulu-w05-factory-missing-");
  const missing = join(base, "no-such-python-3.12");
  const degraded = await createComputeRuntime({ python: missing, directory: base, fallback: "unavailable" });
  t.after(() => degraded.close());
  const health = degraded.health();
  assert.equal(health.state, "unavailable");
  assert.equal(health.managedAvailable, false);
  assert.equal(health.client, null);
  assert.deepEqual(health.capabilities, []);
  assert.equal(degraded.available("timing.features"), true, "opt-in fallback is a usable capability");
  const degradedDiag = degraded.diagnostics();
  assert.equal(degradedDiag.bootstrap.bundle, "ok");
  assert.equal(degradedDiag.bootstrap.interpreter, "interpreter_unavailable");
  assert.equal(degradedDiag.client, null, "no managed client and therefore no child was constructed");
  assert.equal(degradedDiag.bootstrap.workerSha256, PINNED_WORKER_SHA256);

  for (const fixture of allOperationFixtures()) {
    const result = await degraded.port.submit(hostRequest(fixture.operation, fixture.payload));
    assert.equal(result.status, "ok", `${fixture.operation}: ${JSON.stringify(result)}`);
    assert.equal(result.source, "fallback");
    assert.equal(result.managedReason, "interpreter_unavailable");
    const fallback = fallbackCompute(fixture.operation, fixture.payload);
    assert.equal(fallback.ok, true);
    if (fallback.ok) {
      assert.deepEqual(result.payload, fallback.payload);
      assert.deepEqual(result.usedRoots, fallback.payload.used_roots);
    }
  }
  const afterFallback = degraded.diagnostics();
  assert.equal(afterFallback.requests, 5);
  assert.equal(afterFallback.fallbackUsed, 5);
  assert.equal(afterFallback.managedRequests, 0);
  assert.equal(afterFallback.client, null);
  assert.equal(afterFallback.lastSource, "fallback");

  // Fallback stays opt-in: without it the same environment fails closed.
  const failClosed = await createComputeRuntime({ python: missing, directory: base, fallback: "never" });
  t.after(() => failClosed.close());
  assert.equal(failClosed.available("interest.reduce"), false);
  const refused = await failClosed.port.submit(hostRequest("interest.reduce", interestInput()));
  assert.equal(refused.status, "unavailable");
  assert.equal(refused.reason, "interpreter_unavailable");
  assert.equal(refused.source, "managed");
  assert.equal(refused.payload, undefined);
  const failDiag = failClosed.diagnostics();
  assert.equal(failDiag.fallbackUsed, 0);
  assert.equal(failDiag.managedRequests, 0);
  assert.equal(failDiag.client, null);

  // A non-pinned interpreter is rejected, never silently substituted.
  const dir = privateDir(t, "lulu-w05-factory-version-");
  const fake = join(dir, "python3.12");
  writeFileSync(
    fake,
    "#!/bin/sh\nprintf '%s\\n' '{\"implementation\":\"cpython\",\"major\":3,\"minor\":12,\"micro\":15,\"executable\":\"fake-python-3.12.15\"}'\n",
  );
  chmodSync(fake, 0o755);
  const wrong = await createComputeRuntime({ python: fake, directory: dir, fallback: "unavailable" });
  t.after(() => wrong.close());
  const wrongDiag = wrong.diagnostics();
  assert.equal(wrongDiag.bootstrap.bundle, "ok");
  assert.equal(wrongDiag.bootstrap.interpreter, "interpreter_version_mismatch");
  assert.equal(wrongDiag.bootstrap.interpreterFound, "3.12.15");
  assert.equal(wrongDiag.client, null);
  const wrongResult = await wrong.port.submit(hostRequest("research.plan", researchInput()));
  assert.equal(wrongResult.status, "ok");
  assert.equal(wrongResult.source, "fallback");
  assert.equal(wrongResult.managedReason, "interpreter_version_mismatch");
});

test("W05 runtime factory: corrupt manifest or checksum is rejected before interpreter resolution or spawn", async (t) => {
  const base = privateDir(t, "lulu-w05-factory-bundle-");
  for (const reason of ["manifest_invalid", "worker_checksum_mismatch"] as const) {
    let resolveCalls = 0;
    let clientCalls = 0;
    const runtime = await createComputeRuntime({
      directory: base,
      fallback: "unavailable",
      verifyBundle: () => ({ ok: false, reason }),
      resolve: async () => {
        resolveCalls += 1;
        return { ok: true, executable: "/never/used/python3.12", version: "3.12.16" };
      },
      clientFor: () => {
        clientCalls += 1;
        throw new Error("client must not be constructed when the bundle is rejected");
      },
    });
    t.after(() => runtime.close());
    const diag = runtime.diagnostics();
    assert.equal(diag.state, "unavailable");
    assert.equal(diag.bootstrap.bundle, reason);
    assert.equal(diag.bootstrap.interpreter, "not_checked");
    assert.equal(diag.client, null);
    assert.equal(resolveCalls, 0, "the interpreter is not probed for a rejected bundle");
    assert.equal(clientCalls, 0);
    const result = await runtime.port.submit(hostRequest("interest.reduce", interestInput()));
    assert.equal(result.status, "ok");
    assert.equal(result.source, "fallback");
    assert.equal(result.managedReason, reason);
    assert.equal(resolveCalls, 0, "fallback performs no interpreter probe");
    assert.equal(clientCalls, 0, "fallback spawns nothing");
    assert.equal(runtime.diagnostics().fallbackUsed, 1);
  }

  const failClosed = await createComputeRuntime({
    directory: base,
    fallback: "never",
    verifyBundle: () => ({ ok: false, reason: "worker_checksum_mismatch" }),
  });
  t.after(() => failClosed.close());
  const refused = await failClosed.port.submit(hostRequest("interest.reduce", interestInput()));
  assert.equal(refused.status, "unavailable");
  assert.equal(refused.reason, "worker_checksum_mismatch");
  assert.equal(refused.source, "managed");
  assert.equal(refused.payload, undefined);
});

test("W05 runtime factory: handshake failure and child exit degrade once; timeout and cancellation never fall back", async (t) => {
  const python = await requirePython(t);
  if (!python) return;

  // Handshake failure: bootstrap reports unavailable, explicit submit may use fallback.
  const handshake = fakeRuntime(t, python, "handshake_timeout", {
    fallback: "unavailable", handshakeTimeoutMs: 100,
  });
  const handshakeStart = await handshake.start();
  assert.equal(handshakeStart.ok, false);
  assert.equal(handshakeStart.reason, "handshake_timeout");
  assert.equal(handshake.health().state, "unavailable");
  assert.equal(handshake.diagnostics().client, null, "failed client is disposed");
  const handshakeResult = await handshake.port.submit(hostRequest("interest.reduce", interestInput()));
  assert.equal(handshakeResult.status, "ok");
  assert.equal(handshakeResult.source, "fallback");
  assert.equal(handshakeResult.managedReason, "handshake_timeout");
  assert.equal(handshake.diagnostics().fallbackUsed, 1);
  assert.equal(handshake.diagnostics().managedRequests, 0, "bootstrap failure is not retried on submit");

  // Child exit after sending: structured unavailable when fail-closed; fallback when opted in.
  const exitClosed = fakeRuntime(t, python, "exit_once", { fallback: "never", taskTimeoutMs: 500 });
  assert.equal((await exitClosed.start()).ok, true);
  const exitRefused = await exitClosed.port.submit(hostRequest("interest.reduce", interestInput()));
  assert.equal(exitRefused.status, "unavailable");
  assert.equal(exitRefused.reason, "child_exit");
  assert.equal(exitRefused.source, "managed");
  assert.equal(exitRefused.payload, undefined);
  assert.equal(exitClosed.diagnostics().fallbackUsed, 0);
  assert.equal(exitClosed.diagnostics().managedRequests, 1, "one explicit submit, no automatic retry");

  const exitFallback = fakeRuntime(t, python, "exit_once", { fallback: "unavailable", taskTimeoutMs: 500 });
  assert.equal((await exitFallback.start()).ok, true);
  const exitRecovered = await exitFallback.port.submit(hostRequest("interest.reduce", interestInput()));
  assert.equal(exitRecovered.status, "ok");
  assert.equal(exitRecovered.source, "fallback");
  assert.equal(exitRecovered.managedReason, "child_exit");
  assert.equal(exitFallback.diagnostics().managedRequests, 1);
  assert.equal(exitFallback.diagnostics().fallbackUsed, 1);

  // Timeout: fallback must not mask it; the next explicit request may restart.
  const timeoutRuntime = fakeRuntime(t, python, "timeout_once", { fallback: "unavailable", taskTimeoutMs: 150 });
  assert.equal((await timeoutRuntime.start()).ok, true);
  const timedOut = await timeoutRuntime.port.submit(hostRequest("interest.reduce", interestInput(), {
    deadline: Date.now() + 1_000,
  }));
  assert.equal(timedOut.status, "timed_out");
  assert.equal(timedOut.reason, "task_timeout");
  assert.equal(timedOut.source, "managed");
  assert.equal(timedOut.payload, undefined);
  assert.equal(timeoutRuntime.diagnostics().fallbackUsed, 0, "timed_out is never replaced by fallback");
  const nextExplicit = await timeoutRuntime.port.submit(hostRequest("interest.reduce", interestInput()));
  assert.equal(nextExplicit.status, "ok");
  assert.equal(nextExplicit.source, "managed");
  const timeoutDiag = timeoutRuntime.diagnostics();
  assert.equal(timeoutDiag.managedRequests, 2, "only the two explicit submits");
  assert.equal(timeoutDiag.managedOk, 1);
  assert.equal(timeoutDiag.timedOut, 1);
  assert.equal(timeoutDiag.fallbackUsed, 0);
  assert.equal(timeoutDiag.client?.childStarts, 2, "the second explicit request starts a fresh child");

  // Pre-aborted and in-flight cancellation: no fallback, no replay.
  const slow = fakeRuntime(t, python, "slow", { fallback: "unavailable", taskTimeoutMs: 2_000 });
  assert.equal((await slow.start()).ok, true);
  const preAborted = new AbortController();
  preAborted.abort();
  const preCancelled = await slow.port.submit(hostRequest("interest.reduce", interestInput(), {
    signal: preAborted.signal,
  }));
  assert.equal(preCancelled.status, "unavailable");
  assert.equal(preCancelled.reason, "cancelled");
  assert.equal(preCancelled.source, "none");
  assert.equal(slow.diagnostics().managedRequests, 0);
  const controller = new AbortController();
  const pending = slow.port.submit(hostRequest("interest.reduce", interestInput(), {
    deadline: Date.now() + 3_000, signal: controller.signal,
  }));
  await waitFor(() => slow.health().client?.inFlight === true, "in-flight slow task");
  controller.abort();
  const cancelled = await pending;
  assert.equal(cancelled.status, "unavailable");
  assert.equal(cancelled.reason, "cancelled");
  assert.equal(cancelled.source, "managed");
  assert.equal(cancelled.payload, undefined);
  const slowDiag = slow.diagnostics();
  assert.equal(slowDiag.fallbackUsed, 0, "cancellation is never replaced by fallback");
  assert.equal(slowDiag.managedRequests, 1);
});

test("W05 runtime factory: idle exit keeps the assembly, an explicit submit restarts, and shutdown reaps in-flight work", async (t) => {
  const python = await requirePython(t);
  if (!python) return;
  const base = privateDir(t, "lulu-w05-factory-idle-");
  const runtime = await createComputeRuntime({ python, directory: base, idleMs: 100, fallback: "never" });
  t.after(() => runtime.close());
  const first = await runtime.port.submit(hostRequest("interest.reduce", interestInput()));
  assert.equal(first.status, "ok");
  assert.equal(first.source, "managed");
  const firstPid = runtime.health().client?.pid ?? null;
  assert.notEqual(firstPid, null);
  await waitFor(() => runtime.health().client?.state === "stopped"
    && runtime.health().client?.lastExit === "idle_exit"
    && (firstPid === null || !pidAlive(firstPid)), "factory child idle exit");
  assert.equal(runtime.health().state, "ready", "the assembly stays ready across child idle exit");
  assert.equal(runtime.health().managedAvailable, false);
  assert.equal(runtime.available("interest.reduce"), true, "a ready assembly may restart on an explicit request");

  const second = await runtime.port.submit(hostRequest("interest.reduce", interestInput()));
  assert.equal(second.status, "ok");
  assert.equal(second.source, "managed");
  const secondPid = runtime.health().client?.pid ?? null;
  assert.notEqual(secondPid, null);
  assert.notEqual(secondPid, firstPid, "the next explicit request starts a fresh child");
  const reuseDiag = runtime.diagnostics();
  assert.equal(reuseDiag.client?.childStarts, 2);
  assert.equal(reuseDiag.managedRequests, 2);
  assert.equal(reuseDiag.managedOk, 2);
  assert.equal(reuseDiag.fallbackUsed, 0);
  await runtime.close();
  assert.equal(secondPid === null || pidAlive(secondPid), false, "close reaps the reused child");

  // In-flight shutdown returns shutting_down (never fallback) and reaps the child.
  const fakeSlow = fakeWorker(t, "slow");
  const slow = await createComputeRuntime({
    python,
    directory: privateDir(t, "lulu-w05-factory-slow-"),
    idleMs: 5_000,
    taskTimeoutMs: 2_000,
    fallback: "unavailable",
    clientFor: (clientOptions) => new ComputeClient({ ...clientOptions, testEntry: fakeSlow.entry }),
  });
  t.after(() => slow.close());
  assert.equal((await slow.start()).ok, true);
  const pending = slow.port.submit(hostRequest("interest.reduce", interestInput(), {
    deadline: Date.now() + 3_000,
    jobId: "job-shutdown",
  }));
  await waitFor(() => slow.health().client?.inFlight === true, "in-flight slow task");
  const slowPid = slow.health().client?.pid ?? null;
  assert.notEqual(slowPid, null);
  await slow.close();
  const shutDown = await pending;
  assert.equal(shutDown.status, "unavailable");
  assert.equal(shutDown.reason, "shutting_down");
  assert.equal(shutDown.source, "managed");
  assert.equal(shutDown.payload, undefined);
  assert.equal(slow.diagnostics().fallbackUsed, 0, "shutdown is never replaced by fallback");
  assert.equal(slowPid === null || pidAlive(slowPid), false, "shutdown reaps the in-flight child");
  assert.equal(slow.health().state, "closed");
  const afterClose = await slow.port.submit(hostRequest("interest.reduce", interestInput()));
  assert.equal(afterClose.status, "unavailable");
  assert.equal(afterClose.reason, "closed");
});

test("W05 runtime factory: managed child keeps the allowlisted environment, private 0700 workdir and fixed launch", async (t) => {
  const python = await requirePython(t);
  if (!python) return;
  const base = privateDir(t, "lulu-w05-factory-env-");
  const probeFile = join(base, "probe.json");
  const saved = new Map<string, string | undefined>();
  const sentinels: Record<string, string> = {
    LULU_LAYER10_STORE_DIR: "/tmp/synthetic-product-database-path",
    LULU_DB_PATH: "/tmp/synthetic-product-database-path",
    LULU_MODEL_API_KEY: "synthetic-credential-value",
    WEIXIN_TOKEN: "synthetic-delivery-token",
  };
  for (const [key, value] of Object.entries(sentinels)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const fake = fakeWorker(t, "probe", { marker: true, probe: probeFile });
  const runtime = await createComputeRuntime({
    python,
    directory: base,
    idleMs: 5_000,
    handshakeTimeoutMs: 1_000,
    fallback: "never",
    clientFor: (clientOptions) => new ComputeClient({ ...clientOptions, testEntry: fake.entry }),
  });
  t.after(() => runtime.close());
  const result = await runtime.port.submit(hostRequest("interest.reduce", interestInput()));
  assert.equal(result.status, "ok");
  const probe = JSON.parse(readFileSync(probeFile, "utf8")) as { cwd: string; env: Record<string, string> };
  const envKeys = Object.keys(probe.env).filter((key) => key !== "__CF_USER_TEXT_ENCODING").sort();
  assert.deepEqual(envKeys, [...WORKER_ENV_KEYS].sort(), "factory launch passes no host env or PATH");
  for (const key of Object.keys(sentinels)) {
    assert.equal(Object.hasOwn(probe.env, key), false, `${key} must not reach the child`);
  }
  assert.equal(Object.hasOwn(probe.env, "PATH"), false);
  assert.equal(realpathSync(probe.env.HOME ?? ""), realpathSync(probe.cwd));
  assert.equal(realpathSync(probe.env.TMPDIR ?? ""), realpathSync(probe.cwd));
  assert.equal(probe.cwd.startsWith(realpathSync(base)), true);
  assert.equal(basename(probe.cwd).startsWith("lulu-compute-"), true);
  assert.equal(statSync(probe.cwd).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(probe.cwd), []);

  // The factory does not default to a test entry, shell, extra args or a
  // writable shared directory: the probe above was reached only through the
  // explicit test seam, while the production startup spec is asserted here.
  const spec = buildWorkerSpawnSpec("pinned-python", "/pinned/worker.py", "/private/workdir");
  assert.deepEqual(spec.args, ["-I", "-S", "-B", "-u", "/pinned/worker.py"]);
  assert.deepEqual(Object.keys(spec.env).sort(), [...WORKER_ENV_KEYS].sort());
  const diagnostic = JSON.stringify(runtime.diagnostics());
  for (const value of Object.values(sentinels)) {
    assert.equal(diagnostic.includes(value), false, "diagnostics never echo host secrets");
  }
  await runtime.close();
  assert.equal(existsSync(probe.cwd), false, "private workdir is removed on close");
});
