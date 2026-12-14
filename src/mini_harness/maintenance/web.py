"""Local web entry point for the goal-driven engine."""

import asyncio
from contextlib import asynccontextmanager
import json
from typing import Literal
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import Response, HTMLResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool
from starlette.middleware.trustedhost import TrustedHostMiddleware
from .restricted import available


class Submit(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    goal: str = Field(min_length=3, max_length=1500)
    authorize: StrictBool
    plan_first: StrictBool = False
    auto_resume: StrictBool = False
    delay_minutes: int | None = Field(None, strict=True, ge=0, le=1440)
    patch: StrictBool = False
    continuous: StrictBool = False
    flexible: StrictBool = False
    restricted: StrictBool = False


class Answer(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    question_id: str = Field(min_length=1, max_length=128)
    text: str = Field(min_length=1, max_length=1000)


class FollowUp(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    text: str = Field(min_length=1, max_length=1500)
    allow_revision: StrictBool = False


def create_app(service):
    @asynccontextmanager
    async def lifespan(app):
        if getattr(service, "always_on", False):
            service.recover_on_start()
            service.schedule.start()
        try:
            yield
        finally:
            if getattr(service, "always_on", False):
                service.schedule.close()
            service.pool.shutdown(wait=True)

    app = FastAPI(lifespan=lifespan)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost"])

    @app.middleware("http")
    async def local(request: Request, call_next):
        if request.headers.get("origin") not in (
            None,
            "http://" + request.headers["host"],
        ):
            return JSONResponse({"detail": "仅限本地同源请求"}, 403)
        if (
            request.method == "POST"
            and request.headers.get("content-type", "").split(";")[0] != "application/json"
        ):
            return JSONResponse({"detail": "需要 JSON"}, 415)
        return await call_next(request)

    @app.exception_handler(ValueError)
    async def conflict(request, exc):
        return JSONResponse({"detail": str(exc)}, 409)

    @app.exception_handler(OSError)
    async def unavailable(request, exc):
        return JSONResponse({"detail": "任务或文件不可用，请核对项目状态"}, 409)

    @app.get("/", response_class=HTMLResponse)
    def page(classic: bool = False):
        name = "classic.html" if classic or hasattr(service, "roots") else "index.html"
        return Path(__file__).with_name(name).read_text(encoding="utf8")

    @app.get("/assets/{name}")
    def asset(name: Literal["chat.js", "review.js", "chat.css"]):
        mime = "text/css" if name.endswith(".css") else "text/javascript"
        return Response(
            Path(__file__).with_name(name).read_bytes(),
            media_type=mime,
            headers={"Cache-Control": "no-cache"},
        )

    @app.get("/jobs/{key}/download/{kind}")
    def download(key: str, kind: Literal["patch", "zip", "md"]):
        from .delivery import export

        if hasattr(service, "roots"):
            raise HTTPException(409, "请在单项目中导出")
        data = export(service, key, kind)
        return Response(
            data,
            media_type={"patch": "text/plain", "zip": "application/zip", "md": "text/markdown"}[kind],
            headers={
                "Content-Disposition": f'attachment; filename="changes-{key[:8]}.{kind}"',
                "Cache-Control": "no-store",
            },
        )

    @app.post("/jobs/{key}/brief")
    def brief(key: str):
        from .conversation import follow

        if hasattr(service, "roots"):
            raise HTTPException(409, "仅支持单项目对话")
        return dict(id=follow(service, key, "", False, summarize=True))

    @app.post("/jobs/{key}/follow")
    def follow_up(key: str, body: FollowUp):
        from .conversation import follow

        if hasattr(service, "roots"):
            raise HTTPException(409, "仅支持单项目对话")
        return dict(id=follow(service, key, body.text, body.allow_revision))

    @app.get("/jobs")
    def jobs():
        return dict(
            root=str(service.root),
            model=service.name,
            always_on=getattr(service, "always_on", False),
            clarify=getattr(service, "engine", None) == "graph",
            restricted=not hasattr(service, "roots") and available(),
            roots=getattr(service, "roots", [str(service.root)]),
            jobs=service.history(),
        )

    @app.post("/jobs", status_code=202)
    def submit(body: Submit):
        if not body.authorize:
            raise HTTPException(403, "需确认外发片段与运行测试")
        if body.plan_first and (not body.flexible or getattr(service, "engine", None) != "graph"):
            raise HTTPException(409, "先规划仅适用于 Graph 自主任务")
        if body.auto_resume and not body.flexible:
            raise HTTPException(409, "自动恢复仅支持自主编辑")
        if body.flexible and not body.continuous:
            raise HTTPException(409, "自主编辑只支持单仓连续任务")
        if body.delay_minutes is not None:
            if not (body.flexible and getattr(service, "always_on", False)) or body.patch:
                raise HTTPException(409, "排队仅支持 Always-on 单项目自主任务")
            if body.restricted and not available():
                raise HTTPException(409, "受限测试环境不可用")
            return dict(
                id=service.schedule.enqueue(
                    body.goal, body.delay_minutes, body.restricted, body.auto_resume, body.plan_first
                )
            )
        if body.continuous:
            if body.patch or hasattr(service, "roots"):
                raise HTTPException(409, "连续维护仅支持单仓任务")
            return dict(
                id=service.launch(
                    body.goal,
                    continuous=True,
                    restricted=body.restricted,
                    flexible=body.flexible,
                    auto_resume=body.auto_resume,
                    plan_first=body.plan_first,
                )
            )
        if body.restricted:
            raise HTTPException(409, "受限执行仅支持连续维护")
        if body.patch:
            if hasattr(service, "roots"):
                raise HTTPException(409, "局部补丁仅支持单仓任务")
            return dict(id=service.launch(body.goal, patch=True))
        return dict(id=service.launch(body.goal))

    @app.get("/jobs/{key}")
    def detail(key: str):
        return service.get(key)

    @app.post("/jobs/{key}/answer", status_code=202)
    def answer(key: str, body: Answer):
        if not hasattr(service, "answer"):
            raise HTTPException(409, "当前模式不支持补充需求")
        service.answer(key, body.question_id, body.text)
        return service.get(key)

    @app.post("/jobs/{key}/{action}")
    def act(key: str, action: str):
        service.action(key, action)
        return service.get(key)

    @app.get("/jobs/{key}/events")
    def events(key: str):
        service.get(key)

        async def stream():
            last = None
            while True:
                job = await asyncio.to_thread(service.get, key)
                data = json.dumps(job, ensure_ascii=False)
                if data != last:
                    yield f"data: {data}\n\n"
                    last = data
                if job["status"] not in ("running", "scheduled"):
                    return
                await asyncio.sleep(0.4)

        return StreamingResponse(stream(), media_type="text/event-stream")

    return app
