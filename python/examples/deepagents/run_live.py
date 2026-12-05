"""Run the triage task with a real model against both servers.

Records, per model turn, the tool calls and the MCP calls behind them, plus token usage and cost. Writes
runs/live-<server>.json, runs/live-summary.md and a Session Trace Simple Format file per server
(runs/traces/<server>/trace-deepagents.jsonl) for the Hugging Face trace viewer.

    ANTHROPIC_API_KEY=... uv run python run_live.py [--budget 4.0]
"""

from __future__ import annotations

import argparse
import json
import time
from dataclasses import asdict
from pathlib import Path
from typing import Any
from uuid import UUID

import anyio
from deepagents import create_deep_agent
from deepagents.backends import CompositeBackend, StateBackend
from langchain_anthropic import ChatAnthropic
from langchain_core.callbacks import AsyncCallbackHandler
from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, ToolMessage
from mcp.client.client import Client
from mcp.server.mcpserver import MCPServer

from mcp_resources_backend import McpResourcesBackend, WireLog
from servers import plain_server, wg_server

RUNS = Path(__file__).parent / "runs"
MODEL = "claude-opus-5-5"
EFFORT = "medium"
# USD per million tokens for claude-opus-5-5: input, output, cache read, cache write (5 minute TTL, 1.25x input).
PRICE = {"input": 4.00, "output": 20.00, "cache_read": 0.20, "cache_write": 5.00}

TASK = (
    "You are triaging a bug queue. Tickets are markdown files under /tickets/ and server logs are under /logs/.\n"
    "1. Find every ticket, open or archived, that mentions Safari.\n"
    "2. Check the 2026-12-04 log for the error related to the Safari login ticket and quote the log line.\n"
    "3. Assign T-101 to ola by changing its owner line.\n"
    "4. File a follow-up ticket /tickets/T-104.md for adding Safari 19 to the SSO test matrix, in the same format "
    "as the other tickets, owner ola, status open.\n"
    "5. Delete /tickets/T-103.md, which is closed.\n"
    "If a step cannot be done, say why and carry on. End with a short report of what you did."
)


class TurnTagger(AsyncCallbackHandler):
    """Tag wire calls with the model turn whose tool calls caused them. Tool calls in one turn may run in parallel."""

    def __init__(self, log: WireLog) -> None:
        self.log = log
        self.turn = 0

    async def on_chat_model_start(
        self, serialized: dict[str, Any], messages: list[list[BaseMessage]], *, run_id: UUID, **kwargs: Any
    ) -> None:
        self.turn += 1
        self.log.tool = f"turn{self.turn}"


def cost(usage: dict[str, int]) -> float:
    return (
        usage["input"] * PRICE["input"]
        + usage["output"] * PRICE["output"]
        + usage["cache_read"] * PRICE["cache_read"]
        + usage["cache_write"] * PRICE["cache_write"]
    ) / 1_000_000


def usage_of(messages: list[BaseMessage]) -> dict[str, int]:
    total = {"input": 0, "output": 0, "cache_read": 0, "cache_write": 0}
    for message in messages:
        meta = getattr(message, "usage_metadata", None)
        if not meta:
            continue
        details = meta.get("input_token_details") or {}
        read = details.get("cache_read", 0) or 0
        write = details.get("cache_creation", 0) or 0
        # usage_metadata.input_tokens includes cached tokens; bill the remainder at the base input rate.
        total["input"] += meta["input_tokens"] - read - write
        total["output"] += meta["output_tokens"]
        total["cache_read"] += read
        total["cache_write"] += write
    return total


def text_of(message: BaseMessage) -> str:
    if isinstance(message.content, str):
        return message.content
    return "".join(
        block.get("text", "") for block in message.content if isinstance(block, dict) and block.get("type") == "text"
    )


def sts_lines(server: str, messages: list[BaseMessage], started_ms: int) -> list[dict[str, Any]]:
    """Session Trace Simple Format: https://huggingface.co/docs/hub/session-traces-format"""
    lines: list[dict[str, Any]] = [
        {
            "type": "session",
            "harness": "deepagents",
            "id": f"deepagents-mcp-resources-{server}",
            "name": f"Triage on the {server} server",
        }
    ]
    for message in messages:
        entry: dict[str, Any]
        if isinstance(message, HumanMessage):
            entry = {"role": "user", "content": text_of(message)}
        elif isinstance(message, AIMessage):
            entry = {"role": "assistant", "content": text_of(message), "model": MODEL}
            if message.tool_calls:
                entry["toolCalls"] = [
                    {"id": c["id"], "function": {"name": c["name"], "arguments": json.dumps(c["args"])}}
                    for c in message.tool_calls
                ]
        elif isinstance(message, ToolMessage):
            entry = {"role": "tool", "content": text_of(message), "toolCallId": message.tool_call_id}
        else:
            continue
        entry["timestamp"] = started_ms
        lines.append({"type": "message", "message": entry})
    return lines


