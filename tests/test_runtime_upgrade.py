import json
import pytest
from mini_harness.context import build_context_strategy
from mini_harness.loop import AgentHarness, MockLLMClient, ScriptedTurn
from mini_harness.maintenance.engine import registry
from mini_harness.maintenance.workspace import modernize_collections
from mini_harness.storage import SQLiteStore
from mini_harness.types import ToolCallRequest, canonical_json


def test_compaction_restart_roundtrip(tmp_path):
    ctx = build_context_strategy("cache-stable", tmp_path, soft_token_threshold=1, keep_recent_turns=1)
    history = []
    for i in range(4):
        history.extend(
            [
                dict(role="assistant", content=[dict(type="tool_use", name="pytest", id=str(i))]),
                dict(
                    role="user",
                    content=[
                        dict(
                            type="tool_result",
                            tool_use_id=str(i),
                            is_error=True,
                            content="AssertionError: missing",
                        )
                    ],
                ),
            ]
        )
    for cid in ("z", "b", "a"):
        ctx.record_recovery(cid, "read_file", "failed", target=cid + ".py")
    expected = ctx.prepare("sys", [], history).messages
    state = json.loads(canonical_json(ctx.snapshot(history)))
    ctx.reset_session()
    assert ctx.restore(state, history)
    assert ctx.prepare("sys", [], history).messages == expected
    assert ctx.stats.compaction_count == 1
    assert not ctx.restore(state, [{}] + history[1:])
    assert not ctx.restore({"compaction_count": 2}, history)


def test_abc_source_edits(tmp_path):
    f = tmp_path / "a.py"
    f.write_text("s='from collections'; from collections import Mapping as M\n")
    assert (
        modernize_collections(tmp_path, "a.py")[1]
        == b"s='from collections'; from collections.abc import Mapping as M\n"
    )
    f.write_bytes(b"\xef\xbb\xbfimport collections\r\nx = collections.Callable\r\n")
    assert modernize_collections(tmp_path, "a.py")[1].endswith(b"x = collections.abc.Callable\r\n")
    f.write_text("import collections\ndef f(collections): return collections.Callable\n")
    with pytest.raises(ValueError):
        modernize_collections(tmp_path, "a.py")


@pytest.mark.parametrize("engine", ["native", "graph"])
def test_same_turn_two_edits_resume(tmp_path, engine):
    if engine == "graph":
        pytest.importorskip("langgraph.checkpoint.sqlite")
        from mini_harness.maintenance.graph import run_graph
    f = tmp_path / "a.py"
    f.write_text("a.warn()\nb.warn()\n")
    calls = [
        ToolCallRequest(str(i), "rename_method", dict(path="a.py", lines=[i], old="warn", new="warning"))
        for i in (1, 2)
    ]
    model = MockLLMClient([ScriptedTurn(tool_calls=calls), ScriptedTurn(text="done")])
    model.max_tokens = 2048
    store = SQLiteStore(tmp_path / "ledger.db")
    original = store.tx6_record_tool_result

    def crash(**kwargs):
        if "b.warning" in f.read_text():
            raise RuntimeError("interrupted")
        return original(**kwargs)

    store.tx6_record_tool_result = crash
    job = dict(id="session", model="mock", goal="upgrade")

    def run(resume):
        tools = registry(tmp_path, lambda *_: None, lambda: False, lambda *_: None)
        ctx = build_context_strategy("cache-stable", tmp_path / "artifacts")
        h = AgentHarness(llm=model, tools=tools, store=store, context_strategy=ctx, workdir=tmp_path)
        if engine == "graph":
            return run_graph(tmp_path, job, h)
        return h.resume("session") if resume else h.run("upgrade", "session")

    with pytest.raises(RuntimeError, match="interrupted"):
        run(False)
    store.tx6_record_tool_result = original
    inode = f.stat().st_ino
    assert run(True).status == "completed"
    assert f.stat().st_ino == inode
    assert f.read_text() == "a.warning()\nb.warning()\n"
    assert len(model.recorded_requests) == 2
    assert [c["attempt_count"] for c in store.get_session_tool_calls("session")] == [1, 1]
    assert run(True).final_text == "done"


def test_langchain_tool_pair():
    pytest.importorskip("langchain_core")
    from langchain_core.messages import AIMessage, ToolMessage
    from mini_harness.loop.langchain_model import LangChainModel
    from mini_harness.types import LLMRequest

    class Chat:
        def bind_tools(self, tools):
            return self

        def invoke(self, messages):
            if len(messages) == 1:
                return AIMessage(content="", tool_calls=[dict(name="search", id="t1", args={"pattern": "x"})])
            assert isinstance(messages[-1], ToolMessage)
            assert messages[-2].tool_calls[0]["id"] == messages[-1].tool_call_id
            return AIMessage(content="done")

    llm = LangChainModel(Chat())
    req = LLMRequest("sys", [], [], 1, "", "")
    first = llm.complete(req)
    req.messages.extend(
        [
            dict(role="assistant", content=first.raw_content),
            dict(role="user", content=[dict(type="tool_result", tool_use_id="t1", content="ok")]),
        ]
    )
    assert llm.complete(req).text == "done"


