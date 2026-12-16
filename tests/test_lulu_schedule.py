import json
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

import pytest

from mini_harness.lulu.catalog import Catalog


@pytest.fixture
def clock(monkeypatch):
    def advance(stamp):
        value = datetime.fromisoformat(stamp).timestamp()
        monkeypatch.setattr("mini_harness.lulu.catalog.time.time", lambda: value)

    advance("2026-12-18T08:30")  # Friday, local time
    return advance


@pytest.fixture
def catalog(tmp_path, clock):
    db = sqlite3.connect(tmp_path / "lulu.db")
    try:
        yield Catalog(None, db)
    finally:
        db.close()


def tool(catalog, name, **params):
    return catalog.call("tool_call", {"name": "reminder_" + name, "args": params})


def add(catalog, text="早点睡", **params):
    return json.loads(tool(catalog, "set", text=text, **params))


def test_migrate_keeps_pending_and_ignores_delivered(clock, tmp_path):
    with sqlite3.connect(tmp_path / "lulu.db") as db:
        db.execute("""CREATE TABLE lulu_reminders(id INTEGER PRIMARY KEY AUTOINCREMENT,
                   text TEXT NOT NULL, at REAL NOT NULL, delivered INTEGER NOT NULL DEFAULT 0)""")
        db.execute(
            "CREATE UNIQUE INDEX lulu_pending ON lulu_reminders(at,text) WHERE delivered=0"
        )
        db.executemany(
            "INSERT INTO lulu_reminders(text,at,delivered) VALUES(?,?,?)",
            [("旧提醒", time.time() + 1, 0), ("已读", time.time() - 1, 1)],
        )
    db.close()
    with sqlite3.connect(tmp_path / "lulu.db") as db:
        c = Catalog(None, db)
        assert c.reminders()[0]["repeat"] == "none"
        clock("2026-12-18T10:00")
        assert c.due() == ["旧提醒"]
        assert Catalog(None, db).due() == []
    db.close()


def test_daily_coalesces_after_long_sleep_and_survives_restart(
    catalog, clock, tmp_path
):
    item = add(catalog, at="8:00", repeat="daily")
    assert item["at"].startswith("2026-12-19T08:00:00")
    assert item["label"] == "每天 08:00"
    assert add(catalog, at="08:00", repeat="daily")["id"] == item["id"]
    clock("2027-05-06T08:01")
    with sqlite3.connect(tmp_path / "lulu.db") as db:
        c = Catalog(None, db)
        assert c.due() == ["早点睡"]
    db.close()
    assert catalog.due() == []
    assert catalog.reminders()[0]["at"].startswith("2027-05-07T08:00")
    clock("2027-05-07T08:00")
    assert catalog.due() == ["早点睡"]


def test_weekdays_and_one_shot_do_not_duplicate(catalog, clock):
    add(catalog, at="09:00", repeat="weekdays")
    add(catalog, at="09:00")
    clock("2026-12-18T09:00")
    assert catalog.due() == ["早点睡"]
    assert catalog.reminders()[0]["at"].startswith("2026-12-21T09:00")
    another = add(catalog, text="吃饭", at="2026-12-20T12:00", repeat="weekdays")
    assert another["at"].startswith("2026-12-21T12:00")
    clock("2026-12-27T09:00")
    assert catalog.due() == ["早点睡", "吃饭"]
    assert all(r["at"].startswith("2026-12-28") for r in catalog.reminders())


def test_weekly_pause_and_resume_skip_missed(catalog, clock):
    item = add(catalog, at="09:00", weekday=1, repeat="weekly")
    rid = item["id"]
    assert item["at"].startswith("2026-12-21T09:00")
    assert item["label"] == "每周一 09:00"
    assert "已暂停" in tool(catalog, "pause", id=rid)
    clock("2026-12-28T09:01")
    assert not catalog.due()
    assert catalog.reminders()[0]["paused"]
    assert "已恢复" in tool(catalog, "resume", id=rid)
    assert catalog.reminders()[0]["at"].startswith("2027-01-04T09:00")
    clock("2027-01-06T10:00")
    assert catalog.due() == ["早点睡"]
    assert catalog.reminders()[0]["at"].startswith("2027-01-11T09:00")
    assert catalog.reminder_action(rid, "cancel") == "已取消"
    assert not catalog.reminders()
    with pytest.raises(ValueError):
        catalog.reminder_action(rid, "resume")


