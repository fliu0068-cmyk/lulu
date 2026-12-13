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


class Selector:
    def __init__(self, rows):
        self.rows = rows
        self.requests = []

    def complete(self, request):
        from types import SimpleNamespace
        self.requests.append(request)
        return SimpleNamespace(text=json.dumps(self.rows))


target = dict(old="warn", new="warning", intent="只迁移日志对象")
change = dict(id=1, change=True, reason="logger")
keep = dict(id=2, change=False, reason="business")


def semantic_client(root, db, model):
    return TestClient(create_app(root, db, planner=model, model_name="test"),
                      base_url="http://127.0.0.1")


def test_semantic_preview_approval_and_offline_execution(tmp_path):
    model = Selector([keep, change])
    db = tmp_path / "state.db"
    path = tmp_path / "test.py"
    raw = '\ufeff日志.warn("warn"); obj.warn(1)  # warn\r\n'.encode()
    path.write_bytes(raw)
    with semantic_client(tmp_path, db, model) as api:
        data = api.post("/candidates", json=target).json()
        approved = dict(**target, digest=data["digest"])
        path.write_bytes(raw + b"# modified")
        assert api.post("/proposals", json=approved).status_code == 409
        path.write_bytes(raw)
        assert api.post("/proposals", json=dict(approved, new="foo")).status_code == 409
        assert not model.requests
        job = api.post("/proposals", json=approved).json()
        assert path.read_bytes() == raw
        assert json.loads(model.requests[0].messages[0]["content"]) == data["payload"]
        task = "/tasks/" + job["id"]
    with client(tmp_path, db) as api:
        assert api.get(task).json()["review"] == job["review"]
        assert api.post(task + "/resume", json={}).status_code == 202
        assert finish(api, task)["status"] == "completed"
        assert path.read_bytes() == raw.replace(b"warn", b"warning", 1)
        assert len(model.requests) == 1


@pytest.mark.parametrize("rows", [
    [change], [change, change], [change, dict(keep, id=3)],
    [dict(change, change="true"), keep], [dict(change, code="print(1)"), keep],
])
def test_invalid_decisions_never_create_jobs(tmp_path, rows):
    p = tmp_path / "a.py"
    original = "a.warn(); b.warn()"
    p.write_text(original)
    with semantic_client(tmp_path, tmp_path / "db", Selector(rows)) as api:
        digest = api.post("/candidates", json=target).json()["digest"]
        assert api.post("/proposals", json=dict(**target, digest=digest)).status_code == 422
        assert api.get("/tasks").json() == []
        assert p.read_text() == original


def test_semantic_conflict_and_all_kept(tmp_path):
    model = Selector([dict(keep, id=1)])
    p = tmp_path / "a.py"
    p.write_text("a.warn()")
    with semantic_client(tmp_path, tmp_path / "db", model) as api:
        digest = api.post("/candidates", json=target).json()["digest"]
        body = dict(**target, digest=digest)
        empty = api.post("/proposals", json=body).json()
        assert empty["status"] == "empty" and not empty["files"]
        assert not empty["review"]["decisions"][0]["change"]
        model.rows = [change]
        task = "/tasks/" + api.post("/proposals", json=body).json()["id"]
        p.write_text("a.warn(2)")
        api.post(task + "/resume", json={})
        assert finish(api, task)["status"] == "waiting_human"
        api.post(task + "/skip", json={})
        assert finish(api, task)["files"][0]["status"] == "skipped"
        assert p.read_text() == "a.warn(2)"


@pytest.mark.parametrize("ok", [True, False])
def test_local_checks_persist_and_never_replay_writes(tmp_path, ok, monkeypatch):
    db = tmp_path / "db"
    source = tmp_path / "a.py"
    other = tmp_path / "b.py"
    raw = 'import logging\nlogging.warn("warning")\n'
    source.write_text(raw)
    other.write_text(raw)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "must-not-leak")
    test = tmp_path / "test_check.py"
    test.write_text("import os\ndef test_result():\n"
                    "    assert 'ANTHROPIC_API_KEY' not in os.environ\n"
                    "    assert 'logging.warning' in open('a.py').read()\n"
                    f"    assert {ok}, 'regression detail'\n")

    def app():
        return TestClient(create_app(tmp_path, db, verify=test.name, paths=[source.name]),
                          base_url="http://127.0.0.1")

    with app() as api:
        job = api.post("/tasks", json={}).json()
        assert job["check"] is None and len(job["files"]) == 1
        task = "/tasks/" + job["id"]
        assert api.post(task + "/resume", json={"verify": "other"}).status_code == 422
        api.post(task + "/resume", json={})
        after = finish(api, task)
        assert after["status"] == "completed"
        assert after["check"]["status"] == ("passed" if ok else "failed")
        assert ("1 passed" if ok else "regression detail") in after["check"]["tail"]
        assert other.read_text() == raw
        assert api.post(task + "/resume", json={}).status_code == 409

    with app() as api:
        assert api.get(task).json()["check"] == after["check"]

    with sqlite3.connect(db) as con:
        con.execute("DELETE FROM migration_checks")
        con.execute("UPDATE migration_jobs SET status='running'")
    source.write_text("# external change")
    with app() as api:
        assert api.get(task).json()["status"] == "interrupted"
        assert api.post(task + "/resume", json={}).status_code == 202
        rerun = finish(api, task)
        assert rerun["check"]["status"] == "failed"
        assert source.read_text() == "# external change"
        assert rerun["files"][0]["attempts"] == after["files"][0]["attempts"]


def test_check_timeout_and_scope(tmp_path):
    from mini_harness.verification import check, target_path
    with pytest.raises(ValueError):
        target_path(tmp_path, "..")
    (tmp_path / "test_wait.py").write_text("import time\ntime.sleep(10)")
    result = check(tmp_path, "test_wait.py", timeout=0.2)
    assert result["status"] == "timeout" and result["code"] is None


