import json
import sys

import pytest

from mini_harness.lulu import service


def test_chat_reopens_and_folder_can_be_removed(tmp_path, monkeypatch):
    monkeypatch.delenv("LULU_MCP_CONFIG", raising=False)
    db = service.database(tmp_path / "chat.db")

    def send(method, value=None):
        return service.handle(
            db, {"method": method, "value": value}, lambda _: None, None
        )

    assert send("setFolder", str(tmp_path)) == str(tmp_path.resolve())
    monkeypatch.setattr(
        service, "reply", lambda history, *_, **kw: "收到" + history[-1]["content"]
    )
    assert send("send", "问题")["content"] == "收到问题"
    db.close()
    db = service.database(tmp_path / "chat.db")
    assert send("history")[-1]["content"] == "收到问题"
    assert send("folder") == str(tmp_path.resolve())
    assert send("setFolder") is None
    db.close()


def test_unknown_blocks_changed_args_until_next_turn(tmp_path):
    db = service.database(tmp_path / "chat.db")
    calls = []

    class Registry:
        def llm_schemas(self):
            return [{"name": "mcp__demo", "description": "demo", "input_schema": {}}]

        def execute(self, name, args):
            calls.append(args)
            raise TimeoutError()

    catalog = service.Catalog(None, db)
    service.attach_tools(catalog, Registry(), db, lambda *_: True)
    for i in range(2):
        response = catalog.call("tool_call", {"name": "mcp__demo", "args": {"x": i}})
        assert "未知" in response
    assert calls == [{"x": 0}]
    assert db.execute("SELECT state FROM receipts").fetchone() == ("unknown",)
    db.close()


def test_real_local_mcp_approval(tmp_path, monkeypatch):
    pytest.importorskip("mcp")
    (tmp_path / "server.py").write_text("""
from mcp.server.fastmcp import FastMCP
server = FastMCP('local')
@server.tool()
def hello(word: str) -> str:
    return 'Hello '+word
server.run()
""")
    config = tmp_path / "config.json"
    config.write_text(
        json.dumps(
            {"command": sys.executable, "args": ["server.py"], "tools": ["hello"]}
        )
    )
    monkeypatch.setenv("LULU_MCP_CONFIG", str(config))
    db = service.database(tmp_path / "chat.db")
    for allow in [False, True]:
        with service.tools(db, lambda name, detail, allow=allow: allow) as c:
            result = c.call(
                "tool_call", {"name": "mcp__hello", "args": {"word": "Lulu"}}
            )
            assert ("Hello Lulu" in result) == allow
            assert ("未授权" in result) != allow
    with pytest.raises(service.Cancelled), service.tools(db, None):
        raise service.Cancelled("stopped")
    assert db.execute("SELECT state FROM receipts").fetchall() == [("done",)]
    db.close()


def test_codex_delegation_only_when_connected(tmp_path, monkeypatch):
    monkeypatch.delenv("LULU_MCP_CONFIG", raising=False)
    db = service.database(tmp_path / "chat.db")
    tasks = []

    def model(history, catalog, *args, **kwargs):
        return catalog.call(
            "tool_call", {"name": "codex_delegate", "args": {"task": "run tests"}}
        )

    monkeypatch.setattr(service, "reply", model)
    msg = {"method": "send", "value": "请让 Codex 跑测试"}
    assert "未知工具" in service.handle(db, msg, None, None)["content"]
    result = service.handle(
        db, msg, None, None, delegate=lambda t: tasks.append(t) or "done"
    )
    assert result["content"] == "done" and tasks == ["run tests"]
    db.close()


def test_feedback_suggestion_requires_confirmation_in_desktop_rpc(
    tmp_path, monkeypatch
):
    monkeypatch.delenv("LULU_MCP_CONFIG", raising=False)
    monkeypatch.setattr(service, "reply", lambda *a, **kw: "好")
    db = service.database(tmp_path / "chat.db")

    def rpc(method, value=None):
        return service.handle(db, {"method": method, "value": value}, None, None)

    rpc("send", "简短一点")
    assert not rpc("overview")["candidates"]
    rpc("send", "请简短点")
    overview = rpc("overview")
    assert not overview["memories"]
    (candidate,) = overview["candidates"]
    assert candidate["count"] == 2
    rpc("decidePreference", {"id": candidate["id"], "accept": True})
    assert rpc("overview")["memories"][0]["text"] == candidate["text"]
    assert not rpc("overview")["candidates"]
    db.close()
