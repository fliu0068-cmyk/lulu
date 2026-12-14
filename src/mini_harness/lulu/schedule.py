"""Local wall-clock reminders. A recurring plan stores just its next occurrence."""

from __future__ import annotations

import re
from contextlib import nullcontext
from datetime import datetime, time, timedelta

_FREQUENCIES = {
    "none": "一次",
    "daily": "每天",
    "weekdays": "周一至周五",
    "weekly": "每周",
}
_DAYS = "一二三四五六日"


def initialize(db):
    db.execute("""CREATE TABLE IF NOT EXISTS lulu_reminders(
        id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL,
        at REAL NOT NULL, delivered INTEGER NOT NULL DEFAULT 0,
        repeat TEXT NOT NULL DEFAULT 'none', paused INTEGER NOT NULL DEFAULT 0,
        clock TEXT)""")
    # Only acquire the migration lock if needed. Both service threads can open
    # the database at startup, so re-read the column names after obtaining it.
    if not db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='index' AND name='lulu_occurrence'"
    ).fetchone():
        with db if not db.in_transaction else nullcontext():
            if not db.in_transaction:
                db.execute("BEGIN IMMEDIATE")
            columns = {r[1] for r in db.execute("PRAGMA table_info(lulu_reminders)")}
            if "repeat" not in columns:
                db.execute(
                    "ALTER TABLE lulu_reminders ADD COLUMN repeat TEXT NOT NULL DEFAULT 'none'"
                )
            if "paused" not in columns:
                db.execute(
                    "ALTER TABLE lulu_reminders ADD COLUMN paused INTEGER NOT NULL DEFAULT 0"
                )
            if "clock" not in columns:
                db.execute("ALTER TABLE lulu_reminders ADD COLUMN clock TEXT")
            db.execute("DROP INDEX IF EXISTS lulu_pending")
            db.execute("""CREATE INDEX IF NOT EXISTS lulu_occurrence
                ON lulu_reminders(at) WHERE delivered=0""")


def _next(at, repeat, clock, now):
    """Skip missed dates in O(1), preserving local clock time across DST."""
    original = datetime.fromtimestamp(at)
    day = datetime.fromtimestamp(now).date()
    if repeat == "weekly":
        day += timedelta(days=(original.weekday() - day.weekday()) % 7)
    stamp = datetime.combine(day, time.fromisoformat(clock))
    if stamp.timestamp() <= now:
        stamp += timedelta(days=7 if repeat == "weekly" else 1)
    if repeat == "weekdays" and stamp.weekday() >= 5:
        stamp += timedelta(days=7 - stamp.weekday())
    return stamp.timestamp()


def _target(at, delay_seconds, repeat, now, weekday):
    if repeat not in _FREQUENCIES:
        raise ValueError("repeat 请用 none、daily、weekdays 或 weekly。")
    if (at is None) == (delay_seconds is None):
        raise ValueError("请只指定 at 或 delay_seconds 中的一项。")
    if weekday is not None and (repeat != "weekly" or not 1 <= weekday <= 7):
        raise ValueError("weekday 只用于 weekly，周一到周日分别为 1 到 7。")
    if delay_seconds is not None:
        if not 1 <= delay_seconds <= 31536000:
            raise ValueError("延迟秒数应在 1 至 31536000 之间。")
        target = now + delay_seconds
        local = datetime.fromtimestamp(target)
    else:
        try:
            if re.fullmatch(r"\d{1,2}:\d{2}(:\d{2})?", at):
                stamp = datetime.combine(
                    datetime.fromtimestamp(now),
                    time.fromisoformat(at.zfill(5 if len(at) <= 5 else 8)),
                )
                if stamp.timestamp() <= now:
                    stamp += timedelta(days=1)
            else:
                stamp = datetime.fromisoformat(at)
            target = stamp.timestamp()
            # Preserve the requested wall time through a spring DST gap.
            local = stamp if stamp.tzinfo is None else datetime.fromtimestamp(target)
        except (ValueError, OverflowError, OSError):
            raise ValueError("请输入有效的 ISO 8601 时间或本机时间 HH:MM。") from None
    if target <= now:
        raise ValueError("提醒时间已过，请指定未来时间。")
    if weekday is not None:
        local += timedelta(days=(weekday - local.isoweekday()) % 7)
        target = local.timestamp()
    if repeat == "weekdays" and local.weekday() >= 5:
        local += timedelta(days=7 - local.weekday())
        target = local.timestamp()
    return target, local.time().isoformat()


