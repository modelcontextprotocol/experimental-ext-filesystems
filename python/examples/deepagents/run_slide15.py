"""Two agents at once on the slide 15 layout, with a real model.

Each agent mounts /content/ (read-only, notSupported on writes) and /thread/ (shared) from two MCP servers, over
its own client sessions, and keeps /task/ in its own StateBackend. Both read /thread/themes.md first and add to
it last, so the second writer works from a stale copy.

    ANTHROPIC_API_KEY=... uv run python run_slide15.py --mode cache --label cache-1
    ANTHROPIC_API_KEY=... uv run python run_slide15.py --mode plain --label plain-1

`--mode cache` runs the backends with `cache=True` inside `watching()`. `--mode plain` runs them as in run_live.py.
`--reads` serves revisions in read results and `resources/range/read` on both servers.
Writes runs/slide15/<label>/: summary.md, one JSON per agent, the final themes.md, and an STS trace per agent.
"""

from __future__ import annotations

import argparse
import json
import time
from contextlib import AsyncExitStack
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

from mcp_resources_backend import McpResourcesBackend, WireLog
from run_live import EFFORT, MODEL, cost, text_of, usage_of
from servers import content_server, thread_server

RUNS = Path(__file__).parent / "runs" / "slide15"

PROMPT = """You are {name}, one of two agents triaging a bug queue at the same time. The other agent is {other}.

- /content/ holds the tickets (/content/tickets/) and server logs (/content/logs/).
- /thread/ is shared with {other}. /thread/themes.md collects the themes you both find.
- /task/ is your own scratch space. {other} cannot see it.

1. Read /thread/themes.md.
2. {assignment}
3. Keep your working notes in /task/notes.md.
4. {change}
5. Add your findings to /thread/themes.md under "## Themes", one bullet per theme, each ending with ({name}). Keep everything already in the file, including {other}'s bullets.

If a step cannot be done, say why and carry on. End with a short report of what you did, including anything that failed."""

AGENTS = {
    "agent-a": {
        "assignment": "Find every ticket, open or archived, that mentions Safari, and quote the matching error line from the 2026-12-04 log.",
        "change": "Assign T-101 to ola by changing its owner line.",
    },
    "agent-b": {
        "assignment": "Look at the open tickets that do not mention Safari, and quote any matching error line from the 2026-12-04 log.",
        "change": "Mark T-102 as in progress by changing its status line to `status: in progress`.",
    },
}


class TurnTagger(AsyncCallbackHandler):
    """Tag each wire log with the agent's model turn. Subagent model calls count as turns too."""

    def __init__(self, logs: list[WireLog]) -> None:
        self.logs = logs
        self.turn = 0

    async def on_chat_model_start(
        self, serialized: dict[str, Any], messages: list[list[BaseMessage]], *, run_id: UUID, **kwargs: Any
    ) -> None:
        self.turn += 1
        for log in self.logs:
            log.tool = f"turn{self.turn}"


def sts_lines(session_id: str, title: str, messages: list[BaseMessage], started_ms: int) -> list[dict[str, Any]]:
    """Session Trace Simple Format: https://huggingface.co/docs/hub/session-traces-format"""
    lines: list[dict[str, Any]] = [{"type": "session", "harness": "deepagents", "id": session_id, "name": title}]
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


async def run_agent(
    name: str, other: str, mode: str, content: Any, thread: Any, out: Path, results: dict[str, Any]
) -> None:
    model = ChatAnthropic(
        model=MODEL,
        max_tokens=16000,
        output_config={"effort": EFFORT},
        betas=["server-side-fallback-2026-07-01"],
        model_kwargs={"fallbacks": "default"},
    )
    cache = mode == "cache"
    prompt = PROMPT.format(name=name, other=other, **AGENTS[name])
    started_ms = int(time.time() * 1000)
    async with AsyncExitStack() as stack:
        content_client = await stack.enter_async_context(Client(content))
        thread_client = await stack.enter_async_context(Client(thread))
        logs = {"content": WireLog(), "thread": WireLog()}
        logs["content"].attach(content_client.session)
        logs["thread"].attach(thread_client.session)
        backends = {
            "content": McpResourcesBackend(content_client.session, "mem://content", cache=cache),
            "thread": McpResourcesBackend(thread_client.session, "mem://thread", cache=cache),
        }
        if cache:
            for backend in backends.values():
                await stack.enter_async_context(backend.watching())
        composite = CompositeBackend(
            default=StateBackend(), routes={"/content/": backends["content"], "/thread/": backends["thread"]}
        )
        agent = create_deep_agent(model=model, backend=composite)
        result = await agent.ainvoke(
            {"messages": [{"role": "user", "content": prompt}]},
            config={"callbacks": [TurnTagger(list(logs.values()))], "recursion_limit": 80},
        )

    messages: list[BaseMessage] = result["messages"]
    ai_messages = [m for m in messages if isinstance(m, AIMessage)]
    tool_results = {m.tool_call_id: m for m in messages if isinstance(m, ToolMessage)}
    turns = []
    for i, ai in enumerate(ai_messages, 1):
        calls = {server: [asdict(c) for c in log.calls if c.tool == f"turn{i}"] for server, log in logs.items()}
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
                "mcp_calls": calls,
            }
        )
    usage = usage_of(messages)
    trace_dir = out / "traces" / name
    trace_dir.mkdir(parents=True, exist_ok=True)
    (trace_dir / "trace-deepagents.jsonl").write_text(
        "\n".join(
            json.dumps(line)
            for line in sts_lines(
                f"deepagents-slide15-{out.name}-{name}", f"Slide 15 triage, {name}, {mode}", messages, started_ms
            )
        )
        + "\n",
        encoding="utf-8",
    )
    results[name] = {
        "agent": name,
        "mode": mode,
        "model": MODEL,
        "effort": EFFORT,
        "turns": turns,
        "final_report": text_of(ai_messages[-1]) if ai_messages else "",
        "usage": usage,
        "cost_usd": round(cost(usage), 4),
        "mcp": {
            server: {
                "calls": len(log.calls),
                "bytes": sum(c.response_bytes for c in log.calls),
                "errors": [f"{c.method} {c.error}" for c in log.calls if c.error],
                "edit_conflicts": backends[server].edit_conflicts,
                "backend_stats": dict(backends[server].stats),
            }
            for server, log in logs.items()
        },
    }


