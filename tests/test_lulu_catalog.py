import json
import sqlite3
from datetime import UTC, datetime, timedelta

import pytest

from mini_harness.lulu import conversations, service
from mini_harness.lulu.catalog import Catalog


@pytest.fixture
def catalog(tmp_path):
    db = sqlite3.connect(tmp_path / "state.sqlite")
    root = tmp_path / "笔记"
    root.mkdir()
    try:
        yield Catalog(root, db)
    finally:
        db.close()


def run(catalog, name, **params):
    return catalog.call("tool_call", {"name": name, "args": params})


def test_entrypoints_and_discovery(catalog):
    assert [t["function"]["name"] for t in catalog.schemas()] == [
        "tool_search",
        "tool_show",
        "tool_call",
    ]
    assert "notes_search" in catalog.call("tool_search", {"query": "帮我查找笔记"})
    assert "memory_add" in catalog.call("tool_search", {"query": "记住"})
    assert "reminder_set" in catalog.call("tool_search", {"query": "定时"})
    assert "明确要求" in catalog.call("tool_show", {"name": "memory_add"})
    assert catalog.call("tool_call", {"name": "due"}).startswith("错误")
    assert run(catalog, "memory_delete", id=True).startswith("错误")
    assert run(catalog, "notes_read", path="a.md", other="x").startswith("错误")


def test_external_tools_cannot_shadow_builtin_or_leak(catalog):
    with pytest.raises(ValueError):
        catalog.add_tool("notes_read", "覆盖", {}, str)
    catalog.add_tool(
        "mcp_calendar", "读日程", {"type": "object"}, lambda args: args["date"]
    )
    assert catalog.is_write("mcp_calendar")
    assert "mcp_calendar" in catalog.call("tool_search", {"query": "日程"})
    assert run(catalog, "mcp_calendar", date="明天") == "明天"
    assert "mcp_calendar" not in Catalog(None, catalog.db).call("tool_search", {})


def test_grant_and_page(catalog):
    denied = Catalog(None, catalog.db)
    assert "授权" in run(denied, "notes_search")
    assert "授权" in run(denied, "notes_read", path="a.md")
    folder = catalog.folder / "学校"
    folder.mkdir()
    (folder / "知识点.md").write_text("例" * 4020 + "JaVa", encoding="utf-8")
    hits = json.loads(run(catalog, "notes_search", query="java"))["hits"]
    assert hits[0]["path"] == "学校/知识点.md"
    assert "JaVa" in hits[0]["excerpt"]
    page = json.loads(run(catalog, "notes_read", path=hits[0]["path"]))
    assert len(page["content"]) == page["next_offset"] == 4000
    end = json.loads(
        run(catalog, "notes_read", path=hits[0]["path"], offset=page["next_offset"])
    )
    assert end == {
        "path": hits[0]["path"],
        "next_offset": None,
        "content": "例" * 20 + "JaVa",
    }


def test_notes_stay_inside_grant(catalog):
    root = catalog.folder
    outside = root.parent / "other.md"
    outside.write_text("private")
    (root / "link.md").symlink_to(outside)
    (root / "linked").symlink_to(root.parent, target_is_directory=True)
    (root / ".hidden.md").write_text("private")
    (root / "other.py").write_text("private")
    (root / "binary.txt").write_bytes(b"private\x00")
    (root / "large.txt").write_bytes(b"x" * 300000)
    for path in [
        str(outside),
        "../other.md",
        "link.md",
        "linked/other.md",
        ".hidden.md",
        "other.py",
        "binary.txt",
        "large.txt",
    ]:
        assert run(catalog, "notes_read", path=path).startswith("错误")
    assert not json.loads(run(catalog, "notes_search"))["hits"]


def test_memory_idempotent_and_persistent(catalog):
    for _ in range(2):
        run(catalog, "memory_add", text="喜欢茶")
    new_session = Catalog(None, catalog.db)
    assert json.loads(new_session.memory()) == ["喜欢茶"]
    (item,) = json.loads(run(new_session, "memory_list"))
    assert "已忘记" in run(new_session, "memory_delete", id=item["id"])
    assert not catalog.memory()


def test_due_claimed_once_even_after_restart(catalog, monkeypatch):
    now = datetime.now(UTC).replace(microsecond=0)
    monkeypatch.setattr("mini_harness.lulu.catalog.time.time", lambda: now.timestamp())
    assert "错误" in run(
        catalog, "reminder_set", text="昨天", at=(now - timedelta(days=1)).isoformat()
    )
    assert "错误" in run(
        catalog, "reminder_set", text="无效", delay_seconds=1, at=now.isoformat()
    )
    for _ in range(2):
        run(
            catalog,
            "reminder_set",
            text="学习",
            at=(now + timedelta(seconds=2)).isoformat(),
        )
    run(catalog, "reminder_set", text="喝茶", delay_seconds=1)
    assert not catalog.due()
    first, _ = json.loads(run(catalog, "reminder_list"))
    assert "已取消" in run(catalog, "reminder_cancel", id=first["id"])
    with sqlite3.connect(catalog.folder.parent / "state.sqlite") as db:
        db.row_factory = sqlite3.Row
        new_session = Catalog(None, db)
        now += timedelta(seconds=3)
        assert new_session.due() == ["学习"]
        assert not catalog.due()
        assert not json.loads(run(new_session, "reminder_list"))


