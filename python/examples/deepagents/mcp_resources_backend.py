"""A deepagents backend that serves the agent's file tools from an MCP server's resources.

Reads use core `resources/list` and `resources/read`. When the server advertises the Filesystems WG's
Resource operations extension, `ls` uses `resources/directory/read` and writes, edits and deletes use
`resources/stat`, `resources/write` and `resources/delete` with revision preconditions.

Async only: run the agent with `ainvoke` or `astream`. The MCP session is bound to one event loop.
"""

from __future__ import annotations

import base64
import binascii
from dataclasses import dataclass, field
from typing import Any

from deepagents.backends.protocol import (
    BackendProtocol,
    DeleteResult,
    EditResult,
    FileData,
    FileDownloadResponse,
    FileInfo,
    FileUploadResponse,
    GlobResult,
    GrepResult,
    LsResult,
    ReadResult,
    WriteResult,
)
from deepagents.backends.utils import (
    InvalidGlobPatternError,
    _filter_files_by_path,
    _normalize_path,
    _relative_to_root,
    compile_grep_include_glob,
    create_file_data,
    grep_matches_from_files,
    perform_string_replacement,
    slice_read_response,
)
from mcp.client.session import ClientSession
from mcp.shared.exceptions import MCPError
from mcp_ext_filesystems import (
    AlreadyExists,
    InvalidResourceUri,
    ResourceNotFound,
    ResourceOperationsClient,
    RevisionMismatch,
    TextContents,
)
from mcp_ext_filesystems.wire import DIRECTORY_MIME_TYPE, EXTENSION_ID, BlobContents
from mcp_types import INVALID_PARAMS, PaginatedRequestParams, Resource, TextResourceContents

ASYNC_ONLY = "McpResourcesBackend is async only. Run the agent with ainvoke or astream."


@dataclass
class WireCall:
    method: str
    uri: str | None
    response_bytes: int
    error: str | None = None
    tool: str | None = None


@dataclass
class WireLog:
    """Client-side record of every request the backend sends, with the size of each JSON result.

    Set `tool` to tag the calls that follow with the agent tool call that caused them.
    """

    calls: list[WireCall] = field(default_factory=list)
    tool: str | None = None

    def attach(self, session: ClientSession) -> None:
        send = session.send_request

        async def recording(request: Any, result_type: Any, *args: Any, **kwargs: Any) -> Any:
            params = getattr(request, "params", None)
            uri = getattr(params, "uri", None)
            try:
                result = await send(request, result_type, *args, **kwargs)
            except MCPError as error:
                self.calls.append(WireCall(request.method, uri, 0, f"{error.code} {error.message}", self.tool))
                raise
            size = len(result.model_dump_json(by_alias=True, exclude_none=True))
            self.calls.append(WireCall(request.method, uri, size, None, self.tool))
            return result

        session.send_request = recording  # type: ignore[method-assign]


