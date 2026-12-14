import json
import re

import pytest

from mini_harness.loop import MockLLMClient, ScriptedTurn
from mini_harness.maintenance.service import Service
from mini_harness.types import ToolCallRequest


class Editor:
    max_tokens = 2048

    def __init__(self, path, test=None):
        self.path, self.test = path, test

    def complete(self, req):
        calls = []
        if req.turn_index == 1:
            calls.append(ToolCallRequest("read", "read_file", {"path": self.path, "line": 1}))
            if self.test:
                calls.append(ToolCallRequest("test", "pytest", {"path": self.test}))
        elif req.turn_index == 2:
            ref = re.search(r"read_ref=([a-f0-9]+)", json.dumps(req.messages))[1]
            calls.append(
                ToolCallRequest(
                    "edit",
                    "edit_file",
                    {"path": self.path, "read_ref": ref, "old_text": "value = 1", "new_text": "value = 2"},
                )
            )
        return MockLLMClient([ScriptedTurn(tool_calls=calls, text="" if calls else "done")]).complete(req)


def wait(s, k):
    s.pool.submit(lambda: None).result(timeout=25)
    return s.get(k)


def launch(tmp_path, path, test=None, select=True, engine="native"):
    root = tmp_path / "src"
    root.mkdir()
    (root / path).write_text("class Calc { int value = 1; }\n" if path.endswith(".java") else "value = 1\n")
    if test:
        (root / "test_calc.py").write_text(test)
    s = Service(
        root,
        tmp_path / "state",
        Editor(path, "test_calc.py" if test and select else None),
        "offline",
        engine=engine,
    )
    k = s.launch("change value", continuous=True, flexible=True)
    return s, k, wait(s, k)


@pytest.mark.parametrize("engine", ["native", "graph"])
def test_manual_confirmation_required(tmp_path, engine):
    if engine == "graph":
        pytest.importorskip("langgraph.checkpoint.sqlite")
    s, k, j = launch(tmp_path, "Calc.java", engine=engine)
    s.pool.shutdown()
    assert j["status"] == "unverified", j.get("error")
    assert j["protocol"] == 4
    for op in ("apply", "apply-unverified-incorrect", "test-" + j["manual_token"]):
        with pytest.raises(ValueError):
            s.action(k, op)
    assert "value = 1" in (s.root / "Calc.java").read_text()
    s.action(k, "apply-unverified-" + j["manual_token"])
    assert s.get(k)["status"] == "applied"
    assert "value = 2" in (s.root / "Calc.java").read_text()


@pytest.mark.parametrize("location", ["work", "source"])
def test_unverified_rejects_stale_approval(tmp_path, location):
    s, k, j = launch(tmp_path, "calc.py")
    s.pool.shutdown()
    root = s.root if location == "source" else s.state / k / "work"
    (root / "calc.py").write_text("value = 3\n")
    with pytest.raises(ValueError):
        s.action(k, "apply-unverified-" + j["manual_token"])


@pytest.mark.parametrize(
    "path,expect,expected",
    [
        ("calc.py", "assert value > 0", "ready"),
        ("calc.py", "assert value == 1", "blocked"),
        ("Calc.java", "assert True", "unverified"),
    ],
)
def test_green_baseline_and_failed_regression(tmp_path, path, expect, expected):
    code = ("from calc import value\n" if path.endswith(".py") else "") + "def test_value(): " + expect + "\n"
    s, k, j = launch(tmp_path, path, code)
    assert j["status"] == "review", j.get("error")
    s.action(k, "test-" + j["approval"])
    s.pool.shutdown()
    j = s.get(k)
    assert j["status"] == expected, j.get("error")
    if expected == "blocked":
        assert not j.get("manual_token")
        with pytest.raises(ValueError):
            s.action(k, "apply-unverified-" + j["approved"])


def test_cannot_skip_detected_python_tests(tmp_path):
    s, k, j = launch(tmp_path, "calc.py", "def test_calc(): assert True", select=False)
    s.pool.shutdown()
    assert j["status"] == "blocked" and not j.get("manual_token")
