"""Single-user migration dashboard. Only explicit POSTs start work."""
import argparse
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager, closing
import json
import logging
from pathlib import Path
import sqlite3
import uuid

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.middleware.trustedhost import TrustedHostMiddleware

from . import migration, repair, review, semantic, verification
from .storage import SQLiteStore


class Action(BaseModel):
    # Never accept commands, paths or an edited manifest from the browser.
    model_config = ConfigDict(extra="forbid")


class Target(Action):
    old: str = Field(min_length=1, max_length=64)
    new: str = Field(min_length=1, max_length=64)
    intent: str = Field(min_length=3, max_length=400)


class Selection(Target):
    digest: str = Field(pattern=r"^[0-9a-f]{64}$")
    ids: list[int] = Field(max_length=200)
    confirm: bool = False


class RepairApproval(Action):
    digest: str = Field(pattern=r"^[0-9a-f]{64}$")


class Approval(Target):
    digest: str = Field(pattern=r"^[0-9a-f]{64}$")


LABELS = {
    "running": "开始处理", "waiting_human": "检测到冲突，等待处理",
    "completed": "处理结束，请运行回归测试", "failed": "执行失败，请检查工作区",
    "interrupted": "服务已重启，等待手动继续", "empty": "未找到可自动迁移的调用",
}


