from __future__ import annotations

import pytest
from mcp.client.client import Client
from mcp_ext_filesystems import TextContents

from mcp_resources_backend import McpResourcesBackend, WireLog
from servers import plain_server, wg_server

pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


async def test_plain_server_is_read_only() -> None:
    async with Client(plain_server()) as client:
        backend = McpResourcesBackend(client.session, "mem://tickets")
        assert not backend.writable
        assert (await backend.aread("/T-101.md")).file_data is not None
        assert (await backend.aedit("/T-101.md", "open", "closed")).error
        assert (await backend.awrite("/T-200.md", "x")).error
        assert (await backend.adelete("/T-101.md")).error


async def test_ls_marks_directories_the_same_way_on_both_servers() -> None:
    server, _ = await wg_server()
    listings = []
    for target in (plain_server(), server):
        async with Client(target) as client:
            result = await McpResourcesBackend(client.session, "mem://tickets").als("/")
            listings.append(sorted((e["path"], e.get("is_dir")) for e in result.entries or []))
    assert listings[0] == listings[1]
    assert ("/archive/", True) in listings[0]


async def test_edit_retries_after_a_concurrent_write() -> None:
    server, store = await wg_server()
    uri = "mem://tickets/T-102.md"
    async with Client(server) as client:
        log = WireLog()
        log.attach(client.session)
        backend = McpResourcesBackend(client.session, "mem://tickets")

        # Another writer changes the file between the backend's read and its write, once.
        fetch = backend._fetch
        interfered = False

        async def fetch_then_interfere(path: str):  # type: ignore[no-untyped-def]
            nonlocal interfered
            data = await fetch(path)
            if not interfered:
                interfered = True
                stat = await store.stat(uri)
                text = (await store.read(uri)).replace("status: open", "status: blocked")
                await store.write(uri, TextContents(text=text), stat.revision)
            return data

        backend._fetch = fetch_then_interfere  # type: ignore[method-assign]
        result = await backend.aedit("/T-102.md", "owner: dana", "owner: ola")

    assert result.error is None and result.occurrences == 1
    assert backend.edit_conflicts == 1
    final = await store.read(uri)
    # Both changes survive: the other writer's and the agent's.
    assert "status: blocked" in final and "owner: ola" in final
    writes = [c for c in log.calls if c.method == "resources/write"]
    assert [bool(c.error) for c in writes] == [True, False]


async def test_delete_directory_removes_each_file() -> None:
    server, _ = await wg_server()
    async with Client(server) as client:
        backend = McpResourcesBackend(client.session, "mem://tickets")
        assert (await backend.adelete("/archive")).error is None
        assert "/archive/T-090.md" not in {m["path"] for m in (await backend.aglob("**/*.md")).matches or []}
