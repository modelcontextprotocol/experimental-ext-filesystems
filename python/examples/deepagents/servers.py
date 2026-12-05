"""Two servers holding the same files: a plain one (resources/list and resources/read only) and one with the
Filesystems WG's Resource operations extension (stat, write, delete, directory/read).
"""

from __future__ import annotations

from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.resources import TextResource
from mcp.server.subscriptions import InMemorySubscriptionBus
from mcp_ext_filesystems import InMemoryStore, ResourceNotFound, ResourceOperations, TextContents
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
    """`ResourceStore` has no read method, so the server's `resources/read` template needs one."""

    async def read(self, uri: str) -> str:
        entry = self._entries.get(uri)
        if entry is None or not isinstance(entry.contents, TextResourceContents):
            raise ResourceNotFound(uri)
        return entry.contents.text


async def wg_server() -> tuple[MCPServer, ReadableStore]:
    store = ReadableStore(scheme="mem")
    for rel, text in SEED.items():
        await store.write(f"mem://{rel}", TextContents(text=text, mime_type=_mime(rel)), None)
    bus = InMemorySubscriptionBus()
    server = MCPServer(
        "wg-resources",
        subscriptions=bus,
        extensions=[ResourceOperations(store, subscriptions=bus, directory_read=True)],
    )

    # Store-backed resources are readable through resources/read only through a template the server author adds
    # (proposal, "SDK extension points" 3). The template cannot stamp a per-read revision into contents[]._meta.
    @server.resource("mem://{+path}")
    async def read(path: str) -> str:
        return await store.read(f"mem://{path}")

    return server, store