def test_failed_notification_rolls_back_claim(catalog, monkeypatch):
    run(catalog, "reminder_set", text="睡觉", delay_seconds=1)
    monkeypatch.setattr("mini_harness.lulu.catalog.time.time", lambda: 1e10)
    with pytest.raises(RuntimeError), catalog.db:
        assert catalog.due(commit=False) == ["睡觉"]
        raise RuntimeError("notification not persisted")
    assert catalog.due() == ["睡觉"]


def test_replaced_notes_folder_cannot_redirect_after_restart(catalog):
    root = catalog.folder
    root.rmdir()
    (root.parent / "outside.txt").write_text("private")
    root.symlink_to(root.parent, target_is_directory=True)
    restarted = Catalog(root, catalog.db)
    assert run(restarted, "notes_read", path="outside.txt").startswith("错误")


def test_explicit_readonly_and_tags_for_internal_history(catalog):
    catalog.add_tool(
        "history_search",
        "查对话",
        {},
        lambda params: "history",
        readonly=True,
        tags="聊天 以前",
    )
    assert not catalog.is_write("history_search")
    assert "history_search" in catalog.call("tool_search", {"query": "我们以前说到的"})
    assert "只读" in catalog.call("tool_show", {"name": "history_search"})


def test_memory_ranks_saved_topics_and_stable_styles_within_existing_budget(catalog):
    for text in (
        "回答时先说结论。",
        "知光的计数器采用异步合并",
        "Mini Harness 的 ACP 在本机运行",
        "orca 项目的版本说明",
    ):
        run(catalog, "memory_add", text=text)
    for i in range(20):
        run(catalog, "memory_add", text=f"晚餐食材 {i}")
    assert "知光的计数器采用异步合并" not in json.loads(catalog.memory("如何做晚餐"))
    selected = json.loads(catalog.memory("知光计数器怎么实现？"))
    assert len(selected) == 12
    assert selected[:3] == [
        "回答时先说结论。",
        "知光的计数器采用异步合并",
        "晚餐食材 19",
    ]
    assert json.loads(catalog.memory("连接 acp"))[1] == "Mini Harness 的 ACP 在本机运行"
    assert "orca 项目的版本说明" not in json.loads(catalog.memory("or"))
    assert len(catalog.memories()) == 24
    run(catalog, "memory_delete", id=2)
    assert "知光的计数器采用异步合并" not in json.loads(catalog.memory("知光计数器"))


def test_equivalent_style_memory_is_not_repeated(catalog):
    run(catalog, "memory_add", text="回答尽量简短。")
    run(catalog, "memory_add", text="简短一点")
    assert json.loads(catalog.memory("你好")) == ["简短一点"]
    assert len(catalog.memories()) == 2


def test_new_conversation_uses_ranked_saved_memory_without_old_chat(
    tmp_path, monkeypatch
):
    monkeypatch.delenv("LULU_MCP_CONFIG", raising=False)
    db = service.database(tmp_path / "lulu.db")
    try:
        catalog = Catalog(None, db)
        run(catalog, "memory_add", text="知光使用 Redis")
        for i in range(15):
            run(catalog, "memory_add", text=f"预约 {i}")
        with db:
            conversations.append(db, "user", "知光保密内容")
        conversations.select(db, None)
        seen = []

        def model(history, tools, status, memory, **kwargs):
            seen.append((history, json.loads(memory)))
            return "收到"

        monkeypatch.setattr(service, "reply", model)
        service.handle(db, {"method": "send", "value": "讲讲知光"}, None, None)
        ((history, memories),) = seen
        assert history == [{"role": "user", "content": "讲讲知光"}]
        assert memories[0] == "知光使用 Redis"
        assert "知光保密内容" not in memories
    finally:
        db.close()


@pytest.mark.parametrize("first", ["tool_search", "tool_show", "tool_call"])
def test_discover_optional_tools_once_only_when_needed(catalog, first):
    calls = []
    key = "mcp__test__calendar"

    def discover():
        calls.append(True)
        catalog.add_tool(key, "日历查询", {}, lambda args: "日历内容", readonly=True)

    catalog.on_discover(discover)
    catalog.schemas()
    catalog.memory("日历")
    catalog.call("tool_show", {"name": "memory_list"})
    assert run(catalog, "memory_list") == "[]"
    assert run(catalog, "mcp_calendar").startswith("错误")
    assert catalog.call("tool_search", {"query": []}).startswith("错误")
    assert catalog.call("tool_call", {"name": key, "args": []}).startswith("错误")
    assert catalog.call("wrong", {"name": key}).startswith("错误")
    assert not calls
    args = {"query": "日历"} if first == "tool_search" else {"name": key}
    assert "日历" in catalog.call(first, args)
    assert key in catalog.call("tool_search", {})
    assert "只读" in catalog.call("tool_show", {"name": key})
    assert run(catalog, key) == "日历内容"
    assert calls == [True]


def test_discovery_failure_preserves_local_catalog_and_does_not_retry(catalog):
    calls = []
    catalog.add_tool("history_search", "回顾", {}, lambda args: "历史", readonly=True)

    def discover():
        calls.append(True)
        catalog.call("tool_search", {})
        catalog.add_tool("mcp__broken", "不可用", {}, str)
        raise RuntimeError("private connector failure")

    catalog.on_discover(discover)
    result = catalog.call("tool_search", {})
    assert "memory_list" in result and "history_search" in result
    assert "mcp__broken" not in result and "private" not in result
    assert run(catalog, "mcp__broken").startswith("错误")
    assert run(catalog, "history_search") == "历史"
    assert not catalog.is_write("history_search")
    assert run(catalog, "memory_list") == "[]"
    assert calls == [True]
    with pytest.raises(ValueError):
        catalog.on_discover(discover)
