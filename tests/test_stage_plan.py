import pytest

pytest.importorskip("langgraph.checkpoint.sqlite")
from langchain_core.messages import AIMessage
from test_clarification import Chat, LangChainModel, Service
from mini_harness.maintenance.planning import update_plan, stage_note, record_plans
from mini_harness.storage import SQLiteStore


class Planner(Chat):
    def bind_tools(self, tools):
        if getattr(self, "required", False) and self.requests in (0, 2):
            assert [t["name"] for t in tools] == ["update_plan"]
            return self
        return super().bind_tools(tools)

    def invoke(self, messages):
        self.requests += 1
        notes = [m.content for m in messages if isinstance(m.content, str) and "阶段笔记" in m.content]
        if self.requests == 1:
            args = dict(finding="上限待确认", remaining=["问清数值", "修改分页"])
        elif self.requests == 2:
            assert "问清数值" in notes[-1]
            return AIMessage(
                content="", tool_calls=[dict(id="q", name="ask_user", args=dict(question="多少？"))]
            )
        elif self.requests == 3:
            assert "问清数值" in notes[-1] and "100" in notes[-1]
            args = dict(finding="用户要求100", remaining=["核对已有默认值", "按上限截断"])
        else:
            assert "问清数值" not in notes[-1] and "按上限截断" in notes[-1]
            assert "上限待确认" in notes[-1] and "用户要求100" in notes[-1]
            return AIMessage(content="尚未修改")
        return AIMessage(content="", tool_calls=[dict(id=f"p{self.requests}", name="update_plan", args=args)])


@pytest.mark.parametrize("required", [True, False])
def test_replan_after_restart(tmp_path, required):
    root = tmp_path / "repo"
    root.mkdir()
    (root / "page.js").write_text("let max=50;\n")
    chat = Planner()
    chat.required = required

    def create():
        return Service(
            root, tmp_path / "state", LangChainModel(chat), "mock", engine="graph", adapter="langchain"
        )

    s = create()
    key = s.launch("调整上限", continuous=True, flexible=True, plan_first=required)
    s.pool.shutdown()
    job = s.get(key)
    assert job["status"] == "awaiting_answer", job
    assert job["plans"][0]["remaining"][0] == "问清数值"
    job.pop("plans")  # Simulate an older UI projection.
    s.save(job)
    s = create()
    s.answer(key, job["question"]["id"], "100")
    s.pool.shutdown()
    job = s.get(key)
    assert job["report"] == "尚未修改", job
    rows = SQLiteStore(s.attempt(job) / "ledger.db").get_session_tool_calls(key)
    record_plans(job, rows)
    assert len(job["plans"]) == 2
    assert job["plans"][-1]["remaining"][1] == "按上限截断"
    assert "按上限截断" not in stage_note(dict(job, round=1))
    assert job["status"] not in ("ready", "applied")


def test_plan_is_bounded():
    for steps in (["同一步"] * 2, [""], ["a" * 91], list("1234567"), "run"):
        with pytest.raises(ValueError):
            update_plan("ok", steps)
    note = stage_note(dict(plans=[dict(finding=f"f{i}", remaining=[f"r{i}"], attempt=0) for i in range(5)]))
    assert "f1" not in note and "r3" not in note and "f2" in note and "r4" in note


def test_skip_plan_stops_before_tool_execution(tmp_path):
    class Skip(Chat):
        def bind_tools(self, tools):
            return self

    root = tmp_path / "repo"
    root.mkdir()
    (root / "page.js").write_text("let max=50;")
    s = Service(root, tmp_path / "state", LangChainModel(Skip()), "mock", engine="graph", adapter="langchain")
    key = s.launch("设置上限", continuous=True, flexible=True, plan_first=True)
    s.pool.shutdown()
    job = s.get(key)
    assert job["status"] == "blocked" and "计划" in job["error"]
    assert job["requests"] == 1 and not job.get("question")