class McpResourcesBackend(BackendProtocol):
    """Map the backend paths `/a/b.md` to `<root>/a/b.md` on one MCP server.

    `root` has no trailing slash, for example `mem://tickets`. Mount it under a `CompositeBackend` route.
    """

    def __init__(self, session: ClientSession, root: str, *, max_edit_retries: int = 3) -> None:
        self._session = session
        self._root = root.rstrip("/")
        self._ops = ResourceOperationsClient(session)
        self._max_edit_retries = max_edit_retries
        self.edit_conflicts = 0

    @property
    def writable(self) -> bool:
        return self._ops.supported()

    @property
    def _directory_read(self) -> bool:
        caps = self._session.server_capabilities
        settings = ((caps.extensions if caps else None) or {}).get(EXTENSION_ID) or {}
        return bool(settings.get("directoryRead"))

    # Paths and URIs

    def _uri(self, path: str) -> str:
        rel = path.strip("/")
        return f"{self._root}/{rel}" if rel else self._root

    def _path(self, uri: str) -> str | None:
        if uri == self._root:
            return "/"
        prefix = self._root + "/"
        return "/" + uri[len(prefix) :] if uri.startswith(prefix) else None

    def _info(self, path: str, resource: Resource) -> FileInfo:
        is_dir = resource.mime_type == DIRECTORY_MIME_TYPE
        # deepagents marks directories with a trailing slash.
        info = FileInfo(path=path.rstrip("/") + "/" if is_dir else path, is_dir=is_dir)
        if resource.size is not None:
            info["size"] = resource.size
        if resource.annotations is not None and resource.annotations.last_modified:
            info["modified_at"] = resource.annotations.last_modified
        return info

    # Listing

    async def _list_all(self) -> dict[str, Resource]:
        """Every file resource under the root, from `resources/list`, following `nextCursor`."""
        files: dict[str, Resource] = {}
        cursor: str | None = None
        while True:
            params = PaginatedRequestParams(cursor=cursor) if cursor else None
            page = await self._session.list_resources(params=params)
            for resource in page.resources:
                path = self._path(resource.uri)
                if path is not None and resource.mime_type != DIRECTORY_MIME_TYPE:
                    files[path] = resource
            cursor = page.next_cursor
            if not cursor:
                return files

    async def _walk(self, path: str) -> dict[str, Resource]:
        """Every file resource under `path`, one `resources/directory/read` per directory."""
        try:
            children = await self._ops.read_directory(self._uri(path))
        except InvalidResourceUri:
            # `path` is a file. The caller filters by path, so return it as the only candidate.
            uri = self._uri(path)
            return {_normalize_path(path): Resource(uri=uri, name=uri.rsplit("/", 1)[-1])}
        files: dict[str, Resource] = {}
        for resource in children:
            child = self._path(resource.uri)
            if child is None:
                continue
            if resource.mime_type == DIRECTORY_MIME_TYPE:
                files.update(await self._walk(child))
            else:
                files[child] = resource
        return files

    async def _files_under(self, path: str | None) -> dict[str, Resource]:
        root = _normalize_path(path)
        files = await self._walk(root) if self._directory_read else await self._list_all()
        return _filter_files_by_path(files, root)

    # Reading

    async def _fetch(self, path: str) -> FileData:
        result = await self._session.read_resource(self._uri(path))
        contents = result.contents[0]
        if isinstance(contents, TextResourceContents):
            return create_file_data(contents.text)
        return create_file_data(contents.blob, encoding="base64")

    # BackendProtocol, async

    async def als(self, path: str) -> LsResult:
        if self._directory_read:
            try:
                children = await self._ops.read_directory(self._uri(path))
            except ResourceNotFound:
                return LsResult(error=f"Error: Directory '{path}' not found")
            except MCPError as error:
                return LsResult(error=f"Error: {error.message}")
            entries = [self._info(p, r) for r in children if (p := self._path(r.uri)) is not None]
            return LsResult(entries=entries)

        # Plain MCP: derive the immediate children from the flat resource list.
        base = path.rstrip("/")
        entries: list[FileInfo] = []
        directories: set[str] = set()
        for file_path, resource in sorted((await self._list_all()).items()):
            if not file_path.startswith(base + "/"):
                continue
            head, _, rest = file_path[len(base) + 1 :].partition("/")
            if rest:
                if head not in directories:
                    directories.add(head)
                    entries.append(FileInfo(path=f"{base}/{head}/", is_dir=True))
            else:
                entries.append(self._info(file_path, resource))
        return LsResult(entries=entries)

    async def aread(self, file_path: str, offset: int = 0, limit: int = 2000) -> ReadResult:
        try:
            file_data = await self._fetch(file_path)
        except MCPError as error:
            if error.code == INVALID_PARAMS:
                return ReadResult(error=f"Error: File '{file_path}' not found")
            return ReadResult(error=f"Error: {error.message}")
        if file_data["encoding"] == "base64":
            return ReadResult(file_data=file_data)
        return slice_read_response(file_data, offset, limit)

    async def agrep(
        self,
        pattern: str,
        path: str | None = None,
        glob: str | None = None,
        *,
        max_count: int | None = None,
    ) -> GrepResult:
        # No server-side search in MCP or the strawman: list, then read every candidate file.
        root = _normalize_path(path)
        try:
            candidates = await self._files_under(path)
        except MCPError as error:
            return GrepResult(error=f"Error: {error.message}")
        if glob:
            try:
                matcher = compile_grep_include_glob(glob)
            except InvalidGlobPatternError as error:
                return GrepResult(error=str(error))
            candidates = {p: r for p, r in candidates.items() if matcher(_relative_to_root(p, root))}
        files: dict[str, FileData] = {}
        for file_path in candidates:
            try:
                files[file_path] = await self._fetch(file_path)
            except MCPError:
                continue
        return grep_matches_from_files(files, pattern, path, glob, max_count=max_count)

    async def aglob(self, pattern: str, path: str | None = None) -> GlobResult:
        try:
            matcher = compile_grep_include_glob(pattern)
        except InvalidGlobPatternError as error:
            return GlobResult(error=str(error))
        root = _normalize_path(path)
        try:
            candidates = await self._files_under(path)
        except MCPError as error:
            return GlobResult(error=f"Error: {error.message}")
        matches = [self._info(p, r) for p, r in candidates.items() if matcher(_relative_to_root(p, root))]
        return GlobResult(matches=matches)

    async def awrite(self, file_path: str, content: str) -> WriteResult:
        if not self.writable:
            return WriteResult(error="Error: read-only. The MCP server does not support resources/write.")
        uri = self._uri(file_path)
        contents = TextContents(text=content)
        try:
            await self._ops.write(uri, contents, if_none_match="*")
        except AlreadyExists as taken:
            # deepagents' write overwrites. Overwrite the revision the server just reported.
            try:
                await self._ops.write(uri, contents, if_match=taken.current_revision)
            except RevisionMismatch:
                return WriteResult(error=f"Error: '{file_path}' changed during the write. Read it and try again.")
        except MCPError as error:
            return WriteResult(error=f"Error: {error.message}")
        return WriteResult(path=file_path)

    async def aedit(
        self,
        file_path: str,
        old_string: str,
        new_string: str,
        replace_all: bool = False,
    ) -> EditResult:
        if not self.writable:
            return EditResult(error="Error: read-only. The MCP server does not support resources/write.")
        uri = self._uri(file_path)
        for _ in range(self._max_edit_retries + 1):
            # Stat before read: if the file changes after the stat, the write's ifMatch fails and we retry.
            # Reading first could pair old content with a newer revision and overwrite someone else's change.
            try:
                stat = await self._ops.stat(uri)
                file_data = await self._fetch(file_path)
            except ResourceNotFound:
                return EditResult(error=f"Error: File '{file_path}' not found")
            except MCPError as error:
                return EditResult(error=f"Error: {error.message}")
            if file_data["encoding"] == "base64":
                return EditResult(error="Error: Cannot edit binary files with text replacements.")
            replaced = perform_string_replacement(file_data["content"], old_string, new_string, replace_all)
            if isinstance(replaced, str):
                return EditResult(error=replaced)
            new_content, occurrences = replaced
            try:
                await self._ops.write(
                    uri, TextContents(text=new_content, mime_type=stat.resource.mime_type), if_match=stat.revision
                )
            except RevisionMismatch:
                self.edit_conflicts += 1
                continue
            except MCPError as error:
                return EditResult(error=f"Error: {error.message}")
            return EditResult(path=file_path, occurrences=occurrences)
        return EditResult(error=f"Error: '{file_path}' kept changing during the edit. Read it and try again.")

    async def adelete(self, file_path: str) -> DeleteResult:
        if not self.writable:
            return DeleteResult(error="Error: read-only. The MCP server does not support resources/delete.")
        try:
            stat = await self._ops.stat(self._uri(file_path))
        except ResourceNotFound:
            return DeleteResult(error=f"Error: '{file_path}' not found")
        except MCPError as error:
            return DeleteResult(error=f"Error: {error.message}")
        if stat.resource.mime_type != DIRECTORY_MIME_TYPE:
            try:
                await self._ops.delete(self._uri(file_path), if_match=stat.revision)
            except MCPError as error:
                return DeleteResult(error=f"Error: {error.message}")
            return DeleteResult(path=file_path)
        # deepagents deletes recursively. The strawman deletes one resource, so delete each file under the directory.
        try:
            targets = list(await self._files_under(file_path))
        except MCPError as error:
            return DeleteResult(error=f"Error: {error.message}")
        for target in targets:
            uri = self._uri(target)
            try:
                target_stat = await self._ops.stat(uri)
                await self._ops.delete(uri, if_match=target_stat.revision)
            except MCPError as error:
                return DeleteResult(error=f"Error deleting '{target}': {error.message}")
        return DeleteResult(path=file_path)

    async def adownload_files(self, paths: list[str]) -> list[FileDownloadResponse]:
        responses: list[FileDownloadResponse] = []
        for path in paths:
            try:
                file_data = await self._fetch(path)
            except MCPError:
                responses.append(FileDownloadResponse(path=path, error="file_not_found"))
                continue
            raw = file_data["content"]
            content = base64.b64decode(raw) if file_data["encoding"] == "base64" else raw.encode()
            responses.append(FileDownloadResponse(path=path, content=content))
        return responses

    async def aupload_files(self, files: list[tuple[str, bytes]]) -> list[FileUploadResponse]:
        if not self.writable:
            return [FileUploadResponse(path=p, error="permission_denied") for p, _ in files]
        responses: list[FileUploadResponse] = []
        for path, data in files:
            try:
                contents: TextContents | BlobContents = TextContents(text=data.decode())
            except UnicodeDecodeError:
                contents = BlobContents(blob=base64.b64encode(data).decode("ascii"))
            uri = self._uri(path)
            try:
                try:
                    await self._ops.write(uri, contents, if_none_match="*")
                except AlreadyExists as taken:
                    await self._ops.write(uri, contents, if_match=taken.current_revision)
            except (MCPError, binascii.Error) as error:
                responses.append(FileUploadResponse(path=path, error=str(error)))
                continue
            responses.append(FileUploadResponse(path=path))
        return responses

    # BackendProtocol, sync: the session is async, so these refuse.

    def ls(self, path: str) -> LsResult:
        raise NotImplementedError(ASYNC_ONLY)

    def read(self, file_path: str, offset: int = 0, limit: int = 2000) -> ReadResult:
        raise NotImplementedError(ASYNC_ONLY)

    def grep(
        self, pattern: str, path: str | None = None, glob: str | None = None, *, max_count: int | None = None
    ) -> GrepResult:
        raise NotImplementedError(ASYNC_ONLY)

    def glob(self, pattern: str, path: str | None = None) -> GlobResult:
        raise NotImplementedError(ASYNC_ONLY)

    def write(self, file_path: str, content: str) -> WriteResult:
        raise NotImplementedError(ASYNC_ONLY)

    def edit(self, file_path: str, old_string: str, new_string: str, replace_all: bool = False) -> EditResult:
        raise NotImplementedError(ASYNC_ONLY)

    def delete(self, file_path: str) -> DeleteResult:
        raise NotImplementedError(ASYNC_ONLY)
