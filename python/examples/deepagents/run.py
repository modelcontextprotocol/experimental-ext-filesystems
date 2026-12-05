"""Run one scripted deepagents task against both servers and record the MCP calls behind each tool call.

The model is a fake that plays back a fixed list of tool calls, so the run makes no API calls and both servers
see the same requests from the agent. Results go to runs/<server>.json and runs/summary.md.

    uv run python run.py
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import asdict
from pathlib import Path
from typing import Any
from uuid import UUID

import anyio
from deepagents import create_deep_agent
from deepagents.backends import CompositeBackend, StateBackend
from langchain_core.callbacks import AsyncCallbackHandler
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage, ToolMessage
from mcp.client.client import Client
from mcp.server.mcpserver import MCPServer

from mcp_resources_backend import McpResourcesBackend, WireLog
from servers import plain_server, wg_server

RUNS = Path(__file__).parent / "runs"

# Triage the Safari login ticket: find related tickets, check the log around the error, assign the ticket,
# file a follow-up, and list what is there now.
SCRIPT: list[tuple[str, dict[str, Any]]] = [
    ("ls", {"path": "/tickets"}),
    ("grep", {"pattern": "Safari", "path": "/tickets", "output_mode": "content"}),
    ("read_file", {"file_path": "/logs/2026-12-04.log", "offset": 38, "limit": 5}),
    ("edit_file", {"file_path": "/tickets/T-101.md", "old_string": "owner: unassigned", "new_string": "owner: ola"}),
    (
        "write_file",
        {
            "file_path": "/tickets/T-104.md",
            "content": "# T-104 Add Safari 19 to SSO test matrix\n\nstatus: open\nowner: ola\n\nFollow-up to T-101.\n",
        },
    ),
    ("glob", {"pattern": "**/*.md", "path": "/tickets"}),
    ("delete", {"file_path": "/tickets/T-103.md"}),
]


class ScriptedModel(GenericFakeChatModel):
    def bind_tools(self, tools: Sequence[Any], **kwargs: Any) -> ScriptedModel:
        return self


def script_messages() -> list[AIMessage]:
    turns = [
        AIMessage(content="", tool_calls=[{"name": name, "args": args, "id": f"call_{i}", "type": "tool_call"}])
        for i, (name, args) in enumerate(SCRIPT, 1)
    ]
    return [*turns, AIMessage(content="Done.")]


class ToolTagger(AsyncCallbackHandler):
    """Tag wire calls with the tool call that caused them."""

    def __init__(self, log: WireLog) -> None:
        self.log = log

    async def on_tool_start(self, serialized: dict[str, Any], input_str: str, *, run_id: UUID, **kwargs: Any) -> None:
        call_id = (kwargs.get("inputs") or {}).get("tool_call_id") or ""
        self.log.tool = f"{serialized.get('name')}#{call_id}" if call_id else serialized.get("name")

    async def on_tool_end(self, output: Any, *, run_id: UUID, **kwargs: Any) -> None:
        self.log.tool = None


async def run(name: str, server: MCPServer) -> dict[str, Any]:
    async with Client(server) as client:
        log = WireLog()
        log.attach(client.session)
        tickets = McpResourcesBackend(client.session, "mem://tickets")
        backend = CompositeBackend(
            default=StateBackend(),
            routes={"/tickets/": tickets, "/logs/": McpResourcesBackend(client.session, "mem://logs")},
        )
        agent = create_deep_agent(model=ScriptedModel(messages=iter(script_messages())), backend=backend)
        result = await agent.ainvoke(
            {"messages": [{"role": "user", "content": "Triage the Safari login ticket."}]},
            config={"callbacks": [ToolTagger(log)]},
        )

    tool_messages = [m for m in result["messages"] if isinstance(m, ToolMessage)]
    steps = []
    for i, ((tool, args), message) in enumerate(zip(SCRIPT, tool_messages, strict=True), 1):
        calls = [c for c in log.calls if c.tool in (f"{tool}#call_{i}", tool)]
        content = message.content if isinstance(message.content, str) else json.dumps(message.content)
        steps.append(
            {
                "tool": tool,
                "args": args,
                "status": message.status,
                "result": content,
                "result_chars": len(content),
                "mcp_calls": [asdict(c) for c in calls],
                "mcp_bytes": sum(c.response_bytes for c in calls),
            }
        )
    untagged = [asdict(c) for c in log.calls if c.tool is None]
    return {"server": name, "steps": steps, "untagged_calls": untagged, "edit_conflicts": tickets.edit_conflicts}


def outcome(step: dict[str, Any]) -> str:
    first = step["result"].strip().splitlines()[0] if step["result"].strip() else ""
    return first[:70].replace("|", "\\|")


def summary(results: list[dict[str, Any]]) -> str:
    lines = ["# Scripted run: MCP calls per agent tool call", ""]
    for run_result in results:
        lines += [
            f"## {run_result['server']}",
            "",
            "| Tool | MCP calls | Response bytes | Tool result chars | Outcome |",
            "| :--- | :--- | ---: | ---: | :--- |",
        ]
        for step in run_result["steps"]:
            methods: dict[str, int] = {}
            for call in step["mcp_calls"]:
                key = call["method"] + (" (error)" if call["error"] else "")
                methods[key] = methods.get(key, 0) + 1
            calls = ", ".join(f"{m} x{n}" if n > 1 else m for m, n in methods.items()) or "none"
            lines.append(
                f"| `{step['tool']}` | {calls} | {step['mcp_bytes']} | {step['result_chars']} | {outcome(step)} |"
            )
        lines.append("")
    return "\n".join(lines)


async def main() -> None:
    RUNS.mkdir(exist_ok=True)
    wg, _ = await wg_server()
    wg_reads, _ = await wg_server(revisions=True, ranges=True)
    results = [await run("plain", plain_server()), await run("wg", wg), await run("wg-reads", wg_reads)]
    for run_result in results:
        (RUNS / f"{run_result['server']}.json").write_text(json.dumps(run_result, indent=2), encoding="utf-8")
    (RUNS / "summary.md").write_text(summary(results), encoding="utf-8")
    print(summary(results))


if __name__ == "__main__":
    anyio.run(main)
