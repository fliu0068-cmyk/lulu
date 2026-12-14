"""Local execution of fixed logging rules and reviewed method renames."""
from __future__ import annotations

import ast
from collections.abc import Callable
import difflib
import hashlib
import json
import os
from pathlib import Path
import stat
import tempfile

from mini_harness.hooks.manager import HookManager, PreToolDecision
from mini_harness.loop import AgentHarness
from mini_harness.storage import FaultInjector, SQLiteStore
from mini_harness.tools.base import ProbeResult, ToolRegistry, ToolSpec
from mini_harness.types import LLMRequest, LLMResponse, RunSummary, TokenUsage, ToolCallRequest, canonical_json


class MigrationPaused(Exception):
    """Stopped before starting the next file. Resume the same session."""


_RULE = "logging.warn-v1"
_MAX_FILES = 2000
_MAX_BATCH = 200
_MAX_BYTES = 1_000_000
_IGNORED = {"__pycache__", "build", "dist", "venv", "node_modules", "site-packages"}


def _digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _rewrite(raw: bytes, *, locations=None) -> tuple[bytes, int]:
    """Use AST locations (UTF-8 byte offsets), preserving comments, CRLF and formatting."""
    bom = b"\xef\xbb\xbf" if raw.startswith(b"\xef\xbb\xbf") else b""
    source = raw[len(bom):]
    tree = ast.parse(source.decode("utf-8"))
    imports = {a: a.asname or "logging" for n in tree.body if isinstance(n, ast.Import)
               for a in n.names if a.name == "logging"}
    if not imports:
        return raw, 0
    names = set(imports.values())
    # Conservative file-wide exclusion: even a local shadow makes the alias ambiguous.
    for node in ast.walk(tree):
        if isinstance(node, ast.alias) and node not in imports:
            if node.name == "*":
                return raw, 0
            names.discard(node.asname or node.name.split(".")[0])
        elif isinstance(node, ast.Name) and not isinstance(node.ctx, ast.Load):
            names.discard(node.id)
        elif isinstance(node, ast.arg):
            names.discard(node.arg)
        elif isinstance(node, ast.MatchMapping):
            names.discard(node.rest)
        elif not isinstance(node, ast.alias):
            names.discard(getattr(node, "name", None))
        if (isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name)
                and node.attr in ("warning", "warn") and not isinstance(node.ctx, ast.Load)):
            names.discard(node.value.id)

    lines = source.split(b"\n")
    ends = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        fn = node.func
        if (isinstance(fn, ast.Attribute) and fn.attr == "warn"
                and isinstance(fn.value, ast.Name) and fn.value.id in names):
            ends.append((fn.end_lineno - 1, fn.end_col_offset))
    for index, end in sorted(ends, reverse=True):
        line = lines[index]
        if line[end - 4:end] != b"warn":
            return raw, 0
        lines[index] = line[:end] + b"ing" + line[end:]
    if locations is not None:
        locations.update((line+1, end-4) for line, end in ends)
    return bom + b"\n".join(lines), len(ends)


def _target(root: Path, path: str) -> Path:
    target = root / path
    if (Path(path).is_absolute() or target.suffix != ".py" or target.resolve() != target
            or not target.is_file() or target.stat().st_nlink != 1
            or target.stat().st_size > _MAX_BYTES):
        raise ValueError(f"Not a regular workspace Python source: {path}")
    return target


def _sources(workdir: Path):
    root = workdir.resolve(strict=True)
    scanned = 0
    for base, dirs, files in os.walk(root):
        dirs[:] = sorted(d for d in dirs if d not in _IGNORED and not d.startswith("."))
        for name in sorted(files):
            if name.startswith(".") or not name.endswith(".py"):
                continue
            scanned += 1
            if scanned > _MAX_FILES:
                raise ValueError(f"Select a smaller project (maximum {_MAX_FILES} Python files)")
            path = (Path(base) / name).relative_to(root).as_posix()
            try:
                target = _target(root, path)
                before = target.read_bytes()
            except (OSError, ValueError, RuntimeError):
                continue
            yield path, before


def _item(path, before, after, changes):
    diff = difflib.unified_diff(before.decode().splitlines(), after.decode().splitlines(),
                               fromfile=f"a/{path}", tofile=f"b/{path}", lineterm="")
    return dict(path=path, before_sha256=_digest(before), after_sha256=_digest(after),
                changes=changes, diff="\n".join(diff))


