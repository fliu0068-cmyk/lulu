"""Tool execution and recovery for both native and graph-driven sessions."""

from dataclasses import dataclass
import json
from typing import Any

from mini_harness.context.compactor import CacheStableStrategy, ContextStrategy
from mini_harness.hooks.manager import HookManager
from mini_harness.storage.faults import FaultInjector
from mini_harness.storage.sqlite_store import TERMINAL_TOOL_STATUSES, SQLiteStore
from mini_harness.tools.base import ToolRegistry
from mini_harness.types import ToolCallRequest


@dataclass
class ToolExecutor:
    tools: ToolRegistry
    hooks: HookManager
    context_strategy: ContextStrategy
    store: SQLiteStore | None
    fault_injector: FaultInjector | None = None

    def _execute_tool(self, name: str, args: dict[str, Any]) -> tuple[bool, str]:
        strategy = self.context_strategy
        threshold = strategy.artifact_threshold_chars if isinstance(strategy, CacheStableStrategy) else None
        artifact_root = (
            strategy.artifact_store.base_dir.resolve() if isinstance(strategy, CacheStableStrategy) else None
        )
        with self.tools.read_page_policy(threshold, artifact_root):
            return self.tools.execute(name, args)

    @staticmethod
    def _preserve_pagination_error(name: str, succeeded: bool, output: str) -> bool:
        return (
            not succeeded
            and name == "read_file"
            and output.startswith(
                "Error: ValueError: read_file artifact threshold is too small for a continuation cursor"
            )
        )

    def _process_and_extract_artifact(
        self,
        session_id: str,
        call_id: str,
        tool_name: str,
        raw_output: str,
        blocked: bool = False,
        failed: bool = False,
    ) -> tuple[str, str | None, int | None, str | None]:
        prev_count = len(self.context_strategy.stats.artifacts)
        processed = self.context_strategy.process_tool_result(
            session_id=session_id,
            call_id=call_id,
            tool_name=tool_name,
            content=raw_output,
            blocked=blocked,
        )
        if len(self.context_strategy.stats.artifacts) > prev_count:
            ptr = self.context_strategy.stats.artifacts[-1]
            if (
                failed
                and tool_name in {"bash", "pytest"}
                and isinstance(self.context_strategy, CacheStableStrategy)
            ):
                processed = self.context_strategy.display_failure(ptr, raw_output)
            return processed, ptr.path, ptr.bytes_len, ptr.sha256
        return processed, None, None, None

    def execute_persisted(
        self,
        session_id: str,
        turn_id: str,
        row: dict[str, Any],
    ) -> tuple[str, str]:
        """Execute or recover a single persisted tool_call row.

        Returns (final_status, result_text_for_llm).
        final_status is one of: 'succeeded', 'failed', 'blocked_by_hook', 'waiting_human'.
        """
        assert self.store is not None
        call_id = str(row["call_id"])
        tool_use_id = str(row["tool_use_id"])
        tool_name = str(row["tool_name"])
        side_effect = str(row["side_effect"])
        args: dict[str, Any] = json.loads(str(row["args_json"]))
        status = str(row["status"])
        perm = row.get("permission_decision")
        probe_meta: dict[str, Any] | None = (
            json.loads(str(row["probe_meta_json"])) if row.get("probe_meta_json") else None
        )
        tc_req = ToolCallRequest(id=tool_use_id, name=tool_name, input=args)

        # 1. Terminal states (succeeded / failed / blocked_by_hook) -> reuse directly (F7!)
        if status in TERMINAL_TOOL_STATUSES:
            return status, str(row.get("result_text") or row.get("error_text") or "")

        # 2. Already waiting for human approval
        if status == "waiting_human":
            return "waiting_human", ""

        # 3. Crash/timeout recovery for executing or unknown
        if status == "executing":
            self.store.tx6_record_tool_result(
                session_id=session_id,
                turn_id=turn_id,
                call_id=call_id,
                new_status="unknown",
                error_text="Recovered from crash while executing",
            )
            status = "unknown"

        if status == "unknown":
            return self._run_tool_with_tx5_tx6(
                session_id,
                turn_id,
                call_id,
                tc_req,
                side_effect,
                probe_meta,
                attempts=row["attempt_count"],
                recovering=True,
            )

        # 4. Normal intent path (fresh or F3 recovery)
        if status == "intent":
            if perm != "allow":
                decision = self.hooks.fire_pre_tool(tc_req)
                if not decision.allowed:
                    raw_reason = decision.reason or f"Permission denied ({decision.decision})"
                    if decision.decision == "pending_human":
                        self.store.tx4_record_pre_tool_block(
                            session_id=session_id,
                            turn_id=turn_id,
                            call_id=call_id,
                            new_status="waiting_human",
                            permission_decision="pending_human",
                            result_text=raw_reason,
                        )
                        return "waiting_human", ""
                    processed, _, _, _ = self._process_and_extract_artifact(
                        session_id, call_id, tool_name, raw_reason, blocked=True
                    )
                    self.store.tx4_record_pre_tool_block(
                        session_id=session_id,
                        turn_id=turn_id,
                        call_id=call_id,
                        new_status="blocked_by_hook",
                        permission_decision=decision.decision,
                        result_text=processed,
                    )
                    return "blocked_by_hook", processed

            if self.fault_injector is not None:
                self.fault_injector.maybe_crash("after_intent_before_exec")

            # TX-3 metadata may precede earlier calls in the same turn. Capture
            # file tool state immediately before TX-5 instead; unknown calls
            # above must retain their previously persisted execution snapshot.
            initial_meta = None if side_effect == "keyed-idempotent" else probe_meta
            return self._run_tool_with_tx5_tx6(
                session_id,
                turn_id,
                call_id,
                tc_req,
                side_effect,
                initial_meta,
                attempts=row["attempt_count"],
            )

        return "failed", f"Unexpected tool call status: {status}"

    def _resolve_unknown(
        self,
        session_id: str,
        turn_id: str,
        call_id: str,
        tc_req: ToolCallRequest,
        side_effect: str,
        probe_meta: dict[str, Any] | None,
        attempts: int,
        max_retries: int,
    ) -> tuple[str, str] | None:
        """Only return None when an automatic replay is allowed."""
        assert self.store is not None
        if side_effect == "idempotent":
            return None
        if side_effect != "keyed-idempotent":
            self.store.mark_waiting_human(session_id, turn_id)
            return "waiting_human", ""

        tool_name = tc_req.name
        try:
            probe_res = self.tools.probe(tool_name, tc_req.input, probe_meta)
        except Exception as exc:
            self.store.mark_waiting_human(
                session_id, turn_id, call_id=call_id, reason=f"Recovery probe failed: {type(exc).__name__}"
            )
            return "waiting_human", ""
        if probe_res.status == "applied":
            # The original result was lost during the interruption.  Make
            # the probe's conclusion visible without claiming the task is
            # correct or reproducing potentially sensitive tool arguments.
            replay_note = (
                "this tool call was not executed again during recovery."
                if attempts == 1
                else f"{attempts} attempts recorded; no further replay is needed."
            )
            recovery_result = (
                f"{probe_res.detail}\n"
                "[Recovery: the tool's effect was verified as already applied; "
                f"{replay_note} "
                "Verify the current state and task requirements before further changes.]"
            )
            processed, apath, abytes, asha = self._process_and_extract_artifact(
                session_id, call_id, tool_name, recovery_result, blocked=False
            )
            self.store.tx6_record_tool_result(
                session_id=session_id,
                turn_id=turn_id,
                call_id=call_id,
                new_status="succeeded",
                result_text=processed,
                artifact_path=apath,
                artifact_bytes=abytes,
                artifact_sha256=asha,
            )
            return "succeeded", processed
        if probe_res.status != "not_applied":
            self.store.mark_waiting_human(session_id, turn_id, call_id=call_id, reason=probe_res.detail)
            return "waiting_human", ""
        # Always probe the final attempt: an interrupted write may have succeeded.
        if attempts >= 1 + max_retries:
            error = f"Error: tool effect not applied after {attempts} attempts; retry limit reached"
            self.store.tx6_record_tool_result(
                session_id=session_id,
                turn_id=turn_id,
                call_id=call_id,
                new_status="failed",
                result_text=error,
                error_text=error,
            )
            return "failed", error
        return None

    def _run_tool_with_tx5_tx6(
        self,
        session_id: str,
        turn_id: str,
        call_id: str,
        tc_req: ToolCallRequest,
        side_effect: str,
        existing_probe_meta: dict[str, Any] | None,
        *,
        attempts: int,
        recovering: bool = False,
    ) -> tuple[str, str]:
        assert self.store is not None
        spec = self.tools.get_spec(tc_req.name)
        max_retries = spec.max_retries if spec else 0
        probe_meta = existing_probe_meta
        if not recovering and probe_meta is None:
            probe_meta = self.tools.build_probe_meta(tc_req.name, tc_req.input)

        read_retries = 0
        while True:
            if recovering:
                resolution = self._resolve_unknown(
                    session_id,
                    turn_id,
                    call_id,
                    tc_req,
                    side_effect,
                    probe_meta,
                    attempts,
                    max_retries,
                )
                if resolution is not None:
                    return resolution
            # Read-only retries use the original executing row. Each keyed
            # replay starts a new persisted attempt with the original snapshot.
            if read_retries == 0:
                self.store.tx5_mark_executing(call_id, probe_meta=probe_meta)
                attempts += 1
                if self.fault_injector is not None:
                    self.fault_injector.maybe_crash("during_tool_exec")
            recovering = False
            try:
                if self.fault_injector is not None:
                    self.fault_injector.maybe_timeout("tool_timeout")
                succeeded, raw_output = self._execute_tool(tc_req.name, tc_req.input)
                break
            except TimeoutError as exc:
                if side_effect == "idempotent" and read_retries < max_retries:
                    read_retries += 1
                    continue
                if side_effect == "idempotent":
                    err_msg = f"Error: TimeoutError: {exc}"
                    self.store.tx6_record_tool_result(
                        session_id=session_id,
                        turn_id=turn_id,
                        call_id=call_id,
                        new_status="failed",
                        result_text=err_msg,
                        error_text=err_msg,
                    )
                    return "failed", err_msg
                self.store.tx6_record_tool_result(
                    session_id=session_id,
                    turn_id=turn_id,
                    call_id=call_id,
                    new_status="unknown",
                    error_text=f"TimeoutError: {exc}",
                )
                recovering = True

        # F5 crash injection: tool already executed on disk, crash before TX-6 commits!
        if self.fault_injector is not None:
            self.fault_injector.maybe_crash("after_tool_before_tx6")

        processed, apath, abytes, asha = self._process_and_extract_artifact(
            session_id,
            call_id,
            tc_req.name,
            raw_output,
            blocked=self._preserve_pagination_error(tc_req.name, succeeded, raw_output),
            failed=not succeeded,
        )
        final_status = "succeeded" if succeeded else "failed"
        self.store.tx6_record_tool_result(
            session_id=session_id,
            turn_id=turn_id,
            call_id=call_id,
            new_status=final_status,
            result_text=processed,
            artifact_path=apath,
            artifact_bytes=abytes,
            artifact_sha256=asha,
            error_text=None if succeeded else raw_output,
        )

        # PostToolUse hook failures are logged as events(error), NEVER mutating tool_calls.status (C3/P1-3).
        # HookManager.fire_post_tool already catches hook exceptions and returns their messages.
        for hook_error in self.hooks.fire_post_tool(tc_req, succeeded, raw_output):
            self.store.record_post_tool_error(session_id, turn_id, call_id, hook_error)

        return final_status, processed
