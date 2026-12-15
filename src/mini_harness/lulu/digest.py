"""Opt-in GitHub briefings. Perform approved public reads outside the chat transaction."""

import json
import re
import sqlite3
import time

from . import conversations, schedule
from . import github_public as github

SCHEMA = {
    "type": "object",
    "required": ["at", "repeat"],
    "additionalProperties": False,
    "properties": {
        "at": {"type": "string", "description": "本机时间 HH:MM"},
        "repeat": {"type": "string", "enum": ["daily", "weekdays", "weekly"]},
        "weekday": {
            "type": "integer",
            "minimum": 1,
            "maximum": 7,
            "description": "每周时必填，周一为 1",
        },
        "query": github._SEARCH["query"],
        "language": github._SEARCH["language"],
        "days": {
            "type": "integer",
            "minimum": 1,
            "maximum": 90,
            "description": "搜索最近几天新建的仓库，默认 14",
        },
        "limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": 5,
            "description": "每次最多推荐几个，默认 3",
        },
    },
}


def attach(catalog, confirm):
    rejected = False

    def create(args):
        nonlocal rejected
        if rejected:
            return "已拒绝订阅，本轮不再询问。"

        def ask(name, details):
            nonlocal rejected
            rejected = not confirm or not confirm(name, details)
            return not rejected

        return json.dumps(
            subscribe(catalog.db, args, ask, time.time()), ensure_ascii=False
        )

    catalog.add_tool(
        "github_digest",
        "定时推荐 GitHub 新建开源项目，过滤本订阅已推荐的仓库。需确认授权；用 reminder_list 查看，reminder_pause、reminder_resume、reminder_cancel 管理。",
        SCHEMA,
        create,
        tags="github 定时 订阅 推荐 项目 日报 每天 每周 开源 推送 持续 追踪",
    )


def subscribe(db, args, confirm, now):
    if set(args) - SCHEMA["properties"].keys():
        raise ValueError("请用 tool_show 核对订阅参数。")
    at, repeat, day = args.get("at"), args.get("repeat"), args.get("weekday")
    if (
        not isinstance(at, str)
        or not re.fullmatch(r"\d\d:\d\d", at)
        or repeat not in ("daily", "weekdays", "weekly")
    ):
        raise ValueError("请指定 HH:MM 及 daily、weekdays 或 weekly。")
    if (
        repeat == "weekly"
        and type(day) is not int
        or day is not None
        and type(day) is not int
    ):
        raise ValueError("请给每周订阅指定 weekday 数字 1 到 7。")
    target, clock = schedule._target(at, None, repeat, now, day)
    limit, days = args.get("limit", 3), args.get("days", 14)
    if (
        type(limit) is not int
        or not 1 <= limit <= 5
        or type(days) is not int
        or not 1 <= days <= 90
    ):
        raise ValueError("每次最多 1 到 5 个项目，搜索范围为 1 到 90 天。")
    spec = {
        "mode": "new",
        "days": days,
        "limit": 8,
        "query": args.get("query", ""),
        "language": args.get("language", ""),
    }
    github._prepare("github_search", spec)
    topic = (
        " · ".join(x.strip() for x in [spec["query"], spec["language"]] if x.strip())
        or "全部主题"
    )
    text = f"GitHub · {topic} · 近 {days} 天新建 · 最多 {limit} 个"
    item = schedule._item(0, text, target, repeat, False)
    detail = (
        f"{item['label']}\n{text}\n\n允许按此计划向 api.github.com 发送上述公开查询，直至暂停或取消。"
        "每次从按累计星数排序的前 8 个仓库中选取未推荐的项目。没有新项目时不打扰。仅在应用运行时查询，离线错过的计划重启后合并一次。不会调用模型。"
    )
    if not confirm("订阅 GitHub 项目推荐", detail):
        return {"subscribed": False, "reason": "用户未授权，不要改设普通提醒。"}
    with db:
        db.execute("BEGIN IMMEDIATE")
        if db.execute("SELECT count(*) FROM lulu_digest").fetchone()[0] >= 6:
            raise ValueError("已有 6 个订阅，请先取消不需要的。")
        row = db.execute(
            "SELECT id FROM lulu_reminders WHERE text=? AND delivered=0 AND at=?",
            (text, target),
        ).fetchone()
        if row:
            raise ValueError("相同时间已有同名计划，请先查看 reminder_list。")
        sid = db.execute(
            """INSERT INTO lulu_reminders(text,at,repeat,clock) VALUES (?,?,?,?)""",
            (text, target, repeat, clock),
        ).lastrowid
        db.execute(
            "INSERT INTO lulu_digest(id,spec,amount) VALUES(?,?,?)",
            (sid, json.dumps(spec), limit),
        )
        return {**item, "id": sid, "subscribed": True}


