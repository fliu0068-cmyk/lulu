import pytest

pytest.importorskip("langgraph.checkpoint.sqlite")
from langchain_core.messages import AIMessage, ToolMessage
from mini_harness.loop.langchain_model import LangChainModel
from mini_harness.maintenance.service import Service


class Chat:
    def __init__(self):
        self.requests = 0

    def bind_tools(self, tools):
        assert "ask_user" in [t["name"] for t in tools]
        return self

    def invoke(self, messages):
        self.requests += 1
        if self.requests == 1:
            return AIMessage(
                content="", tool_calls=[{"id": "q1", "name": "ask_user", "args": {"question": "最大页长？"}}]
            )
        if self.requests == 2:
            assert any(
                isinstance(m, ToolMessage) and m.tool_call_id == "q1" and "100" in m.content for m in messages
            )
            return AIMessage(
                content="",
                tool_calls=[{"id": "r1", "name": "read_file", "args": {"path": "page.js", "line": 1}}],
            )
        if self.requests == 3:
            text = next(m.content for m in messages if isinstance(m, ToolMessage) and m.tool_call_id == "r1")
            return AIMessage(
                content="",
                tool_calls=[
                    {
                        "id": "e1",
                        "name": "edit_file",
                        "args": {
                            "path": "page.js",
                            "read_ref": text.split()[0].split("=")[1],
                            "old_text": "max=50",
                            "new_text": "max=100",
                        },
                    }
                ],
            )
        return AIMessage(content="已生成修改")


def test_question_survives_restart(tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    path = root / "page.js"
    path.write_text("let max=50;\n")
    chat = Chat()

    def start():
        return Service(
            root, tmp_path / "state", LangChainModel(chat), "mock", engine="graph", adapter="langchain"
        )

    s = start()
    k = s.launch("调整分页", continuous=True, flexible=True)
    s.pool.shutdown()
    job = s.get(k)
    assert job["status"] == "awaiting_answer", job.get("error")
    assert chat.requests == 1
    q = job["question"]["id"]
    s = start()
    with pytest.raises(ValueError):
        s.answer(k, "wrong", "100")
    path.write_text("let max=20;\n")
    with pytest.raises(ValueError):
        s.answer(k, q, "100")
    path.write_text("let max=50;\n")
    s.answer(k, q, "100")
    s.pool.shutdown()
    j = s.get(k)
    assert j["status"] == "unverified", j.get("error")
    assert j["requests"] == chat.requests == 4
    assert "max=100" in j["files"][0]["diff"]
    assert "max=50" in path.read_text()
    with pytest.raises(ValueError):
        s.answer(k, q, "101")


def test_two_processes_and_web_answer(tmp_path):
    import os
    from pathlib import Path
    import subprocess
    import sys

    pytest.importorskip("fastapi")
    root = tmp_path / "repo"
    root.mkdir()
    (root / "page.js").write_text("let max=50;\n")
    script = """
import sys
from pathlib import Path
from fastapi.testclient import TestClient
from test_clarification import Chat, Service, LangChainModel
from mini_harness.maintenance.web import create_app
chat=Chat()
s=Service(Path("repo"),Path("state"),LangChainModel(chat),"mock",engine="graph",adapter="langchain")
with TestClient(create_app(s),base_url="http://localhost") as api:
    if sys.argv[1]=="ask":
        res=api.post("/jobs",json=dict(goal="调整分页上限",authorize=True,continuous=True,flexible=True))
        assert res.status_code==202,res.text
        key=res.json()["id"]
    else:
        key=s.history()[0]["id"]
        chat.requests=1
        pending=api.get("/jobs/"+key).json()
        assert pending["status"]=="awaiting_answer"
        url="/jobs/"+key+"/answer"
        body=dict(question_id=pending["question"]["id"],text="100")
        assert api.post(url,json=dict(body,text=" ")).status_code==422
        res=api.post(url,json=body)
        assert res.status_code==202,res.text
        assert api.post(url,json=body).status_code==409
    s.pool.submit(lambda:None).result(timeout=10)
    job=s.get(key)
    if sys.argv[1]=="ask":
        assert job["status"]=="awaiting_answer" and job["requests"]==1
    else:
        assert job["status"]=="unverified" and job["requests"]==4,job.get("error")
        assert "max=100" in job["files"][0]["diff"]
"""
    tests = Path(__file__).resolve().parent
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(map(str, [tests, tests.parent / "src"]))}
    for step in ("ask", "answer"):
        subprocess.run([sys.executable, "-c", script, step], check=True, cwd=tmp_path, env=env, timeout=30)