def _item(id, text, at, repeat, paused):
    stamp = datetime.fromtimestamp(at)
    weekday = _DAYS[stamp.weekday()]
    frequency = _FREQUENCIES[repeat]
    if repeat == "weekly":
        frequency += weekday
    clock = stamp.strftime("%H:%M:%S" if stamp.second else "%H:%M")
    label = f"{frequency} {clock}"
    if repeat == "none":
        label = f"{stamp:%Y-%m-%d} 周{weekday} {clock}"
    return {
        "id": id,
        "text": text,
        "at": stamp.astimezone().isoformat(timespec="seconds"),
        "repeat": repeat,
        "paused": bool(paused),
        "label": label,
    }


def create(db, text, at, delay_seconds, repeat, now, weekday):
    target, clock = _target(at, delay_seconds, repeat, now, weekday)
    text = text.strip()
    with db:
        # Serialise duplicate checks with scheduling and delivery. Repeating
        # plans for the same text and clock would eventually converge.
        if not db.in_transaction:
            db.execute("BEGIN IMMEDIATE")
        for row in db.execute(
            """SELECT id,text,at,repeat,paused,clock FROM lulu_reminders
                              WHERE delivered=0 AND text=? AND repeat=?""",
            (text, repeat),
        ):
            same = row[2] == target
            if repeat != "none":
                same = row[5] == clock and (
                    repeat != "weekly"
                    or datetime.fromtimestamp(row[2]).weekday()
                    == datetime.fromtimestamp(target).weekday()
                )
            if same:
                result = _item(*row[:5])
                return {**result, "scheduled": result["at"], "existing": True}
        if (
            db.execute(
                "SELECT count(*) FROM lulu_reminders WHERE delivered=0"
            ).fetchone()[0]
            >= 50
        ):
            raise ValueError("最多同时保留 50 条提醒（含已暂停）。")
        result = db.execute(
            "INSERT INTO lulu_reminders(text,at,repeat,clock) VALUES(?,?,?,?)",
            (text, target, repeat, clock),
        )
        item = _item(result.lastrowid, text, target, repeat, False)
        return {**item, "scheduled": item["at"]}


def items(db):
    return [
        _item(*row)
        for row in db.execute(
            "SELECT id,text,at,repeat,paused FROM lulu_reminders WHERE delivered=0 ORDER BY paused,at,id"
        )
    ]


def action(db, id, action, now):
    if (
        type(id) is not int
        or not 1 <= id < 2**63
        or action not in ("pause", "resume", "cancel")
    ):
        raise ValueError("提醒编号或操作无效。")
    with db:
        if not db.in_transaction:
            db.execute("BEGIN IMMEDIATE")
        row = db.execute(
            "SELECT at,repeat,paused,clock FROM lulu_reminders WHERE id=? AND delivered=0",
            (id,),
        ).fetchone()
        if not row:
            raise ValueError("未找到该待触发提醒。")
        at, repeat, paused, clock = row
        if action == "cancel":
            db.execute("DELETE FROM lulu_reminders WHERE id=?", (id,))
            return "已取消"
        if repeat == "none":
            raise ValueError("一次性提醒只能取消。")
        if action == "pause":
            db.execute("UPDATE lulu_reminders SET paused=1 WHERE id=?", (id,))
            return "已暂停"
        if paused:
            if at <= now:
                at = _next(at, repeat, clock, now)
            db.execute("UPDATE lulu_reminders SET paused=0,at=? WHERE id=?", (at, id))
        return "已恢复，下次提醒时间 " + datetime.fromtimestamp(at).strftime(
            "%Y-%m-%d %H:%M:%S"
        )


def due(db, now, *, commit=True):
    """The claim and the next occurrence share one transaction with notification storage."""
    with db if commit else nullcontext():
        rows = db.execute(
            """UPDATE lulu_reminders SET delivered=1
            WHERE delivered=0 AND paused=0 AND at<=? RETURNING id,text,at,repeat,clock""",
            (now,),
        ).fetchall()
        messages = {}
        for id, text, at, repeat, clock in sorted(rows, key=lambda r: (r[2], r[0])):
            messages[at, text] = text
            if repeat != "none":
                target = _next(at, repeat, clock, now)
                db.execute(
                    "UPDATE lulu_reminders SET delivered=0,at=? WHERE id=?",
                    (target, id),
                )
        return list(messages.values())
