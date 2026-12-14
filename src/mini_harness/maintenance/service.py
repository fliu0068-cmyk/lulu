"""Single-process task service. One private directory per job, outside the project."""

import json
import logging
import os
import shutil
import tempfile
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from ..migration import _digest, _target
from ..storage import SQLiteStore
from ..storage.sqlite_store import TERMINAL_TOOL_STATUSES
from .engine import PauseRequested, execute
from .patches import approval, manifest
from .restricted import available
from .schedule import Schedule
from .workspace import (
    atomic,
    changes,
    check,
    collection_alias,
    migration_profile,
    rebuild_candidate,
    source_target,
    snapshot,
    test_config,
    test_file,
    verification_issue,
)


class Service:
    def __init__(
        self,
        root,
        state,
        model,
        name,
        *,
        engine="native",
        adapter="native",
        pool=None,
        always_on=False,
    ):
        self.engine, self.adapter = engine, adapter
        self.root, self.state = root.resolve(strict=True), state.resolve()
        if self.state.is_relative_to(self.root) or self.root.is_relative_to(self.state):
            raise ValueError("任务目录必须与项目目录分开")
        self.state.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.model, self.name = model, name
        self.batch = pool is not None
        self.pool = pool or ThreadPoolExecutor(max_workers=1)
        self.lock = threading.RLock()
        self.stop = threading.Event()
        self.pause = threading.Event()
        self.current = None
        self.always_on = always_on and engine == "graph" and not self.batch
        self.schedule = Schedule(self)
        self.recoverable = []
        for file in self.state.glob("*/job.json"):
            job = json.loads(file.read_text())
            if job["root"] == str(self.root) and job["status"] in (
                "running",
                "queued",
                "applying",
            ):
                if self.always_on and job["status"] == "running" and job.get("auto_resume"):
                    self.recoverable.append(job["id"])
                job["status"] = "interrupted" if job["status"] != "applying" else "partial"
                self.save(job)

    def recover_on_start(self):
        # Only jobs running at this exact restart qualify. Never scan old interrupted jobs.
        with self.lock:
            candidates, self.recoverable = self.recoverable, []
            if len(candidates) != 1 or self.current:
                return
            job = self.get(candidates[0])
            if job["status"] != "interrupted":
                return
            try:
                reason = self.recovery_blocker(job)
            except Exception:
                logging.exception("无法核对任务记录")
                reason = "无法核对任务记录"
            if reason:
                job["events"].append(dict(source="service", action="未自动恢复", detail=reason))
                job["recovery_notice"] = reason
                self.save(job)
                return
            job["recoveries"] = job.get("recoveries", 0) + 1
            job["events"].append(
                dict(
                    source="service",
                    action="服务重启，自动继续",
                    detail=str(job["recoveries"]),
                )
            )
            self.save(job)
            self.launch(key=job["id"])

    def recovery_blocker(self, job):
        from langgraph.checkpoint.sqlite import SqliteSaver

        if (
            job.get("protocol") != 4
            or not job.get("clarify")
            or job.get("agent_done")
            or job.get("verify_only")
            or job.get("pending")
        ):
            return "当前阶段需要人工核对"
        if (job["model"], job["engine"], job["adapter"]) != (
            self.name,
            self.engine,
            self.adapter,
        ):
            return "执行配置已变化"
        if job.get("recoveries", 0) >= 2 or job["requests"] >= job["request_limit"]:
            return "自动恢复次数或模型请求额度已用完"
        key = job["id"]
        folder = self.attempt(job)
        if (self.state / key / "manual-stop").exists():
            return "已收到暂停或停止指令"
        if not all((folder / name).is_file() for name in ("ledger.db", "graph.db")):
            return "缺少执行记录"
        ledger = SQLiteStore(folder / "ledger.db")
        if not ledger.get_session(key):
            return "缺少工具会话"
        rows = ledger.get_session_tool_calls(key)
        for row in rows:
            if row["status"] not in TERMINAL_TOOL_STATUSES and not (
                row["tool_name"] == "ask_user" and row["status"] == "intent"
            ):
                return "尚有工具未确认完成"
        with SqliteSaver.from_conn_string(str(folder / "graph.db")) as saver:
            if not saver.get_tuple({"configurable": {"thread_id": key}}):
                return "缺少流程检查点"
        if not (folder / "work").is_dir() or manifest(folder / "base") != job["baseline"]:
            return "任务副本不完整"
        with tempfile.TemporaryDirectory(dir=self.state) as tmp:
            source = Path(tmp) / "source"
            snapshot(self.root, source)
            if manifest(source) != job["baseline"]:
                return "原项目已变化"
            rebuild_candidate(source, rows, multi=True)
            if manifest(source) != manifest(folder / "work"):
                return "副本与已确认修改不一致"
        return None

    def save(self, job):
        job.pop("can_verify", None)  # Derived for the UI, never persist it as authorization.
        job.pop("pausing", None)
        folder = self.state / job["id"]
        tmp = folder / "job.tmp"
        tmp.write_text(json.dumps(job, ensure_ascii=False))
        os.replace(tmp, folder / "job.json")

    def get(self, key):
        if not isinstance(key, str) or uuid.UUID(hex=key).hex != key:
            raise ValueError("任务不存在")
        job = json.loads((self.state / key / "job.json").read_text())
        if job["root"] != str(self.root):
            raise ValueError("项目不匹配")
        if (
            job["status"] == "blocked"
            and job["tests"]
            and (
                job.get("stop_reason") == "max_turns_reached"
                or job.get("error") == "执行未完成 · max_turns_reached"
            )
            and not job.get("verify_only")
        ):
            job["can_verify"] = True
        if self.current == key and self.pause.is_set() and job["status"] == "running":
            job["pausing"] = True
        return job

    def history(self):
        files = sorted(self.state.glob("*/job.json"), key=lambda p: p.stat().st_mtime, reverse=True)
        jobs = [json.loads(p.read_text()) for p in files]
        local = [j for j in jobs if j["root"] == str(self.root)]
        return [
            dict(id=j["id"], goal=j["goal"], status=j["status"])
            for index, j in enumerate(local)
            if index < 20 or j["status"] in ("scheduled", "awaiting_answer", "waiting_human", "running")
        ]

    def stage(self, key, goal, patch=False, continuous=False, restricted=False, flexible=False):
        if flexible and (not continuous or patch or self.batch):
            raise ValueError("自主编辑只支持单仓连续任务")
        (self.state / key).mkdir(mode=0o700)
        job = dict(
            id=key,
            protocol=4 if flexible else 3 if continuous else 2 if patch else 1,
            restricted=restricted,
            engine=self.engine,
            adapter=self.adapter,
            root=str(self.root),
            goal=goal,
            pydantic=migration_profile(goal),
            model=self.name,
            events=[],
            requests=0,
            tests={},
            files=[],
            results=[],
            applied=[],
        )
        if flexible:
            job["conversational"] = True
        if flexible and self.engine == "graph":
            job["clarify"] = True
            job["planning"] = True
        if continuous:
            job["repair_limit"] = 2
            job["request_limit"] = 30
            job["guided_reads"] = True
            job["read_feedback"] = True
        job["status"] = "interrupted"
        self.save(job)
        return job

    def attempt(self, job):
        root = self.state / job["id"]
        if job.get("round", 0) > 1:
            return root / "revision-2"
        return root / "revision" if job.get("round") else root

    def launch(
        self,
        goal=None,
        key=None,
        *,
        patch=False,
        consent=None,
        continuous=False,
        restricted=False,
        flexible=False,
        auto_resume=False,
        plan_first=False,
    ):
        with self.lock:
            if self.current:
                raise ValueError("已有任务运行中")
            if key:
                job = self.get(key)
                if job["status"] not in ("paused", "interrupted") or job["model"] != self.name:
                    raise ValueError("当前任务不可恢复")
                if job.get("engine", "native") != self.engine or job.get("adapter", "native") != self.adapter:
                    raise ValueError("请沿用原执行引擎和模型适配器")
                folder = self.attempt(job)
                job["resume"] = (folder / "ledger.db").exists() and bool(
                    SQLiteStore(folder / "ledger.db").get_session(key)
                )
            else:
                if restricted and (not continuous or not available()):
                    raise ValueError("受限测试环境不可用，未启动任务")
                if plan_first and not (flexible and self.engine == "graph"):
                    raise ValueError("先规划仅适用于 Graph 自主任务")
                if auto_resume and not (self.always_on and flexible):
                    raise ValueError("当前模式未开启自动恢复")
                key = uuid.uuid4().hex
                job = self.stage(key, goal, patch, continuous, restricted, flexible)
                if plan_first:
                    job["plan_first"] = True
                if auto_resume:
                    job["auto_resume"] = True
            return self.start_job(job, consent)

    def start_job(self, job, consent=None):
        # Caller holds the service lock. Claim on disk before submitting to the pool.
        key = job["id"]
        job.pop("recovery_notice", None)
        (self.state / key / "manual-stop").unlink(missing_ok=True)
        job["status"] = "queued" if self.batch else "running"
        self.save(job)
        self.stop.clear()
        self.pause.clear()
        self.current = key
        self.pool.submit(self.run, job, consent)
        return key

    def run(self, job, consent=None):
        try:
            while self._attempt(job, consent):
                consent = None
        finally:
            with self.lock:
                self.current = None
                self.schedule.wake()

    def _attempt(self, job, consent):
        flexible = job.get("protocol") == 4
        continuous = job.get("protocol") in (3, 4)
        patch = job.get("protocol") in (2, 3, 4)
        restricted = job.get("restricted", False)
        retry = False
        folder = self.attempt(job)
        base, work = folder / "base", folder / "work"

        def event(source, action, detail=""):
            job["events"].append(dict(source=source, action=action, detail=str(detail)[:180]))
            if continuous:
                if source == "verifier":
                    job["phase"] = "复核改动"
                elif action == "副本已更新":
                    job.setdefault("modified", []).append(detail)
                    job["phase"] = "整理修改"
                elif action in ("edit_file", "upgrade_collections", "rename_method"):
                    job["phase"] = "修改副本"
                elif action == "pytest":
                    job["phase"] = "检查测试范围" if job.get("modified") else "复现问题"
                elif not job.get("modified"):
                    job["phase"] = (
                        "根据失败结果补修"
                        if job.get("round")
                        else "分析测试失败"
                        if job.get("findings")
                        else "定位问题"
                    )
            self.save(job)

        def reserve():
            if self.stop.is_set() or job["requests"] >= job.get("request_limit", 10):
                raise ValueError("已停止或达到模型请求上限")
            job["requests"] += 1
            self.save(job)

        def tested(path, result):
            job["tests"][path] = result["code"]
            if continuous:
                cases = [k[:150] for k, v in result["rows"].items() if v == "failed"]
                reason = next(
                    (
                        line[1:].strip()[:200]
                        for line in result["tail"].splitlines()
                        if line.startswith("E ") and line[1:].strip()
                    ),
                    "",
                )
                job.setdefault("findings", {})[path] = dict(
                    reason=reason,
                    passed=result["passed"],
                    total=result["total"],
                    failed=len(cases),
                    examples=cases[:3],
                    code=result["code"],
                )
            event(
                "runner",
                "测试结果",
                f"{path} · {result['passed']}/{result['total']} 通过"
                if result["total"]
                else f"{path} · 未收集到用例，pytest 退出码 {result['code']}",
            )

        try:
            folder.mkdir(mode=0o700, exist_ok=True)
            if self.stop.is_set():
                return
            if restricted and not available():
                raise ValueError("受限环境不可用，已停止，未降级到直接执行")
            profile = job.get("pydantic", "")
            if profile and migration_profile(job["goal"]) != profile:
                raise ValueError("Pydantic 版本已变化，请重新验证")
            job["status"] = "running"
            self.save(job)
            if (job.get("verify_only") or (patch and job.get("agent_done"))) and not job.get("resume"):
                raise ValueError("原执行记录缺失，无法单独复核")
            if not job.get("resume"):
                event("service", "准备独立副本")
                for dest in (base, work):
                    if dest.exists():
                        shutil.rmtree(dest)
                if job.get("round"):
                    shutil.copytree(folder.parent / "base", base)
                    if manifest(base) != job["baseline"]:
                        raise ValueError("原始基线已变化，停止补修")
                else:
                    snapshot(self.root, base)
                    if job.get("scheduled_source") and manifest(base) != job["scheduled_source"]:
                        raise ValueError("排队期间原项目已变化，请核对后重新提交")
                    if continuous:
                        modules = sorted(
                            p.relative_to(base).as_posix()
                            for p in base.rglob("*.py")
                            if p.name.startswith("test_") or p.name.endswith("_test.py")
                        )
                        if flexible:
                            job["has_test_modules"] = bool(modules)
                        if 1 <= len(modules) <= 3 and sum(map(len, modules)) <= 480:
                            job["test_candidates"] = modules
                shutil.copytree(base, work)
                if patch:
                    job["baseline"] = manifest(base)
                    self.save(job)
            if not job.get("agent_done") and not job.get("verify_only"):
                event("service", "等待模型选择工具")
                result = execute(
                    folder,
                    job,
                    self.model,
                    event,
                    self.stop.is_set,
                    tested,
                    reserve,
                    self.pause.is_set,
                )
                job["report"] = result.final_text[:3000]
                if result.status == "awaiting_answer":
                    job.update(status="awaiting_answer", phase="等待补充需求")
                    event("service", "等待补充需求")
                    return
                if result.status == "waiting_human":
                    ledger = SQLiteStore(folder / "ledger.db")
                    row = next(
                        r
                        for r in ledger.get_session_tool_calls(job["id"])
                        if r["status"] in ("unknown", "waiting_human")
                    )
                    job["pending"] = dict(
                        call=row["call_id"],
                        tool=row["tool_name"],
                        path=json.loads(row["args_json"]).get("path", ""),
                    )
                    job["status"] = "waiting_human"
                    return
                if patch and result.status in ("candidate", "max_turns_reached"):
                    job["candidate_stop"] = True
                elif result.status == "max_turns_reached":
                    job["stop_reason"] = result.status
                    raise ValueError("已达模型轮次上限，任务未完成")
                elif result.status != "completed":
                    raise ValueError(f"执行未完成 · {result.status}")
                job["agent_done"] = True
                self.save(job)
            if patch and manifest(base) != job["baseline"]:
                raise ValueError("基线已变化")
            job["files"] = changes(base, work, multi=flexible)
            if patch and not job["files"] and job.get("candidate_stop"):
                raise ValueError("达到轮次上限，未生成修改")
            if job.get("verify_only") and not job["files"]:
                raise ValueError("没有可复核的候选修改")
            if any(f["path"] not in job["tests"] and test_file(f["path"]) for f in job["files"]):
                raise ValueError("修改的测试模块未全部执行，不能应用")
            has_python = any(item["path"].endswith(".py") for item in job["files"])
            if not job["tests"]:
                if not flexible or not job["files"]:
                    raise ValueError("没有可独立复测的测试文件")
                if has_python and job.get("has_test_modules"):
                    raise ValueError("发现 Python 测试文件但未执行，不能按无测试任务写回")
            event("verifier", "在干净副本上独立复核")
            job["results"] = []
            with tempfile.TemporaryDirectory(dir=folder) as tmp:
                candidate = shutil.copytree(base, Path(tmp) / "candidate")
                ledger = SQLiteStore(folder / "ledger.db")
                calls = ledger.get_session_tool_calls(job["id"])
                if job.get("verify_only") and (
                    not calls
                    or any(c["status"] not in TERMINAL_TOOL_STATUSES for c in calls)
                    or ledger.get_latest_turn(job["id"])["status"] != "completed"
                ):
                    raise ValueError("仍有工具或轮次未完成，不能单独复核")
                rebuild_candidate(candidate, calls, multi=flexible)
                if changes(base, candidate, multi=flexible) != job["files"]:
                    raise ValueError("存在未记录或不匹配的修改，停止验收")
                expected = None
                if patch:
                    expected = manifest(candidate)
                    if any(
                        expected == prior["digest"]
                        for prior in job.get("earlier", []) + [job.get("previous", {})]
                        if prior
                    ):
                        raise ValueError("补修没有改变候选，已停止")
                    if expected != manifest(work):
                        raise ValueError("候选目录与执行账本不一致")
                    if job["files"]:
                        edits = [
                            c
                            for c in calls
                            if c["side_effect"] == "keyed-idempotent" and c["status"] == "succeeded"
                        ]
                        if not 1 <= len(edits) <= (6 if continuous else 1) or any(
                            c["status"] not in TERMINAL_TOOL_STATUSES for c in calls
                        ):
                            raise ValueError("修改记录不完整")
                        if flexible and not job["tests"]:
                            if any(c["tool_name"] == "pytest" for c in calls):
                                raise ValueError("测试未产生可核对结果，不能按无测试任务写回")
                            self.mark_unverified(job, expected)
                            return
                        if consent is None and restricted and not job.get("approved"):
                            job["nonce"] = uuid.uuid4().hex
                            consent = approval(job, expected)
                            event(
                                "verifier",
                                "在受限进程中自动复核",
                                f"{len(job['files'])} 个文件",
                            )
                        if consent is None:
                            job["nonce"] = uuid.uuid4().hex
                            job["approval"] = approval(job, expected)
                            job["status"] = "review"
                            event("service", "等待确认运行候选代码")
                            return
                        if consent != approval(job, expected):
                            raise ValueError("候选或运行配置已变化，请重新核对")
                        job["approved"] = consent
                        event("service", "已确认本次复测", consent[:12])
                for path in job["tests"]:
                    before = check(
                        base,
                        path,
                        self.stop.is_set,
                        profile,
                        expected_tree=job.get("baseline"),
                        restricted=restricted,
                    )
                    after = check(
                        candidate,
                        path,
                        self.stop.is_set,
                        profile,
                        expected_tree=expected,
                        restricted=restricted,
                    )
                    alias = collection_alias(before, job["files"], calls, base)
                    reference = before
                    if alias:
                        event(
                            "verifier",
                            "核对原测试范围",
                            f"临时恢复 collections.{alias}",
                        )
                        reference = check(
                            base,
                            path,
                            self.stop.is_set,
                            profile,
                            compat=alias,
                            restricted=restricted,
                            expected_tree=job.get("baseline"),
                        )
                    issue = verification_issue(reference, after)
                    if alias and (reference["code"] or reference["passed"] != reference["total"]):
                        issue = "临时兼容环境下原测试未全部通过，无法确认迁移结果"

                    if (
                        restricted
                        and issue
                        and any(
                            marker in result["tail"]
                            for result in (before, after)
                            for marker in (
                                "sandbox blocked",
                                "PermissionError: [Errno 1] Operation not permitted",
                            )
                        )
                    ):
                        issue = "受限环境可能阻止加载依赖或创建子进程，请检查日志。未自动切换环境。"
                        job["environment_blocked"] = True
                    comparable = (
                        not job.get("environment_blocked")
                        and before["code"] in (0, 1)
                        and after["code"] == 1
                        and before["rows"].keys() == after["rows"].keys()
                        and "failed" in after["rows"].values()
                        and all(
                            not r["duplicates"]
                            and not r["failures"]
                            and not r["deselected"]
                            and set(r["rows"].values()) <= {"passed", "failed"}
                            for r in (before, after)
                        )
                    )
                    job["results"].append(
                        dict(
                            path=path,
                            repairable=comparable,
                            failed_cases=[k[:240] for k, v in after["rows"].items() if v == "failed"][:8],
                            before=before["passed"],
                            compat=alias,
                            reference_total=reference["total"],
                            reference_passed=reference["passed"],
                            reference_log=reference["tail"][-6000:] if alias else "",
                            total=before["total"],
                            after=after["passed"],
                            after_total=after["total"],
                            ok=not issue,
                            issue=issue,
                            original_log=before["tail"][-6000:] if before["code"] else "",
                            log=after["tail"][-6000:],
                        )
                    )
                    self.save(job)
            if not all(r["ok"] for r in job["results"]):
                if (
                    patch
                    and job.get("approved")
                    and job.get("round", 0) < job.get("repair_limit", 1)
                    and job["requests"]
                    <= job.get("request_limit", 10) - 2  # Fresh read and edit require separate decisions.
                    and all(r["ok"] or r["repairable"] for r in job["results"])
                ):
                    job["can_repair"] = True
                    if restricted:
                        self.begin_repair(job, folder)
                        retry = True
                        return True
                raise ValueError(next(r["issue"] for r in job["results"] if not r["ok"]))
            if flexible and any(not f["path"].endswith(".py") for f in job["files"]):
                # Passing Python tests cannot establish coverage of other languages.
                self.mark_unverified(job, expected)
                return
            if (
                not flexible
                and job["files"]
                and not any(r["compat"] or r["before"] < r["total"] for r in job["results"])
            ):
                raise ValueError("原测试已通过，未证实修改必要性")
            job["status"] = "ready" if job["files"] else "unchanged"
        except PauseRequested:
            job.update(status="paused", phase="已暂停")
            event("service", "已在工具轮次之间暂停")
        except Exception as exc:
            logging.exception("维护任务未完成 %s", job["id"])
            job["error"] = str(exc)[:300] if type(exc) is ValueError else "任务中止，请查看本地服务日志"
            job["status"] = "blocked"
        finally:
            with self.lock:
                if self.stop.is_set():
                    job["status"] = "cancelled"
                if retry and not self.stop.is_set():
                    job.update(status="running", resume=False)
                    self.save(job)

                else:
                    self.save(job)

    @staticmethod
    def mark_unverified(job, digest):
        # Distinct from consent to execute tests. Rotate on each new review.
        job["nonce"] = uuid.uuid4().hex
        job["manual_token"] = approval(job, digest)
        job["status"] = "unverified"
        job["events"].append({"source": "service", "action": "等待人工审查未验证的修改", "detail": ""})

    def begin_repair(self, job, folder):
        digest = manifest(folder / "work")
        if approval(job, digest) != job["approved"]:
            raise ValueError("已验收的候选发生变化")
        if job.get("previous"):
            job.setdefault("earlier", []).append(job["previous"])
        job["previous"] = dict(digest=digest, files=job["files"], results=job["results"])
        for field in (
            "approved",
            "can_repair",
            "error",
            "candidate_stop",
            "agent_done",
            "nonce",
        ):
            job.pop(field, None)
        job.update(
            status="interrupted",
            round=job.get("round", 0) + 1,
            files=[],
            results=[],
            report="",
            modified=[],
            phase="根据失败结果补修",
        )
        job["events"].append(
            dict(
                source="service",
                action="根据失败证据补修",
                detail="保留历次差异，共用请求预算",
            )
        )

    def answer(self, key, question_id, text):
        with self.lock:
            job = self.get(key)
            if self.current or job["status"] != "awaiting_answer" or job["question"]["id"] != question_id:
                raise ValueError("问题已失效或有任务正在运行")
            if (self.name, self.engine, self.adapter) != (
                job["model"],
                job["engine"],
                job["adapter"],
            ):
                raise ValueError("请沿用原模型和执行配置")
            if not text.strip() or len(text) > 1000:
                raise ValueError("请输入 1 到 1000 个字符")
            folder = self.attempt(job)
            if not all((folder / name).is_file() for name in ("graph.db", "ledger.db")):
                raise ValueError("提问时的执行记录缺失，无法继续")
            with tempfile.TemporaryDirectory(dir=self.state) as tmp:
                source = Path(tmp) / "source"
                snapshot(self.root, source)
                if manifest(source) != job["baseline"]:
                    raise ValueError("等待期间原项目已变化，请核对后重新发起任务")
            job.setdefault("answers", {})[question_id] = text.strip()
            job.setdefault("clarifications", []).append([job.pop("question")["question"], text.strip()])
            job.update(status="interrupted", phase="继续处理")
            self.save(job)
            return self.launch(key=key)

    def action(self, key, op):
        with self.lock:
            if op == "resume":
                return self.launch(key=key)
            if op == "cancel" and self.current != key:
                waiting = self.get(key)
                if waiting["status"] == "scheduled":
                    return self.schedule.cancel(waiting)
                raise ValueError("任务已结束或不可取消")
            if op == "pause" and self.current == key:
                job = self.get(key)
                if job.get("protocol") not in (3, 4) or job["status"] != "running" or job.get("agent_done"):
                    raise ValueError("当前阶段无法暂停")
                (self.state / key / "manual-stop").touch()
                self.pause.set()
                return
            if op == "cancel" and self.current == key:
                (self.state / key / "manual-stop").touch()
                self.stop.set()
                return
            if self.current:
                raise ValueError("任务仍在运行")
            job = self.get(key)
            folder = self.attempt(job)
            if op == "repair" and job["status"] == "blocked" and job.get("can_repair"):
                if (
                    job.get("round", 0) >= job.get("repair_limit", 1)
                    or job["requests"] > job.get("request_limit", 10) - 2
                ):
                    raise ValueError("补修或模型请求额度已耗尽")
                if (self.name, self.engine, self.adapter) != (
                    job["model"],
                    job["engine"],
                    job["adapter"],
                ):
                    raise ValueError("执行配置变化")
                self.begin_repair(job, folder)
                self.save(job)
                return self.launch(key=key)
            if op.startswith("test-") and job["status"] == "review":
                token = op[5:]
                if token != job["approval"] or token != approval(job, manifest(folder / "work")):
                    raise ValueError("候选或审批已过期")
                if (self.name, self.engine, self.adapter) != (
                    job["model"],
                    job["engine"],
                    job["adapter"],
                ):
                    raise ValueError("执行配置变化")
                job["status"] = "interrupted"
                job.pop("approval")
                self.save(job)
                return self.launch(key=key, consent=token)
            if op == "verify" and job["status"] == "blocked" and job.get("can_verify"):
                if (self.name, self.engine, self.adapter) != (
                    job["model"],
                    job["engine"],
                    job["adapter"],
                ):
                    raise ValueError("请沿用原执行配置")
                job.pop("can_verify")
                job.pop("error", None)
                job.update(verify_only=True, status="interrupted")
                self.save(job)
                return self.launch(key=key)
            if job["status"] == "waiting_human" and op.startswith(("retry-", "failed-")):
                decision, _, call = op.partition("-")
                pending = job["pending"]
                if call != pending["call"] or (decision == "retry" and pending["tool"] != "pytest"):
                    raise ValueError("请核对待处理调用，仅允许重新运行测试")
                if (self.name, self.engine, self.adapter) != (
                    job["model"],
                    job["engine"],
                    job["adapter"],
                ):
                    raise ValueError("请沿用原模型和执行配置")
                ledger = SQLiteStore(folder / "ledger.db")
                row = next(r for r in ledger.get_session_tool_calls(key) if r["call_id"] == call)
                # A crash between the SQL decision and job.json must not repeat the decision.
                if row["status"] in ("unknown", "waiting_human"):
                    ledger.record_human_resolution(key, call, decision, "workbench")
                elif row["status"] != {"retry": "intent", "failed": "failed"}[decision]:
                    raise ValueError("已保存不同的裁决，请沿用此前选择")
                job.pop("pending")
                job["status"] = "interrupted"
                self.save(job)
                return self.launch(key=key)
            if op == "discard" and job["status"] in (
                "ready",
                "unverified",
                "review",
                "blocked",
                "interrupted",
                "unchanged",
                "paused",
                "cancelled",
                "waiting_human",
                "awaiting_answer",
            ):
                job["status"] = "discarded"
                self.save(job)
                for attempt in {
                    self.state / key,
                    self.state / key / "revision",
                    folder,
                }:
                    for name in ("base", "work", "artifacts"):
                        shutil.rmtree(attempt / name, ignore_errors=True)
                return
            manual = job.get("manual_token")
            if manual:
                if (
                    job.get("protocol") != 4
                    or job["status"] not in ("unverified", "partial")
                    or op != "apply-unverified-" + manual
                ):
                    raise ValueError("未验证的修改需单独确认")
            elif op != "apply" or job["status"] not in ("ready", "partial"):
                raise ValueError("当前状态不支持该操作")
            target = source_target if job.get("protocol") == 4 else _target
            if job.get("pydantic") and migration_profile(job["goal"]) != job["pydantic"]:
                raise ValueError("Pydantic 版本已变化，请重新验证")
            if job.get("protocol") in (2, 3, 4):
                if (manual or job.get("approved")) != approval(job, manifest(folder / "work")):
                    raise ValueError("候选变化，请重新确认")
                with tempfile.TemporaryDirectory(dir=folder) as tmp:
                    current_root = Path(tmp) / "source"
                    snapshot(self.root, current_root)
                    # A crash can leave any prefix already applied. Normalize only exact after-images.
                    for item in job["files"]:
                        dest = target(current_root, item["path"])
                        if _digest(dest.read_bytes()) == item["after_sha256"]:
                            dest.write_bytes(target(folder / "base", item["path"]).read_bytes())
                    if manifest(current_root) != job["baseline"]:
                        raise ValueError("原项目在验证后发生变化")
            if test_config(self.root) != test_config(folder / "base"):
                raise ValueError("测试配置已变化，请重新验证")
            for path in job["tests"]:
                if path not in {item["path"] for item in job["files"]}:
                    if _target(self.root, path).read_bytes() != (folder / "base" / path).read_bytes():
                        raise ValueError("回归测试文件已变化，请重新验证")
            edits = []
            for item in job["files"]:
                path = item["path"]
                dest = target(self.root, path)
                current = _digest(dest.read_bytes())
                raw = target(folder / "work", path).read_bytes()
                if _digest(raw) != item["after_sha256"]:
                    raise ValueError("候选内容已变化，请重新运行")
                if current == item["after_sha256"]:
                    if path not in job["applied"]:
                        job["applied"].append(path)
                    continue
                if current != item["before_sha256"] or path in job["applied"]:
                    raise ValueError(f"{path} 已变化，暂停写入")
                edits.append((dest, raw, item))
            job["status"] = "applying"
            self.save(job)
            try:
                for dest, raw, item in edits:
                    atomic(dest, raw, item["before_sha256"])
                    job["applied"].append(item["path"])
                    self.save(job)
                job["status"] = "applied"
            except Exception:
                job["status"] = "partial"
                raise
            finally:
                self.save(job)
