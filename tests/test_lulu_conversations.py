import json
import sqlite3
import threading

import pytest

from mini_harness.lulu import conversations as chat
from mini_harness.lulu import service


@pytest.fixture
def db(tmp_path, monkeypatch):
    monkeypatch.delenv("LULU_MCP_CONFIG", raising=False)
    database = service.database(tmp_path / "test.db")
    yield database
    database.close()


def test_migrate_keeps_original_records_and_titles(tmp_path):
    p = tmp_path / "old.db"
    old = sqlite3.connect(p)
    old.execute("CREATE TABLE chat(role TEXT,content TEXT)")
    old.executemany(
        "INSERT INTO chat VALUES(?,?)",
        [("user", "学习历史"), ("assistant", "你好"), ("assistant", "⏰ 喝水")],
    )
    old.commit()
    old.close()
    db = service.database(p)
    chat.migrate(db)
    assert chat.sessions(db) == [{"id": 1, "title": "学习历史", "active": True}]
    assert [m["role"] for m in chat.history(db)] == ["user", "assistant", "notice"]
    assert len(chat.history(db, model=True)) == 2
    db.close()


def test_cross_session_lookup_does_not_use_question_as_evidence(db):
    with db:
        chat.append(db, "user", "旧项目代号是栗子，比例 10%_A。")
        chat.append(db, "assistant", "收到")
    assert chat.select(db, None) == []
    second = chat.active(db)
    chat.select(db, None)
    assert chat.active(db) == second
    with db:
        chat.append(db, "user", "之前的项目代号是什么？")
    assert len(chat.history(db, model=True)) == 1
    assert len(chat.search(db, "项目代号")) == 2
    assert len(chat.search(db, "%_a")) == 1
    with service.tools(db, None) as cat:
        result = cat.call(
            "tool_call", {"name": "history_search", "args": {"query": "项目代号"}}
        )
    assert [r["seq"] for r in json.loads(result)] == [1]
    assert chat.select(db, 1)[0]["content"].startswith("旧项目")
    assert chat.remove(db, 1)[0]["content"].startswith("之前")
    assert not chat.search(db, "栗子")
    assert chat.remove(db, second) == []
    assert chat.sessions(db)[0]["active"]


def test_cursor_excludes_boundary(db):
    with db:
        for i in range(217):
            chat.append(db, "user", str(i))
    last = chat.history(db)
    assert len(last) == 100
    prev = chat.history(db, before=last[0]["seq"])
    assert int(prev[-1]["content"]) == 116
    assert len(chat.history(db, before=prev[0]["seq"])) == 17


def test_interruption_never_replays_question(db, monkeypatch):
    def cancel(*args, **kwargs):
        raise service.Cancelled("stopped")

    monkeypatch.setattr(service, "reply", cancel)
    result = service.handle(
        db, {"method": "send", "value": "待取消"}, None, None, cancel=threading.Event()
    )
    assert result["stopped"]
    assert not chat.history(db, model=True)
    with db:
        chat.append(db, "user", "不要再执行", "pending")
        db.execute("INSERT INTO receipts VALUES('r','mcp__test','unknown',1)")
    service.recover(db)
    service.recover(db)
    assert len(chat.history(db)) == 5
    assert not chat.history(db, model=True)
    assert len([r for r in chat.history(db) if "mcp__test" in r["content"]]) == 1


def test_receipt_stays_in_original_session(db):
    with db:
        db.execute("INSERT INTO receipts VALUES('test','mcp__update','unknown',1)")
        chat.append(db, "user", "aborted", "pending")
    chat.select(db, None)
    service.recover(db)
    assert not chat.history(db)
    assert "mcp__update" in chat.select(db, 1)[-1]["content"]
    chat.remove(db, 1)
    assert not db.execute("SELECT * FROM receipts").fetchall()
