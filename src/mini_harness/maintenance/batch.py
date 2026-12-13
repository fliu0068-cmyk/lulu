"""A fixed group of trusted workspaces. Only one active job per workspace."""

import hashlib
import json
import os
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor

from .service import Service


class Batch:
    def __init__(self, roots, state, model, name, *, workers=2, **options):
        roots = sorted(p.resolve(strict=True) for p in roots)
        paths = roots + [state.resolve()]
        if not 2 <= len(roots) <= 8 or not 1 <= workers <= 4:
            raise ValueError("支持 2 到 8 个项目、1 到 4 个并发任务")
        for i, path in enumerate(paths):
            if any(path.is_relative_to(p) or p.is_relative_to(path) for p in paths[:i]):
                raise ValueError("各项目与任务目录必须互不包含")
        if not all(p.is_dir() for p in roots):
            raise ValueError("项目必须是目录")
        self.roots = list(map(str, roots))
        group = hashlib.sha256(json.dumps(self.roots).encode()).hexdigest()
        self.state = state / group
        self.root, self.name = f"{len(roots)} 个项目", name
        self.lock = threading.RLock()
        self.pool = ThreadPoolExecutor(max_workers=workers)
        self.services = [
            Service(p, self.state / str(i), model, name, pool=self.pool, **options)
            for i, p in enumerate(roots)
        ]

    def launch(self, goal):
        with self.lock:
            if any(s.current for s in self.services):
                raise ValueError("已有任务运行中")
            key = uuid.uuid4().hex
            # Publish only after every project has a resumable job on disk.
            for s in self.services:
                s.stage(key, goal)
            tmp = self.state / (key + ".tmp")
            tmp.write_text(json.dumps(self.roots))
            os.replace(tmp, self.state / (key + ".json"))
            for s in self.services:
                s.launch(key=key)
            return key

    def get(self, key):
        if (
            uuid.UUID(hex=key).hex != key
            or json.loads((self.state / (key + ".json")).read_text()) != self.roots
        ):
            raise ValueError("项目列表不匹配")
        children = [s.get(key) for s in self.services]
        statuses = {j["status"] for j in children}
        status = "finished"
        if statuses & {"running", "queued", "applying"}:
            status = "running"
        elif statuses & {
            "blocked",
            "partial",
            "interrupted",
            "waiting_human",
            "ready",
            "cancelled",
        }:
            status = "attention"
        return dict(
            id=key,
            goal=children[0]["goal"],
            status=status,
            children=children,
            requests=sum(j["requests"] for j in children),
        )

    def history(self):
        files = sorted(self.state.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
        return [
            {k: job[k] for k in ("id", "goal", "status")} for job in (self.get(f.stem) for f in files[:20])
        ]

    def action(self, key, op):
        with self.lock:
            self.get(key)
            if op == "cancel":
                for s in self.services:
                    with s.lock:
                        if s.current == key:
                            s.action(key, op)
                return
            index, _, action = op.partition("-")
            if index not in map(str, range(len(self.services))):
                raise ValueError("请选择单个项目")
            self.services[int(index)].action(key, action)