def test_repeated_claim_rolls_back_with_chat(catalog, clock):
    item = add(catalog, repeat="daily", delay_seconds=1)
    clock("2026-12-18T08:31")
    with pytest.raises(RuntimeError), catalog.db:
        assert catalog.due(commit=False) == ["早点睡"]
        raise RuntimeError("Could not store notifications")
    assert catalog.reminders()[0]["at"] == item["at"]
    assert catalog.due() == ["早点睡"]
    assert catalog.reminders()[0]["at"].startswith("2026-12-19T08:30:01")


def test_bad_requests_do_not_mutate(catalog):
    for params in [
        {"repeat": "monthly"},
        {"repeat": "daily", "weekday": 1},
        {"repeat": "weekly", "weekday": 8},
    ]:
        assert tool(catalog, "set", at="09:00", text="喝茶", **params).startswith(
            "错误"
        )
    assert not catalog.reminders()
    item = add(catalog, at="08:30")
    assert item["at"].startswith("2026-12-19T08:30")
    assert "一次性" in tool(catalog, "pause", id=item["id"])
    with pytest.raises(ValueError):
        catalog.reminder_action(True, "cancel")
    assert len(catalog.reminders()) == 1


def test_concurrent_delivery_once(tmp_path, clock):
    gate = threading.Barrier(3)

    def worker():
        db = sqlite3.connect(tmp_path / "lulu.db")
        try:
            c = Catalog(None, db)
            gate.wait(timeout=5)
            add(c, at="09:00", repeat="daily")
            gate.wait(timeout=5)
            gate.wait(timeout=5)
            return c.due()
        finally:
            db.close()

    with ThreadPoolExecutor(max_workers=2) as pool:
        workers = [pool.submit(worker) for _ in range(2)]
        gate.wait(timeout=5)
        gate.wait(timeout=5)
        clock("2026-12-18T09:00")
        gate.wait(timeout=5)
        assert [text for w in workers for text in w.result()] == ["早点睡"]


@pytest.mark.skipif(not hasattr(time, "tzset"), reason="Needs local timezone control")
def test_dst_spring_gap_does_not_break_delivery(catalog, clock, monkeypatch):
    try:
        with monkeypatch.context() as m:
            m.setenv("TZ", "America/New_York")
            time.tzset()
            clock("2026-03-07T01:00")
            add(catalog, at="02:30", repeat="daily")
            add(catalog, at="03:30", repeat="daily")
            clock("2026-03-07T04:00")
            assert len(catalog.due()) == 2
            clock("2026-03-08T05:00")
            assert catalog.due()
            assert [r["at"][:16] for r in catalog.reminders()] == [
                "2026-03-09T02:30",
                "2026-03-09T03:30",
            ]
    finally:
        time.tzset()


def test_edit_is_atomic_and_preserves_date_and_id(catalog, clock):
    item = add(catalog, at="2026-12-22T09:00")
    rid = item["id"]
    assert "reminder_update" in catalog.call("tool_search", {"query": "推迟"})
    assert catalog.is_write("reminder_update")
    updated = json.loads(tool(catalog, "update", id=rid, text="起床", at="10:00"))
    assert updated["id"] == rid and updated["text"] == "起床"
    assert updated["at"].startswith("2026-12-22T10:00")
    updated = json.loads(tool(catalog, "update", id=rid, postpone_minutes=15))
    assert updated["at"].startswith("2026-12-22T10:15")
    clock("2026-12-22T10:01")
    assert not catalog.due()
    clock("2026-12-22T10:15")
    assert catalog.due() == ["起床"]
    assert "未找到" in tool(catalog, "update", id=rid, at="11:00")


def test_edit_failure_keeps_the_original(catalog):
    rid = add(catalog, at="09:00")["id"]
    add(catalog, at="10:00")
    before = catalog.reminders()
    for change in [
        {},
        {"text": ""},
        {"at": "10:00"},
        {"at": "08:00"},
        {"postpone_minutes": 1, "at": "10:00"},
    ]:
        assert tool(catalog, "update", id=rid, **change).startswith("错误")
        assert catalog.reminders() == before


def test_edit_paused_plan_after_long_sleep(catalog, clock):
    item = add(catalog, at="9:00", repeat="weekly")
    rid = item["id"]
    catalog.reminder_action(rid, "pause")
    clock("2027-01-04T10:00")
    changed = json.loads(tool(catalog, "update", id=rid, at="12:30"))
    assert changed["paused"] and changed["label"] == "每周五 12:30"
    assert changed["at"].startswith("2027-01-08T12:30")
    assert not catalog.due()
    catalog.reminder_action(rid, "resume")
    clock("2027-01-08T12:30")
    assert catalog.due() == ["早点睡"]