def plan(workdir: Path) -> list[dict]:
    """Preview only. Skip hidden, linked, oversized, unsupported and unparsable sources."""
    items = []
    for path, before in _sources(workdir):
        try:
            after, changes = _rewrite(before)
        except (SyntaxError, ValueError, RecursionError, RuntimeError):
            continue
        if changes:
            if len(items) >= _MAX_BATCH:
                raise ValueError(f"Select a smaller batch (maximum {_MAX_BATCH} migrations)")
            items.append(_item(path, before, after, changes))
    return items


class _PlanDriver:
    """Emit approved identifiers + hashes on turn one. Never send source to a model."""

    def complete(self, request: LLMRequest) -> LLMResponse:
        calls = []
        if request.turn_index == 1:
            for i, args in enumerate(json.loads(request.messages[0]["content"])):
                calls.append(ToolCallRequest(id=f"file_{i}", name="migrate_file", input=args))
        text = "" if calls else "Migration pass finished. Check individual file outcomes."
        blocks = [{"type": "tool_use", "name": c.name, "id": c.id, "input": c.input} for c in calls]
        return LLMResponse(text, calls, blocks or [{"type": "text", "text": text}],
                           "tool_use" if calls else "end_turn", TokenUsage(0, 0))


def execute(workdir: Path, store: SQLiteStore, session_id: str, items: list[dict] | None = None, *,
            fault_injector: FaultInjector | None = None, should_pause: Callable[[], bool] | None = None,
            on_progress: Callable[[], None] | None = None) -> RunSummary:
    root = workdir.resolve(strict=True)
    registry = ToolRegistry()
    hooks = HookManager()

    def probe(args, _meta):
        path = args["path"]
        try:
            digest = _digest(_target(root, path).read_bytes())
        except (OSError, ValueError, RuntimeError):
            return ProbeResult("conflict", f"{path}: missing or no longer a regular source")
        if digest == args["after_sha256"]:
            return ProbeResult("applied", f"{path}: target verified")
        if digest == args["before_sha256"]:
            return ProbeResult("not_applied", f"{path}: original verified")
        return ProbeResult("conflict", f"{path}: changed since preview")

    def preflight(call):
        if should_pause and should_pause():
            raise MigrationPaused(session_id)
        result = probe(call.input, None)
        if result.status == "conflict":
            return PreToolDecision(False, "pending_human", result.detail)
        return None

    def migrate(path, before_sha256, after_sha256, rename=None):
        target = _target(root, path)
        raw = target.read_bytes()
        if _digest(raw) == after_sha256:
            return f"{path}: already updated"
        if _digest(raw) != before_sha256:
            raise TimeoutError("File changed before execution; recheck outcome")
        if rename:
            from .semantic import apply_rename
            replacement = apply_rename(raw, **rename)
            count = len(rename["locations"])
        else:
            replacement, count = _rewrite(raw)
        if not count or _digest(replacement) != after_sha256:
            raise ValueError("The transformation no longer matches the preview")
        stream = tempfile.NamedTemporaryFile(dir=target.parent, delete=False)
        temp = Path(stream.name)
        try:
            with stream:
                stream.write(replacement)
            temp.chmod(stat.S_IMODE(target.stat().st_mode))
            # Narrow the race with external editors. This is not a filesystem CAS.
            if _digest(_target(root, path).read_bytes()) != before_sha256:
                raise TimeoutError("File changed before replacement; recheck outcome")
            os.replace(temp, target)
        finally:
            temp.unlink(missing_ok=True)
        return f"{path}: migrated {count} call(s)"

    hooks.on_pre_tool(preflight)
    if on_progress:
        hooks.on_post_tool(lambda *_: on_progress())
    registry.register(ToolSpec("migrate_file", "Upgrade logging.warn", {"type": "object"},
                               "keyed-idempotent", True, False, 30, 1), migrate, probe=probe)
    harness = AgentHarness(llm=_PlanDriver(), tools=registry, hooks=hooks, store=store, workdir=root,
                           provider_name="offline", model_name=_RULE, fault_injector=fault_injector)
    session = store.get_session(session_id)
    if session and (session["model"] != _RULE or session["workdir"] != str(root)):
        raise ValueError("Migration session does not match this workspace or rule")
    if session and store.get_latest_turn(session_id):
        return harness.resume(session_id)
    if items is None:
        raise ValueError("A new migration requires the original plan")
    if len(items) > _MAX_BATCH or len({i["path"] for i in items}) != len(items):
        raise ValueError("Invalid batch size or duplicate migration path")
    payload = canonical_json([{k: item[k] for k in ("path", "before_sha256", "after_sha256", "rename") if k in item}
                              for item in items])
    if session:
        # Interrupted between session creation and the initial user_input event.
        store.tx1_start_turn(session_id, 1, payload)
        return harness.resume(session_id)
    return harness.run(payload, session_id=session_id)
