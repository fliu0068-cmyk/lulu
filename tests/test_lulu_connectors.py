import json
import sys

import pytest

from mini_harness.lulu import service


def test_multiple_real_local_servers_are_lazy_and_fail_independently(
    tmp_path, monkeypatch
):
    pytest.importorskip("mcp")
    (tmp_path / "server.py").write_text("""
import sys
from pathlib import Path
from mcp.server.fastmcp import FastMCP
source = sys.argv[1]
with Path("started").open("a") as f:
    f.write(source+" ")
app = FastMCP(source)
@app.tool()
def lookup(word: str) -> str:
    return source + ":" + word
app.run()
""")
    for name in ("notes", "calendar"):
        (tmp_path / f"{name}.json").write_text(
            json.dumps(
                {
                    "command": sys.executable,
                    "args": ["server.py", name],
                    "tools": ["lookup"],
                }
            )
        )
    index = tmp_path / "apps.json"
    index.write_text(
        json.dumps(
            {
                "servers": {
                    "notes": "notes.json",
                    "offline": "missing.json",
                    "calendar": "calendar.json",
                }
            }
        )
    )
    monkeypatch.setenv("LULU_MCP_CONFIG", str(index))
    db = service.database(tmp_path / "chat.db")
    asked, status = [], []

    def authorize(name, _detail):
        asked.append(name)
        return name != "mcp__notes__lookup"

    with service.tools(db, authorize, status.append) as catalog:
        assert catalog.memory() == ""
        assert not (tmp_path / "started").exists()
        catalog.call("tool_call", {"name": "memory_list"})
        assert not (tmp_path / "started").exists()
        for _ in range(2):
            tools = json.loads(catalog.call("tool_search", {"query": "lookup"}))
            assert [t["name"] for t in tools] == [
                "mcp__notes__lookup",
                "mcp__calendar__lookup",
            ]
        assert (tmp_path / "started").read_text().split() == ["notes", "calendar"]
        assert len(status) == 1 and "offline" in status[0]
        for name in ("notes", "calendar"):
            result = catalog.call(
                "tool_call", {"name": f"mcp__{name}__lookup", "args": {"word": "today"}}
            )
            assert "未授权" in result if name == "notes" else "calendar:today" in result
    assert asked == ["mcp__notes__lookup", "mcp__calendar__lookup"]
    assert db.execute("select tool,state from receipts").fetchall() == [
        ("mcp__calendar__lookup", "done")
    ]
    db.close()
