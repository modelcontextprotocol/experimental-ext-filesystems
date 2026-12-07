"""Server side: the Resource operations extension, registered through the SDK's `Extension`/`MethodBinding` API.

    store = InMemoryStore()
    bus = InMemorySubscriptionBus()
    server = MCPServer("notes", subscriptions=bus, extensions=[ResourceOperations(store, subscriptions=bus)])

Pass the same `SubscriptionBus` to `MCPServer` and to the extension so writes reach `subscriptions/listen`
streams. Extension handlers receive no handle on the server's bus; see "SDK extension points" in the proposal.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from typing import Any
from urllib.parse import urlsplit

from mcp.server.context import HandlerResult, ServerRequestContext
from mcp.server.extension import Extension, MethodBinding
from mcp.server.subscriptions import ResourcesListChanged, ResourceUpdated, SubscriptionBus
from mcp_types import TextResourceContents
from mcp_types.version import MODERN_PROTOCOL_VERSIONS

from mcp_ext_filesystems.errors import InvalidResourceUri, OperationNotSupported, RevisionMismatch
from mcp_ext_filesystems.store import ResourceStore
from mcp_ext_filesystems.wire import (
    EXTENSION_ID,
    METHOD_DELETE,
    METHOD_READ_DIRECTORY,
    METHOD_READ_RANGE,
    METHOD_STAT,
    METHOD_WRITE,
    DeleteParams,
    DeleteResult,
    ReadDirectoryParams,
    ReadDirectoryResult,
    ReadRangeParams,
    ReadRangeResult,
    ResourceChange,
    StatParams,
    StatResult,
    WriteParams,
    WriteResult,
)

# `capabilities.extensions` only exists on the 2026-07-28 wire, so the methods are served there only.
_VERSIONS = frozenset(MODERN_PROTOCOL_VERSIONS)


class ResourceOperations(Extension):
    """Serve `resources/stat`, `write`, `delete`, and optionally `resources/directory/read`.

    `directory_read=True` binds SEP-2640's `resources/directory/read` and advertises `directoryRead`. Leave it
    off on a server that also runs the Skills extension with directory reads: the SDK lets one extension bind a
    method, and binding it twice fails at construction.
    """

    identifier = EXTENSION_ID

    def __init__(
        self,
        store: ResourceStore,
        *,
        subscriptions: SubscriptionBus | None = None,
        directory_read: bool = False,
        range_read: bool = False,
    ) -> None:
        self._store = store
        self._bus = subscriptions
        self._directory_read = directory_read
        self._range_read = range_read

    def settings(self) -> dict[str, Any]:
        settings: dict[str, Any] = {}
        if self._directory_read:
            settings["directoryRead"] = True
        if self._range_read:
            settings["rangeRead"] = True
        return settings

    def methods(self) -> Sequence[MethodBinding]:
        bindings = [
            MethodBinding(METHOD_STAT, StatParams, self._stat, _VERSIONS),
            MethodBinding(METHOD_WRITE, WriteParams, self._write, _VERSIONS),
            MethodBinding(METHOD_DELETE, DeleteParams, self._delete, _VERSIONS),
        ]
        if self._directory_read:
            bindings.append(MethodBinding(METHOD_READ_DIRECTORY, ReadDirectoryParams, self._read_directory, _VERSIONS))
        if self._range_read:
            bindings.append(MethodBinding(METHOD_READ_RANGE, ReadRangeParams, self._read_range, _VERSIONS))
        return bindings

    async def _stat(self, ctx: ServerRequestContext[Any, Any], params: StatParams) -> HandlerResult:
        _check_uri(params.uri)
        stat = await self._store.stat(params.uri)
        return StatResult(resource=stat.resource, revision=stat.revision)

    async def _write(self, ctx: ServerRequestContext[Any, Any], params: WriteParams) -> HandlerResult:
        _check_uri(params.uri)
        previous, stat = await self._store.write(params.uri, params.contents, params.if_match)
        if previous is None:
            await self._publish(ResourcesListChanged())
            change = ResourceChange(uri=params.uri, effect="created", revision=stat.revision)
        else:
            await self._publish(ResourceUpdated(uri=params.uri))
            change = ResourceChange(
                uri=params.uri, effect="updated", previous_revision=previous, revision=stat.revision
            )
        return WriteResult(resource=stat.resource, revision=stat.revision, changes=[change])

    async def _delete(self, ctx: ServerRequestContext[Any, Any], params: DeleteParams) -> HandlerResult:
        _check_uri(params.uri)
        previous = await self._store.delete(params.uri, params.if_match)
        await self._publish(ResourceUpdated(uri=params.uri))
        await self._publish(ResourcesListChanged())
        return DeleteResult(changes=[ResourceChange(uri=params.uri, effect="deleted", previous_revision=previous)])

    async def _read_directory(self, ctx: ServerRequestContext[Any, Any], params: ReadDirectoryParams) -> HandlerResult:
        _check_uri(params.uri)
        resources, next_cursor = await self._store.read_directory(params.uri, params.cursor)
        return ReadDirectoryResult(resources=resources, next_cursor=next_cursor)

    async def _read_range(self, ctx: ServerRequestContext[Any, Any], params: ReadRangeParams) -> HandlerResult:
        _check_uri(params.uri)
        read = await self._store.read(params.uri)
        if params.if_match is not None and params.if_match != read.revision:
            raise RevisionMismatch(params.uri, read.revision)
        if not isinstance(read.contents, TextResourceContents):
            raise OperationNotSupported(params.uri, "line ranges need a text resource")
        text = read.contents.text
        lines = text.splitlines(keepends=True)
        start = params.lines.offset
        end = min(start + params.lines.limit, len(lines))
        contents = TextResourceContents(
            uri=params.uri, mime_type=read.contents.mime_type, text="".join(lines[start:end]) if start < end else ""
        )
        return ReadRangeResult(
            contents=contents,
            revision=read.revision,
            total_lines=len(lines),
            size=len(text.encode()),
            next_offset=end if end < len(lines) else None,
        )

    async def _publish(self, event: ResourceUpdated | ResourcesListChanged) -> None:
        if self._bus is not None:
            await self._bus.publish(event)


# RFC 3986 absolute URI: scheme ":" hier-part, so `urn:` and other URIs without an authority are accepted.
_SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")


def _check_uri(uri: str) -> None:
    parts = urlsplit(uri)
    if not _SCHEME.match(uri):
        raise InvalidResourceUri(uri, "not an absolute URI")
    if parts.fragment or uri.endswith("/"):
        raise InvalidResourceUri(uri, "fragments and trailing slashes are not allowed")
    if any(segment in (".", "..") for segment in parts.path.split("/")):
        raise InvalidResourceUri(uri, "dot segments are not allowed")