def test_restricted_restart_rejects_old_plan(tmp_path):
    db = tmp_path / "db"
    source = tmp_path / "other.py"
    original = 'import logging\nlogging.warn("warn")'
    source.write_text(original)
    with client(tmp_path, db) as api:
        job = api.post("/tasks", json={}).json()
    with TestClient(create_app(tmp_path, db, paths=["selected.py"]), base_url="http://127.0.0.1") as api:
        assert api.post("/tasks/" + job["id"] + "/resume", json={}).status_code == 409
        assert source.read_text() == original


@pytest.mark.parametrize("outcome", ["pass", "still_fails", "bad_response"])
def test_traceback_repair_once(tmp_path, outcome):
    db = tmp_path / "state.db"
    src = tmp_path / "service.py"
    src.write_text("def run(a,b):\n    a.warn(); b.warn()\n")
    test_file = tmp_path / "test_service.py"
    test_file.write_text("from service import run\nfrom unittest.mock import Mock\n"
                         "def test_run():\n    run(Mock(spec=['warning']),Mock(spec=['warn']))\n")
    model = Selector([change, dict(change, id=2)])
    def app():
        return TestClient(create_app(tmp_path, db, planner=model, model_name="selector",
                                     paths=["service.py"], verify=test_file.name),
                          base_url="http://127.0.0.1")

    with app() as api:
        digest = api.post("/candidates", json=target).json()["digest"]
        job = api.post("/proposals", json=dict(**target, digest=digest)).json()
        parent = "/tasks/" + job["id"]
        api.post(parent + "/resume", json={})
        assert finish(api, parent)["check"]["code"] == 1
        preview = api.post(parent + "/repair-preview", json={}).json()
        assert len(preview["payload"]["calls"]) == 2
        assert "AttributeError" in preview["payload"]["pytest_tail"]
        request = dict(digest=preview["digest"])
        assert api.post(parent + "/repair", json={"digest": "0"*64}).status_code == 409
        text = src.read_text()
        src.write_text(text + "# user change")
        assert api.post(parent + "/repair", json=request).status_code == 409
        src.write_text(text)
        assert len(model.requests) == 1
        model.rows = [dict(keep, id=1), dict(change, id=2)] if outcome == "pass" else [change, keep]
        if outcome == "bad_response":
            model.rows = []
        response = api.post(parent + "/repair", json=request)
        assert api.post(parent + "/repair", json=request).status_code == 409
        assert len(model.requests) == 2
        assert src.read_text() == text
        if outcome == "bad_response":
            assert response.status_code == 502
            return
        assert response.status_code == 201
        child = "/tasks/" + response.json()["id"]
        assert response.json()["review"]["parent"] == job["id"]

    with app() as api:
        assert api.post(parent + "/repair", json=request).status_code == 409
        assert api.post(child + "/resume", json={}).status_code == 202
        result = finish(api, child)
        assert result["check"]["status"] == ("passed" if outcome == "pass" else "failed")
        assert api.post(child + "/repair-preview", json={}).status_code == 409
        assert len(model.requests) == 2
        if outcome == "pass":
            assert "a.warning(); b.warn()" in src.read_text()
            net = api.get(child + "/final").json()
            assert net[0]["changes"] == 1 and "+    a.warning(); b.warn()" in net[0]["diff"]
            src.write_text("# changed")
            assert api.get(child + "/final").status_code == 409


def test_local_review_can_override_and_exclude(tmp_path):
    model = Selector([change, keep])
    source = tmp_path / "work.py"
    raw = "import logging\nlogging.warn(1)\na.warn(); b.warn()\n"
    source.write_text(raw)
    with semantic_client(tmp_path, tmp_path / "db", model) as api:
        data = api.post("/scan", json=target).json()
        assert not model.requests
        assert [c["direct"] for c in data["payload"]["calls"]] == [True, False, False]
        body = dict(**target, digest=data["digest"])
        rows = api.post("/suggest", json=dict(body, ids=[2, 3])).json()
        assert [r["id"] for r in rows] == [2, 3]
        assert len(json.loads(model.requests[0].messages[0]["content"])["calls"]) == 2
        for ids in ([2, 2], [7]):
            assert api.post("/selection", json=dict(body, ids=ids)).status_code == 422
        selection = dict(body, ids=[1, 3])
        preview = api.post("/selection", json=selection).json()
        assert "+a.warn(); b.warning()" in preview["files"][0]["diff"]
        assert not api.get("/tasks").json() and source.read_text() == raw
        source.write_text(raw + "# changed")
        assert api.post("/selection", json=dict(selection, confirm=True)).status_code == 409
        source.write_text(raw)
        job = api.post("/selection", json=dict(selection, confirm=True)).json()
        task = "/tasks/" + job["id"]
        api.post(task + "/resume", json={})
        assert finish(api, task)["status"] == "completed"
        assert source.read_text() == "import logging\nlogging.warning(1)\na.warn(); b.warning()\n"


def test_review_larger_than_model_batch(tmp_path):
    (tmp_path / "a.py").write_text("x.warn()\n" * 20)
    model = Selector([change])
    with semantic_client(tmp_path, tmp_path / "db", model) as api:
        scan = api.post("/scan", json=target).json()
        assert len(scan["payload"]["calls"]) == 20
        body = dict(**target, digest=scan["digest"])
        assert api.post("/suggest", json=dict(body, ids=list(range(1, 21)))).status_code == 422
        assert not model.requests
        assert api.post("/suggest", json=dict(body, ids=[20])).json()[0]["id"] == 20