async def run(name: str, server: MCPServer) -> dict[str, Any]:
    # Server-side refusal fallback, routed by refusal category.
    model = ChatAnthropic(
        model=MODEL,
        max_tokens=16000,
        output_config={"effort": EFFORT},
        betas=["server-side-fallback-2026-07-01"],
        model_kwargs={"fallbacks": "default"},
    )
    started_ms = int(time.time() * 1000)
    async with Client(server) as client:
        log = WireLog()
        log.attach(client.session)
        tickets = McpResourcesBackend(client.session, "mem://tickets")
        backend = CompositeBackend(
            default=StateBackend(),
            routes={"/tickets/": tickets, "/logs/": McpResourcesBackend(client.session, "mem://logs")},
        )
        agent = create_deep_agent(model=model, backend=backend)
        result = await agent.ainvoke(
            {"messages": [{"role": "user", "content": TASK}]},
            config={"callbacks": [TurnTagger(log)], "recursion_limit": 60},
        )

    messages: list[BaseMessage] = result["messages"]
    turns = []
    ai_messages = [m for m in messages if isinstance(m, AIMessage)]
    tool_results = {m.tool_call_id: m for m in messages if isinstance(m, ToolMessage)}
    for i, ai in enumerate(ai_messages, 1):
        calls = [c for c in log.calls if c.tool == f"turn{i}"]
        turns.append(
            {
                "turn": i,
                "tool_calls": [
                    {
                        "name": c["name"],
                        "args": c["args"],
                        "status": tool_results[c["id"]].status if c["id"] in tool_results else None,
                        "result": text_of(tool_results[c["id"]]) if c["id"] in tool_results else None,
                    }
                    for c in ai.tool_calls
                ],
                "mcp_calls": [asdict(c) for c in calls],
                "mcp_bytes": sum(c.response_bytes for c in calls),
            }
        )
    # A turn's tool calls run after the model call that made them and before the next one, so the wire calls
    # tagged turnN belong to turn N's tool calls.
    usage = usage_of(messages)
    trace_dir = RUNS / "traces" / name
    trace_dir.mkdir(parents=True, exist_ok=True)
    (trace_dir / "trace-deepagents.jsonl").write_text(
        "\n".join(json.dumps(line) for line in sts_lines(name, messages, started_ms)) + "\n", encoding="utf-8"
    )
    return {
        "server": name,
        "model": MODEL,
        "effort": EFFORT,
        "turns": turns,
        "final_report": text_of(ai_messages[-1]) if ai_messages else "",
        "usage": usage,
        "cost_usd": round(cost(usage), 4),
        "mcp_calls": len(log.calls),
        "mcp_bytes": sum(c.response_bytes for c in log.calls),
        "edit_conflicts": tickets.edit_conflicts,
    }


def summary(results: list[dict[str, Any]]) -> str:
    lines = [f"# Live run: {MODEL}, effort {EFFORT}", ""]
    lines += [
        "| Server | Model turns | Tool calls | Tool errors | MCP calls | MCP bytes | Input | Cache read | Cache write | Output | Cost |",
        "| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for r in results:
        tool_calls = [c for t in r["turns"] for c in t["tool_calls"]]
        errors = sum(1 for c in tool_calls if c["status"] == "error" or (c["result"] or "").startswith("Error"))
        u = r["usage"]
        lines.append(
            f"| {r['server']} | {len(r['turns'])} | {len(tool_calls)} | {errors} | {r['mcp_calls']} | {r['mcp_bytes']} | "
            f"{u['input']} | {u['cache_read']} | {u['cache_write']} | {u['output']} | ${r['cost_usd']:.2f} |"
        )
    for r in results:
        lines += [
            "",
            f"## {r['server']}",
            "",
            "| Turn | Tool calls | MCP calls | MCP bytes |",
            "| ---: | :--- | :--- | ---: |",
        ]
        for t in r["turns"]:
            if not t["tool_calls"]:
                continue
            tools = "; ".join(
                f"`{c['name']}` {json.dumps(c['args'])[:60]}"
                + (" (error)" if (c["result"] or "").startswith("Error") or c["status"] == "error" else "")
                for c in t["tool_calls"]
            ).replace("|", "\\|")
            methods: dict[str, int] = {}
            for call in t["mcp_calls"]:
                key = call["method"] + (" (error)" if call["error"] else "")
                methods[key] = methods.get(key, 0) + 1
            mcp = ", ".join(f"{m} x{n}" if n > 1 else m for m, n in methods.items()) or "none"
            lines.append(f"| {t['turn']} | {tools} | {mcp} | {t['mcp_bytes']} |")
        lines += ["", "Final report:", "", *[f"> {line}" for line in r["final_report"].splitlines()]]
    return "\n".join(lines) + "\n"


async def main(budget: float, servers: list[str]) -> None:
    RUNS.mkdir(exist_ok=True)
    results = []
    spent = 0.0
    for name in servers:
        if spent >= budget:
            print(f"stopping: spent ${spent:.2f} of ${budget:.2f}")
            break
        reads = name == "wg-reads"
        server = plain_server() if name == "plain" else (await wg_server(revisions=reads, ranges=reads))[0]
        result = await run(name, server)
        spent += result["cost_usd"]
        print(f"{name}: {len(result['turns'])} turns, ${result['cost_usd']:.4f} (total ${spent:.4f})")
        (RUNS / f"live-{name}.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
        results.append(result)
    summary_name = "live-summary.md" if servers == ["plain", "wg"] else f"live-summary-{'-'.join(servers)}.md"
    (RUNS / summary_name).write_text(summary(results), encoding="utf-8")
    print(summary(results))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--budget", type=float, default=4.0)
    parser.add_argument("--servers", nargs="+", choices=["plain", "wg", "wg-reads"], default=["plain", "wg"])
    args = parser.parse_args()
    anyio.run(main, args.budget, args.servers)
