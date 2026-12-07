"""Client side: typed helpers over a connected `ClientSession`.

    async with Client(server) as client:
        ops = ResourceOperationsClient(client.session)
        stat = await ops.stat("mem://notes/plan.md")
        await ops.write("mem://notes/plan.md", TextContents(text="..."), if_match=stat.revision)

Wire errors come back as the typed exceptions in `mcp_ext_filesystems.errors`.
"""

from __future__ import annotations

from typing import Any, Literal, TypeVar

from mcp.client.session import ClientSession
from mcp.shared.exceptions import MCPError
from mcp_types import Request, Resource, Result

from mcp_ext_filesystems.errors import from_mcp_error
from mcp_ext_filesystems.wire import (
    EXTENSION_ID,
    SKILLS_EXTENSION_ID,
    DeleteParams,
    DeleteRequest,
    DeleteResult,
    LineRange,
    ReadDirectoryParams,
    ReadDirectoryRequest,
    ReadDirectoryResult,
    ReadRangeParams,
    ReadRangeRequest,
    ReadRangeResult,
    StatParams,
    StatRequest,
    StatResult,
    WriteContents,
    WriteParams,
    WriteRequest,
    WriteResult,
)

ResultT = TypeVar("ResultT", bound=Result)


class ResourceOperationsClient:
    def __init__(self, session: ClientSession) -> None:
        self._session = session

    def supported(self) -> bool:
        """Whether the server advertised the extension."""
        return self._settings() is not None

    async def stat(self, uri: str) -> StatResult:
        return await self._send(StatRequest(params=StatParams(uri=uri)), StatResult)

    async def write(
        self,
        uri: str,
        contents: WriteContents,
        *,
        if_match: str | None = None,
        if_none_match: Literal["*"] | None = None,
    ) -> WriteResult:
        """Pass exactly one of `if_match` (update that revision) or `if_none_match="*"` (create if absent)."""
        params = WriteParams(uri=uri, contents=contents, if_match=if_match, if_none_match=if_none_match)
        return await self._send(WriteRequest(params=params), WriteResult)

    async def delete(self, uri: str, *, if_match: str) -> DeleteResult:
        return await self._send(DeleteRequest(params=DeleteParams(uri=uri, if_match=if_match)), DeleteResult)

    def directory_read_supported(self) -> bool:
        """Whether either this extension or the Skills extension advertised `directoryRead` (proposal, Listing)."""
        return any(
            bool((self._extensions().get(ext) or {}).get("directoryRead"))
            for ext in (EXTENSION_ID, SKILLS_EXTENSION_ID)
        )

    async def read_directory(self, uri: str) -> list[Resource]:
        """Call `resources/directory/read`, following `nextCursor` to the end."""
        if not self.directory_read_supported():
            raise RuntimeError(
                f"server does not advertise directoryRead under {EXTENSION_ID!r} or {SKILLS_EXTENSION_ID!r}"
            )
        resources: list[Resource] = []
        cursor: str | None = None
        while True:
            request = ReadDirectoryRequest(params=ReadDirectoryParams(uri=uri, cursor=cursor))
            page = await self._send(request, ReadDirectoryResult, required=False)
            resources.extend(page.resources)
            if page.next_cursor is None:
                return resources
            cursor = page.next_cursor

    async def read_range(self, uri: str, offset: int, limit: int, *, if_match: str | None = None) -> ReadRangeResult:
        """Call `resources/range/read` for `limit` lines from line `offset` (0-based)."""
        if not (self._settings() or {}).get("rangeRead"):
            raise RuntimeError(f"server does not advertise {EXTENSION_ID!r} with rangeRead")
        params = ReadRangeParams(uri=uri, lines=LineRange(offset=offset, limit=limit), if_match=if_match)
        return await self._send(ReadRangeRequest(params=params), ReadRangeResult)

    def _extensions(self) -> dict[str, Any]:
        capabilities = self._session.server_capabilities
        return (capabilities.extensions if capabilities else None) or {}

    def _settings(self) -> dict[str, object] | None:
        return self._extensions().get(EXTENSION_ID)

    async def _send(self, request: Request[Any, Any], result_type: type[ResultT], *, required: bool = True) -> ResultT:
        if required and not self.supported():
            raise RuntimeError(f"server does not advertise {EXTENSION_ID!r}")
        try:
            return await self._session.send_request(request, result_type)
        except MCPError as error:
            raise from_mcp_error(error) from None
