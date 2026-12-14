"""LangChain model boundary. Tool execution stays in the local executor."""

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage

from ..types import LLMResponse, TokenUsage, ToolCallRequest


def messages(request):
    result = [SystemMessage(content=request.system_prompt)]
    for msg in request.messages:
        content = msg["content"]
        if msg["role"] == "assistant":
            if isinstance(content, list):
                calls = [
                    dict(name=b["name"], id=b["id"], args=b["input"])
                    for b in content
                    if b.get("type") == "tool_use"
                ]
                text = [b for b in content if b.get("type") == "text"]
                result.append(AIMessage(content=text or "", tool_calls=calls))
            else:
                result.append(AIMessage(content=content))
        elif isinstance(content, list) and all(b.get("type") == "tool_result" for b in content):
            result.extend(
                ToolMessage(
                    content=b["content"],
                    tool_call_id=b["tool_use_id"],
                    status="error" if b.get("is_error") else "success",
                )
                for b in content
            )
        else:
            result.append(HumanMessage(content=content))
    return result


class LangChainModel:
    def __init__(self, chat, max_tokens=2048):
        self.chat, self.max_tokens = chat, max_tokens

    def complete(self, request):
        model = self.chat.bind_tools(request.tools) if request.tools else self.chat
        answer = model.invoke(messages(request))
        if answer.invalid_tool_calls:
            raise ValueError("模型返回了无效工具参数")
        usage = answer.usage_metadata or {}
        text = answer.text
        calls = [ToolCallRequest(id=c["id"], name=c["name"], input=c["args"]) for c in answer.tool_calls]
        if any(not c.id for c in calls) or len(set(c.id for c in calls)) != len(calls):
            raise ValueError("工具调用编号缺失或重复")
        blocks = [{"type": "text", "text": text}] if text else []
        blocks.extend(dict(type="tool_use", id=c.id, name=c.name, input=c.input) for c in calls)
        stop = answer.response_metadata.get("stop_reason")
        if stop in ("max_tokens", "refusal") or not blocks:
            raise ValueError("模型未完成本轮响应")
        return LLMResponse(
            text,
            calls,
            blocks,
            "tool_use" if calls else "end_turn",
            TokenUsage(usage.get("input_tokens", 0), usage.get("output_tokens", 0)),
            request_id=answer.id or "",
        )
