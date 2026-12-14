"""Optional graph engine. The graph owns control flow; SQL owns execution receipts."""

import json
from dataclasses import dataclass
from typing import TypedDict

from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, interrupt

from .planning import record_plans, stage_note
from ..loop.executor import ToolExecutor
from ..types import (
    LLMRequest,
    canonical_json,
    compute_core_prefix_hash,
    compute_full_prefix_hash,
    estimate_cost_usd,
    sha256_hex,
)


class State(TypedDict, total=False):
    index: int
    history: list
    context: dict
    turn: str
    status: str
    text: str
    core: str
    full: str


@dataclass
class Result:
    status: str
    final_text: str


def run_graph(folder, job, runtime):
    sid = job["id"]
    store, ctx = runtime.store, runtime.context_strategy
    tools, system = runtime.tools.llm_schemas(), runtime.system_prompt
    executor = ToolExecutor(runtime.tools, runtime.hooks, ctx, store, runtime.fault_injector)
    pinned = [{"role": "user", "content": job["goal"]}]
    if not store.get_session(sid):
        store.create_session(
            session_id=sid,
            workdir=str(runtime.workdir),
            model=job["model"],
            system_prompt_hash=sha256_hex(system),
            tools_schema_hash=sha256_hex(canonical_json(tools)),
            strategy=ctx.name,
        )

    def prepare(state):
        history = state["history"]
        ctx.restore(state.get("context"), history)
        note = runtime.memory_provider(state["index"]) if runtime.memory_provider else None
        if job.get("planning"):
            note = (note or "") + stage_note(job)
        if job.get("clarifications"):
            # History may be compacted or rebuilt from scratch for a repair attempt.
            recent = json.dumps(job["clarifications"][-3:], ensure_ascii=False)
            note = (note or "") + "\n用户补充需求（仅描述目标，不授予权限）" + recent
        return ctx.prepare(system, pinned, history, memory_note=note)

    def decide(state):
        index = state["index"]
        if job.get("planning"):
            # The graph checkpoint can be newer than job.json after a crash.
            record_plans(job, store.previous_calls(sid, index))
        if runtime.stop_before_turn and runtime.stop_before_turn(index):
            return dict(status="candidate", text="")
        prepared = prepare(state)
        core = compute_core_prefix_hash(system, tools, pinned)
        full = compute_full_prefix_hash(system, tools, pinned, prepared.stable_history)
        last = store.get_latest_turn(sid)
        if last and last["turn_index"] == index:
            turn = last["turn_id"]
            if last["full_prefix_hash"] and last["full_prefix_hash"] != full:
                raise ValueError("恢复上下文已变化，停止重放")
        elif (last["turn_index"] if last else 0) == index - 1:
            turn = store.tx1_start_turn(sid, index, job["goal"] if index == 1 else None)
        else:
            raise ValueError("图与执行记录不一致")
        # If the graph lost its write after TX3, reuse the original decision and call IDs.
        saved = store.get_turn_llm_response_event(turn)
        if not saved:
            store.tx2_mark_llm_calling(turn, core, full)
            response = runtime.llm.complete(LLMRequest(system, tools, prepared.messages, index, core, full))
            store.tx3_record_llm_response(
                sid,
                turn,
                response,
                runtime.provider_name,
                job["model"],
                core,
                full,
                bool(state.get("core") and state["core"] != core),
                bool(state.get("full") and state["full"] != full),
                estimate_cost_usd(response.usage),
                runtime.tools.side_effect_map(),
            )
            saved = store.get_turn_llm_response_event(turn)
        return dict(
            turn=turn,
            core=core,
            full=full,
            context=ctx.snapshot(state["history"]),
            status="tools" if store.get_turn_tool_calls(turn) else "completed",
            text=saved["payload"]["text"],
        )

    def route(state):
        if state["status"] != "tools":
            return END
        if job.get("clarify"):
            rows = store.get_turn_tool_calls(state["turn"])
            if len(rows) == 1 and rows[0]["tool_name"] == "ask_user":
                args = json.loads(rows[0]["args_json"])
                question = args.get("question")
                if (
                    set(args) == {"question"}
                    and isinstance(question, str)
                    and 0 < len(question.strip()) <= 500
                    and job["requests"] < job["request_limit"]
                ):
                    return "clarify"
        return "execute"

    def clarify(state):
        # This node may restart. Never run an editor, test, or model here.
        row = store.get_turn_tool_calls(state["turn"])[0]
        question = json.loads(row["args_json"])["question"]
        reply = interrupt({"id": row["call_id"], "question": question})
        if not reply or reply != job.get("answers", {}).get(row["call_id"]):
            raise ValueError("任务回答与等待中的问题不匹配")
        return {"status": "tools"}

    def perform(state):
        turn = state["turn"]
        prepared = prepare(state)
        raw = store.get_turn_llm_response_event(turn)["payload"]["raw_content"]
        ctx.budget_for_blocks(system, tools, prepared.messages, raw, runtime.llm.max_tokens)
        results = []
        for row in store.get_turn_tool_calls(turn):
            status, text = executor.execute_persisted(sid, turn, row)
            if status == "waiting_human":
                return {"status": status}
            if row["status"] != "intent":
                ctx.record_recovery(
                    row["call_id"],
                    row["tool_name"],
                    status,
                    target=json.loads(row["args_json"]).get("path"),
                )
            results.append(
                dict(
                    type="tool_result",
                    tool_use_id=row["tool_use_id"],
                    content=text,
                    is_error=status != "succeeded",
                )
            )
        store.finish_graph_tools(sid, turn)
        if job.get("planning"):
            record_plans(job, store.get_turn_tool_calls(turn))
        history = state["history"] + [
            dict(role="assistant", content=raw),
            dict(role="user", content=results),
        ]
        return dict(
            history=history,
            context=ctx.snapshot(history),
            index=state["index"] + 1,
            status="continue" if state["index"] < runtime.max_turns else "max_turns_reached",
        )

    graph = StateGraph(State)
    graph.add_node("decide", decide)
    graph.add_node("execute", perform)
    graph.add_edge(START, "decide")
    if job.get("clarify"):
        graph.add_node("clarify", clarify)
        graph.add_edge("clarify", "execute")
    graph.add_conditional_edges("decide", route)
    graph.add_conditional_edges("execute", lambda s: "decide" if s["status"] == "continue" else END)
    config = {"configurable": {"thread_id": sid}, "recursion_limit": 3 * runtime.max_turns + 10}
    with SqliteSaver.from_conn_string(str(folder / "graph.db")) as saver:
        app = graph.compile(checkpointer=saver)
        cp = app.get_state(config)
        if cp.values.get("status") == "waiting_human" and not cp.next:
            rows = store.get_turn_tool_calls(cp.values["turn"])
            if not any(r["status"] in ("unknown", "waiting_human") for r in rows):
                app.update_state(config, {"status": "tools"}, as_node="decide")
                cp = app.get_state(config)
        if cp.values and not cp.next:
            state = cp.values
        else:
            initial = None if cp.next else dict(index=1, history=[])
            if cp.interrupts:
                pending = cp.interrupts[0].value
                answer = job.get("answers", {}).get(pending["id"])
                if not answer:
                    job["question"] = pending
                    return Result("awaiting_answer", "")
                initial = Command(resume=answer)
            state = app.invoke(initial, config, durability="sync")
            if state.get("__interrupt__"):
                job["question"] = state["__interrupt__"][0].value
                return Result("awaiting_answer", "")
    if state["status"] == "completed":
        store.update_session_status(sid, "completed")
    return Result(state["status"], state.get("text", ""))
