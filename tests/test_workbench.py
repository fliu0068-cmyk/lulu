import json
import sqlite3
import time

import pytest

pytest.importorskip("fastapi")
from fastapi.testclient import TestClient
from mini_harness.workbench import create_app


def client(root, db):
    return TestClient(create_app(root, db), base_url="http://127.0.0.1")


def finish(api, task):
    for _ in range(200):
        result = api.get(task).json()
        if result["status"] != "running":
            return result
        time.sleep(0.02)
    pytest.fail("worker still running")


def test_preview_conflict_skip_and_event_replay(tmp_path):
    root = tmp_path / "src"
    root.mkdir()
    db = tmp_path / "state.db"
    files = [root / f"{n}.py" for n in "abc"]
    old = 'import logging\nlogging.warn("deprecated")\n'
    for f in files:
        f.write_text(old)
    with client(root, db) as api:
        assert api.get("/").status_code == 200
        assert api.post("/tasks", json={"workspace": "/"}).status_code == 422
        assert api.post("/tasks", json={}, headers={"Origin": "https://example.org"}).status_code == 403
        preview = api.post("/tasks", json={}).json()
        assert len(preview["files"]) == 3 and all(f.read_text() == old for f in files)
        task = "/tasks/" + preview["id"]
        files[1].write_text("# user change")
        assert api.post(task + "/resume", json={}).status_code == 202
        paused = finish(api, task)
        assert paused["status"] == "waiting_human"
        assert [f["status"] for f in paused["files"]] == ["done", "conflict", "pending"]
        assert api.post(task + "/resume", json={}).status_code == 409
        assert files[2].read_text() == old
        assert api.post(task + "/skip", json={}).status_code == 202
        result = finish(api, task)
        assert result["status"] == "completed"
        assert [f["status"] for f in result["files"]] == ["done", "skipped", "done"]
        assert files[1].read_text() == "# user change"
        assert api.post(task + "/resume", json={}).status_code == 409
        last = paused["events"][-1]["seq"]
        response = api.get(task + "/events", headers={"Last-Event-ID": str(last)})
        assert response.headers["content-type"].startswith("text/event-stream")
        rows = [json.loads(l[6:]) for l in response.text.splitlines() if l.startswith("data: ")]
        assert rows == [e for e in result["events"] if e["seq"] > last]
        assert api.get(task).json() == result
    with client(tmp_path, db) as api:
        assert api.get(task).status_code == 404
        assert api.get("/tasks").json() == []


def test_restart_does_not_auto_run_and_rejects_duplicate_submit(tmp_path):
    f = tmp_path / "sample.py"
    f.write_text("import logging\nlogging.warn(1)")
    db = tmp_path / "db"
    with client(tmp_path, db) as api:
        job = api.post("/tasks", json={}).json()
        task = "/tasks/" + job["id"]
    with sqlite3.connect(db) as con:
        con.execute("UPDATE migration_jobs SET status='running'")
    with client(tmp_path, db) as api:
        assert api.get(task).json()["status"] == "interrupted"
        assert "warning" not in f.read_text()
        assert api.post(task + "/resume", json={}).status_code == 202
        assert api.post(task + "/resume", json={}).status_code == 409
        assert finish(api, task)["status"] == "completed"
        assert api.post("/tasks", json={}).json()["status"] == "empty"


def test_review_reads_only_the_supplied_evidence(tmp_path):
    from mini_harness.loop import MockLLMClient, ScriptedTurn
    from mini_harness.migration_review import review
    from mini_harness.types import ToolCallRequest

    db = tmp_path / "state.db"
    target = tmp_path / "legacy.py"
    target.write_text("import logging\nlogging.warn(1)")
    with client(tmp_path, db) as api:
        job = api.post("/tasks", json={}).json()
    model = MockLLMClient([
        ScriptedTurn(tool_calls=[
            ToolCallRequest(id=f"t{i}", name="read_evidence", input={"source": name})
            for i, name in enumerate(["pytest", "0", "other"])
        ]),
        ScriptedTurn(text="not verified"),
    ])
    result = review(db, job["id"], "FAILED test_old", model)
    assert result.final_text == "not verified"
    assert [t["name"] for t in model.recorded_requests[0].tools] == ["read_evidence"]
    logs, diff, unknown = model.recorded_requests[1].messages[-1]["content"]
    assert "FAILED test_old" in logs["content"] and "logging.warning" in diff["content"]
    assert unknown["is_error"] and "warning" not in target.read_text()
