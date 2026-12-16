"""One local workbench, one runner. job.json is the durable queue."""

import json
from pathlib import Path
import tempfile
import threading
import time
import uuid

from .patches import manifest
from .workspace import snapshot


class Schedule:
    def __init__(self, service):
        self.service = service
        self.pending = {}
        self.timer = None
        self.enabled = False

    def start(self):
        s = self.service
        with s.lock:
            for path in s.state.glob("*/job.json"):
                job = json.loads(path.read_text())
                if job["root"] == str(s.root) and job["status"] == "scheduled":
                    self.pending[job["id"]] = job["due"]
            self.enabled = True
            self.wake()

    def close(self):
        with self.service.lock:
            self.enabled = False
            if self.timer:
                self.timer.cancel()

    def enqueue(self, goal, delay, restricted, auto_resume, plan_first):
        s = self.service
        with s.lock:
            if not self.enabled or len(self.pending) >= 10:
                raise ValueError("队列不可用或已有 10 个待执行任务")
            with tempfile.TemporaryDirectory(dir=s.state) as tmp:
                source = Path(tmp) / "source"
                snapshot(s.root, source)
                digest = manifest(source)
            key = uuid.uuid4().hex
            job = s.stage(key, goal, continuous=True, flexible=True, restricted=restricted)
            job.update(
                status="scheduled",
                plan_first=plan_first,
                due=time.time() + 60 * delay,
                scheduled_source=digest,
                auto_resume=auto_resume,
            )
            s.save(job)
            self.pending[key] = job["due"]
            self.wake()
            return key

    def cancel(self, job):
        # Called under the same service lock as dispatch, including in native mode.
        job["status"] = "cancelled"
        self.service.save(job)
        self.pending.pop(job["id"], None)
        self.wake()

    def wake(self):
        s = self.service
        with s.lock:
            if not self.enabled or s.current:
                return
            if self.timer:
                self.timer.cancel()
                self.timer = None
            while self.pending:
                key = min(self.pending, key=self.pending.get)
                wait = self.pending[key] - time.time()
                if wait > 0:
                    self.timer = threading.Timer(min(wait, 60), self.wake)
                    self.timer.daemon = True
                    self.timer.start()
                    return
                job = s.get(key)
                del self.pending[key]
                if job["status"] != "scheduled":
                    continue
                if (
                    (job["model"], job["engine"], job["adapter"]) != (s.name, s.engine, s.adapter)
                    or job.get("protocol") != 4
                    or not job.get("scheduled_source")
                ):
                    job.update(status="blocked", error="排队任务配置不匹配，请重新提交")
                    s.save(job)
                    continue
                s.start_job(job)
                return
