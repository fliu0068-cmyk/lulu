#!/usr/bin/env python3
"""Lulu layer-10 managed compute worker (``lulu.compute.v1``).

Clean-room reference implementation for W05. It imports only the Python
standard library (``json``, ``os``, ``sys``, ``time``), never opens a network
socket, never touches a database, never reads a credential and never spawns a
process. The host owns the interpreter, entry point, working directory,
environment, timeouts and all business writes. Output is advice only.

The wire contract is UTF-8, one JSON frame per line. See ``README.md`` and
``manifest.json`` in this directory. No input text is ever written to stdout
or stderr except as part of a valid, bounded protocol frame; failures carry a
stable reason code only.
"""

from __future__ import annotations

import json
import os
import re
import sys
import time

PROTOCOL = "lulu.compute.v1"
PROTOCOL_MAJOR = 1
MAX_FRAME_BYTES = 262144
MODULE_ID = "lulu.compute.worker"
MODULE_VERSION = "1.0.0"
MAX_SAFE_INT = 9007199254740991
MAX_EPOCH_MS = 4102444800000
MAX_ID_CHARS = 64
MAX_DAY_CHARS = 32
HANDSHAKE_TIMEOUT_MS = 5000
TASK_TIMEOUT_MS = 2000
IDLE_EXIT_MS = 300000

SUPPORTED_OPERATIONS = (
    "interest.reduce",
    "research.plan",
    "evidence.review",
    "experience.reduce",
    "timing.features",
)
DEPENDENCY_MODULES = ("json", "os", "re", "sys", "time")

ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$")
VERSION_KEY_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")

# Bounds from the C06 contract and the W05 operation contracts.
MAX_SIGNALS = 32
MAX_CLAIMS = 8
MAX_GAPS = 8
MAX_EXCLUDED = 8
MAX_ATTEMPTS = 16
MAX_ITEMS = 16
MAX_SNIPPETS = 16
MAX_DEPENDENCIES = 16
MAX_COMPARISONS = 16
MAX_REVOCATIONS = 16
MAX_WINDOWS = 48
MAX_INVITATIONS = 64
MAX_VERSION_KEYS = 32
MAX_WINDOW_MS = 31 * 86400000

INTEREST_STAGES = ("none", "tentative", "active", "paused", "stopped", "forgotten")
INTEREST_KINDS = ("explicit", "practice", "question", "mention")
CLAIM_STATUSES = ("supported", "refuted", "unknown")
GAP_KINDS = ("primary", "independent", "recent", "counter")
ATTEMPT_OUTCOMES = ("ok", "empty", "failed", "unknown")
EVIDENCE_VERDICTS = ("supports", "refutes", "partial", "unknown")
EXPERIENCE_STAGES = ("tentative", "trial", "stable", "narrowed", "degraded", "expired")
COMPARISON_OUTCOMES = ("better", "same", "worse", "unknown")
TIMING_ACTIVITIES = ("active", "busy", "idle")

REQUEST_KEYS = frozenset(
    ("protocol", "request_id", "job_id", "operation", "generation", "expected_versions", "deadline", "payload")
)
HELLO_KEYS = frozenset(("protocol", "type", "protocol_major", "expected_capabilities", "expected_modules"))

BLOCKED_EVENTS = frozenset(
    (
        "socket.__new__",
        "socket.connect",
        "socket.bind",
        "socket.listen",
        "socket.sendto",
        "socket.sendmsg",
        "socket.getaddrinfo",
        "socket.gethostbyname",
        "socket.gethostbyaddr",
        "subprocess.Popen",
        "os.system",
        "os.exec",
        "os.spawn",
        "os.posix_spawn",
        "os.fork",
        "os.forkpty",
        "ctypes.dlopen",
        "ctypes.dlsym",
        "sqlite3.connect",
        "sqlite3.enable_load_extension",
        "urllib.Request",
        "http.client.connect",
        "ftplib.connect",
        "smtplib.connect",
        "imaplib.open",
        "poplib.open",
        "multiprocessing.reduction.ForkingPickler",
    )
)
BLOCKED_IMPORTS = frozenset(
    (
        "socket",
        "ssl",
        "http",
        "urllib",
        "ftplib",
        "smtplib",
        "imaplib",
        "poplib",
        "telnetlib",
        "subprocess",
        "ctypes",
        "sqlite3",
        "shelve",
        "dbm",
        "asyncio",
        "selectors",
        "multiprocessing",
        "threading",
        "webbrowser",
        "pickle",
    )
)

