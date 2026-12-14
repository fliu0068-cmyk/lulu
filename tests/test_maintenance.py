import time

import pytest

pytest.importorskip("fastapi")
from fastapi.testclient import TestClient

from mini_harness.loop import MockLLMClient, ScriptedTurn
from mini_harness.maintenance.service import Service
from mini_harness.maintenance.web import create_app
from mini_harness.maintenance.workspace import replacement, verified
from mini_harness.types import ToolCallRequest


def test_review_before_apply_and_conflict(tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    source = root / "test_sample.py"
    original = "import unittest\nclass T(unittest.TestCase):\n    def test_ok(self): self.assertEquals(2, 2)\n"
    source.write_text(original)
    (root / ".env").write_text("secret")
    args = {"path": source.name}
    model = MockLLMClient([
        ScriptedTurn(tool_calls=[ToolCallRequest("a", "pytest", args)]),
        ScriptedTurn(tool_calls=[ToolCallRequest("b", "rename_method",
                                                 dict(args, old="assertEquals", new="assertEqual", lines=[3]))]),
        ScriptedTurn(text="done"),
    ])
    service = Service(root, tmp_path / "jobs", model, "mock")
    with TestClient(create_app(service), base_url="http://127.0.0.1") as api:
        data = dict(goal="修复兼容性", authorize=True)
        assert api.post("/jobs", json=dict(data, authorize=False)).status_code == 403
        assert api.post("/jobs", json=dict(data, path="outside")).status_code == 422
        key = api.post("/jobs", json=data).json()["id"]
        assert api.post("/jobs", json=data).status_code == 409
        url = "/jobs/" + key
        for _ in range(200):
            if not service.current:
                break
            time.sleep(.05)
        result = api.get(url).json()
        assert source.read_text() == original
        assert not (tmp_path / "jobs" / key / "work" / ".env").exists()
        assert {t["name"] for t in model.recorded_requests[0].tools} == {
            "glob", "read_file", "search", "pytest", "rename_method", "upgrade_collections", "read_log"}
        if hasattr(__import__("unittest").TestCase, "assertEquals"):
            assert result["status"] == "blocked"  # Original already passed on Python 3.11.
            return
        assert result["status"] == "ready" and result["results"][0]["after"] == 1
        source.write_text("# human edit")
        assert api.post(url + "/apply", json={}).status_code == 409
        assert source.read_text() == "# human edit"
        source.write_text(original)
        assert api.post(url + "/apply", json={}).json()["status"] == "applied"
        assert source.read_text() == original.replace("assertEquals", "assertEqual")
        assert api.post(url + "/apply", json={}).status_code == 409


def test_no_weakening_assertions_or_hiding_tests(tmp_path):
    p = tmp_path / "test_file.py"
    p.write_text("self.assertEquals(1, 2)")
    with pytest.raises(ValueError):
        replacement(tmp_path, p.name, "assertEquals", "skipTest", [1])
    before = dict(rows={"a": "failed", "b": "passed"}, code=1)
    for rows in [{"b": "passed"}, {"a": "skipped", "b": "passed"}, {"b": "passed", "c": "passed"}]:
        assert not verified(before, dict(rows=rows, code=0))