def _format(text, items, incomplete):
    lines = [text + "（按累计星数，已去重）"]
    for row in items:
        desc = " ".join(row["description"].split())[:100]
        lines.append(
            f"[{row['repo']}]({row['url']}) · ★ {row['stars']}"
            + (f"\n{desc}" if desc else "")
        )
    if incomplete:
        lines.append("GitHub 仅返回了部分结果。")
    return "\n\n".join(lines)


def poll(db, now):
    """A failed or interrupted read never marks a project delivered."""
    row = db.execute(
        """SELECT r.id,r.at,r.text,r.repeat,r.clock,d.spec,d.amount,d.failures
      FROM lulu_reminders AS r JOIN lulu_digest AS d ON r.id=d.id
      WHERE r.at<=? AND d.retry<=? AND r.paused=0 ORDER BY r.at,r.id LIMIT 1""",
        (now, now),
    ).fetchone()
    if not row:
        return
    sid, at, text, repeat, clock, raw, limit, failures = row
    spec = json.loads(raw)
    try:
        path, params, _ = github._prepare("github_search", spec)
        result = github._results("github_search", spec, github._request(path, params))
    except (ValueError, TypeError, KeyError, AttributeError, IndexError):
        result = None
    with db:
        db.execute("BEGIN IMMEDIATE")
        # A user can pause or delete while GitHub is answering. Never publish stale work.
        if not db.execute(
            """SELECT 1 FROM lulu_reminders r JOIN lulu_digest d ON d.id=r.id
            WHERE r.id=? AND r.at=? AND r.paused=0 AND d.retry<=?""",
            (sid, at, now),
        ).fetchone():
            return
        if result is None and failures < 2:
            db.execute(
                "UPDATE lulu_digest SET retry=?,failures=failures+1 WHERE id=?",
                (now + (300 if failures == 0 else 1800), sid),
            )
            return
        db.execute(
            "UPDATE lulu_reminders SET at=? WHERE id=?",
            (schedule._next(at, repeat, clock, now), sid),
        )
        db.execute("UPDATE lulu_digest SET failures=0,retry=0 WHERE id=?", (sid,))
        if result is None:
            message = f"{text} 暂时无法获取 GitHub 数据，下次按计划再查。"
        else:
            chosen = []
            for entry in result["items"]:
                if db.execute(
                    "INSERT OR IGNORE INTO lulu_seen(id,repo) VALUES (?,?)",
                    (sid, entry["repo"].lower()),
                ).rowcount:
                    chosen.append(entry)
                if len(chosen) >= limit:
                    break
            if not chosen:
                return
            message = _format(text, chosen, result["incomplete"])
        conversations.append(db, "assistant", message, "digest")
        return message


def worker(path, stop, notify):
    db = sqlite3.connect(path, timeout=10)
    try:
        while not stop.wait(10):
            try:
                text = poll(db, time.time())
                if text:
                    notify(text)
            except sqlite3.OperationalError:
                db.rollback()
    finally:
        db.close()
