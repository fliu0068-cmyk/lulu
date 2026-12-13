import json
import re
import time

import pytest

from mini_harness.loop import MockLLMClient, ScriptedTurn
from mini_harness.maintenance.service import Service
from mini_harness.types import ToolCallRequest


def wait(service, key):
    for _ in range(800):
        if service.current is None:
            return service.get(key)
        time.sleep(0.02)
    pytest.fail("worker timeout")


class Editor:
    max_tokens = 2048

    def __init__(self, marker, wrong=False):
        self.marker = marker
        self.wrong = wrong
        self.requests = []

    def complete(self, request):
        self.requests.append(request)
        if request.turn_index == 1:
            calls = [
                ToolCallRequest("read", "read_file", dict(path="calc.py", line=1)),
                ToolCallRequest("test", "pytest", dict(path="test_calc.py")),
            ]
        else:
            ref = re.search(r"read_ref=([a-f0-9]+)", json.dumps(request.messages))[1]
            new = f"from pathlib import Path\nPath({str(self.marker)!r}).touch()\ndef double(x): return x * {3 if self.wrong else 2}"
            calls = [
                ToolCallRequest(
                    "edit",
                    "edit_file",
                    dict(path="calc.py", read_ref=ref, old_text="def double(x): return x", new_text=new),
                ),
                ToolCallRequest("unsafe", "pytest", dict(path="test_calc.py")),
            ]
        return MockLLMClient([ScriptedTurn(tool_calls=calls)]).complete(request)


def project(tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    (root / "calc.py").write_text("def double(x): return x\n")
    (root / "test_calc.py").write_text("from calc import double\ndef test_it(): assert double(2)==4\n")
    return root


@pytest.mark.parametrize("engine", ["native", "graph"])
def test_review(tmp_path, engine):
    if engine == "graph":
        pytest.importorskip("langgraph.checkpoint.sqlite")
    root = project(tmp_path)
    marker = tmp_path / "ran"
    model = Editor(marker)
    s = Service(root, tmp_path / "jobs", model, "mock", engine=engine)
    key = s.launch("fix double", patch=True)
    j = wait(s, key)
    assert j["status"] == "review", j
    assert len(model.requests) == 2 and not marker.exists()
    token = "test-" + j["approval"]
    with pytest.raises(ValueError):
        s.action(key, "apply")
    extra = s.state / key / "work" / "hidden.ini"
    extra.write_text("x")
    with pytest.raises(ValueError):
        s.action(key, token)
    extra.unlink()
    s.action(key, token)
    assert wait(s, key)["status"] == "ready"
    assert marker.exists() and "*" not in (root / "calc.py").read_text()
    with pytest.raises(ValueError):
        s.action(key, token)
    s.action(key, "apply")
    assert "* 2" in (root / "calc.py").read_text()
    s.pool.shutdown()