_READ_ROOTS = tuple(
    root
    for root in (
        os.path.realpath(getattr(sys, "prefix", "") or ""),
        os.path.realpath(getattr(sys, "base_prefix", "") or ""),
    )
    if root
)
_READ_FILES = frozenset((os.path.realpath(__file__),))


class PayloadError(Exception):
    """A stable, input-free contract failure."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


class FrameTooLarge(Exception):
    pass


class InvalidFrame(Exception):
    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


def _install_guard() -> None:
    """Best-effort in-process fence; the OS sandbox is verified separately."""

    def hook(event: str, args: tuple) -> None:
        if event in BLOCKED_EVENTS:
            raise PermissionError("compute.capability_blocked")
        if event == "import":
            name = args[0] if args else ""
            top = str(name).split(".")[0]
            if top in BLOCKED_IMPORTS:
                raise PermissionError("compute.import_blocked")
        if event == "open":
            path, mode, flags = args
            if isinstance(path, int):
                return
            try:
                text = os.fsdecode(path)
            except Exception:
                raise PermissionError("compute.path_blocked")
            writable = False
            if mode is not None:
                writable = any(ch in str(mode) for ch in "wax+")
            else:
                # os.open: flags 0 means O_RDONLY on POSIX. Anything else is
                # refused because the worker never opens file descriptors.
                writable = flags != 0
            if writable:
                raise PermissionError("compute.write_blocked")
            real = os.path.realpath(text)
            if real in _READ_FILES:
                return
            for root in _READ_ROOTS:
                if real == root or real.startswith(root + os.sep):
                    return
            raise PermissionError("compute.path_blocked")

    sys.addaudithook(hook)


def _is_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _obj(value: object, keys: tuple[str, ...]) -> dict:
    if not isinstance(value, dict):
        raise PayloadError("invalid_type")
    got = set(value.keys())
    want = set(keys)
    if got - want:
        raise PayloadError("unknown_field")
    if want - got:
        raise PayloadError("missing_field")
    return value


def _list(value: object, limit: int) -> list:
    if not isinstance(value, list):
        raise PayloadError("invalid_type")
    if len(value) > limit:
        raise PayloadError("limit_exceeded")
    return value


def _int(value: object, low: int, high: int) -> int:
    if not _is_int(value):
        raise PayloadError("invalid_type")
    if value < low or value > high:  # type: ignore[operator]
        raise PayloadError("invalid_value")
    return value


def _bool(value: object) -> bool:
    if not isinstance(value, bool):
        raise PayloadError("invalid_type")
    return value


def _id(value: object, max_chars: int = MAX_ID_CHARS) -> str:
    if not isinstance(value, str):
        raise PayloadError("invalid_type")
    if not value or len(value) > max_chars or ID_RE.match(value) is None:  # type: ignore[union-attr]
        raise PayloadError("invalid_value")
    return value


def _enum(value: object, allowed: tuple[str, ...]) -> str:
    if not isinstance(value, str):
        raise PayloadError("invalid_type")
    if value not in allowed:
        raise PayloadError("invalid_value")
    return value


def _epoch(value: object) -> int:
    return _int(value, 0, MAX_EPOCH_MS)


def _versions(value: object) -> dict:
    if not isinstance(value, dict):
        raise PayloadError("invalid_type")
    if len(value) > MAX_VERSION_KEYS:
        raise PayloadError("limit_exceeded")
    out = {}
    for key, version in value.items():
        if not isinstance(key, str) or VERSION_KEY_RE.match(key) is None:  # type: ignore[union-attr]
            raise PayloadError("invalid_value")
        out[key] = _int(version, 0, MAX_SAFE_INT)
    return out


def _unique_refs(items: list, field: str, reason: str = "invalid_value") -> set:
    seen = set()
    for item in items:
        ref = item[field]
        if ref in seen:
            raise PayloadError(reason)
        seen.add(ref)
    return seen


# ---------------------------------------------------------------------------
# Payload validation (exact fields, bounded items, opaque ids only)


def _validate_interest(payload: object) -> dict:
    p = _obj(payload, ("as_of", "topic_ref", "stage", "signals"))
    _epoch(p["as_of"])
    _id(p["topic_ref"])
    _enum(p["stage"], INTEREST_STAGES)
    signals = _list(p["signals"], MAX_SIGNALS)
    for signal in signals:
        s = _obj(signal, ("root", "kind", "day"))
        _id(s["root"])
        _enum(s["kind"], INTEREST_KINDS)
        _id(s["day"], MAX_DAY_CHARS)
    return p


def _validate_research(payload: object) -> dict:
    p = _obj(
        payload,
        ("as_of", "question_ref", "claims", "gaps", "excluded", "attempts", "remaining_budget"),
    )
    _epoch(p["as_of"])
    _id(p["question_ref"])
    claims = _list(p["claims"], MAX_CLAIMS)
    for claim in claims:
        c = _obj(claim, ("claim_ref", "status"))
        _id(c["claim_ref"])
        _enum(c["status"], CLAIM_STATUSES)
    claim_refs = _unique_refs(claims, "claim_ref")
    gaps = _list(p["gaps"], MAX_GAPS)
    for gap in gaps:
        g = _obj(gap, ("gap_ref", "claim_ref", "kind"))
        _id(g["gap_ref"])
        _id(g["claim_ref"])
        _enum(g["kind"], GAP_KINDS)
        if g["claim_ref"] not in claim_refs:
            raise PayloadError("unknown_reference")
    _unique_refs(gaps, "gap_ref")
    excluded = _list(p["excluded"], MAX_EXCLUDED)
    for ref in excluded:
        _id(ref)
    if len(set(excluded)) != len(excluded):
        raise PayloadError("invalid_value")
    attempts = _list(p["attempts"], MAX_ATTEMPTS)
    for attempt in attempts:
        a = _obj(attempt, ("tool_ref", "target_ref", "outcome"))
        _id(a["tool_ref"])
        _id(a["target_ref"])
        _enum(a["outcome"], ATTEMPT_OUTCOMES)
    budget = _obj(p["remaining_budget"], ("external_read", "research_model"))
    _int(budget["external_read"], 0, 1000000)
    _int(budget["research_model"], 0, 1000000)
    return p


def _validate_evidence(payload: object) -> dict:
    p = _obj(payload, ("as_of", "claim_ref", "items", "snippets", "dependencies"))
    _epoch(p["as_of"])
    _id(p["claim_ref"])
    items = _list(p["items"], MAX_ITEMS)
    for item in items:
        i = _obj(item, ("item_ref", "snippet_ref", "verdict"))
        _id(i["item_ref"])
        _id(i["snippet_ref"])
        _enum(i["verdict"], EVIDENCE_VERDICTS)
    _unique_refs(items, "item_ref")
    snippets = _list(p["snippets"], MAX_SNIPPETS)
    for snippet in snippets:
        s = _obj(snippet, ("snippet_ref", "found", "aligned"))
        _id(s["snippet_ref"])
        _bool(s["found"])
        _bool(s["aligned"])
    _unique_refs(snippets, "snippet_ref")
    dependencies = _list(p["dependencies"], MAX_DEPENDENCIES)
    for dependency in dependencies:
        d = _obj(dependency, ("dependency_ref", "available"))
        _id(d["dependency_ref"])
        _bool(d["available"])
    _unique_refs(dependencies, "dependency_ref")
    return p


def _validate_experience(payload: object) -> dict:
    p = _obj(
        payload,
        ("as_of", "experience_ref", "version", "current_stage", "scope_ref", "comparisons", "revocations"),
    )
    _epoch(p["as_of"])
    _id(p["experience_ref"])
    _int(p["version"], 0, MAX_SAFE_INT)
    _enum(p["current_stage"], EXPERIENCE_STAGES)
    _id(p["scope_ref"])
    comparisons = _list(p["comparisons"], MAX_COMPARISONS)
    for comparison in comparisons:
        c = _obj(comparison, ("task_ref", "comparable", "baseline_ref", "outcome"))
        _id(c["task_ref"])
        _bool(c["comparable"])
        if c["baseline_ref"] is not None:
            _id(c["baseline_ref"])
        _enum(c["outcome"], COMPARISON_OUTCOMES)
    _unique_refs(comparisons, "task_ref")
    revocations = _list(p["revocations"], MAX_REVOCATIONS)
    for ref in revocations:
        _id(ref)
    if len(set(revocations)) != len(revocations):
        raise PayloadError("invalid_value")
    return p


def _validate_timing(payload: object) -> dict:
    p = _obj(payload, ("as_of", "windows", "invitations"))
    _epoch(p["as_of"])
    windows = _list(p["windows"], MAX_WINDOWS)
    for window in windows:
        w = _obj(window, ("window_ref", "start", "end", "activity"))
        _id(w["window_ref"])
        start = _epoch(w["start"])
        end = _epoch(w["end"])
        if start >= end:
            raise PayloadError("invalid_value")
        if end - start > MAX_WINDOW_MS:
            raise PayloadError("limit_exceeded")
        _enum(w["activity"], TIMING_ACTIVITIES)
    window_refs = _unique_refs(windows, "window_ref")
    invitations = _list(p["invitations"], MAX_INVITATIONS)
    for invitation in invitations:
        i = _obj(invitation, ("invite_ref", "window_ref", "responded", "accepted"))
        _id(i["invite_ref"])
        _id(i["window_ref"])
        responded = _bool(i["responded"])
        accepted = _bool(i["accepted"])
        if i["window_ref"] not in window_refs:
            raise PayloadError("unknown_reference")
        if accepted and not responded:
            raise PayloadError("invalid_value")
    _unique_refs(invitations, "invite_ref")
    return p


_VALIDATORS = {
    "interest.reduce": _validate_interest,
    "research.plan": _validate_research,
    "evidence.review": _validate_evidence,
    "experience.reduce": _validate_experience,
    "timing.features": _validate_timing,
}


def _supplied_roots(operation: str, payload: dict) -> set:
    if operation == "interest.reduce":
        return {signal["root"] for signal in payload["signals"]}
    if operation == "evidence.review":
        return {snippet["snippet_ref"] for snippet in payload["snippets"]}
    if operation == "experience.reduce":
        return {comparison["task_ref"] for comparison in payload["comparisons"]}
    if operation == "timing.features":
        return {window["window_ref"] for window in payload["windows"]}
    return set()


# ---------------------------------------------------------------------------
# Clean-room pure reference calculations (advice only; no authority)


def _interest_reduce(p: dict) -> dict:
    deduped = set()
    roots = set()
    for signal in p["signals"]:
        key = (signal["root"], signal["kind"], signal["day"])
        if key in deduped:
            continue
        deduped.add(key)
        roots.add(signal["root"])
    non_mention = {s["root"] for s in p["signals"] if s["kind"] in ("explicit", "practice", "question")}
    explicit = {s["root"] for s in p["signals"] if s["kind"] == "explicit"}
    stage = p["stage"]
    if stage in ("paused", "stopped", "forgotten"):
        suggested = stage
    elif not p["signals"]:
        suggested = stage
    elif stage == "none":
        suggested = "tentative" if (explicit or len(non_mention) >= 2) else "none"
    elif stage == "tentative":
        suggested = "active" if (len(non_mention) >= 2 or (explicit and len(roots) >= 2)) else "tentative"
    else:
        suggested = "active"
    return {"topic_ref": p["topic_ref"], "suggested_stage": suggested, "used_roots": sorted(roots)}


def _research_plan(p: dict) -> dict:
    if p["remaining_budget"]["external_read"] <= 0:
        return {
            "question_ref": p["question_ref"],
            "action": "pause",
            "gap_ref": None,
            "target_ref": None,
            "expected_gain": "none",
            "exit_condition": "budget_exhausted",
            "used_roots": [],
        }
    if p["remaining_budget"]["research_model"] <= 0:
        return {
            "question_ref": p["question_ref"],
            "action": "pause",
            "gap_ref": None,
            "target_ref": None,
            "expected_gain": "none",
            "exit_condition": "budget_unavailable",
            "used_roots": [],
        }
    excluded = set(p["excluded"])
    failed: dict[str, int] = {}
    for attempt in p["attempts"]:
        if attempt["outcome"] in ("failed", "unknown"):
            failed[attempt["target_ref"]] = failed.get(attempt["target_ref"], 0) + 1
    status = {claim["claim_ref"]: claim["status"] for claim in p["claims"]}
    gain_by_kind = {
        "primary": "new_primary",
        "independent": "independent_confirmation",
        "recent": "recent_update",
        "counter": "counter_evidence",
    }
    for gap in p["gaps"]:
        if gap["claim_ref"] in excluded or status[gap["claim_ref"]] == "refuted":
            continue
        if failed.get(gap["gap_ref"], 0) >= 2:
            continue
        return {
            "question_ref": p["question_ref"],
            "action": "read" if gap["kind"] == "primary" else "search",
            "gap_ref": gap["gap_ref"],
            "target_ref": gap["gap_ref"],
            "expected_gain": gain_by_kind[gap["kind"]],
            "exit_condition": "claim_supported" if gap["kind"] == "primary" else "gap_closed",
            "used_roots": [],
        }
    return {
        "question_ref": p["question_ref"],
        "action": "stop",
        "gap_ref": None,
        "target_ref": None,
        "expected_gain": "none",
        "exit_condition": "gaps_exhausted",
        "used_roots": [],
    }


def _evidence_review(p: dict) -> dict:
    snippets = {snippet["snippet_ref"]: snippet for snippet in p["snippets"]}
    dependencies_ok = all(dependency["available"] for dependency in p["dependencies"])
    item_verdicts = []
    used = set()
    for item in p["items"]:
        snippet = snippets.get(item["snippet_ref"])
        verdict = item["verdict"]
        if not dependencies_ok or snippet is None or not snippet["found"] or not snippet["aligned"]:
            verdict = "unknown"
        item_verdicts.append({"item_ref": item["item_ref"], "verdict": verdict})
        if verdict != "unknown" and snippet is not None:
            used.add(item["snippet_ref"])
    if any(entry["verdict"] == "refutes" for entry in item_verdicts):
        overall = "refutes"
    elif not dependencies_ok:
        overall = "unknown"
    else:
        supporting_snippets = {
            item["snippet_ref"]
            for item, entry in zip(p["items"], item_verdicts)
            if entry["verdict"] == "supports"
        }
        if len(supporting_snippets) >= 2:
            overall = "supports"
        elif any(entry["verdict"] in ("supports", "partial") for entry in item_verdicts):
            overall = "partial"
        else:
            overall = "unknown"
    return {
        "claim_ref": p["claim_ref"],
        "verdict": overall,
        "item_verdicts": item_verdicts,
        "used_roots": sorted(used),
    }


def _experience_reduce(p: dict) -> dict:
    stage = p["current_stage"]
    if stage == "expired":
        return {
            "experience_ref": p["experience_ref"],
            "suggested_stage": "expired",
            "reason": "expired",
            "used_roots": [],
        }
    if p["revocations"]:
        return {
            "experience_ref": p["experience_ref"],
            "suggested_stage": "degraded",
            "reason": "basis_revoked",
            "used_roots": [],
        }
    comparisons = [c for c in p["comparisons"] if c["comparable"] and c["baseline_ref"] is not None]
    used = sorted({c["task_ref"] for c in comparisons})
    if not comparisons:
        return {
            "experience_ref": p["experience_ref"],
            "suggested_stage": stage,
            "reason": "no_comparable_baseline",
            "used_roots": [],
        }
    better = sum(1 for c in comparisons if c["outcome"] == "better")
    worse = sum(1 for c in comparisons if c["outcome"] == "worse")
    if better == 0 and worse > 0:
        suggested, reason = "degraded", "degraded"
    elif better > 0 and worse > 0:
        suggested, reason = stage, "conflicting"
    elif better >= 2:
        if stage in ("tentative", "trial", "stable"):
            suggested, reason = "stable", "confirmed"
        else:
            suggested, reason = stage, "kept"
    elif better == 1:
        if stage == "tentative":
            suggested, reason = "trial", "confirmed"
        else:
            suggested, reason = stage, "kept"
    else:
        suggested = stage
        reason = "insufficient_comparisons" if len(comparisons) < 2 else "kept"
    return {
        "experience_ref": p["experience_ref"],
        "suggested_stage": suggested,
        "reason": reason,
        "used_roots": used,
    }


def _timing_features(p: dict) -> dict:
    active = sorted(
        (w for w in p["windows"] if w["activity"] == "active"),
        key=lambda w: (w["start"], w["window_ref"]),
    )
    busy = sorted(
        (w for w in p["windows"] if w["activity"] == "busy"),
        key=lambda w: (w["start"], w["window_ref"]),
    )
    grouped: dict[str, dict] = {}
    for invitation in p["invitations"]:
        entry = grouped.setdefault(invitation["window_ref"], {"responded": 0, "accepted": 0})
        if invitation["responded"]:
            entry["responded"] += 1
            if invitation["accepted"]:
                entry["accepted"] += 1
    acceptance = [
        {"window_ref": ref, "responded": grouped[ref]["responded"], "accepted": grouped[ref]["accepted"]}
        for ref in sorted(grouped)
    ]

    def window_view(window: dict) -> dict:
        return {"window_ref": window["window_ref"], "start": window["start"], "end": window["end"]}

    used = sorted(
        {w["window_ref"] for w in active}
        | {w["window_ref"] for w in busy}
        | {w["window_ref"] for w in p["windows"] if w["window_ref"] in grouped}
    )
    return {
        "as_of": p["as_of"],
        "active_windows": [window_view(w) for w in active],
        "busy_windows": [window_view(w) for w in busy],
        "acceptance": acceptance,
        "used_roots": used,
    }


_HANDLERS = {
    "interest.reduce": _interest_reduce,
    "research.plan": _research_plan,
    "evidence.review": _evidence_review,
    "experience.reduce": _experience_reduce,
    "timing.features": _timing_features,
}


# ---------------------------------------------------------------------------
# Frames


def _encode(frame: dict) -> bytes:
    return (json.dumps(frame, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


def _write(frame: dict) -> None:
    data = _encode(frame)
    if len(data) > MAX_FRAME_BYTES:
        # Never emit an oversized frame. The caller turns this into a stable
        # output_too_large failure when a frame was already in flight.
        raise FrameTooLarge()
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


def _error_frame(reason: str) -> dict:
    return {"protocol": PROTOCOL, "type": "error", "status": "invalid", "reason": reason}


def _read_line() -> bytes | None:
    # readline(size) is bounded; a line without a newline at the limit means
    # the frame is at least size bytes, so anything over the cap is rejected
    # before buffering an unbounded amount of stdin.
    line = sys.stdin.buffer.readline(MAX_FRAME_BYTES + 1)
    if not line:
        return None
    if len(line) > MAX_FRAME_BYTES:
        raise FrameTooLarge()
    if not line.endswith(b"\n"):
        raise InvalidFrame("invalid_frame")
    return line


def _parse_frame(line: bytes) -> dict:
    try:
        text = line.decode("utf-8")
    except UnicodeDecodeError:
        raise InvalidFrame("invalid_frame")
    try:
        frame = json.loads(text)
    except (ValueError, RecursionError):
        raise InvalidFrame("invalid_frame")
    if not isinstance(frame, dict):
        raise InvalidFrame("invalid_frame")
    return frame


def _protocol_problem(value: object) -> str | None:
    if not isinstance(value, str):
        return "invalid_type"
    if value == PROTOCOL:
        return None
    if value.startswith("lulu.compute."):
        return "protocol_major_mismatch"
    return "protocol_mismatch"


def _hello_response(frame: dict) -> tuple[dict, bool]:
    problem = _protocol_problem(frame.get("protocol"))
    if problem is not None:
        return {"protocol": PROTOCOL, "type": "hello", "status": "invalid", "reason": problem}, False
    if frame.get("type") != "hello":
        return {"protocol": PROTOCOL, "type": "hello", "status": "invalid", "reason": "hello_required"}, False
    keys = set(frame.keys())
    if keys - HELLO_KEYS:
        return {"protocol": PROTOCOL, "type": "hello", "status": "invalid", "reason": "unknown_field"}, False
    if HELLO_KEYS - keys:
        return {"protocol": PROTOCOL, "type": "hello", "status": "invalid", "reason": "missing_field"}, False
    major = frame.get("protocol_major")
    if not _is_int(major):
        return {"protocol": PROTOCOL, "type": "hello", "status": "invalid", "reason": "invalid_type"}, False
    if major != PROTOCOL_MAJOR:
        return {"protocol": PROTOCOL, "type": "hello", "status": "invalid", "reason": "protocol_major_mismatch"}, False
    expected = frame.get("expected_capabilities")
    if not isinstance(expected, list) or len(expected) > len(SUPPORTED_OPERATIONS):
        return {"protocol": PROTOCOL, "type": "hello", "status": "invalid", "reason": "invalid_type"}, False
    for capability in expected:
        if not isinstance(capability, str):
            return {"protocol": PROTOCOL, "type": "hello", "status": "invalid", "reason": "invalid_type"}, False
        if capability not in SUPPORTED_OPERATIONS:
            return {"protocol": PROTOCOL, "type": "hello", "status": "invalid", "reason": "unknown_operation"}, False
    if len(set(expected)) != len(expected):
        return {"protocol": PROTOCOL, "type": "hello", "status": "invalid", "reason": "invalid_value"}, False
    modules = frame.get("expected_modules")
    if not isinstance(modules, dict) or len(modules) > 8:
        return {"protocol": PROTOCOL, "type": "hello", "status": "invalid", "reason": "invalid_type"}, False
    for name, version in modules.items():
        if not isinstance(name, str) or not isinstance(version, str):
            return {"protocol": PROTOCOL, "type": "hello", "status": "invalid", "reason": "invalid_type"}, False
    response = {
        "protocol": PROTOCOL,
        "type": "hello",
        "status": "ok",
        "protocol_major": PROTOCOL_MAJOR,
        "capabilities": list(SUPPORTED_OPERATIONS),
        "modules": {MODULE_ID: MODULE_VERSION},
        "dependency_summary": {
            "python": "%d.%d.%d" % (sys.version_info[0], sys.version_info[1], sys.version_info[2]),
            "stdlib_only": True,
            "modules": list(DEPENDENCY_MODULES),
        },
        "limits": {
            "max_frame_bytes": MAX_FRAME_BYTES,
            "task_timeout_ms": TASK_TIMEOUT_MS,
            "idle_exit_ms": IDLE_EXIT_MS,
        },
    }
    return response, True


def _failure(base: dict, status: str, reason: str) -> dict:
    out = dict(base)
    out["status"] = status
    out["reason"] = reason
    return out


def _task_response(frame: dict, seen: set) -> dict:
    problem = _protocol_problem(frame.get("protocol"))
    if problem is not None:
        raise InvalidFrame(problem)
    request_id = frame.get("request_id")
    job_id = frame.get("job_id")
    operation = frame.get("operation")
    generation = frame.get("generation")
    expected_versions = frame.get("expected_versions")
    if (
        not isinstance(request_id, str)
        or not isinstance(job_id, str)
        or not isinstance(operation, str)
        or not _is_int(generation)
        or not isinstance(expected_versions, dict)
    ):
        raise InvalidFrame("invalid_frame")
    base = {
        "protocol": PROTOCOL,
        "request_id": request_id,
        "job_id": job_id,
        "operation": operation,
        "generation": generation,
        "expected_versions": expected_versions,
    }
    try:
        _id(request_id)
        _id(job_id)
        _int(generation, 0, MAX_SAFE_INT)
        versions = _versions(expected_versions)
    except PayloadError as error:
        raise InvalidFrame("invalid_frame") from error
    base["expected_versions"] = versions
    keys = set(frame.keys())
    if keys - REQUEST_KEYS:
        return _failure(base, "invalid", "unknown_field")
    if REQUEST_KEYS - keys:
        return _failure(base, "invalid", "missing_field")
    deadline = _int(frame["deadline"], 0, MAX_EPOCH_MS)
    if request_id in seen:
        return _failure(base, "invalid", "duplicate_request")
    seen.add(request_id)
    if operation not in SUPPORTED_OPERATIONS:
        return _failure(base, "invalid", "unknown_operation")
    if int(time.time() * 1000) > deadline:
        return _failure(base, "timed_out", "deadline_exceeded")
    try:
        payload = _VALIDATORS[operation](frame["payload"])
    except PayloadError as error:
        return _failure(base, "invalid", error.reason)
    output = _HANDLERS[operation](payload)
    used = output.get("used_roots")
    if not isinstance(used, list) or len(set(used)) != len(used) or not set(used) <= _supplied_roots(operation, payload):
        return _failure(base, "invalid", "used_roots_invalid")
    result = dict(base)
    result["status"] = "ok"
    result["payload"] = output
    return result


def _safe_frame(event: str, response: dict) -> bool:
    """Write a response; return False when the frame exceeded the cap."""

    try:
        encoded = _encode(response)
    except (TypeError, ValueError):
        return False
    if len(encoded) > MAX_FRAME_BYTES:
        return False
    try:
        sys.stdout.buffer.write(encoded)
        sys.stdout.buffer.flush()
    except (BrokenPipeError, OSError):
        return False
    return True


def main() -> int:
    _install_guard()
    started = time.monotonic()
    hello_done = False
    seen: set = set()
    outcome = 0
    try:
        while True:
            try:
                line = _read_line()
            except FrameTooLarge:
                _safe_frame("frame_too_large", _error_frame("frame_too_large"))
                outcome = 2
                break
            except InvalidFrame:
                _safe_frame("invalid_frame", _error_frame("invalid_frame"))
                outcome = 2
                break
            if line is None:
                break
            try:
                frame = _parse_frame(line)
            except InvalidFrame as error:
                _safe_frame("invalid_frame", _error_frame(error.reason))
                outcome = 2
                break
            if not hello_done:
                if frame.get("type") != "hello":
                    _safe_frame("hello_required", _error_frame("hello_required"))
                    outcome = 2
                    break
                response, ok = _hello_response(frame)
                if not _safe_frame("hello", response):
                    break
                if not ok:
                    break
                hello_done = True
                continue
            try:
                response = _task_response(frame, seen)
            except InvalidFrame as error:
                _safe_frame("invalid_frame", _error_frame(error.reason))
                outcome = 2
                break
            if not _safe_frame("task", response):
                _safe_frame("task", _error_frame("output_too_large"))
                outcome = 2
                break
        return outcome
    except BaseException as error:  # noqa: BLE001 - never print the message or input
        elapsed = int((time.monotonic() - started) * 1000)
        try:
            sys.stderr.write(
                "compute.worker fatal class=%s duration_ms=%d\n" % (type(error).__name__, elapsed)
            )
            sys.stderr.flush()
        except Exception:
            pass
        _safe_frame("internal_error", _error_frame("internal_error"))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
