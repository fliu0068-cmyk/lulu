"""The autonomous editor supports text without weakening receipt and replay checks."""

import json
import shutil

import pytest

from mini_harness.maintenance.patches import (
    approval,
    authorized_fragment,
    evidence,
    manifest,
    read_page,
    replace_fragment,
)
from mini_harness.maintenance.workspace import (
    changes,
    rebuild_candidate,
    source_files,
    source_target,
)
from mini_harness.migration import _digest


def test_multisource_change_replay_and_trial_evidence(tmp_path):
    base = tmp_path / "base"
    base.mkdir()
    path = "Page.java"
    (base / path).write_bytes(b"class Page { int limit = 0; }\r\n")
    work = shutil.copytree(base, tmp_path / "work")
    with pytest.raises(ValueError):
        read_page(work, path, 1, "j0")
    page = read_page(work, path, 1, "j0", multi=True)
    read = {
        "tool_name": "read_file",
        "side_effect": "idempotent",
        "status": "succeeded",
        "args_json": json.dumps({"path": path, "line": 1}),
        "result_text": page,
    }
    job = {
        "id": "j",
        "protocol": 4,
        "restricted": True,
        "guided_reads": True,
        "requests": 1,
        "baseline": manifest(base),
        "nonce": "nonce",
        "tests": {},
        "trial_checks": [
            {"path": "test_page.py", "digest": manifest(work), "passed": 1, "total": 1, "code": 0}
        ],
    }
    assert approval(job, manifest(work)) != approval({**job, "restricted": False}, manifest(work))
    current = evidence(job, work, [read])
    assert "当前版本" in current and "已过期" not in current
    args = {
        "path": path,
        "read_ref": page.split()[0].split("=")[1],
        "old_text": "limit = 0",
        "new_text": "limit = 1",
    }
    before, after = authorized_fragment(work, args, [read], "j0", multi=True)
    assert after.endswith(b"\r\n")
    (work / path).write_bytes(after)
    assert "已过期，请重新检查" in evidence(job, work, [read])
    with pytest.raises(ValueError, match="引用失效"):
        authorized_fragment(
            work, {**args, "old_text": "limit = 1", "new_text": "limit = 3"}, [read], "j0", multi=True
        )
    assert changes(base, work) == []
    candidate = shutil.copytree(base, tmp_path / "candidate")
    call = {
        "tool_name": "edit_file",
        "side_effect": "keyed-idempotent",
        "status": "succeeded",
        "args_json": json.dumps(args),
        "probe_meta_json": json.dumps({"before": _digest(before), "after": _digest(after), "version": 1}),
    }
    rebuild_candidate(candidate, [call], multi=True)
    assert manifest(candidate) == manifest(work)
    assert changes(base, candidate, multi=True)[0]["path"] == path


def test_source_boundaries(tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    for path in (
        "App.vue",
        "Page.tsx",
        "App.test.js",
        "Config.py",
        "pw.key",
        "secrets.ts",
        "vite.config.ts",
        ".env.js",
        "app.json",
    ):
        (root / path).write_text("before")
    (root / "invalid.js").write_bytes(b"x\x00")
    (tmp_path / "outside.js").write_text("before")
    (root / "link.js").symlink_to(tmp_path / "outside.js")
    (root / "hard.js").hardlink_to(tmp_path / "outside.js")
    assert {p.name for p in source_files(root)} == {"App.vue", "Page.tsx", "App.test.js"}
    for invalid in ("../outside.js", str(tmp_path / "outside.js"), "new.js", "link.js", "hard.js"):
        with pytest.raises(ValueError):
            source_target(root, invalid)
    with pytest.raises(ValueError):
        replace_fragment(root, "App.test.js", "ref", "before", "after", multi=True)
    (root / "main.py").write_text("x=0")
    with pytest.raises(SyntaxError):
        replace_fragment(root, "main.py", "ref", "x=0", "x=", multi=True)
