"""Revisions in read results and line-range reads, two additions this branch makes to the strawman."""

from __future__ import annotations

import pytest
from mcp.client.client import Client
from mcp_ext_filesystems import TextContents

from mcp_resources_backend import CHANGED_SINCE_READ, McpResourcesBackend, WireLog
from servers import thread_server, wg_server

pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


def methods(log: WireLog) -> list[str]:
    return [c.method.removeprefix("resources/") + (" (error)" if c.error else "") for c in log.calls]


async def test_edit_is_read_then_write_when_reads_carry_the_revision() -> None:
    server, store = await wg_server(revisions=True)
    async with Client(server) as client:
        log = WireLog()
        log.attach(client.session)
        backend = McpResourcesBackend(client.session, "mem://tickets")
        result = await backend.aedit("/T-101.md", "owner: unassigned", "owner: ola")
    assert result.error is None
    assert methods(log) == ["read", "write"]
    assert "owner: ola" in await store.text("mem://tickets/T-101.md")


async def test_edit_retries_when_the_read_revision_is_stale() -> None:
    server, store = await wg_server(revisions=True)
    uri = "mem://tickets/T-102.md"
    async with Client(server) as client:
        log = WireLog()
        log.attach(client.session)
        backend = McpResourcesBackend(client.session, "mem://tickets")
        fetch = backend._fetch_rev
        interfered = False

        async def fetch_then_interfere(path: str):  # type: ignore[no-untyped-def]
            nonlocal interfered
            data = await fetch(path)
            if not interfered:
                interfered = True
                stat = await store.stat(uri)
                text = (await store.text(uri)).replace("status: open", "status: blocked")
                await store.write(uri, TextContents(text=text), stat.revision)
            return data

        backend._fetch_rev = fetch_then_interfere  # type: ignore[method-assign]
        result = await backend.aedit("/T-102.md", "owner: dana", "owner: ola")
    assert result.error is None and backend.edit_conflicts == 1
    assert methods(log) == ["read", "write (error)", "read", "write"]
    final = await store.text(uri)
    assert "status: blocked" in final and "owner: ola" in final


async def test_read_file_fetches_only_the_requested_lines() -> None:
    server, _ = await wg_server(revisions=True, ranges=True)
    async with Client(server) as client:
        log = WireLog()
        log.attach(client.session)
        logs = McpResourcesBackend(client.session, "mem://logs")
        result = await logs.aread("/2026-12-04.log", offset=38, limit=5)
    assert result.error is None and result.file_data is not None
    lines = result.file_data["content"].splitlines()
    assert len(lines) == 5 and "ERROR sso callback failed" in lines[2]
    assert (result.total_lines, result.start_line, result.end_line, result.next_offset) == (60, 39, 43, 43)
    assert methods(log) == ["range/read"]
    assert log.calls[0].response_bytes < 1000


async def test_write_file_is_conditional_on_the_revision_read_without_a_cache() -> None:
    server, store = await thread_server(revisions=True, ranges=True)
    async with Client(server) as a, Client(server) as b:
        agent_a = McpResourcesBackend(a.session, "mem://thread")
        agent_b = McpResourcesBackend(b.session, "mem://thread")
        seen_a = (await agent_a.aread("/themes.md")).file_data["content"]  # type: ignore[index]
        seen_b = (await agent_b.aread("/themes.md")).file_data["content"]  # type: ignore[index]
        assert (await agent_b.awrite("/themes.md", seen_b + "- export timeouts (b)\n")).error is None
        assert (await agent_a.awrite("/themes.md", seen_a + "- Safari SSO (a)\n")).error == CHANGED_SINCE_READ
        again = (await agent_a.aread("/themes.md")).file_data["content"]  # type: ignore[index]
        assert (await agent_a.awrite("/themes.md", again + "- Safari SSO (a)\n")).error is None
    final = await store.text("mem://thread/themes.md")
    assert "Safari SSO (a)" in final and "export timeouts (b)" in final
    assert final.startswith("# Themes")


async def test_cold_cached_read_needs_no_stat_when_reads_carry_the_revision() -> None:
    server, _ = await thread_server(revisions=True)
    async with Client(server) as client:
        log = WireLog()
        log.attach(client.session)
        backend = McpResourcesBackend(client.session, "mem://thread", cache=True)
        await backend.aread("/themes.md")  # learns that reads carry revisions
        backend._cache.clear()
        log.calls.clear()
        await backend.aread("/themes.md")
    assert methods(log) == ["read"]
