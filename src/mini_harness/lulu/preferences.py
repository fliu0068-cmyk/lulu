"""Offer fixed response-style preferences from repeated, explicit user feedback.

Inspired by AgentHerd's memory-jobs.ts distinction between one-off requests
and lasting preferences. No transcript analysis, background model or free-form
extraction: the only evidence persisted here is a rule ID and a chat row ID.
"""

from __future__ import annotations

import re
from contextlib import nullcontext

# IDs are stable across releases. Keep matching narrow: a quote, an example or
# a second clause should not be silently interpreted as the user's own wishes.
_STYLES = {
    1: (
        "回答尽量简短。",
        (
            r"(?:(?:(?:回答|回复|讲|说)(?:得)?)?(?:请|再|尽量)?(?:简短|简洁|精简|短|简单)(?:些|一点|点)"
            r"|(?:回答|回复)(?:请|再|尽量)?(?:简短|简洁|精简)|(?:尽量)?(?:简短|简洁|精简|简单)(?:地|的)?(?:回答|回复)|短回答)"
        ),
    ),
    2: (
        "优先用中文回答。",
        r"(?:(?:回答|回复)(?:时)?)?(?:尽量|优先|都)?(?:用|使用)中文(?:来)?(?:回答|回复|解释|交流|说)?",
    ),
    3: (
        "回答时先说结论。",
        r"(?:(?:回答|回复)(?:时)?)?(?:直接|先)(?:给我|告诉我|给出|给|说|讲)?结论(?:再(?:解释|讲原因|说原因))?",
    ),
    4: (
        "解释时多举具体例子。",
        r"(?:(?:解释|讲解|回答)(?:时)?)?(?:多举(?:些|几个|一点)?(?:具体的|具体)?例子|(?:用|结合)(?:具体的|具体)?例子(?:讲解|解释|说明))",
    ),
    5: (
        "比较不同方案时优先用表格。",
        r"(?:(?:比较|对比)(?:不同方案)?(?:时)?(?:优先)?用表格|(?:优先)?用表格(?:来)?(?:比较|对比))",
    ),
}
_PREFIX = r"(?:(?:以后|今后|平时)(?:都)?|我(?:更|比较)?(?:喜欢|偏好|希望)|请你|请|麻烦你|麻烦){0,2}"
_RULES = {
    id: re.compile(_PREFIX + rule + r"(?:吧|哦)?[！!。.]?")
    for id, (_, rule) in _STYLES.items()
}


def style_id(text):
    if not isinstance(text, str) or len(text) > 64:
        return None
    clean = text.strip().replace(" ", "")
    # Suggested labels are full sentences, not necessarily trigger phrases.
    for i, pattern in _RULES.items():
        if clean == _STYLES[i][0] or pattern.fullmatch(clean):
            return i
    return None


def _init(db):
    db.execute("""CREATE TABLE IF NOT EXISTS lulu_style_hits(
        source_id INTEGER PRIMARY KEY, style INTEGER NOT NULL)""")
    db.execute(
        "CREATE TABLE IF NOT EXISTS lulu_style_closed(style INTEGER PRIMARY KEY)"
    )
    db.execute("""CREATE TRIGGER IF NOT EXISTS lulu_style_remove AFTER DELETE ON chat
                 BEGIN DELETE FROM lulu_style_hits WHERE source_id=OLD.rowid; END""")


def observe(db, text, *, source_id: int):
    """Call after a successful, direct user turn. Never commit the chat transaction."""
    style = style_id(text)
    if not style or type(source_id) is not int or not 0 < source_id < 2**63:
        return
    with db if not db.in_transaction else nullcontext():
        _init(db)
        db.execute(
            """INSERT OR IGNORE INTO lulu_style_hits(source_id, style)
                  SELECT rowid,? FROM chat WHERE rowid=? AND role='user' AND kind='message' AND content=?
                  AND NOT EXISTS (SELECT 1 FROM lulu_style_closed WHERE style=?)""",
            (style, source_id, text, style),
        )


def candidates(db):
    """Only local labels, never raw chat text, are sent to the management UI."""
    _init(db)
    remembered = {
        style_id(text) for (text,) in db.execute("SELECT text FROM lulu_memory")
    }
    rows = db.execute("""SELECT style,count(*) FROM lulu_style_hits GROUP BY style
                 HAVING count(*)>=2 ORDER BY max(source_id) DESC""")
    return [
        {"id": style, "text": _STYLES[style][0], "count": count}
        for style, count in rows
        if style in _STYLES and style not in remembered
    ]


def decide(db, id: int, accept: bool) -> str:
    """The desktop management page alone can accept or dismiss a suggestion."""
    if type(id) is not int or id not in _STYLES or type(accept) is not bool:
        raise ValueError("请选择有效的偏好。")
    with db if not db.in_transaction else nullcontext():
        if not db.in_transaction:
            db.execute("BEGIN IMMEDIATE")
        if not any(item["id"] == id for item in candidates(db)):
            raise ValueError("偏好建议已失效，请刷新。")
        if accept:
            if db.execute("SELECT count(*) FROM lulu_memory").fetchone()[0] >= 32:
                raise ValueError("记忆已满，请先移除一条记忆。")
            db.execute(
                "INSERT OR IGNORE INTO lulu_memory(text) VALUES(?)", (_STYLES[id][0],)
            )
        # No repeated suggestions after a dismissal or a later explicit forget.
        db.execute("DELETE FROM lulu_style_hits WHERE style=?", (id,))
        db.execute("INSERT OR IGNORE INTO lulu_style_closed(style) VALUES(?)", (id,))
        return "已记住" if accept else "不再建议这条偏好"
