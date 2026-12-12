"""Local MCP demo: extract failure IDs from a pytest summary."""
from mcp.server.fastmcp import FastMCP

server = FastMCP("diagnostics")


@server.tool()
def failed_tests(summary: str) -> str:
    """Extract failed test names from pytest summary text."""
    return "\n".join(line[7:].split(" - ", 1)[0] for line in summary.splitlines()
                     if line.startswith("FAILED "))


if __name__ == "__main__":
    server.run(transport="stdio")