@pytest.mark.parametrize("engine", ["native", "graph"])
@pytest.mark.parametrize("mixed", [False, True])
def test_production_source_and_independent_check(tmp_path, engine, mixed):
    if engine == "graph":
        pytest.importorskip("langgraph.checkpoint.sqlite")
    from mini_harness.maintenance.service import Service

    root = tmp_path / "project"
    root.mkdir()
    code = root / "parser.py"
    original = "import collections\ndef accepts(value): return isinstance(value, collections.Callable)\n"
    if mixed:
        original = "from collections import Counter, Callable as C\ndef accepts(value): return isinstance(value, C)\n"
    code.write_text(original)
    test = root / "test_parser.py"
    test.write_text(
        "def test_parser():\n    from parser import accepts\n    assert accepts(int) and not accepts(1)\n"
    )
    model = MockLLMClient(
        [
            ScriptedTurn(tool_calls=[ToolCallRequest("t", "pytest", {"path": test.name})]),
            ScriptedTurn(tool_calls=[ToolCallRequest("m", "upgrade_collections", {"path": code.name})]),
            ScriptedTurn(text="done"),
        ]
    )
    service = Service(root, tmp_path / "jobs", model, "mock", engine=engine)
    key = service.launch("Fix Python compatibility")
    service.pool.shutdown(wait=True)
    job = service.get(key)
    assert job["status"] == "ready", job
    if mixed:
        assert "ImportError" in job["results"][0]["original_log"]
        assert "from collections.abc import Callable as C" in job["files"][0]["diff"]
    assert code.read_text() == original
    assert model.recorded_requests[1].messages[-1]["content"][0]["is_error"]
    test.write_text("# changed after verification")
    with pytest.raises(ValueError):
        service.action(key, "apply")
    assert code.read_text() == original


def test_external_failure_retrieval(tmp_path):
    from mini_harness.maintenance.engine import registry
    from mini_harness.tools.base import ToolOutcome, ToolSpec

    folder = tmp_path / "job"
    work = folder / "work"
    work.mkdir(parents=True)
    ctx = build_context_strategy("cache-stable", folder / "artifacts")
    tools = registry(work, lambda *_: None, lambda: False, lambda *_: None)
    tools.register(
        ToolSpec("long_failure", "log", {}, "idempotent", False, False, 1, 0),
        lambda: ToolOutcome(False, "z" * 9000 + "\nAssertionError: failed"),
    )
    model = MockLLMClient(
        [ScriptedTurn(tool_calls=[ToolCallRequest("one", "long_failure", {})]), ScriptedTurn(text="done")]
    )
    store = SQLiteStore(folder / "ledger.db")
    harness = AgentHarness(llm=model, tools=tools, context_strategy=ctx, store=store, workdir=work)
    harness.run("diagnose", "job")
    (row,) = store.get_session_tool_calls("job")
    args = dict(path=row["artifact_path"], start=1, keyword="AssertionError")
    assert tools.execute("read_log", args) == (True, "2: AssertionError: failed")
    assert not tools.execute("read_log", dict(args, path=str(folder / "ledger.db")))[0]


def test_split_mixed_collections(tmp_path):
    f = tmp_path / "mixed.py"
    original = b"\xef\xbb\xbffrom collections import Counter, Mapping as M, Iterable, deque\r\nx = M\r\n"
    f.write_bytes(original)
    before, after = modernize_collections(tmp_path, f.name)
    assert before == original
    assert after == (
        b"\xef\xbb\xbffrom collections import Counter\r\nfrom collections.abc import Mapping as M, Iterable\r\n"
        b"from collections import deque\r\nx = M\r\n"
    )
    f.write_bytes(after)
    with pytest.raises(ValueError, match="没有可迁移"):
        modernize_collections(tmp_path, f.name)
    for text in (
        "from collections import Counter, Mapping # noqa",
        "from collections import (Counter, # keep\nMapping)",
    ):
        f.write_text(text)
        with pytest.raises(ValueError, match="人工拆分"):
            modernize_collections(tmp_path, f.name)


def test_verification_reasons():
    from mini_harness.maintenance.workspace import verification_issue

    green = dict(code=0, rows={"a": "passed"}, tail="")
    missing = dict(code=2, rows={}, tail="ModuleNotFoundError: No module named 'foo.bar'")
    assert "foo.bar" in verification_issue(missing, green)
    assert "未收集" in verification_issue(green, dict(code=5, rows={}, tail=""))
    assert "用例不同" in verification_issue(green, dict(green, rows={"b": "passed"}))
    assert not verification_issue(green, green)
