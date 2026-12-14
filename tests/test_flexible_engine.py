"""Protocol 4 uses the existing execution ledger without requiring a failing baseline."""

import json
import re
import shutil

import pytest

from mini_harness.loop import MockLLMClient, ScriptedTurn
from mini_harness.maintenance import engine, restricted
from mini_harness.maintenance.patches import manifest
from mini_harness.types import ToolCallRequest


def run_job(folder, model, kind="native", sandboxed=False):
    base = folder / "base"
    shutil.copytree(base, folder / "work")
    job = {
        "id": "demo",
        "goal": "update",
        "protocol": 4,
        "engine": kind,
        "restricted": sandboxed,
        "tests": {},
        "baseline": manifest(base),
        "requests": 0,
        "model": "mock",
    }

    def tested(path, result):
        job["tests"][path] = result["code"]

    def reserve():
        job["requests"] += 1

    result = engine.execute(folder, job, model, lambda *event: None, lambda: False, tested, reserve)
    return job, result.status


class Editor:
    def __init__(self, path):
        self.path = path

    def complete(self, req):
        step = req.turn_index

        def call(name, **args):
            return ToolCallRequest(f"{name}-{step}", name, args)

        def edit(old, new):
            refs = re.findall(r"read_ref=([0-9a-f]+)", json.dumps(req.messages))
            return call("edit_file", path=self.path, read_ref=refs[-1], old_text=old, new_text=new)

        read = call("read_file", path=self.path, line=1)
        test = call("pytest", path="test_calc.py")
        calls = []
        if self.path.endswith(".java"):
            if step == 1:
                calls = [call("glob", pattern="*.java"), call("search", pattern="class App"), read]
            elif step == 2:
                calls = [edit("x=0", "x=1")]
        elif step == 1:
            calls = [read, test]
        elif step == 2:
            calls = [edit("x=0", "x=1"), test]
        elif step == 3:
            assert "候选试跑" in str(req.messages)
            calls = [read]
        elif step == 4:
            calls = [edit("x=1", "x=2"), test]
        elif step == 5:
            assert "已过期" in str(req.messages)
        return MockLLMClient([ScriptedTurn(text="" if calls else "完成", tool_calls=calls)]).complete(req)


def test_java_edit_without_test(tmp_path):
    base = tmp_path / "base"
    base.mkdir()
    (base / "App.java").write_text("class App { int x=0; }")
    job, status = run_job(tmp_path, Editor("App.java"))
    assert status == "completed" and not job["tests"]
    assert (tmp_path / "work" / "App.java").read_text() == "class App { int x=1; }"
    assert "x=0" in (base / "App.java").read_text()


@pytest.mark.parametrize("kind", ["native", "graph"])
def test_trial_feedback_allows_revision(tmp_path, kind):
    if kind == "graph":
        pytest.importorskip("langgraph.checkpoint.sqlite")
    if not restricted.available():
        pytest.skip("requires macOS restricted runner")
    base = tmp_path / "base"
    base.mkdir()
    (base / "calc.py").write_text("x=0\n")
    (base / "test_calc.py").write_text("from calc import x\ndef test_x(): assert x != 1\n")
    job, status = run_job(tmp_path, Editor("calc.py"), kind, True)
    assert status == "completed" and job["tests"] == {"test_calc.py": 0}
    first, second = job["trial_checks"]
    assert (first["code"], second["code"]) == (1, 0)
    assert first["digest"] != second["digest"] == manifest(tmp_path / "work")


def test_without_sandbox_defers_to_review(tmp_path):
    base = tmp_path / "base"
    base.mkdir()
    (base / "calc.py").write_text("x=0\n")
    (base / "test_calc.py").write_text("from calc import x\ndef test_x(): assert x != 1\n")
    job, status = run_job(tmp_path, Editor("calc.py"))
    assert status == "candidate" and "trial_checks" not in job
    assert job["requests"] == 2 and (tmp_path / "work" / "calc.py").read_text() == "x=1\n"
