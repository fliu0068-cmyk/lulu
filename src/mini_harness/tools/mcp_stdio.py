"""Opt-in, session-scoped bridge to one trusted local MCP server."""
from contextlib import contextmanager
import json
from pathlib import Path
import re

import anyio
from anyio.from_thread import start_blocking_portal
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from .base import ToolRegistry, ToolSpec


async def _discover(session):
    tools = {}
    cursor = None
    with anyio.fail_after(15):
        await session.initialize()
        while True:
            page = await session.list_tools(cursor=cursor)
            for tool in page.tools:
                if tool.name in tools:
                    raise ValueError(f"Duplicate MCP tool: {tool.name}")
                tools[tool.name] = tool
            cursor = page.nextCursor
            if not cursor:
                return tools


async def _call(session, name, args, timeout):
    with anyio.fail_after(timeout):
        return await session.call_tool(name, args)


def _handler(portal, session, name, timeout):
    def execute(**args):
        try:
            result = portal.call(_call, session, name, args, timeout)
        except Exception as exc:
            # The server may have committed a side effect before the reply was lost.
            raise TimeoutError(f"MCP outcome unknown: {name} ({type(exc).__name__})") from exc
        text = "\n".join(block.text for block in result.content if block.type == "text")
        if result.isError:
            raise RuntimeError(text or f"MCP tool failed: {name}")
        if result.structuredContent is not None:
            return json.dumps(result.structuredContent, ensure_ascii=False)
        return text or "(no text result)"
    return execute


@contextmanager
def connect(registry: ToolRegistry, config_path: Path):
    config = json.loads(config_path.read_text(encoding="utf-8"))
    names = config.get("tools")
    if not isinstance(names, list) or not names or not all(
        isinstance(n, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,59}", n) for n in names
    ):
        raise ValueError("Set tools to a nonempty list of MCP tool names")
    timeout = float(config.get("timeout_s", 30))
    if not 0 < timeout <= 300:
        raise ValueError("timeout_s must be in (0, 300]")
    server = StdioServerParameters(command=config["command"], args=config.get("args", []),
                                   cwd=str(config_path.resolve().parent))
    with start_blocking_portal() as portal:
        wrap = portal.wrap_async_context_manager
        with wrap(stdio_client(server)) as streams, wrap(ClientSession(*streams)) as session:
            tools = portal.call(_discover, session)
            for name in sorted(set(names)):
                if name not in tools:
                    raise ValueError(f"MCP tool not advertised: {name}")
                tool = tools[name]
                registry.register(
                    ToolSpec(name=f"mcp__{name}", description=tool.description or name,
                             input_schema=tool.inputSchema, side_effect="unsafe",
                             supports_idempotency_key=False, compensatable=False,
                             timeout_s=timeout, max_retries=0),
                    _handler(portal, session, name, timeout),
                )
            yield
