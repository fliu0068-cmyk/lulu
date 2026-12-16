"""Foreground watchdog for the local workbench. No login or system service installation."""

from contextlib import contextmanager
import logging
import multiprocessing
import os
import signal
import time


@contextmanager
def exclusive(state):
    if os.name != "posix":
        yield
        return
    import fcntl

    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (state / ".workbench.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit("已有工作台使用此任务目录") from None
        yield


def supervise(target):
    ctx = multiprocessing.get_context("spawn")
    stopping = False
    worker = None

    def stop(signum, frame):
        nonlocal stopping
        stopping = True
        if worker and worker.pid and worker.is_alive():
            worker.terminate()

    previous = {sig: signal.signal(sig, stop) for sig in (signal.SIGINT, signal.SIGTERM)}
    try:
        for attempt in range(3):
            if stopping:
                return
            worker = ctx.Process(target=target, kwargs={"worker": True})
            worker.start()
            if stopping:
                worker.terminate()
            worker.join()
            if stopping or worker.exitcode in (0, -signal.SIGINT, -signal.SIGTERM):
                return
            if attempt == 2:
                raise SystemExit("工作台连续退出，已停止自动重启，请检查日志")
            logging.warning("工作台异常退出 (%s)，准备第 %d 次重启", worker.exitcode, attempt + 1)
            time.sleep(2**attempt)
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)
