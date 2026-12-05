"""Two servers holding the same files: a plain one (resources/list and resources/read only) and one with the
Filesystems WG's Resource operations extension (stat, write, delete, directory/read).
"""

from __future__ import annotations

import base64
from typing import Any

from mcp.server.lowlevel.helper_types import ReadResourceContents
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.resources import TextResource
from mcp.server.subscriptions import InMemorySubscriptionBus
from mcp_ext_filesystems import (
    REVISION_META_KEY,
    InMemoryStore,
    OperationNotSupported,
    ResourceOperations,
    TextContents,
)
from mcp_ext_filesystems.store import Stat
from mcp_ext_filesystems.wire import WriteContents
from mcp_types import TextResourceContents

SEED: dict[str, str] = {
    "tickets/T-101.md": "# T-101 Login fails on Safari\n\nstatus: open\nowner: unassigned\n\nUsers on Safari 19 see a blank page after SSO.\n",
    "tickets/T-102.md": "# T-102 Export times out\n\nstatus: open\nowner: dana\n\nCSV export over 50k rows times out after 30s.\n",
    "tickets/T-103.md": "# T-103 Typo on pricing page\n\nstatus: closed\nowner: lee\n\nFixed in 4.2.1.\n",
    "tickets/archive/T-090.md": "# T-090 Safari cookie warning\n\nstatus: closed\nowner: dana\n\nSafari blocked a third-party cookie during SSO.\n",
    "logs/2026-12-04.log": "\n".join(
        [f"2026-12-04T10:{m:02d}:00Z INFO request ok path=/api/items" for m in range(40)]
        + ["2026-12-04T10:40:00Z ERROR sso callback failed ua=Safari/19"]
        + [f"2026-12-04T10:{m:02d}:00Z INFO request ok path=/api/items" for m in range(41, 60)]
    )
    + "\n",
}


def _mime(rel: str) -> str:
    return "text/markdown" if rel.endswith(".md") else "text/plain"


def plain_server() -> MCPServer:
    """Every file is a static resource. Nothing can be written."""
    server = MCPServer("plain-resources")
    for rel, text in SEED.items():
        server.add_resource(
            TextResource(uri=f"mem://{rel}", name=rel.rsplit("/", 1)[-1], mime_type=_mime(rel), text=text)
        )
    return server


class ReadableStore(InMemoryStore):
    async def text(self, uri: str) -> str:
        contents = (await self.read(uri)).contents
        assert isinstance(contents, TextResourceContents)
        return contents.text


class RevisionedReads(MCPServer):
    """Serves `resources/read` from the store, with the revision in `contents[]._meta`.

    An extension cannot add `_meta` per read, and a template's `meta` is fixed (proposal, "SDK extension points" 3),
    so the server author overrides `read_resource`.
    """

    def __init__(self, name: str, store: InMemoryStore, **kwargs: Any) -> None:
        super().__init__(name, **kwargs)
        self._store = store

    async def read_resource(self, uri: Any, context: Any = None) -> Any:
        read = await self._store.read(str(uri))
        contents = read.contents
        body = contents.text if isinstance(contents, TextResourceContents) else base64.b64decode(contents.blob)
        return [
            ReadResourceContents(content=body, mime_type=contents.mime_type, meta={REVISION_META_KEY: read.revision})
        ]


class ReadOnlyStore(ReadableStore):
    """Serves stat, listing and reads, and answers every write and delete with `notSupported` once sealed."""

    sealed = False

    async def write(self, uri: str, contents: WriteContents, if_match: str | None) -> tuple[str | None, Stat]:
        if self.sealed:
            raise OperationNotSupported(uri, "read-only")
        return await super().write(uri, contents, if_match)

    async def delete(self, uri: str, if_match: str) -> str:
        raise OperationNotSupported(uri, "read-only")


async def wg_server(*, revisions: bool = False, ranges: bool = False) -> tuple[MCPServer, ReadableStore]:
    """`revisions` puts the revision in `resources/read` results. `ranges` serves `resources/range/read`."""
    return await _store_server("wg-resources", ReadableStore(scheme="mem"), SEED, revisions=revisions, ranges=ranges)


# Slide 15 of the AGNTCon talk: read-only /content/ from one source, a shared /thread/ on another, and a
# private /task/ per agent (StateBackend). The content log has a second error, for the second agent's ticket.
CONTENT_SEED: dict[str, str] = {
    **{f"content/{rel}": text for rel, text in SEED.items() if rel.startswith("tickets/")},
    "content/logs/2026-12-04.log": SEED["logs/2026-12-04.log"].replace(
        "2026-12-04T10:52:00Z INFO request ok path=/api/items",
        "2026-12-04T10:52:00Z ERROR export timed out rows=61234 elapsed=30s",
    ),
}

THEMES = "# Themes\n\nShared by the triage agents. One bullet per theme, with the agent's name.\n\n## Themes\n\n"


async def content_server(*, revisions: bool = False, ranges: bool = False) -> tuple[MCPServer, ReadOnlyStore]:
    store = ReadOnlyStore(scheme="mem")
    server, _ = await _store_server("content", store, CONTENT_SEED, revisions=revisions, ranges=ranges)
    store.sealed = True
    return server, store


async def thread_server(*, revisions: bool = False, ranges: bool = False) -> tuple[MCPServer, ReadableStore]:
    seed = {"thread/themes.md": THEMES}
    return await _store_server("thread", ReadableStore(scheme="mem"), seed, revisions=revisions, ranges=ranges)


async def _store_server(
    name: str, store: ReadableStore, seed: dict[str, str], *, revisions: bool, ranges: bool
) -> tuple[MCPServer, ReadableStore]:
    for rel, text in seed.items():
        await store.write(f"mem://{rel}", TextContents(text=text, mime_type=_mime(rel)), None)
    bus = InMemorySubscriptionBus()
    extension = ResourceOperations(store, subscriptions=bus, directory_read=True, range_read=ranges)
    if revisions:
        return RevisionedReads(name, store, subscriptions=bus, extensions=[extension]), store
    server = MCPServer(name, subscriptions=bus, extensions=[extension])

    # Store-backed resources are readable through resources/read only through a template the server author adds
    # (proposal, "SDK extension points" 3). The template cannot stamp a per-read revision into contents[]._meta.
    @server.resource("mem://{+path}")
    async def read(path: str) -> str:
        return await store.text(f"mem://{path}")

    return server, store