def create_app(root: Path, db: Path, *, planner=None, model_name=None,
               verify=None, paths=None) -> FastAPI:
    root = root.resolve(strict=True)
    if not root.is_dir():
        raise ValueError("Expected a workspace directory")
    if verify:
        verify = verification.target_path(root, verify)
    store = SQLiteStore(db)
    scope = str(root)

    def connection():
        conn = sqlite3.connect(db, timeout=10)
        conn.row_factory = sqlite3.Row
        return conn

    def record(conn, task, state, message=None, error=None):
        conn.execute("UPDATE migration_jobs SET status=?, error=? WHERE id=?", (state, error, task))
        conn.execute("INSERT INTO migration_updates(task,message) VALUES (?,?)",
                     (task, message or LABELS[state]))

    @asynccontextmanager
    async def lifespan(app):
        with closing(connection()) as con, con:
            con.executescript("""
                CREATE TABLE IF NOT EXISTS migration_jobs(
                    id TEXT PRIMARY KEY, root TEXT NOT NULL, manifest TEXT NOT NULL,
                    status TEXT NOT NULL, error TEXT);
                CREATE TABLE IF NOT EXISTS migration_reviews(
                    task TEXT PRIMARY KEY, details TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS migration_repairs(
                    parent TEXT PRIMARY KEY, child TEXT);
                CREATE TABLE IF NOT EXISTS migration_checks(
                    task TEXT PRIMARY KEY, details TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS migration_updates(
                    seq INTEGER PRIMARY KEY, task TEXT NOT NULL, message TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS updates_by_task ON migration_updates(task,seq);
            """)
            for row in con.execute("SELECT id FROM migration_jobs WHERE root=? AND status='running'",
                                   (scope,)).fetchall():
                # A crash may have occurred just before the skip decision committed.
                session = store.get_session(row["id"])
                pending = session and session["status"] == "waiting_human" and any(
                    r["status"] in ("unknown", "waiting_human")
                    for r in store.get_session_tool_calls(row["id"])
                )
                record(con, row["id"], "waiting_human" if pending else "interrupted")
        with ThreadPoolExecutor(max_workers=1, thread_name_prefix="migrate") as pool:
            app.state.worker = pool
            yield

    app = FastAPI(title="Mini Harness · Migration", lifespan=lifespan)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost"])

    @app.middleware("http")
    async def local_requests(request: Request, call_next):
        origin = request.headers.get("origin")
        if origin and origin != f"http://{request.headers['host']}":
            return JSONResponse({"detail": "仅允许本地同源请求"}, status_code=403)
        if request.method == "POST" and request.headers.get("content-type", "").split(";")[0] != "application/json":
            return JSONResponse({"detail": "需要 JSON 请求"}, status_code=415)
        return await call_next(request)

    def get_job(con, task):
        row = con.execute("SELECT * FROM migration_jobs WHERE id=? AND root=?", (task, scope)).fetchone()
        if row is None:
            raise HTTPException(404, "任务不存在")
        return row

    def updates(con, task, after=0):
        return [dict(r) for r in con.execute(
            "SELECT seq,message FROM migration_updates WHERE task=? AND seq>? ORDER BY seq", (task, after))]

    @app.get("/", response_class=HTMLResponse)
    def home():
        return Path(__file__).with_name("dashboard.html").read_text(encoding="utf-8")

    @app.get("/tasks/{task}")
    def snapshot(task: str):
        with closing(connection()) as con:
            con.execute("BEGIN")
            row = get_job(con, task)
            events = updates(con, task)
            link = con.execute("SELECT child FROM migration_repairs WHERE parent=?", (task,)).fetchone()
            check = con.execute("SELECT details FROM migration_checks WHERE task=?", (task,)).fetchone()
            meta = con.execute("SELECT details FROM migration_reviews WHERE task=?", (task,)).fetchone()
        calls = {json.loads(r["args_json"])["path"]: r for r in store.get_session_tool_calls(task)}
        files = []
        for item in json.loads(row["manifest"]):
            call = calls.get(item["path"], {})
            state = {"succeeded": "done", "executing": "running", "waiting_human": "conflict",
                     "unknown": "conflict", "failed": "failed", "blocked_by_hook": "failed"}.get(
                         call.get("status"), "pending")
            if state == "failed" and call.get("error_text") == "skipped":
                state = "skipped"
            files.append(dict(item, status=state, attempts=call.get("attempt_count", 0)))
        review = json.loads(meta[0]) if meta else None
        result = json.loads(check[0]) if check else None
        eligible = bool(planner and verify and paths and review and not review.get("parent")
                        and row["status"] == "completed" and result and result["code"] == 1
                        and result["target"] == verify and not link)
        return dict(id=task, can_repair=eligible, repair_used=bool(link),
                    child=link["child"] if link else None, workspace=root.name, status=row["status"], error=row["error"],
                    files=files, events=events, check=result, review=review)

    @app.get("/tasks")
    def history():
        with closing(connection()) as con:
            ids = con.execute("SELECT id FROM migration_jobs WHERE root=? ORDER BY rowid DESC LIMIT 20",
                              (scope,)).fetchall()
        return [snapshot(r["id"]) for r in ids]

    @app.post("/tasks", status_code=201)
    def scan(body: Action):
        try:
            items = [i for i in migration.plan(root) if not paths or i["path"] in paths]
        except (OSError, ValueError) as exc:
            raise HTTPException(422, str(exc)) from exc
        return save(items)

    @app.get("/workspace")
    def workspace():
        return {"workspace": root.name, "verify": verify, "paths": paths, "model": model_name if planner else None}

    def candidates(body):
        try:
            return semantic.collect(root, body.old, body.new, body.intent, paths=paths)
        except (OSError, ValueError) as exc:
            raise HTTPException(422, str(exc)) from exc

    def rescan(body):
        try:
            payload, files, digest = semantic.collect(root, body.old, body.new, body.intent,
                                                       paths=paths, local=True)
            if isinstance(body, Selection) and digest != body.digest:
                raise HTTPException(409, "代码或目标已变化，请重新扫描。没有写入文件。")
            review.annotate(payload, files)
            return payload, files, digest
        except (ValueError, OSError, SyntaxError) as exc:
            raise HTTPException(422, str(exc)) from exc

    @app.post("/scan")
    def local_scan(body: Target):
        payload, _, digest = rescan(body)
        return dict(payload=payload, digest=digest)

    @app.post("/suggest")
    def suggest(body: Selection):
        if not planner:
            raise HTTPException(409, "未配置模型")
        payload, files, _ = rescan(body)
        try:
            part, ids = review.batch(payload, body.ids)
            _, rows = semantic.propose(planner, part, files)
            return [dict(row, id=i) for i, row in zip(ids, rows)]
        except (ValueError, SyntaxError) as exc:
            raise HTTPException(422, str(exc)) from exc
        except Exception as exc:
            raise HTTPException(502, "分析未完成，可继续手动审查") from exc

    @app.post("/selection")
    def selection(body: Selection):
        payload, files, _ = rescan(body)
        try:
            items, decisions = review.select(payload, files, body.ids)
        except (ValueError, SyntaxError) as exc:
            raise HTTPException(422, str(exc)) from exc
        if not body.confirm:
            return dict(files=items)
        if not items:
            raise HTTPException(422, "至少选择一处修改")
        return save(items, dict(old=body.old, new=body.new, intent=body.intent,
                                model="逐处审查", decisions=decisions))

    @app.get("/tasks/{task}/final")
    def final(task: str):
        child = snapshot(task)
        if child["status"] != "completed" or not (child["review"] or {}).get("parent"):
            raise HTTPException(409, "没有已完成的修复")
        original = snapshot(child["review"]["parent"])
        try:
            return review.net_diff(root, original, child)
        except (OSError, ValueError, SyntaxError, KeyError) as exc:
            raise HTTPException(409, "文件已变化或无法核对，以下仅显示修复步骤") from exc

    @app.post("/candidates")
    def preview(body: Target):
        payload, _, digest = candidates(body)
        return dict(payload=payload, digest=digest)

    @app.post("/proposals", status_code=201)
    def propose(body: Approval):
        if planner is None:
            raise HTTPException(409, "当前为离线模式，请用 --model 指定模型后启动")
        payload, files, digest = candidates(body)
        if body.digest != digest:
            raise HTTPException(409, "文件或目标已改变，请重新检查片段")
        try:
            items, decisions = semantic.propose(planner, payload, files)
        except (ValueError, SyntaxError) as exc:
            raise HTTPException(422, str(exc)) from exc
        except Exception as exc:
            raise HTTPException(502, "模型请求未完成，未写入任何文件") from exc
        return save(items, dict(old=body.old, new=body.new, intent=body.intent,
                                model=model_name, decisions=decisions))

    def repair_data(task):
        job = snapshot(task)
        if not job["can_repair"]:
            raise HTTPException(409, "修复不可用或已达到一次上限")
        try:
            return repair.preview(root, job, paths, model_name)
        except (OSError, ValueError) as exc:
            raise HTTPException(409, str(exc)) from exc

    @app.post("/tasks/{task}/repair-preview")
    def repair_preview(task: str, body: Action):
        payload, _, digest = repair_data(task)
        return dict(payload=payload, digest=digest)

    @app.post("/tasks/{task}/repair", status_code=201)
    def repair_plan(task: str, body: RepairApproval):
        payload, files, digest = repair_data(task)
        if body.digest != digest:
            raise HTTPException(409, "请重新预览修复内容")
        # Reserve before the network call. A lost response must not trigger another charge.
        with closing(connection()) as con, con:
            if not con.execute("INSERT OR IGNORE INTO migration_repairs(parent) VALUES (?)",
                               (task,)).rowcount:
                raise HTTPException(409, "该任务已请求过修复")
        try:
            items, decisions = semantic.propose(planner, payload, files)
        except Exception as exc:
            raise HTTPException(502, "修复请求失败，本轮额度已使用，文件未修改") from exc
        return save(items, dict(parent=task, target=verify, old=payload["old"], new=payload["new"],
                                intent=payload["intent"], model=model_name, decisions=decisions))

    def save(items, review=None):
        if sum(len(i["diff"].encode()) for i in items) > 1_000_000:
            raise HTTPException(422, "变更预览超过 1 MB，请缩小工作目录")
        task = uuid.uuid4().hex
        with closing(connection()) as con, con:
            con.execute("INSERT INTO migration_jobs VALUES (?,?,?,'planned',NULL)",
                        (task, scope, json.dumps(items, ensure_ascii=False)))
            if review:
                con.execute("INSERT INTO migration_reviews VALUES (?,?)", (task, json.dumps(review)))
                if review.get("parent"):
                    con.execute("UPDATE migration_repairs SET child=? WHERE parent=?", (task, review["parent"]))
            if items:
                record(con, task, "planned", f"生成迁移计划，共 {len(items)} 个文件")
            else:
                record(con, task, "empty")
        return snapshot(task)

    def work(task, items, skip):
        try:
            if skip:
                conflict, = [r for r in store.get_session_tool_calls(task)
                             if r["status"] in ("unknown", "waiting_human")]
                store.record_human_resolution(task, conflict["call_id"], "failed", "skipped")

            def progress():
                with closing(connection()) as con, con:
                    row = con.execute(
                        "SELECT args_json,status FROM tool_calls WHERE session_id=? "
                        "AND status IN ('succeeded','failed') ORDER BY rowid DESC LIMIT 1", (task,)
                    ).fetchone()
                    path = json.loads(row["args_json"])["path"]
                    label = "已处理" if row["status"] == "succeeded" else "处理失败"
                    con.execute("INSERT INTO migration_updates(task,message) VALUES (?,?)",
                                (task, f"{label} · {path}"))

            session = store.get_session(task)
            if session and session["status"] == "completed":
                state = "completed"  # Interrupted during verification. Never replay the writes.
            else:
                state = migration.execute(root, store, task, items, on_progress=progress).status
            calls = store.get_session_tool_calls(task)
            if state == "completed" and (len(calls) != len(items) or any(
                c["status"] != "succeeded" and c.get("error_text") != "skipped" for c in calls
            )):
                raise RuntimeError("部分文件未完成，请检查工作区")
            if state not in ("completed", "waiting_human"):
                raise RuntimeError(f"任务未完成：{state}")
            if state == "completed" and verify:
                with closing(connection()) as con, con:
                    con.execute("INSERT INTO migration_updates(task,message) VALUES (?,?)",
                                (task, f"运行 pytest · {verify}"))
                try:
                    result_check = verification.check(root, verify)
                except Exception as exc:
                    result_check = dict(target=verify, status="error", tail=str(exc)[:300], code=None)
                message = {"passed": "测试通过", "failed": "测试失败", "timeout": "测试超时",
                           "error": "测试未启动"}[result_check["status"]]
                with closing(connection()) as con, con:
                    con.execute("INSERT OR REPLACE INTO migration_checks VALUES (?,?)",
                                (task, json.dumps(result_check)))
                    record(con, task, state, "文件处理结束 · " + message)
            else:
                with closing(connection()) as con, con:
                    record(con, task, state)
        except Exception as exc:
            logging.exception("Migration %s failed", task)
            with closing(connection()) as con, con:
                record(con, task, "failed", error=str(exc)[:300])

    def submit(task, skip):
        with closing(connection()) as con, con:
            con.execute("BEGIN IMMEDIATE")
            job = get_job(con, task)
            if paths and any(item["path"] not in paths for item in json.loads(job["manifest"])):
                raise HTTPException(409, "历史计划超出当前文件范围，请重新生成")
            meta = con.execute("SELECT details FROM migration_reviews WHERE task=?", (task,)).fetchone()
            review = json.loads(meta[0]) if meta else {}
            if review.get("parent") and (not paths or verify != review["target"]):
                raise HTTPException(409, "请沿用修复计划的文件范围与回归目标")
            allowed = ("waiting_human",) if skip else ("planned", "interrupted")
            if job["status"] not in allowed:
                raise HTTPException(409, "当前状态不允许该操作，请刷新任务")
            if con.execute("SELECT 1 FROM migration_jobs WHERE root=? AND status='running'", (scope,)).fetchone():
                raise HTTPException(409, "已有迁移任务正在执行")
            record(con, task, "running", "保留冲突文件并继续" if skip else None)
        app.state.worker.submit(work, task, json.loads(job["manifest"]), skip)
        return snapshot(task)

    @app.post("/tasks/{task}/resume", status_code=202)
    def resume(task: str, body: Action):
        return submit(task, False)

    @app.post("/tasks/{task}/skip", status_code=202)
    def skip_conflict(task: str, body: Action):
        return submit(task, True)

    @app.get("/tasks/{task}/events")
    def stream(task: str, after: int = 0, last_event_id: int | None = Header(None)):
        with closing(connection()) as con:
            get_job(con, task)

        def poll(cursor):
            with closing(connection()) as con:
                con.execute("BEGIN")
                running = get_job(con, task)["status"] == "running"
                return running, updates(con, task, cursor)

        async def feed():
            cursor = max(after, last_event_id or 0)
            while True:
                running, rows = await asyncio.to_thread(poll, cursor)
                for event in rows:
                    cursor = event["seq"]
                    yield f"id: {cursor}\ndata: {json.dumps(event)}\n\n"
                if not running:
                    return
                await asyncio.sleep(0.35)

        return StreamingResponse(feed(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache"})

    return app


def main(*, worker=False):
    import uvicorn
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workspace", type=Path)
    parser.add_argument("--db", type=Path, required=True)
    parser.add_argument("--model", help="Model for suggestions or autonomous maintenance")
    parser.add_argument("--repo", type=Path, action="append", help="Additional trusted workspace (repeatable)")
    parser.add_argument("--workers", type=int, choices=range(1, 5))
    parser.add_argument("--engine", choices=("native", "graph"), default="native")
    parser.add_argument("--adapter", choices=("native", "langchain"), default="native")
    parser.add_argument("--always-on", action="store_true", help="Supervise a local single-project graph worker (macOS/Linux)")
    parser.add_argument("--autonomous", action="store_true", help="Goal-driven mode for trusted projects; state stored next to --db")
    parser.add_argument("--verify", metavar="TEST_PATH", help="Auto-run pytest after writing (trusted projects only)")
    parser.add_argument("--include", action="append", help="Limit migration to a relative Python path (repeatable)")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    if (args.repo and not args.autonomous) or (args.workers and not args.repo):
        parser.error("--repo requires --autonomous and --workers requires --repo")
    if not args.autonomous and (args.engine != "native" or args.adapter != "native"):
        parser.error("Use --autonomous to select an engine or adapter")
    if args.engine == "graph":
        from .maintenance import graph  # noqa: F401
    if args.always_on:
        import os
        from .maintenance.supervisor import supervise
        if (os.name != "posix" or args.repo or not args.autonomous or args.engine != "graph"
                or not args.model or args.verify or args.include):
            parser.error("--always-on requires macOS/Linux, one project, --autonomous --engine graph --model")
        if not worker:
            return supervise(main)
    planner = None
    if args.model:
        from dotenv import load_dotenv
        from .loop import AnthropicLLMClient
        load_dotenv()
        if args.adapter == "langchain":
            from langchain_anthropic import ChatAnthropic
            from .loop.langchain_model import LangChainModel
            import os
            if os.getenv("ANTHROPIC_BASE_URL"):
                os.environ.pop("ANTHROPIC_AUTH_TOKEN", None)
            planner = LangChainModel(ChatAnthropic(model=args.model, max_tokens=2048,
                base_url=os.getenv("ANTHROPIC_BASE_URL"), timeout=75, max_retries=0))
        else:
            planner = AnthropicLLMClient(model=args.model, max_tokens=2048)
            planner._client = planner._client.with_options(max_retries=0, timeout=75)
    if args.autonomous:
        if not planner or args.verify or args.include:
            parser.error("--autonomous requires --model and discovers its own test scope; omit --verify and --include")
        from .maintenance.service import Service
        from .maintenance.web import create_app as maintenance_app
        state = Path(str(args.db) + ".jobs")
        options = dict(engine=args.engine, adapter=args.adapter)
        from .maintenance.supervisor import exclusive
        if args.always_on:
            config = uvicorn.Config(None, host="127.0.0.1", port=args.port, timeout_graceful_shutdown=5)
            with exclusive(state), config.bind_socket() as sock:
                service = Service(args.workspace, state, planner, args.model, always_on=True, **options)
                config.app = maintenance_app(service)
                uvicorn.Server(config).run(sockets=[sock])
            return
        with exclusive(state):
            if args.repo:
                from .maintenance.batch import Batch
                service = Batch([args.workspace, *args.repo], state, planner, args.model,
                                workers=args.workers or 2, **options)
            else:
                service = Service(args.workspace, state, planner, args.model, **options)
            uvicorn.run(maintenance_app(service), host="127.0.0.1", port=args.port)
        return
    uvicorn.run(create_app(args.workspace, args.db, planner=planner, model_name=args.model,
                           verify=args.verify, paths=args.include), host="127.0.0.1", port=args.port)


if __name__ == "__main__":
    main()
