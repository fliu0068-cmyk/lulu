"""Single-user desktop transport. Only the Electron main process owns the pipes."""

import json
import os
import queue
import sqlite3
import sys
import threading
import time
import uuid
from contextlib import ExitStack, contextmanager
from pathlib import Path

from dotenv import load_dotenv

from . import conversations as chat
from . import digest, documents, preferences
from .brain import Cancelled, reply
from .catalog import Catalog
from .conversations import history
from .github_public import attach_github


def database(path):
    db = sqlite3.connect(path, timeout=10)
    db.execute("PRAGMA journal_mode=WAL")
    chat.migrate(db)
    return db


def folder(db):
    row = db.execute("SELECT value FROM settings WHERE key='folder'").fetchone()
    return row[0] if row else None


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
                db.execute(
                    "INSERT INTO receipts VALUES (?,?,'unknown',?)",
                    (rid, name, chat.active(db)),
                )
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
def tools(db, confirm, status=None):
    root = folder(db)
    catalog = Catalog(Path(root) if root else None, db)
    chat.attach_history(catalog, db)
    attach_github(catalog, confirm)
    digest.attach(catalog, confirm)
    config = os.getenv("LULU_MCP_CONFIG")
    if not config:
        yield catalog
        return
    stack = ExitStack()
    try:
        try:
            from mini_harness.tools.base import ToolRegistry
            from mini_harness.tools.mcp_stdio import connect

            registry = ToolRegistry()
            stack.enter_context(connect(registry, Path(config)))
            attach_tools(catalog, registry, db, confirm)
        except Exception:  # noqa: BLE001 - third-party MCP failures stay local
            # An optional connector outage must not disable local chat.
            if status:
                status("外部工具暂不可用，仍可使用本地功能")
        yield catalog
    finally:
        # Do not let an optional MCP task group wrap model cancellation.
        try:
            stack.close()
        except Exception:  # noqa: BLE001 - preserve the original turn outcome
            if status:
                status("外部工具已断开")


def handle(
    db,
    request,
    status,
    confirm,
    *,
    delta=None,
    cancel=None,
    attachments=None,
    delegate=None,
):
    method, value = request["method"], request.get("value")
    if attachments is None:
        attachments = {}
    sid = chat.active(db)

    def referenced(rows):
        doc = attachments.get(chat.active(db))
        if doc:
            for row in rows:
                if row["seq"] in doc.references:
                    row["sources"] = doc.excerpts(row["seq"])
        return rows

    if method == "documentInfo":
        return attachments[sid].info() if sid in attachments else None
    if method == "setDocument":
        if sid not in attachments and len(attachments) >= 5:
            raise documents.DocumentError("已打开 5 份文件，先从其他对话移除一份。")
        attachments[sid] = documents.load(value)
        return attachments[sid].info()
    if method == "removeDocument":
        attachments.pop(sid, None)
        return None
    if method == "history":
        return referenced(history(db, before=value))
    if method == "sessions":
        return chat.sessions(db)
    if method == "switchSession":
        return referenced(chat.select(db, value))
    if method == "deleteSession":
        updated = chat.remove(db, value)
        attachments.pop(value, None)
        return referenced(updated)
    if method == "search":
        return chat.search(db, value)
    if method == "overview":
        catalog = Catalog(None, db)
        return {
            "candidates": preferences.candidates(db),
            "memories": catalog.memories(),
            "reminders": catalog.reminders(),
        }
    if method == "decidePreference":
        return preferences.decide(db, value["id"], value["accept"])
    if method == "forget":
        if type(value) is not int:
            raise ValueError("id")
        with db:
            db.execute("DELETE FROM lulu_memory WHERE id=?", (value,))
        return True
    if method in ("cancelReminder", "pauseReminder", "resumeReminder"):
        if type(value) is not int:
            raise ValueError("id")
        return Catalog(None, db).reminder_action(value, method.removesuffix("Reminder"))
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
        chat.append(db, "user", value.strip(), "pending")
        question = db.execute("SELECT last_insert_rowid()").fetchone()[0]
        conversation = history(db, 39, model=True) + [
            {"role": "user", "content": value.strip()}
        ]
        # A crash or cancel must not turn this into an instruction on the next turn.

    try:
        with tools(db, confirm, status) as catalog:
            if delegate:

                def dispatch(args):
                    task = args.get("task")
                    if (
                        set(args) != {"task"}
                        or not isinstance(task, str)
                        or not 1 <= len(task.strip()) <= 2400
                    ):
                        return "请提供简短明确的 task。"
                    return delegate(task)

                catalog.add_tool(
                    "codex_delegate",
                    "用户明确委托 Codex 查看项目、改代码或跑测试时调用。用户会选择项目并确认任务。后台排队，每次只委派一项，不支持常驻服务。",
                    {
                        "type": "object",
                        "required": ["task"],
                        "properties": {"task": {"type": "string"}},
                        "additionalProperties": False,
                    },
                    dispatch,
                    tags="codex coding agent 编程 代码 项目 修改 修复 运行 测试 委派",
                )
            refs = []
            context = catalog.memory()
            if sid in attachments:
                context = attachments[sid].attach(catalog, refs) + "\n" + context
            answer = reply(
                conversation,
                catalog,
                status,
                context,
                delta=delta,
                cancel=cancel,
            )
    except Cancelled:
        stopped = "已停止。已经执行的操作不会撤销。"
        with db:
            db.execute("UPDATE chat SET kind='aborted' WHERE rowid=?", (question,))
            chat.append(db, "assistant", stopped, "notice")
        return {"content": stopped, "stopped": True}
    except Exception:
        with db:
            db.execute("UPDATE chat SET kind='aborted' WHERE rowid=?", (question,))
            chat.append(db, "assistant", "上次回复未完成，操作结果请先核实。", "notice")
        raise
    with db:
        db.execute("UPDATE chat SET kind='message' WHERE rowid=?", (question,))
        db.execute(
            "UPDATE conversations SET title=? WHERE id=? AND title=''",
            (chat.title(value), chat.active(db)),
        )
        chat.append(db, "assistant", answer)
        seq = db.execute("SELECT last_insert_rowid()").fetchone()[0]
        if sid not in attachments:
            preferences.observe(db, value.strip(), source_id=question)
    result = {"content": answer}
    if refs:
        doc = attachments[sid]
        # Prefer actual page reads over short search hits.
        spans = sorted(set(refs), key=lambda r: (-(r[2] - r[1]), r[0], r[1]))
        selected = {}
        for page, start, end in spans:
            selected.setdefault(page, (page, start, end))
            if len(selected) == 6:
                break
        doc.references[seq] = tuple(sorted(selected.values()))
        result["sources"] = doc.excerpts(seq)
    return result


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
                for msg in messages:
                    chat.append(db, "assistant", msg, "notice")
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
    recover(db)
    serve(db, path)