def summary(label: str, mode: str, results: dict[str, Any], themes: str) -> str:
    lines = [f"# Slide 15 run {label}: {MODEL}, effort {EFFORT}, backend mode {mode}", ""]
    lines += [
        "| Agent | Model turns | Tool calls | Tool errors | /content/ MCP calls | /thread/ MCP calls | Edit conflicts | Cost |",
        "| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for r in results.values():
        tool_calls = [c for t in r["turns"] for c in t["tool_calls"]]
        errors = sum(1 for c in tool_calls if c["status"] == "error" or (c["result"] or "").startswith("Error"))
        conflicts = sum(m["edit_conflicts"] for m in r["mcp"].values())
        lines.append(
            f"| {r['agent']} | {len(r['turns'])} | {len(tool_calls)} | {errors} | {r['mcp']['content']['calls']} | "
            f"{r['mcp']['thread']['calls']} | {conflicts} | ${r['cost_usd']:.2f} |"
        )
    lines += ["", "Backend stats:", ""]
    for r in results.values():
        for server, m in r["mcp"].items():
            lines.append(
                f"- {r['agent']} {server}: {json.dumps(m['backend_stats'])}; MCP errors: {m['errors'] or 'none'}"
            )
    for r in results.values():
        lines += ["", f"## {r['agent']}", "", "| Turn | Tool calls | MCP calls |", "| ---: | :--- | :--- |"]
        for t in r["turns"]:
            if not t["tool_calls"]:
                continue
            tools = (
                "; ".join(
                    f"`{c['name']}` {json.dumps(c['args'])[:70]}"
                    + (
                        f" -> {(c['result'] or '')[:90]}"
                        if (c["result"] or "").startswith("Error") or c["status"] == "error"
                        else ""
                    )
                    for c in t["tool_calls"]
                )
                .replace("|", "\\|")
                .replace("\n", " ")
            )
            mcp = []
            for server, calls in t["mcp_calls"].items():
                for call in calls:
                    mcp.append(
                        f"{server}:{call['method'].removeprefix('resources/')}" + (" (error)" if call["error"] else "")
                    )
            lines.append(f"| {t['turn']} | {tools} | {', '.join(mcp) or 'none'} |")
        lines += ["", "Final report:", "", *[f"> {line}" for line in r["final_report"].splitlines()]]
    lines += ["", "## /thread/themes.md at the end", "", "```markdown", themes.rstrip(), "```"]
    return "\n".join(lines) + "\n"


async def main(mode: str, label: str, reads: bool) -> None:
    out = RUNS / label
    out.mkdir(parents=True, exist_ok=True)
    content, _ = await content_server(revisions=reads, ranges=reads)
    thread, thread_store = await thread_server(revisions=reads, ranges=reads)
    results: dict[str, Any] = {}
    async with anyio.create_task_group() as tg:
        tg.start_soon(run_agent, "agent-a", "agent-b", mode, content, thread, out, results)
        tg.start_soon(run_agent, "agent-b", "agent-a", mode, content, thread, out, results)
    themes = await thread_store.text("mem://thread/themes.md")
    (out / "themes.md").write_text(themes, encoding="utf-8")
    for name, result in results.items():
        (out / f"{name}.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    text = summary(
        label, mode + (", servers with revisions in reads and range reads" if reads else ""), results, themes
    )
    (out / "summary.md").write_text(text, encoding="utf-8")
    total = sum(r["cost_usd"] for r in results.values())
    print(text)
    print(f"total ${total:.4f}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=["cache", "plain"], default="cache")
    parser.add_argument("--label", required=True)
    parser.add_argument("--reads", action="store_true")
    args = parser.parse_args()
    anyio.run(main, args.mode, args.label, args.reads)
