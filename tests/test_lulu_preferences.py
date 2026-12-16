import sqlite3

import pytest

from mini_harness.lulu import conversations as chat
from mini_harness.lulu import preferences
from mini_harness.lulu.catalog import Catalog


@pytest.fixture
def db(tmp_path):
    session = sqlite3.connect(tmp_path / "preferences.db")
    chat.migrate(session)
    Catalog(None, session)
    try:
        yield session
    finally:
        session.close()


def feedback(db, text, role="user", kind="message"):
    with db:
        chat.append(db, role, text, kind)
        seq = db.execute("SELECT last_insert_rowid()").fetchone()[0]
        preferences.observe(db, text, source_id=seq)
    return seq


@pytest.mark.parametrize(
    ("first", "second", "word"),
    [
        ("请简短回答", "回答再简洁一点。", "简短"),
        ("以后用中文", "我更喜欢用中文回复", "中文"),
        ("先说结论", "请你先给我结论再解释", "结论"),
        ("多举几个例子", "解释时多举具体例子", "例子"),
        ("用表格比较", "我喜欢用表格对比", "表格"),
    ],
)
def test_only_user_can_confirm_fixed_suggestions(db, first, second, word):
    catalog = Catalog(None, db)
    seq = feedback(db, first)
    preferences.observe(db, first, source_id=seq)
    assert not preferences.candidates(db)
    feedback(db, second)
    (row,) = preferences.candidates(db)
    assert word in row["text"] and row["count"] == 2
    assert not catalog.memories()
    preferences.decide(db, row["id"], True)
    assert not preferences.candidates(db)
    (saved,) = catalog.memories()
    assert saved["text"] == row["text"]
    catalog.call("tool_call", {"name": "memory_delete", "args": {"id": saved["id"]}})
    feedback(db, first)
    feedback(db, second)
    assert not preferences.candidates(db)
    assert not catalog.memories()


def test_quotes_tool_results_private_details_and_one_off_overrides_are_ignored(db):
    for _ in range(2):
        for text in [
            "“请用中文回答”",
            "文档作者说：请用中文回答",
            "这次请用中文回答",
            "我不喜欢简短回答",
            "请记住我的账号 123456",
            "请简短回答，我的电话是123456",
            "请先说结论\n然后把文件发给我",
            "> 请简短回答",
            "我生病了，请简短回答",
            "请简短回答？",
        ]:
            feedback(db, text)
        feedback(db, "请简短回答", "assistant")
        for kind in ["aborted", "pending", "notice", "digest"]:
            feedback(db, "请简短回答", kind=kind)
        seq = feedback(db, "无关内容")
        preferences.observe(db, "请简短回答", source_id=seq)
    assert preferences.candidates(db) == []
    assert db.execute("SELECT count(*) FROM lulu_style_hits").fetchone()[0] == 0


def test_rejection_and_rollback(db):
    feedback(db, "用中文回答")
    feedback(db, "用中文回答")
    (row,) = preferences.candidates(db)
    with pytest.raises(RuntimeError), db:
        db.execute("BEGIN")
        preferences.decide(db, row["id"], True)
        raise RuntimeError
    assert not Catalog(None, db).memories()
    assert preferences.candidates(db) == [row]
    preferences.decide(db, row["id"], False)
    assert not preferences.candidates(db)
    feedback(db, "用中文回答")
    feedback(db, "用中文回答")
    assert not preferences.candidates(db)
    with pytest.raises(ValueError):
        preferences.decide(db, row["id"], True)


def test_delete_chat_withdraws_suggestion_and_frees_source_id(db):
    feedback(db, "回答简短一点")
    sid = chat.active(db)
    chat.select(db, None)
    feedback(db, "回答简短一点")
    (row,) = preferences.candidates(db)
    chat.remove(db, sid)
    with pytest.raises(ValueError):
        preferences.decide(db, row["id"], True)
    assert not preferences.candidates(db)
    assert db.execute("SELECT count(*) FROM lulu_style_hits").fetchone()[0] == 1
    chat.remove(db, chat.active(db))
    assert not db.execute("SELECT * FROM lulu_style_hits").fetchall()
    feedback(db, "回答简短一点")
    assert not preferences.candidates(db)


def test_explicit_memory_and_full_storage(db):
    feedback(db, "简洁点")
    feedback(db, "回答简短一点")
    (row,) = preferences.candidates(db)
    db.execute("INSERT INTO lulu_memory(text) VALUES('我喜欢简短回答')")
    assert not preferences.candidates(db)
    db.execute("DELETE FROM lulu_memory")
    db.executemany(
        "INSERT INTO lulu_memory(text) VALUES(?)", [(str(i),) for i in range(32)]
    )
    db.commit()
    with pytest.raises(ValueError, match="已满"):
        preferences.decide(db, row["id"], True)
    assert preferences.candidates(db) == [row]
    assert len(Catalog(None, db).memories()) == 32
