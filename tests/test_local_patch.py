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


def test_read_version_and_scope(tmp_path):
    from mini_harness.maintenance.patches import authorized_fragment, evidence, read_page

    root = project(tmp_path)
    text = read_page(root, "calc.py", 1, "abc0")
    row = dict(
        tool_name="read_file", status="succeeded", result_text=text, args_json='{"path":"calc.py","line":1}'
    )
    job = dict(id="abc", baseline="hash", requests=3)
    args = dict(
        read_ref=text.split()[0].split("=")[1], path="calc.py", old_text="return x", new_text="return 2*x"
    )
    assert args["read_ref"] in evidence(job, root, [row])
    assert authorized_fragment(root, args, [row], "abc0")[1].endswith(b"return 2*x\n")
    with pytest.raises(ValueError):
        authorized_fragment(root, args, [row], "other0")
    (root / "calc.py").write_text("# changed\ndef double(x): return x\n")
    assert "已过期" in evidence(job, root, [row])
    with pytest.raises(ValueError):
        authorized_fragment(root, args, [row], "abc0")


@pytest.mark.parametrize("repeat", [False, True])
def test_one_repair(tmp_path, repeat):
    root = project(tmp_path)
    model = Editor(tmp_path / "ran", wrong=True)
    s = Service(root, tmp_path / "jobs", model, "mock")
    key = s.launch("fix double", patch=True)
    j = wait(s, key)
    first = "test-" + j["approval"]
    s.action(key, first)
    j = wait(s, key)
    assert j["status"] == "blocked" and j["can_repair"]
    model.wrong = repeat
    s.action(key, "repair")
    j = wait(s, key)
    assert j["previous"]["results"][0]["failed_cases"] == ["test_calc.py::test_it"]
    assert "test_calc.py::test_it" in str(model.requests[2].messages)
    assert j["requests"] == 4
    with pytest.raises(ValueError):
        s.action(key, "repair")
    if repeat:
        assert j["status"] == "blocked" and "没有改变" in j["error"]
    else:
        assert j["status"] == "review", j
        with pytest.raises(ValueError):
            s.action(key, first)
        s.action(key, "test-" + j["approval"])
        assert wait(s, key)["status"] == "ready"
        s.action(key, "apply")
        assert "* 2" in (root / "calc.py").read_text()
    s.pool.shutdown()
