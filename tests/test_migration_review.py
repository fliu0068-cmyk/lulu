import pytest

from mini_harness.maintenance.workspace import check, collection_alias, verified
from mini_harness.maintenance.service import Service
from mini_harness.loop import MockLLMClient, ScriptedTurn
from mini_harness.types import ToolCallRequest


@pytest.mark.parametrize("mismatch", [True, False])
def test_collection_reference(tmp_path, mismatch):
    root = tmp_path / "project"
    root.mkdir()
    code = root / "legacy.py"
    code.write_text("from collections import Mapping\ndef accepts(x): return isinstance(x, Mapping)\n")
    (root / "test_api.py").write_text("from legacy import accepts\ndef test_mapping(): assert accepts({})\n")
    if mismatch:
        (root / "test_api.py").write_text(
            "from legacy import accepts\nimport collections\n"
            "if hasattr(collections, 'Mapping'):\n    def test_old(): assert accepts({})\n"
            "else:\n    def test_new(): assert accepts({})\n"
        )
    model = MockLLMClient(
        [
            ScriptedTurn(tool_calls=[ToolCallRequest("t", "pytest", {"path": "test_api.py"})]),
            ScriptedTurn(tool_calls=[ToolCallRequest("m", "upgrade_collections", {"path": code.name})]),
            ScriptedTurn(text="done"),
        ]
    )
    service = Service(root, tmp_path / "jobs", model, "mock")
    key = service.launch("fix collections")
    service.pool.shutdown()
    job = service.get(key)
    if mismatch:
        assert job["status"] == "blocked" and "用例不同" in job["error"]
        with pytest.raises(ValueError):
            service.action(key, "apply")
        return
    assert job["status"] == "ready", job
    r = job["results"][0]
    assert r["reference_passed"] == 1
    assert r["compat"] == "Mapping" and r["total"] == 0 and r["reference_total"] == r["after"] == 1
    assert ".abc" not in code.read_text()
    config = root / "pytest.ini"
    config.write_text("[pytest]\n")
    with pytest.raises(ValueError, match="测试配置"):
        service.action(key, "apply")
    config.unlink()
    service.action(key, "apply")
    assert ".abc" in code.read_text()


def test_missing_module_not_allowed(tmp_path):
    (tmp_path / "test_missing.py").write_text("import missing_package_for_test_12345")
    before = check(tmp_path, "test_missing.py", lambda: False)
    assert before["code"] == 2 and before["failures"]
    assert not collection_alias(
        before, [{"path": "src.py"}], [{"tool_name": "upgrade_collections", "status": "succeeded"}], tmp_path
    )


@pytest.mark.parametrize("field", ["duplicates", "failures", "deselected"])
def test_incomplete_collection(field):
    ok = {"rows": {"case": "passed"}, "code": 0}
    assert not verified(ok, {**ok, field: True})
    assert not verified({**ok, field: True}, ok)


def test_multiline_imports(tmp_path):
    from mini_harness.maintenance.workspace import modernize_collections

    code = tmp_path / "a.py"
    code.write_bytes(b"from collections import (\r\n    Counter,\r\n    Mapping as M,\r\n)\r\nx=M\r\n")
    assert modernize_collections(tmp_path, code.name)[1] == (
        b"from collections import Counter\r\nfrom collections.abc import Mapping as M\r\nx=M\r\n"
    )


@pytest.mark.parametrize("old,new", [("assertAlmostEquals", "assertAlmostEqual"), ("failIf", "assertFalse")])
def test_assertion_aliases(tmp_path, old, new):
    from mini_harness.maintenance.workspace import replacement

    code = tmp_path / "test_a.py"
    code.write_text(f"self.{old}(value, expected) # preserve\n")
    assert replacement(tmp_path, code.name, old, new, [1])[1].decode() == code.read_text().replace(old, new)
    with pytest.raises(ValueError):
        replacement(tmp_path, code.name, old, "skipTest", [1])


@pytest.mark.parametrize("engine", ["native", "graph"])
def test_review_last_turn_without_model(tmp_path, engine):
    if engine == "graph":
        pytest.importorskip("langgraph.checkpoint.sqlite")
    root = tmp_path / "project"
    root.mkdir()
    code = root / "legacy.py"
    code.write_text("import collections\ndef accepts(x): return isinstance(x, collections.Mapping)\n")
    (root / "test_api.py").write_text("from legacy import accepts\ndef test_mapping(): assert accepts({})\n")
    turns = [
        ScriptedTurn(tool_calls=[ToolCallRequest(str(i), "glob", {"pattern": "*.py"})]) for i in range(8)
    ]
    turns.extend(
        [
            ScriptedTurn(tool_calls=[ToolCallRequest("t", "pytest", {"path": "test_api.py"})]),
            ScriptedTurn(tool_calls=[ToolCallRequest("m", "upgrade_collections", {"path": code.name})]),
        ]
    )
    service = Service(root, tmp_path / "jobs", MockLLMClient(turns), "mock", engine=engine)
    key = service.launch("fix collections")
    service.pool.shutdown()
    assert service.get(key)["can_verify"]
    with pytest.raises(ValueError):
        service.action(key, "apply")
    service = Service(root, tmp_path / "jobs", None, "mock", engine=engine)
    service.action(key, "verify")
    service.pool.shutdown()
    job = service.get(key)
    assert job["status"] == "ready" and job["requests"] == 10
    assert not job.get("agent_done") and job["verify_only"]
    assert ".abc" not in code.read_text()
    service.action(key, "apply")
    assert ".abc" in code.read_text()
