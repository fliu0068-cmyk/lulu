import sqlite3
from datetime import datetime

import pytest

from mini_harness.lulu import conversations, digest, schedule, service

NOW = datetime(2026, 12, 14, 8, 0).timestamp()
DUE = NOW + 3600
ARGS = {"query": "agent", "at": "09:00", "repeat": "weekdays", "limit": 2}


def allow(*_):
    return True


def repo(name):
    return {
        "full_name": "example/" + name,
        "private": False,
        "stargazers_count": 50,
        "description": "demo",
    }


@pytest.fixture
def db(tmp_path):
    db = service.database(tmp_path / "local.db")
    schedule.initialize(db)
    yield db
    db.close()


def test_approval_is_specific_and_rejection_is_inert(db):
    prompts = []

    def decline(title, detail):
        prompts.append(detail)
        return False

    assert not digest.subscribe(db, ARGS, decline, NOW)["subscribed"]
    assert not schedule.items(db)
    assert (
        "api.github.com" in prompts[0]
        and "agent" in prompts[0]
        and "09:00" in prompts[0]
    )
    for patch in [
        {"query": "bad\nsecret"},
        {"repeat": "weekly"},
        {"limit": True},
        {"at": "45:21"},
    ]:
        with pytest.raises(ValueError):
            digest.subscribe(db, {**ARGS, **patch}, allow, NOW)
    assert not schedule.items(db)


def test_delivery_deduplicates_and_survives_restart(db, tmp_path, monkeypatch):
    sub = digest.subscribe(db, ARGS, allow, NOW)
    monkeypatch.setattr(
        digest.github,
        "_request",
        lambda *_: {"items": [repo("One"), repo("one"), repo("two"), repo("three")]},
    )
    assert schedule.due(db, DUE) == []
    assert not digest.poll(db, DUE - 1)
    first = digest.poll(db, DUE)
    assert "One" in first and "two" in first and "three" not in first
    assert not digest.poll(db, DUE)
    reopened = service.database(tmp_path / "local.db")
    second = digest.poll(reopened, DUE + 86400)
    assert "three" in second and "One" not in second
    assert not digest.poll(reopened, DUE + 2 * 86400)
    assert [r["content"] for r in conversations.history(db)] == [first, second]
    with pytest.raises(ValueError):
        schedule.save(db, NOW, id=sub["id"], text="new")
    schedule.action(db, sub["id"], "cancel", NOW)
    assert not db.execute("SELECT * FROM lulu_seen").fetchall()
    assert not db.execute("SELECT * FROM lulu_digest").fetchall()
    reopened.close()


def test_paused_while_fetching_has_no_delivery(db, monkeypatch):
    sid = digest.subscribe(db, ARGS, allow, NOW)["id"]

    def pause(*_):
        schedule.action(db, sid, "pause", DUE)
        return {"items": [repo("a")]}

    monkeypatch.setattr(digest.github, "_request", pause)
    assert not digest.poll(db, DUE)
    assert not conversations.history(db)
    schedule.action(db, sid, "resume", DUE + 60)
    assert not digest.poll(db, DUE + 60)


def test_write_failure_rolls_back_seen_and_schedule(db, monkeypatch):
    digest.subscribe(db, ARGS, allow, NOW)
    monkeypatch.setattr(digest.github, "_request", lambda *_: {"items": [repo("one")]})
    db.execute(
        "CREATE TRIGGER broken BEFORE INSERT ON chat BEGIN SELECT RAISE(ABORT,'failed'); END"
    )
    with pytest.raises(sqlite3.IntegrityError):
        digest.poll(db, DUE)
    db.execute("DROP TRIGGER broken")
    assert "one" in digest.poll(db, DUE)


def test_offline_does_not_flood_or_lose_other_reminders(db, monkeypatch):
    digest.subscribe(db, ARGS, allow, NOW)
    schedule.save(db, NOW, text="drink", at="09:00")
    calls = []

    def fail(*a):
        calls.append(1)
        raise ValueError()

    monkeypatch.setattr(digest.github, "_request", fail)
    assert not digest.poll(db, DUE)
    assert schedule.due(db, DUE) == ["drink"]
    assert not digest.poll(db, DUE + 1)
    assert not digest.poll(db, DUE + 300)
    assert "暂时无法" in digest.poll(db, DUE + 2100)
    assert not digest.poll(db, DUE + 2200)
    assert len(calls) == 3
