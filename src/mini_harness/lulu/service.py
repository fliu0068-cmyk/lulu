"""Single-user desktop transport. Only the Electron main process owns the pipes."""

from contextlib import contextmanager, ExitStack
import json
import os
from pathlib import Path
import queue
import sqlite3
import sys
import threading
import uuid

from dotenv import load_dotenv
from .brain import reply
from .catalog import Catalog


def database(path):
    db = sqlite3.connect(path, timeout=10)
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("CREATE TABLE IF NOT EXISTS chat(role TEXT, content TEXT)")
    db.execute("CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT)")
    db.execute(
        "CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY, tool TEXT, state TEXT)"
    )
    db.commit()
    return db


def history(db, limit=100):
    rows = db.execute(
        "SELECT role,content FROM chat ORDER BY rowid DESC LIMIT ?", (limit,)
    )
    return [dict(role=r, content=c) for r, c in reversed(rows.fetchall())]


def folder(db):
    row = db.execute("SELECT value FROM settings WHERE key='folder'").fetchone()
    return row[0] if row else None


def remember(db, role, text):
    with db:
        db.execute("INSERT INTO chat VALUES (?,?)", (role, text))


def attach_tools(catalog, registry, db, confirm):
    """A timeout leaves an unknown receipt. No automatic replay."""

    def bind(name):
        blocked = False

        def run(args):
            nonlocal blocked
            if blocked:
                return "本轮已拒绝或执行结果未知，不可重复请求。"
            blocked = True
            detail = json.dumps(args, ensure_ascii=False, indent=2)
            if len(detail) > 3000 or not confirm(name, detail):
                return "未授权执行，请不要重复请求。"
            rid = uuid.uuid4().hex
            with db:
                db.execute("INSERT INTO receipts VALUES (?,?,'unknown')", (rid, name))
            try:
                ok, result = registry.execute(name, args)
            except TimeoutError:
                ok = False
            if not ok:
                return "执行结果未知，请勿重试。请让用户先核实外部状态。"
            with db:
                db.execute("UPDATE receipts SET state='done' WHERE id=?", (rid,))
            blocked = False
            return result

        return run

    for spec in registry.llm_schemas():
        name = spec["name"]
        catalog.add_tool(name, spec["description"], spec["input_schema"], bind(name))


@contextmanager
def tools(db, confirm):
    root = folder(db)
    catalog = Catalog(Path(root) if root else None, db)
    config = os.getenv("LULU_MCP_CONFIG")
    if not config:
        yield catalog
        return
    with ExitStack() as stack:
        try:
            from mini_harness.tools.base import ToolRegistry
            from mini_harness.tools.mcp_stdio import connect

            registry = ToolRegistry()
            stack.enter_context(connect(registry, Path(config)))
            attach_tools(catalog, registry, db, confirm)
        except Exception:
            # An optional connector outage must not disable local chat.
            emit(event="status", value="外部工具暂不可用，仍可使用本地功能")
        yield catalog


def handle(db, request, status, confirm):
    method, value = request["method"], request.get("value")
    if method == "history":
        return history(db)
    if method == "folder":
        return folder(db)
    if method == "setFolder":
        with db:
            if value is None:
                db.execute("DELETE FROM settings WHERE key='folder'")
            elif Path(value).is_dir():
                db.execute(
                    "INSERT OR REPLACE INTO settings VALUES ('folder',?)",
                    (str(Path(value).resolve()),),
                )
            else:
                raise ValueError("folder")
        return folder(db)
    if (
        method != "send"
        or not isinstance(value, str)
        or not 0 < len(value.strip()) <= 16000
    ):
        raise ValueError("input")
    with db:
        db.execute("INSERT INTO chat VALUES ('user',?)", (value.strip(),))
        conversation = history(db, 40)
    with tools(db, confirm) as catalog:
        answer = reply(conversation, catalog, status, catalog.memory())
    remember(db, "assistant", answer)
    return {"content": answer}


_lock = threading.Lock()


def emit(**fields):
    with _lock:
        print(json.dumps(fields, ensure_ascii=False), flush=True)


def alarms(path, stop):
    db = database(path)
    catalog = Catalog(None, db)
    while not stop.wait(1):
        try:
            with db:
                messages = ["⏰ " + text for text in catalog.due(commit=False)]
                db.executemany(
                    "INSERT INTO chat VALUES ('assistant',?)", ((m,) for m in messages)
                )
            for message in messages:
                emit(event="reminder", value=message)
        except sqlite3.OperationalError:
            db.rollback()
    db.close()


def main():
    load_dotenv(Path.cwd() / ".env")
    root = Path(sys.argv[1])
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = root / "lulu.db"
    db = database(path)
    Catalog(None, db)
    with db:
        for rid, name in db.execute(
            "SELECT id,tool FROM receipts WHERE state='unknown'"
        ).fetchall():
            db.execute(
                "INSERT INTO chat VALUES ('assistant',?)",
                (f"上次调用 {name} 的结果未确认，请先核实。我没有重试。",),
            )
            db.execute("UPDATE receipts SET state='notified' WHERE id=?", (rid,))
    stop = threading.Event()
    requests, decisions = queue.Queue(), queue.Queue()

    def read():
        for line in sys.stdin:
            msg = json.loads(line)
            (decisions if msg.get("method") == "decision" else requests).put(msg)
        stop.set()
        requests.put(None)
        decisions.put({})

    def approve(name, detail):
        nonce = uuid.uuid4().hex
        emit(event="confirm", value=dict(name=name, detail=detail, nonce=nonce))
        while not stop.is_set():
            try:
                answer = decisions.get(timeout=90)
            except queue.Empty:
                return False
            if answer.get("nonce") == nonce:
                return answer.get("value") is True
        return False

    threading.Thread(target=read, daemon=True).start()
    threading.Thread(target=alarms, args=(path, stop), daemon=True).start()
    while (msg := requests.get()) is not None:
        try:
            value = handle(
                db, msg, lambda text: emit(event="status", value=text), approve
            )
            emit(id=msg["id"], value=value)
        except Exception as exc:
            db.rollback()
            error = "暂时无法完成，请检查模型和工具配置。"
            if type(exc) is RuntimeError and not os.getenv("LULU_MCP_CONFIG"):
                error = str(exc)[:200]
            emit(id=msg["id"], error=error)
    db.close()


if __name__ == "__main__":
    main()
