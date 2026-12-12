import json
from pathlib import Path
import sys

import pytest

pytest.importorskip("mcp")

from mini_harness.loop import AgentHarness, MockLLMClient, ScriptedTurn
from mini_harness.tools import ToolRegistry
from mini_harness.tools.mcp_stdio import connect
from mini_harness.storage import SQLiteStore
from mini_harness.types import ToolCallRequest


def config(root: Path, names):
    path = root / "config.json"
    path.write_text(json.dumps(dict(command=sys.executable, args=["server.py"],
                                    tools=names, timeout_s=0.5)))
    return path


def test_mcp_discovery_error_timeout_and_resume(tmp_path):
    (tmp_path / "server.py").write_text("""
from mcp.server.fastmcp import FastMCP
from pathlib import Path
import asyncio
server = FastMCP("local")
@server.tool()
def echo(value: str) -> str:
    if not value:
        raise ValueError("missing value")
    return value
@server.tool()
def excluded() -> str:
    return "not selected"
@server.tool()
async def delayed() -> str:
    with Path("calls").open("a") as f:
        f.write("1")
    await asyncio.sleep(5)
    return "done"
server.run(transport="stdio")
""")
    registry = ToolRegistry()
    store = SQLiteStore(tmp_path / "db")
    with connect(registry, config(tmp_path, ["echo", "delayed"])):
        assert registry.get_spec("mcp__excluded") is None
        assert "value" in registry.get_spec("mcp__echo").input_schema["properties"]
        ok, message = registry.execute("mcp__echo", {"value": "ok"})
        assert ok and json.loads(message)["result"] == "ok"
        ok, message = registry.execute("mcp__echo", {"value": ""})
        assert not ok and "missing value" in message
        call = ToolCallRequest(id="abc", name="mcp__delayed", input={})
        model = MockLLMClient([ScriptedTurn(tool_calls=[call])])
        harness = AgentHarness(llm=model, tools=registry, store=store, workdir=tmp_path)
        assert harness.run("run", session_id="mcp").status == "waiting_human"
        assert harness.resume("mcp").status == "waiting_human"
        assert (tmp_path / "calls").read_text() == "1"
        assert store.get_session_tool_calls("mcp")[0]["attempt_count"] == 1


def test_cli_discovers_and_calls_example(tmp_path, monkeypatch):
    from mini_harness import cli
    example = Path(__file__).resolve().parents[1] / "examples" / "diagnostics_server.py"
    path = config(tmp_path, ["failed_tests"])
    settings = json.loads(path.read_text())
    settings.update(args=[str(example)], timeout_s=10)
    path.write_text(json.dumps(settings))
    call = ToolCallRequest(id="check", name="mcp__failed_tests",
                           input={"summary": "FAILED tests/test_math.py::test_add - error"})
    model = MockLLMClient([ScriptedTurn(tool_calls=[call]), ScriptedTurn(text="done")])
    monkeypatch.setattr(cli, "_default_mock_client", lambda: model)
    db = tmp_path / "db"
    assert cli.main(["run", "diagnose", "--mock", "--db", str(db), "--session-id", "demo",
                     "--workdir", str(tmp_path), "--mcp-config", str(path)]) == 0
    row, = SQLiteStore(db).get_session_tool_calls("demo")
    assert row["status"] == "succeeded" and "test_add" in row["result_text"]
    assert cli.main(["resume", "demo", "--mock", "--db", str(db), "--mcp-config", str(path)]) == 0