def recover(db):
    with db:
        for (sid,) in db.execute(
            "UPDATE chat SET kind='aborted' WHERE kind='pending' RETURNING session"
        ).fetchall():
            chat.append(
                db, "assistant", "上次回复意外中断，没有自动重试。", "notice", sid=sid
            )
        for rid, name, sid in db.execute(
            "SELECT id,tool,session FROM receipts WHERE state='unknown'"
        ).fetchall():
            if db.execute("SELECT 1 FROM conversations WHERE id=?", (sid,)).fetchone():
                chat.append(
                    db,
                    "assistant",
                    f"上次调用 {name} 的结果未确认，请先核实。我没有重试。",
                    "notice",
                    sid=sid,
                )
            db.execute("UPDATE receipts SET state='notified' WHERE id=?", (rid,))


def serve(db, path):
    stop = threading.Event()
    turns = {}
    attachments = {}
    turns_lock = threading.Lock()
    requests, decisions = queue.Queue(), queue.Queue()

    def read():
        for line in sys.stdin:
            msg = json.loads(line)
            if msg["method"] == "stop":
                with turns_lock:
                    turn = turns.get(msg.get("value"))
                    if turn:
                        turn.set()
                emit(id=msg["id"], value=bool(turn))
                continue
            if msg["method"] == "send":
                with turns_lock:
                    turns[msg["id"]] = threading.Event()
            (decisions if msg.get("method") == "decision" else requests).put(msg)
        stop.set()
        with turns_lock:
            for turn in turns.values():
                turn.set()
        requests.put(None)
        decisions.put({})

    def delegate(task):
        rid = uuid.uuid4().hex
        with db:
            db.execute(
                "INSERT INTO receipts VALUES (?,?,'unknown',?)",
                (rid, "Codex", chat.active(db)),
            )
        emit(
            event="codex",
            value={"nonce": rid, "task": task, "conversation": chat.active(db)},
        )
        deadline = time.monotonic() + 610
        while not stop.is_set() and not cancel.is_set() and time.monotonic() < deadline:
            try:
                answer = decisions.get(timeout=0.2)
            except queue.Empty:
                continue
            if answer.get("nonce") == rid:
                if answer.get("state") in ("done", "declined"):
                    with db:
                        db.execute(
                            "UPDATE receipts SET state=? WHERE id=?",
                            (answer["state"], rid),
                        )
                return answer["value"]
        return "任务中断，请核实项目状态，不要重复执行。"

    def approve(name, detail):
        if cancel.is_set():
            return False
        nonce = uuid.uuid4().hex
        emit(event="confirm", value={"name": name, "detail": detail, "nonce": nonce})

        deadline = time.monotonic() + 90
        while not stop.is_set() and not cancel.is_set() and time.monotonic() < deadline:
            try:
                answer = decisions.get(timeout=0.2)
            except queue.Empty:
                continue
            if answer.get("nonce") == nonce:
                return answer.get("value") is True and not cancel.is_set()
        return False

    threading.Thread(target=read, daemon=True).start()
    threading.Thread(
        target=digest.worker,
        args=(path, stop, lambda text: emit(event="digest", value=text)),
        daemon=True,
    ).start()
    threading.Thread(target=alarms, args=(path, stop), daemon=True).start()
    while (msg := requests.get()) is not None:
        try:
            with turns_lock:
                cancel = turns.get(msg["id"], threading.Event())
            value = handle(
                db,
                msg,
                lambda text: emit(event="status", value=text),
                approve,
                delta=lambda text: emit(event="delta", value=text),
                cancel=cancel,
                attachments=attachments,
                delegate=delegate,
            )
            emit(id=msg["id"], value=value)
        except Exception as exc:  # noqa: BLE001 - keep the desktop RPC loop alive
            db.rollback()
            error = "暂时无法完成，请检查模型和工具配置。"
            if isinstance(exc, documents.DocumentError) or (
                type(exc) is RuntimeError and not os.getenv("LULU_MCP_CONFIG")
            ):
                error = str(exc)[:200]
            emit(id=msg["id"], error=error)
        finally:
            with turns_lock:
                turns.pop(msg["id"], None)
    db.close()


if __name__ == "__main__":
    main()
