from io import BytesIO
import subprocess
from zipfile import ZipFile

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("langgraph.checkpoint.sqlite")
from fastapi.testclient import TestClient
from langchain_core.messages import AIMessage
from mini_harness.maintenance.web import create_app
from test_clarification import Chat, LangChainModel, Service


class Discussion(Chat):
    def bind_tools(self, tools):
        if [t["name"] for t in tools] == ["revise"]:
            self.revise = True
            return self
        return super().bind_tools(tools)

    def invoke(self, messages):
        if getattr(self, "revise", False):
            self.revise = False
            return AIMessage(content="", tool_calls=[dict(id="v", name="revise", args={})])
        if len(messages) == 2 and "历史资料" in messages[-1].content:
            assert "max=100" in messages[-1].content
            return AIMessage(content="原来上限是 50。")
        if self.requests == 4:
            assert "max=100" in messages[1].content and "改到 200" in messages[1].content
            return AIMessage(content="不修改")
        return super().invoke(messages)


@pytest.fixture
def example(tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    (root / "page.js").write_text("let max=50;")
    s = Service(
        root, tmp_path / "state", LangChainModel(Discussion()), "mock", engine="graph", adapter="langchain"
    )
    with TestClient(create_app(s), base_url="http://localhost") as api:
        key = s.launch("调整分页", continuous=True, flexible=True)
        s.pool.submit(lambda: None).result(10)
        s.answer(key, s.get(key)["question"]["id"], "100")
        s.pool.submit(lambda: None).result(10)
        assert s.get(key)["status"] == "unverified"
        yield s, api, key


def test_revision_keeps_old_version_and_budget(example):
    s, api, key = example
    url = f"/jobs/{key}"
    assert api.post(url + "/brief", json={}).status_code == 200
    assert api.post(url + "/brief", json={}).status_code == 200
    assert s.get(key)["requests"] == 5
    assert api.post(url + "/follow", json={"text": "以前呢"}).json()["id"] == key
    assert s.get(key)["discussion"][-1][1] == "原来上限是 50。"
    new = api.post(url + "/follow", json={"text": "改到 200", "allow_revision": True}).json()["id"]
    s.pool.submit(lambda: None).result(10)
    job = s.get(new)
    assert job["parent"] == key and job["requests"] == 8
    assert job["report"] == "不修改"
    assert s.get(key)["next"] == new
    assert api.post(url + "/follow", json={"text": "旧版追问"}).status_code == 409
    assert (s.root / "page.js").read_text() == "let max=50;"


def test_package_is_portable_and_matches_snapshot(example):
    s, api, key = example
    url = f"/jobs/{key}/download/"
    with ZipFile(BytesIO(api.get(url + "zip").content)) as z:
        assert z.read("files/page.js") == b"let max=100;"
        assert z.read("report.md") == api.get(url + "md").content
        patch = z.read("changes.patch")
        assert patch == api.get(url + "patch").content
        subprocess.run(["git", "apply", "--check"], input=patch, cwd=s.root, check=True)
    (s.attempt(s.get(key)) / "work/page.js").write_text("changed")
    assert api.get(url + "zip").status_code == 409


def test_revision_rejects_drift_and_exhaustion(example):
    s, api, key = example
    (s.root / "page.js").write_text("changed")
    url = f"/jobs/{key}/follow"
    assert api.post(url, json=dict(text="再改", allow_revision=True)).status_code == 409
    j = s.get(key)
    assert "next" not in j
    j["requests"] = 30
    s.save(j)
    assert api.post(url, json=dict(text="为什么")).status_code == 409
