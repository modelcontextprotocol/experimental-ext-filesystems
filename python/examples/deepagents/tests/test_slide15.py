"""The slide 15 layout: read-only /content/, a /thread/ shared by two clients, and the revision cache."""

from __future__ import annotations

import anyio
import pytest
from mcp.client.client import Client

from mcp_resources_backend import CHANGED_SINCE_READ, READ_ONLY, McpResourcesBackend, WireLog
from servers import THEMES, content_server, thread_server

pytestmark = pytest.mark.anyio

THEMES_URI = "mem://thread/themes.md"


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


def methods(log: WireLog) -> list[str]:
    return [c.method.removeprefix("resources/") + (" (error)" if c.error else "") for c in log.calls]


async def until(condition, timeout: float = 2.0) -> None:  # type: ignore[no-untyped-def]
    with anyio.fail_after(timeout):
        while not condition():
            await anyio.sleep(0.01)


async def test_content_refuses_changes_with_not_supported() -> None:
    server, _ = await content_server()
    async with Client(server) as client:
        backend = McpResourcesBackend(client.session, "mem://content", cache=True)
        assert backend.writable
        assert "Safari" in (await backend.aread("/tickets/T-101.md")).file_data["content"]  # type: ignore[index]
        assert (await backend.aedit("/tickets/T-101.md", "owner: unassigned", "owner: ola")).error == READ_ONLY
        assert (await backend.awrite("/tickets/T-105.md", "x")).error == READ_ONLY
        assert (await backend.adelete("/tickets/T-103.md")).error == READ_ONLY


async def test_without_the_cache_the_second_write_loses_the_first() -> None:
    server, store = await thread_server()
    async with Client(server) as a, Client(server) as b:
        agent_a = McpResourcesBackend(a.session, "mem://thread")
        agent_b = McpResourcesBackend(b.session, "mem://thread")
        seen_a = (await agent_a.aread("/themes.md")).file_data["content"]  # type: ignore[index]
        seen_b = (await agent_b.aread("/themes.md")).file_data["content"]  # type: ignore[index]
        assert (await agent_b.awrite("/themes.md", seen_b + "- export timeouts (b)\n")).error is None
        assert (await agent_a.awrite("/themes.md", seen_a + "- Safari SSO (a)\n")).error is None
    final = await store.text(THEMES_URI)
    assert "Safari SSO (a)" in final and "export timeouts (b)" not in final
    assert agent_a.stats["blind_overwrites"] == 1


async def test_with_the_cache_the_stale_write_is_refused_and_redone() -> None:
    server, store = await thread_server()
    async with Client(server) as a, Client(server) as b:
        agent_a = McpResourcesBackend(a.session, "mem://thread", cache=True)
        agent_b = McpResourcesBackend(b.session, "mem://thread", cache=True)
        seen_a = (await agent_a.aread("/themes.md")).file_data["content"]  # type: ignore[index]
        seen_b = (await agent_b.aread("/themes.md")).file_data["content"]  # type: ignore[index]
        assert (await agent_b.awrite("/themes.md", seen_b + "- export timeouts (b)\n")).error is None
        assert (await agent_a.awrite("/themes.md", seen_a + "- Safari SSO (a)\n")).error == CHANGED_SINCE_READ
        again = (await agent_a.aread("/themes.md")).file_data["content"]  # type: ignore[index]
        assert (await agent_a.awrite("/themes.md", again + "- Safari SSO (a)\n")).error is None
    final = await store.text(THEMES_URI)
    assert "Safari SSO (a)" in final and "export timeouts (b)" in final
    assert agent_a.stats["stale_writes_refused"] == 1


async def test_watching_serves_fresh_hits_and_sees_other_writers() -> None:
    server, _ = await thread_server()
    async with Client(server) as a, Client(server) as b:
        log = WireLog()
        log.attach(a.session)
        agent_a = McpResourcesBackend(a.session, "mem://thread", cache=True)
        agent_b = McpResourcesBackend(b.session, "mem://thread")
        async with agent_a.watching():
            await agent_a.aread("/themes.md")
            await agent_a.aread("/themes.md")
            assert methods(log) == ["stat", "read"]
            assert agent_a.stats["hits"] == 1 and agent_a.stats["listens"] == 1

            await agent_b.aedit("/themes.md", "## Themes\n", "## Themes\n\n- export timeouts (b)\n")
            await until(lambda: agent_a.stats["events"] == 1)
            text = (await agent_a.aread("/themes.md")).file_data["content"]  # type: ignore[index]
    assert "export timeouts (b)" in text
    assert methods(log) == ["stat", "read", "stat", "read"]


async def test_unwatched_hits_revalidate_with_stat() -> None:
    server, _ = await thread_server()
    async with Client(server) as a:
        log = WireLog()
        log.attach(a.session)
        agent_a = McpResourcesBackend(a.session, "mem://thread", cache=True)
        await agent_a.aread("/themes.md")
        await agent_a.aread("/themes.md")
    assert methods(log) == ["stat", "read", "stat"]
    assert agent_a.stats["revalidated"] == 1


async def test_edits_write_against_the_cached_revision() -> None:
    server, store = await thread_server()
    async with Client(server) as a, Client(server) as b:
        log = WireLog()
        log.attach(a.session)
        agent_a = McpResourcesBackend(a.session, "mem://thread", cache=True)
        agent_b = McpResourcesBackend(b.session, "mem://thread", cache=True)
        async with agent_a.watching():
            await agent_a.aread("/themes.md")
            log.calls.clear()
            # Two edits in a row: each is one conditional write, even after the agent's own change event.
            await agent_a.aedit("/themes.md", "## Themes\n", "## Themes\n\n- Safari SSO (a)\n")
            await until(lambda: agent_a.stats["events"] == 1)
            await agent_a.aedit("/themes.md", "(a)\n", "(a, see T-101)\n")
            assert methods(log) == ["write", "write"]

            # Another writer changes the file. The cached revision fails, and the edit reads and retries.
            log.calls.clear()
            await agent_b.aedit("/themes.md", "## Themes\n", "## Themes\n\n- export timeouts (b)\n")
            result = await agent_a.aedit("/themes.md", "(a, see T-101)", "(a, see T-101 and T-090)")
    assert result.error is None
    assert agent_a.edit_conflicts == 1
    assert methods(log) == ["write (error)", "stat", "read", "write"]
    final = await store.text(THEMES_URI)
    assert "export timeouts (b)" in final and "T-090" in final
    assert final.startswith(THEMES.split("## Themes")[0])
