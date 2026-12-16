import threading
import time

import pytest

pytest.importorskip("langgraph.checkpoint.sqlite")
pytest.importorskip("fastapi")

from fastapi.testclient import TestClient
from langchain_core.messages import AIMessage
from test_clarification import Chat, Service, LangChainModel
from mini_harness.maintenance.web import create_app


class Model(Chat):
    def __init__(self):
        super().__init__()
        self.busy = threading.Event()
        self.release = threading.Event()
        self.goals = []

    def invoke(self, messages):
        self.goals.append(messages[1].content)
        if len(self.goals) == 1:
            self.busy.set()
            assert self.release.wait(5)
        return AIMessage(content="", tool_calls=[dict(id="q", name="ask_user", args={"question": "上限？"})])


@pytest.fixture
def setup(tmp_path):
    repo = tmp_path / "repo"
    repo.mkdir()
    path = repo / "page.js"
    path.write_text("let max=50;\n")
    model = Model()

    def create(name="mock", enabled=True):
        s = Service(
            repo,
            tmp_path / "state",
            LangChainModel(model),
            name,
            engine="graph",
            adapter="langchain",
            always_on=enabled,
        )
        return s, TestClient(create_app(s), base_url="http://localhost")

    return create, model, path


def submit(api, goal, delay=0):
    return api.post(
        "/jobs", json=dict(goal=goal, continuous=True, flexible=True, authorize=True, delay_minutes=delay)
    )


def wait(s, key, status):
    end = time.monotonic() + 5
    while time.monotonic() < end:
        if s.get(key)["status"] == status:
            return
        time.sleep(0.02)
    pytest.fail(str(s.get(key)))


def test_finish_wakes_queue_and_cancel_is_durable(setup):
    create, model, _ = setup
    s, client = create()
    with client as api:
        first = submit(api, "处理第一项").json()["id"]
        assert model.busy.wait(3)
        try:
            second = submit(api, "处理第二项").json()["id"]
            third = submit(api, "取消第三项").json()["id"]
            assert s.get(second)["status"] == "scheduled"
            assert api.post(f"/jobs/{third}/cancel", json={}).json()["status"] == "cancelled"
        finally:
            model.release.set()
        wait(s, second, "awaiting_answer")
        assert s.get(first)["status"] == "awaiting_answer"
        assert model.goals == ["处理第一项", "处理第二项"]
    s, client = create()
    with client:
        assert s.get(third)["status"] == "cancelled"
        assert not s.schedule.pending


@pytest.mark.parametrize("case", ["timer", "drift", "config"])
def test_restart_wakes_due_tasks(setup, case):
    create, model, path = setup
    model.release.set()
    s, client = create()
    with client as api:
        key = submit(api, "测试延时", 15).json()["id"]
        job = s.get(key)
        assert job["status"] == "scheduled" and not model.goals
        assert submit(api, "错误时间", -1).status_code == 422
    if case == "drift":
        path.write_text("changed")
    job["due"] = time.time() + 0.15 if case == "timer" else 0
    s.save(job)
    s, client = create("changed" if case == "config" else "mock")
    with client:
        if case == "timer":
            wait(s, key, "awaiting_answer")
            assert model.goals == ["测试延时"]
        else:
            wait(s, key, "blocked")
            assert not model.goals and s.get(key)["requests"] == 0


def test_queue_requires_always_on(setup):
    create, model, _ = setup
    s, client = create(enabled=False)
    with client as api:
        assert submit(api, "禁止调度").status_code == 409
        assert not model.goals
