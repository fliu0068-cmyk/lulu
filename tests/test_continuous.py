import json
import re
import sys

import pytest

from mini_harness.loop import MockLLMClient, ScriptedTurn
from mini_harness.maintenance import restricted
from mini_harness.maintenance.service import Service
from mini_harness.maintenance.workspace import check
from mini_harness.types import ToolCallRequest


class Maintainer:
    max_tokens = 2048

    def __init__(self, wrong=False):
        self.requests = []
        self.wrong = wrong

    def complete(self, req):
        self.requests.append(req)
        retry = "failed_version" in str(req.messages)

        def call(name, **args):
            return ToolCallRequest(f"step{len(self.requests)}-{name}-{args['path']}", name, args)

        if req.turn_index == 1:
            calls = [call("read_file", path=f, line=1) for f in ("left.py", "right.py")]
            if not retry:
                calls.append(call("pytest", path="test_calc.py"))
        elif req.turn_index == 2:
            refs = re.findall(r"read_ref=([a-f0-9]+)", json.dumps(req.messages))
            assert len(set(refs)) == 2
            calls = [
                call(
                    "edit_file",
                    path="left.py",
                    read_ref=refs[0],
                    old_text="x=0",
                    new_text="x=1",
                )
            ]
        elif req.turn_index == 3:
            refs = re.findall(r"read_ref=([a-f0-9]+)", json.dumps(req.messages))
            calls = [
                call(
                    "edit_file",
                    path="right.py",
                    read_ref=refs[1],
                    old_text="y=0",
                    new_text="y=3" if self.wrong and not retry else "y=2",
                ),
                call("pytest", path="test_calc.py"),
            ]
        else:
            raise AssertionError("extra decision")
        return MockLLMClient([ScriptedTurn(tool_calls=calls)]).complete(req)


