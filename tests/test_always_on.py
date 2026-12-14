"""Exercise a real worker death, without network or provider credentials."""

import os
from pathlib import Path
import signal
import sqlite3

import pytest

pytest.importorskip("langgraph.checkpoint.sqlite")
pytest.importorskip("fastapi")
from fastapi.testclient import TestClient
from test_clarification import Chat, LangChainModel, Service
from mini_harness.maintenance.supervisor import exclusive, supervise
from mini_harness.maintenance.web import create_app
from mini_harness.storage import SQLiteStore


def service(chat, **kwargs):
    return Service(
        Path("repo"),
        Path("state"),
        LangChainModel(chat),
        "mock",
        engine="graph",
        adapter="langchain",
        always_on=True,
        **kwargs,
    )


class CrashAfterEdit(Chat):
    def invoke(self, messages):
        if self.requests == 3:
            os.kill(os.getpid(), signal.SIGKILL)
        return super().invoke(messages)


def run_worker(*, worker):
    assert worker
    with exclusive(Path("state")):
        second = Path("key").exists()
        chat = Chat() if second else CrashAfterEdit()
        if second:
            chat.requests = 3
        s = service(chat)
        with TestClient(create_app(s), base_url="http://localhost") as api:
            if second:
                return
            key = api.post(
                "/jobs",
                json=dict(
                    goal="设置分页上限",
                    authorize=True,
                    continuous=True,
                    flexible=True,
                    auto_resume=True,
                ),
            ).json()["id"]
            Path("key").write_text(key)
            s.pool.submit(lambda: None).result(timeout=10)
            question = s.get(key)["question"]
            api.post(f"/jobs/{key}/answer", json=dict(question_id=question["id"], text="100"))


@pytest.fixture
def project(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    Path("repo").mkdir()
    Path("repo/page.js").write_text("let max=50;\n")


@pytest.mark.skipif(os.name != "posix", reason="POSIX watchdog")
def test_supervisor_restarts_after_edit(project):
    supervise(run_worker)
    key = Path("key").read_text()
    s = service(Chat())
    job = s.get(key)
    assert job["status"] == "unverified", job
    assert job["recoveries"] == 1
    assert job["requests"] == 5  # Includes the lost response.
    rows = SQLiteStore(s.attempt(job) / "ledger.db").get_session_tool_calls(key)
    assert [r["tool_name"] for r in rows] == ["ask_user", "read_file", "edit_file"]
    assert "max=100" in job["files"][0]["diff"]
    assert "max=50" in Path("repo/page.js").read_text()


@pytest.mark.parametrize(
    "case",
    [
        "legacy",
        "stop",
        "drift",
        "limit",
        "budget",
        "wrong_model",
        "missing",
        "waiting",
        "paused",
        "applying",
        "changed_copy",
        "unknown",
    ],
)
def test_no_unattended_restart(project, case):
    chat = Chat()
    s = service(chat)
    key = s.launch("设置页长", continuous=True, flexible=True, auto_resume=case != "legacy")
    s.pool.shutdown()
    job = s.get(key)
    assert job["status"] == "awaiting_answer"
    job["status"] = {
        "waiting": "awaiting_answer",
        "paused": "paused",
        "applying": "applying",
    }.get(case, "running")
    if case == "unknown":
        with sqlite3.connect(s.attempt(job) / "ledger.db") as conn:
            conn.execute("UPDATE tool_calls SET status='unknown', tool_name='pytest'")
    if case == "stop":
        (s.attempt(job) / "manual-stop").touch()
    if case == "drift":
        Path("repo/page.js").write_text("changed")
    if case == "changed_copy":
        (s.attempt(job) / "work/page.js").write_text("changed")
    if case == "limit":
        job["recoveries"] = 2
    if case == "budget":
        job["requests"] = 30
    if case == "wrong_model":
        job["model"] = "other"
    if case == "missing":
        (s.attempt(job) / "graph.db").unlink()
    s.save(job)
    s = service(chat)
    s.recover_on_start()
    s.pool.shutdown()
    assert s.get(key)["status"] == {
        "waiting": "awaiting_answer",
        "paused": "paused",
        "applying": "partial",
    }.get(case, "interrupted")
    assert chat.requests == 1


@pytest.mark.skipif(os.name != "posix", reason="POSIX lock")
def test_exclusive(project):
    with exclusive(Path("state")), pytest.raises(SystemExit):
        with exclusive(Path("state")):
            pytest.fail("second worker accepted")
