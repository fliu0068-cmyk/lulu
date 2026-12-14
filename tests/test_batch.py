import time

import pytest

from mini_harness.loop import MockLLMClient, ScriptedTurn
from mini_harness.maintenance.batch import Batch
from mini_harness.maintenance.service import Service
from mini_harness.storage import SQLiteStore
from mini_harness.types import ToolCallRequest


def wait(service, key):
    for _ in range(500):
        if not service.current:
            return service.get(key)
        time.sleep(0.02)
    pytest.fail("worker timeout")


def test_batch(tmp_path):
    roots = [tmp_path / p for p in ("a", "b")]
    for p in roots:
        p.mkdir()
    (roots[0] / "test_x.py").write_text("def test_ok(): pass")
    turn = ScriptedTurn(tool_calls=[ToolCallRequest("a", "pytest", dict(path="test_x.py"))])
    model = MockLLMClient([turn, ScriptedTurn(text="done"), turn, ScriptedTurn(text="done")])
    state = tmp_path / "state"
    with pytest.raises(ValueError):
        Batch(roots + roots, state, model, "mock")
    batch = Batch(roots, state, model, "mock", workers=1)
    key = batch.launch("fix tests")
    with pytest.raises(ValueError):
        batch.action(key, "apply")
    batch.pool.shutdown()
    job = batch.get(key)
    assert [j["status"] for j in job["children"]] == ["unchanged", "blocked"]
    batch = Batch(roots[::-1], state, model, "mock")
    assert batch.history()[0]["id"] == key
    batch.action(key, "1-discard")
    assert batch.get(key)["status"] == "finished"
    batch.pool.shutdown()


@pytest.mark.parametrize("engine", ["native", "graph"])
def test_human_retry(tmp_path, monkeypatch, engine):
    if engine == "graph":
        pytest.importorskip("langgraph.checkpoint.sqlite")
    root = tmp_path / "repo"
    root.mkdir()
    (root / "test_x.py").write_text("def test_ok(): pass")
    turn = ScriptedTurn(tool_calls=[ToolCallRequest("a", "pytest", dict(path="test_x.py"))])
    model = MockLLMClient([turn, ScriptedTurn(text="done")])
    service = Service(root, tmp_path / "state", model, "mock", engine=engine)
    with monkeypatch.context() as m:

        def crash(*args, **kwargs):
            raise SystemExit()

        m.setattr(SQLiteStore, "tx6_record_tool_result", crash)
        key = service.launch("fix tests")
        wait(service, key)
        service.pool.shutdown()
    service = Service(root, tmp_path / "state", model, "mock", engine=engine)
    service.action(key, "resume")
    job = wait(service, key)
    assert job["status"] == "waiting_human"
    with pytest.raises(ValueError):
        service.action(key, "retry-stale")
    call = job["pending"]["call"]
    # Simulate process loss after the decision commits but before job.json is saved.
    SQLiteStore(service.state / key / "ledger.db").record_human_resolution(key, call, "retry")
    with pytest.raises(ValueError, match="裁决"):
        service.action(key, "failed-" + call)
    service.action(key, "retry-" + call)
    assert wait(service, key)["status"] == "unchanged"
    assert len(model.recorded_requests) == 2
    service.pool.shutdown()


def test_pydantic_batch_review(tmp_path):
    pytest.importorskip("pydantic", minversion="2.0")
    pytest.importorskip("fastapi")
    from fastapi.testclient import TestClient

    from mini_harness.maintenance.web import create_app

    roots = [tmp_path / p for p in ("a", "b")]
    for p in roots:
        p.mkdir()
        (p / "sample.py").write_text(
            "from pydantic import BaseModel\nclass A(BaseModel): x:int\ndef dump(): return A(x=1).dict()\n"
        )
        (p / "test_x.py").write_text("from sample import dump\ndef test_ok(): assert dump()=={'x':1}")
    turns = [
        ScriptedTurn(tool_calls=[ToolCallRequest("a", "pytest", dict(path="test_x.py"))]),
        ScriptedTurn(
            tool_calls=[
                ToolCallRequest(
                    "b",
                    "rename_method",
                    dict(path="sample.py", old="dict", new="model_dump", lines=[3]),
                )
            ]
        ),
        ScriptedTurn(text="done"),
    ]
    batch = Batch(roots, tmp_path / "state", MockLLMClient(turns * 2), "mock", workers=1)
    with TestClient(create_app(batch), base_url="http://127.0.0.1") as api:
        key = api.post("/jobs", json=dict(goal="迁移到 Pydantic V2", authorize=True)).json()["id"]
        for s in batch.services:
            job = wait(s, key)
            assert job["status"] == "ready", job
            assert job["results"][0]["before"] == 0
        assert api.post(f"/jobs/{key}/0-apply", json={}).status_code == 200
        assert "model_dump" in (roots[0] / "sample.py").read_text()
        assert "model_dump" not in (roots[1] / "sample.py").read_text()


def test_stop_before_worker_start(tmp_path):
    from threading import Event

    roots = [tmp_path / p for p in ("a", "b")]
    for p in roots:
        p.mkdir()
    model = MockLLMClient([])
    batch = Batch(roots, tmp_path / "state", model, "mock", workers=1)
    gate = Event()
    batch.pool.submit(gate.wait, 5)
    try:
        key = batch.launch("fix tests")
        assert all(j["status"] == "queued" for j in batch.get(key)["children"])
        batch.action(key, "cancel")
    finally:
        gate.set()
        batch.pool.shutdown()
    assert all(j["status"] == "cancelled" for j in batch.get(key)["children"])
    assert not model.recorded_requests


def test_batch_parallel_workers(tmp_path):
    from threading import Barrier

    barrier = Barrier(2, timeout=5)

    class ConcurrentModel:
        def complete(self, request):
            barrier.wait()
            return MockLLMClient([ScriptedTurn(text="done")]).complete(request)

    roots = [tmp_path / name for name in ("first", "second")]
    for root in roots:
        root.mkdir()
    batch = Batch(roots, tmp_path / "state", ConcurrentModel(), "mock")
    key = batch.launch("check compatibility")
    batch.pool.shutdown()
    children = batch.get(key)["children"]
    assert all(j["agent_done"] and j["requests"] == 1 for j in children)
    assert all(j["status"] == "blocked" for j in children)  # Neither selected a test.