def make_root(tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    (root / "left.py").write_text("x=0\n")
    (root / "right.py").write_text("y=0\n")
    (root / "test_calc.py").write_text(
        "from left import x\nfrom right import y\ndef test_sum(): assert x+y==3\n"
    )
    return root


@pytest.mark.parametrize("engine", ["native", "graph"])
def test_continuous_review_and_partial_apply(tmp_path, engine):
    if engine == "graph":
        pytest.importorskip("langgraph.checkpoint.sqlite")
    root = make_root(tmp_path)
    model = Maintainer()
    s = Service(root, tmp_path / "state", model, "mock", engine=engine)
    key = s.launch("fix calc", continuous=True)
    s.pool.submit(lambda: None).result(timeout=20)
    job = s.get(key)
    assert job["status"] == "review", job.get("error")
    assert len(job["files"]) == 2 and len(model.requests) == 3
    assert job["findings"]["test_calc.py"]["failed"] == 1
    s.action(key, "test-" + job["approval"])
    s.pool.shutdown()
    assert s.get(key)["status"] == "ready"
    (root / "left.py").write_text("x=1\n")
    s.action(key, "apply")
    assert (root / "right.py").read_text() == "y=2\n"


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS profile")
def test_restricted_repair(tmp_path):
    if not restricted.available():
        pytest.skip("restricted subprocess unavailable")
    root = make_root(tmp_path)
    model = Maintainer(wrong=True)
    s = Service(root, tmp_path / "state", model, "mock")
    key = s.launch("fix calc", continuous=True, restricted=True)
    s.pool.shutdown()
    job = s.get(key)
    assert job["status"] == "ready", job.get("error")
    assert job["round"] == 1 and job["requests"] == 6
    assert len(job["previous"]["files"]) == 2
    assert (root / "left.py").read_text() == "x=0\n"
    s.action(key, "apply")
    assert (root / "right.py").read_text() == "y=2\n"


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS profile")
def test_restricted_limits(tmp_path):
    if not restricted.available():
        pytest.skip("restricted subprocess unavailable")
    root = make_root(tmp_path)
    outside = tmp_path / "unrelated"
    outside.write_text("unchanged")
    (root / "test_limits.py").write_text(f"""import pytest, socket, pathlib, subprocess
def test_limits():
    p=pathlib.Path({str(outside)!r})
    with pytest.raises(PermissionError): p.read_text()
    with pytest.raises(PermissionError): p.write_text('modified')
    with pytest.raises(PermissionError): socket.socket().bind(('127.0.0.1',0))
    with pytest.raises(PermissionError): subprocess.run(['/usr/bin/true'])
""")
    result = check(root, "test_limits.py", lambda: False, restricted=True)
    assert result["passed"] == 1, result["tail"]
    assert outside.read_text() == "unchanged"


def test_no_silent_fallback(tmp_path, monkeypatch):
    from mini_harness.maintenance import service

    monkeypatch.setattr(service, "available", lambda: False)
    model = Maintainer()
    s = Service(make_root(tmp_path), tmp_path / "state", model, "mock")
    with pytest.raises(ValueError, match="受限"):
        s.launch("fix calc", continuous=True, restricted=True)
    assert not model.requests and not s.history()
    s.pool.shutdown()


@pytest.mark.parametrize("engine", ["native", "graph"])
def test_resume_between_two_files(tmp_path, engine, monkeypatch):
    if engine == "graph":
        pytest.importorskip("langgraph.checkpoint.sqlite")
    from mini_harness.maintenance import engine as tools

    root = make_root(tmp_path)
    state = tmp_path / "state"
    model = Maintainer()
    atomic = tools.atomic
    writes = []

    def stop_after_first(path, raw, expected):
        atomic(path, raw, expected)
        writes.append(path.name)
        if len(writes) == 1:
            raise SystemExit()

    monkeypatch.setattr(tools, "atomic", stop_after_first)
    first = Service(root, state, model, "mock", engine=engine)
    key = first.launch("fix calc", continuous=True)
    first.pool.shutdown()
    assert writes == ["left.py"]
    resumed = Service(root, state, model, "mock", engine=engine)
    resumed.action(key, "resume")
    resumed.pool.shutdown()
    job = resumed.get(key)
    assert job["status"] == "review", job.get("error")
    assert writes == ["left.py", "right.py"]
    assert len(model.requests) == 3
    assert "已过期" in str(model.requests[-1].messages)
    assert (root / "left.py").read_text() == "x=0\n"


@pytest.mark.parametrize("engine", ["native", "graph"])
def test_pause_restart_after_edit(tmp_path, engine):
    if engine == "graph":
        pytest.importorskip("langgraph.checkpoint.sqlite")
    root = make_root(tmp_path)

    class Pausing(Maintainer):
        def complete(self, req):
            if req.turn_index == 2:
                s.action(s.current, "pause")
            return super().complete(req)

    model = Pausing()
    s = Service(root, tmp_path / "state", model, "mock", engine=engine)
    key = s.launch("fix calc", continuous=True)
    s.pool.shutdown()
    assert s.get(key)["status"] == "paused"
    assert (s.state / key / "work" / "left.py").read_text() == "x=1\n"
    s = Service(root, s.state, model, "mock", engine=engine)
    s.action(key, "resume")
    s.pool.shutdown()
    assert s.get(key)["status"] == "review"
    assert [r.turn_index for r in model.requests] == [1, 2, 3]
    assert len(s.get(key)["files"]) == 2


@pytest.mark.parametrize("repeat", [True, False])
def test_two_repairs(tmp_path, repeat):
    class ThreeVersions(Maintainer):
        def complete(self, req):
            out = super().complete(req)
            if req.turn_index == 3:
                out.tool_calls[0].input["new_text"] = "y=" + str(
                    {3: 3, 6: 4, 9: 3 if repeat else 2}[len(self.requests)]
                )
            return out

    s = Service(make_root(tmp_path), tmp_path / "state", ThreeVersions(), "mock")
    key = s.launch("fix calc", continuous=True)

    def wait():
        s.pool.submit(lambda: None).result(timeout=15)
        return s.get(key)

    for i in range(3):
        if i:
            s.action(key, "repair")
        job = wait()
        if i == 2 and repeat:
            assert "没有改变" in job["error"]
            break
        assert job["status"] == "review", job.get("error")
        s.action(key, "test-" + job["approval"])
        job = wait()
    s.pool.shutdown()
    assert job["round"] == 2 and job["requests"] == 9 and len(job["earlier"]) == 1
    assert job["status"] == ("blocked" if repeat else "ready")
    if not repeat:
        s.action(key, "apply")
        assert (s.root / "right.py").read_text() == "y=2\n"


def test_namespace_identity(tmp_path):
    root = make_root(tmp_path)
    path = root / "pkg" / "test"
    path.mkdir(parents=True)
    (root / "pkg" / "__init__.py").touch()
    (path / "options_test.py").write_text(
        "class Email: pass\ndef test_identity():\n from pkg.test.options_test import Email as Imported\n assert Email is Imported\n"
    )
    result = check(root, "pkg/test/options_test.py", lambda: False)
    assert result["passed"] == 1, result["tail"]


def test_receipt_formats_are_bound_to_exact_read(tmp_path):
    from mini_harness.maintenance.patches import (
        authorized_fragment,
        evidence,
        read_page,
    )

    root = make_root(tmp_path)
    path = "left.py"
    text = read_page(root, path, 1, "job0")
    header = text.splitlines()[0]
    label = header.split()[0]
    ref = label.split("=")[1]
    row = {
        "tool_name": "read_file",
        "status": "succeeded",
        "result_text": text,
        "side_effect": "idempotent",
        "args_json": json.dumps({"path": path, "line": 1}),
    }
    job = {
        "id": "job",
        "protocol": 3,
        "guided_reads": True,
        "requests": 5,
        "request_limit": 30,
        "repair_limit": 2,
        "baseline": "",
        "tests": {},
    }
    note = evidence(job, root, [row] * 7)
    assert note.count(ref) == 1
    args = {"path": path, "old_text": "x=0", "new_text": "x=1"}
    for value in (ref, label, header):
        args["read_ref"] = value
        assert authorized_fragment(root, args, [row], "job0", allow_header=True)[1] == b"x=1\n"
    for value in (header + "!", label + "0", header.replace("1-1", "1-2")):
        args["read_ref"] = value
        with pytest.raises(ValueError):
            authorized_fragment(root, args, [row], "job0", allow_header=True)
    args["read_ref"] = header
    (root / path).write_text("x=0\ny=0\n")
    with pytest.raises(ValueError):
        authorized_fragment(root, args, [row], "job0", allow_header=True)


@pytest.mark.parametrize("engine", ["native", "graph"])
def test_reserve_review_and_repair_share_limit(tmp_path, engine):
    import uuid

    if engine == "graph":
        pytest.importorskip("langgraph.checkpoint.sqlite")
    s = Service(make_root(tmp_path), tmp_path / "state", Maintainer(), "mock", engine=engine)
    key = uuid.uuid4().hex
    job = s.stage(key, "fix calc", continuous=True)
    assert job["request_limit"] == 30
    job["requests"] = 22
    s.save(job)

    def wait():
        s.pool.submit(lambda: None).result(timeout=15)
        return s.get(key)

    s.action(key, "resume")
    first = wait()
    assert first["status"] == "review" and first["requests"] == 24
    assert len(first["files"]) == 1
    s.action(key, "test-" + first["approval"])
    assert wait()["can_repair"]
    s.action(key, "repair")
    second = wait()
    assert second["status"] == "review" and second["requests"] == 27
    assert len(second["files"]) == 2
    s.action(key, "test-" + second["approval"])
    s.pool.shutdown()
    assert s.get(key)["status"] == "ready"


def test_repair_context_keeps_failed_attempt_separate():
    from mini_harness.maintenance.patches import repair_context

    previous = {
        "files": [{"path": "calc.py", "diff": "--- a/calc.py\n+++ b/calc.py\n@@ -1 +1 @@\n-x=0\n+x=2\n"}]
    }
    (record,) = repair_context(previous, [])
    assert record["original_lines"] == "x=0"
    assert record["previous_added_lines"] == 1
    assert "x=2" not in str(record)
    assert not record["modified_this_round"]
    assert repair_context(previous, ["calc.py"])[0]["modified_this_round"]


def test_thirty_request_ceiling_survives_restart(tmp_path):
    import uuid

    model = Maintainer()
    s = Service(make_root(tmp_path), tmp_path / "state", model, "mock")
    job = s.stage(uuid.uuid4().hex, "fix calc", continuous=True)
    job["requests"] = 29
    s.save(job)
    s.action(job["id"], "resume")
    s.pool.shutdown()
    assert s.get(job["id"])["requests"] == 30
    assert s.get(job["id"])["status"] == "blocked"
    assert len(model.requests) == 1


def test_failed_subtest_survives_passing_sibling_and_parent(tmp_path):
    root = make_root(tmp_path)
    (root / "test_sub.py").write_text(
        "import unittest\nclass Sample(unittest.TestCase):\n"
        " def test_items(self):\n"
        "  for n in (0, 1):\n"
        "   with self.subTest(n=n): self.assertEqual(n, 1)\n"
    )
    result = check(root, "test_sub.py", lambda: False)
    assert result["code"] == 1
    assert result["total"] == 1 and result["passed"] == 0
    assert list(result["rows"].values()) == ["failed"]


def test_unchanged_read_feedback_preserves_access_and_version(tmp_path):
    from mini_harness.maintenance.patches import authorized_fragment, compact_reread, read_page

    root = make_root(tmp_path)
    full = read_page(root, "left.py", 1, "job0")

    def receipt(text):
        return {
            "result_text": text,
            "status": "succeeded",
            "tool_name": "read_file",
            "args_json": json.dumps({"path": "left.py", "line": 1}),
        }

    short = compact_reread(full, [receipt(full)])
    assert "重复阅读" in short and "x=0" not in short
    calls = [receipt(full), receipt(short)]
    assert compact_reread(full, calls) == full
    args = {"read_ref": short.splitlines()[0], "path": "left.py", "old_text": "x=0", "new_text": "x=1"}
    with pytest.raises(ValueError):
        authorized_fragment(root, args, [receipt(short)], "job0", allow_header=True)
    assert authorized_fragment(root, args, calls, "job0", allow_header=True)[1] == b"x=1\n"
    (root / "left.py").write_text("x=0\ny=1\n")
    changed = read_page(root, "left.py", 1, "job0")
    assert compact_reread(changed, [receipt(full)]) == changed
    with pytest.raises(ValueError):
        authorized_fragment(root, args, calls, "job0", allow_header=True)
