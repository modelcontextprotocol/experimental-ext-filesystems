"""A deepagents backend that serves the agent's file tools from an MCP server's resources.

Reads use core `resources/list` and `resources/read`. When the server advertises the Filesystems WG's
Resource operations extension, `ls` uses `resources/directory/read` and writes, edits and deletes use
`resources/stat`, `resources/write` and `resources/delete` with revision preconditions.

The backend remembers the revision of each file the agent read or wrote, when the server puts it in read results
(`contents[]._meta`) or a write result. `write_file` on such a file is conditional on that revision, and
`edit_file` writes against the revision of the read it edited. When the server advertises `rangeRead`,
`read_file` fetches only the requested lines with `resources/range/read`.

With `cache=True` the backend keeps each file it reads or writes with its revision. `write_file` on a file the
agent has read is conditional on the revision it read, and `edit_file` writes against the cached revision
first. Inside `async with backend.watching():` a `subscriptions/listen` stream marks entries stale when the
server reports a change, so fresh entries are served without a request. Outside it, every hit is revalidated
with a `stat`.

Async only: run the agent with `ainvoke` or `astream`. The MCP session is bound to one event loop.
"""

from __future__ import annotations

import base64
import binascii
from collections import Counter
from collections.abc import AsyncIterator, Iterable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any

import anyio
import anyio.abc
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
    normalize_read_bounds,
    perform_string_replacement,
    slice_read_response,
)
from mcp.client.session import ClientSession
from mcp.client.subscriptions import ResourceUpdated, listen
from mcp.shared.exceptions import MCPError
from mcp_ext_filesystems import (
    REVISION_META_KEY,
    AlreadyExists,
    InvalidResourceUri,
    OperationNotSupported,
    ResourceNotFound,
    ResourceOperationsClient,
    RevisionMismatch,
    TextContents,
)
from mcp_ext_filesystems.wire import DIRECTORY_MIME_TYPE, EXTENSION_ID, BlobContents
from mcp_types import INVALID_PARAMS, PaginatedRequestParams, Resource, TextResourceContents

ASYNC_ONLY = "McpResourcesBackend is async only. Run the agent with ainvoke or astream."
READ_ONLY = "Error: read-only. The MCP server does not allow changes here (notSupported)."
CHANGED_SINCE_READ = "Error: the file changed after you last read it. Read it again, then redo your change."


def _refused(error: MCPError) -> str:
    return READ_ONLY if isinstance(error, OperationNotSupported) else f"Error: {error.message}"


@dataclass
class _Cached:
    data: FileData
    revision: str
    mime_type: str | None = None
    fresh: bool = False
    """No change event has arrived since the entry was stored, on a stream that was open before it was."""
    own: bool = False
    """Stored from this backend's own write."""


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

    def __init__(self, session: ClientSession, root: str, *, max_edit_retries: int = 3, cache: bool = False) -> None:
        self._session = session
        self._root = root.rstrip("/")
        self._ops = ResourceOperationsClient(session)
        self._max_edit_retries = max_edit_retries
        self.edit_conflicts = 0
        self._seen: dict[str, tuple[str, str | None]] = {}
        """URI to the revision and MIME type of its last read or write by this backend."""
        self._reads_carry_revision: bool | None = None
        """Whether the server's read results carry a revision. Unknown until the first read."""
        self._cache_on = cache
        self._cache: dict[str, _Cached] = {}
        self._changes: dict[str, int] = {}
        self._watched: frozenset[str] = frozenset()
        self._watch_tg: anyio.abc.TaskGroup | None = None
        self._watch_lock: anyio.Lock | None = None
        self._stop_stream: anyio.Event | None = None
        self.stats: Counter[str] = Counter()

    @property
    def _caching(self) -> bool:
        return self._cache_on and self.writable

    @property
    def writable(self) -> bool:
        return self._ops.supported()

    def _setting(self, name: str) -> bool:
        caps = self._session.server_capabilities
        settings = ((caps.extensions if caps else None) or {}).get(EXTENSION_ID) or {}
        return bool(settings.get(name))

    @property
    def _directory_read(self) -> bool:
        return self._setting("directoryRead")

    @property
    def _range_read(self) -> bool:
        return self._setting("rangeRead")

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

    # Cache and change events

    @asynccontextmanager
    async def watching(self) -> AsyncIterator[McpResourcesBackend]:
        """Keep cached entries fresh with a `subscriptions/listen` stream while the block runs."""
        async with anyio.create_task_group() as tg:
            self._watch_tg = tg
            self._watch_lock = anyio.Lock()
            try:
                yield self
            finally:
                self._watch_tg = None
                self._watched = frozenset()
                tg.cancel_scope.cancel()

    async def _watch(self, uris: Iterable[str]) -> None:
        if self._watch_tg is None or self._watch_lock is None:
            return
        async with self._watch_lock:
            wanted = self._watched | set(uris)
            if wanted == self._watched:
                return
            # A stream's filter is fixed when it opens, and subscriptions are per URI. To watch one more file,
            # open a stream for the larger set, wait for its acknowledgment, then close the old one.
            stop = await self._watch_tg.start(self._stream, sorted(wanted))
            if self._stop_stream is not None:
                self._stop_stream.set()
            self._stop_stream = stop
            self._watched = frozenset(wanted)

    async def _stream(self, uris: list[str], *, task_status: anyio.abc.TaskStatus[anyio.Event]) -> None:
        stop = anyio.Event()
        async with listen(self._session, resource_subscriptions=uris) as subscription:
            self.stats["listens"] += 1
            self.stats["listen_uris"] += len(uris)
            task_status.started(stop)
            async with anyio.create_task_group() as tg:

                async def consume() -> None:
                    async for event in subscription:
                        if isinstance(event, ResourceUpdated):
                            self._on_updated(event.uri)

                tg.start_soon(consume)
                await stop.wait()
                tg.cancel_scope.cancel()

    def _on_updated(self, uri: str) -> None:
        self.stats["events"] += 1
        self._changes[uri] = self._changes.get(uri, 0) + 1
        entry = self._cache.get(uri)
        if entry is not None:
            entry.fresh = False

    def _fresh_since(self, uri: str, changes: int) -> bool:
        return uri in self._watched and self._changes.get(uri, 0) == changes

    async def _read_tracked(self, path: str, listed: Resource | None = None) -> _Cached:
        """Read through the cache: free on a fresh hit, one `stat` to revalidate, or `stat` then `read`.

        `listed` is the file's entry from a directory listing, whose `_meta` revision replaces the `stat`.
        """
        uri = self._uri(path)
        await self._watch([uri])
        entry = self._cache.get(uri)
        listed_revision = (listed.meta or {}).get(REVISION_META_KEY) if listed is not None else None
        if entry is not None and (entry.revision == listed_revision if listed_revision else entry.fresh):
            self.stats["hits"] += 1
            return entry
        changes = self._changes.get(uri, 0)
        if entry is None and not listed_revision and self._reads_carry_revision:
            data, read_revision, read_mime = await self._fetch_rev(path)
            if read_revision is not None:
                entry = _Cached(data, read_revision, read_mime)
                self.stats["fetched"] += 1
                entry.fresh = self._fresh_since(uri, changes)
                self._cache[uri] = entry
                return entry
        if listed_revision:
            revision, mime_type = listed_revision, listed.mime_type if listed else None
        else:
            # Reads carry no revision, so stat first. If the file changes between the two, the revision is older
            # than the content and the next conditional write fails safely.
            stat = await self._ops.stat(uri)
            revision, mime_type = stat.revision, stat.resource.mime_type
            if entry is not None and entry.revision == revision:
                self.stats["revalidated"] += 1
                if entry.own:
                    self.stats["revalidated_own_write"] += 1
                entry.fresh = self._fresh_since(uri, changes)
                return entry
        data, read_revision, _ = await self._fetch_rev(path)
        entry = _Cached(data, read_revision or revision, mime_type)
        self.stats["fetched"] += 1
        entry.fresh = self._fresh_since(uri, changes)
        self._cache[uri] = entry
        self._seen[uri] = (entry.revision, mime_type)
        return entry

    def _remember(self, uri: str, text: str, mime_type: str | None, revision: str, changes: int) -> None:
        self._seen[uri] = (revision, mime_type)
        if self._caching:
            self._cache[uri] = _Cached(
                create_file_data(text), revision, mime_type, self._fresh_since(uri, changes), own=True
            )

    def _forget_under(self, uri: str) -> None:
        for store in (self._cache, self._seen):
            for key in [k for k in store if k == uri or k.startswith(uri + "/")]:
                del store[key]

    # Reading

    async def _fetch(self, path: str) -> FileData:
        return (await self._fetch_rev(path))[0]

    async def _fetch_rev(self, path: str) -> tuple[FileData, str | None, str | None]:
        """Read the whole file. Returns its data, the revision from `contents[]._meta` if any, and its MIME type."""
        result = await self._session.read_resource(self._uri(path))
        contents = result.contents[0]
        revision = (contents.meta or {}).get(REVISION_META_KEY)
        self._reads_carry_revision = revision is not None
        if revision is not None:
            self._seen[self._uri(path)] = (revision, contents.mime_type)
        if isinstance(contents, TextResourceContents):
            return create_file_data(contents.text), revision, contents.mime_type
        return create_file_data(contents.blob, encoding="base64"), revision, contents.mime_type

    async def _read_lines(self, file_path: str, offset: int, limit: int) -> ReadResult | None:
        """`resources/range/read` for the requested lines, or `None` to fall back to a whole read."""
        offset, limit = normalize_read_bounds(offset, limit)
        if limit == 0:
            return None
        uri = self._uri(file_path)
        try:
            result = await self._ops.read_range(uri, offset, limit)
        except OperationNotSupported:
            return None
        self._seen[uri] = (result.revision, result.contents.mime_type)
        if result.total_lines == 0:
            return ReadResult(file_data=create_file_data(""))
        if offset >= result.total_lines:
            return ReadResult(error=f"Line offset {offset} exceeds file length ({result.total_lines} lines)")
        text = result.contents.text.replace("\r\n", "\n").replace("\r", "\n")
        end = result.next_offset if result.next_offset is not None else result.total_lines
        return ReadResult(
            file_data=create_file_data(text),
            total_lines=result.total_lines,
            start_line=offset + 1,
            end_line=end,
            next_offset=result.next_offset,
        )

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
            if not self._caching and self._range_read:
                ranged = await self._read_lines(file_path, offset, limit)
                if ranged is not None:
                    return ranged
            file_data = (await self._read_tracked(file_path)).data if self._caching else await self._fetch(file_path)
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
        if self._caching:
            await self._watch(self._uri(p) for p in candidates)
        for file_path, resource in candidates.items():
            try:
                if self._caching:
                    files[file_path] = (await self._read_tracked(file_path, resource)).data
                else:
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
        changes = self._changes.get(uri, 0)
        seen = self._seen.get(uri)
        mime_type = seen[1] if seen else None
        try:
            if seen is not None:
                # The agent read or wrote this file: replace only that revision.
                try:
                    result = await self._ops.write(
                        uri, TextContents(text=content, mime_type=mime_type), if_match=seen[0]
                    )
                except (RevisionMismatch, ResourceNotFound):
                    self._forget_under(uri)
                    self.stats["stale_writes_refused"] += 1
                    return WriteResult(error=CHANGED_SINCE_READ)
            else:
                try:
                    result = await self._ops.write(uri, contents, if_none_match="*")
                except AlreadyExists as taken:
                    # deepagents' write overwrites. Overwrite the revision the server just reported.
                    self.stats["blind_overwrites"] += 1
                    try:
                        result = await self._ops.write(uri, contents, if_match=taken.current_revision)
                    except RevisionMismatch:
                        return WriteResult(
                            error=f"Error: '{file_path}' changed during the write. Read it and try again."
                        )
        except MCPError as error:
            return WriteResult(error=_refused(error))
        self._remember(uri, content, mime_type, result.revision, changes)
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
        if self._caching:
            return await self._edit_cached(file_path, old_string, new_string, replace_all)
        uri = self._uri(file_path)
        for _ in range(self._max_edit_retries + 1):
            # Stat before read: if the file changes after the stat, the write's ifMatch fails and we retry.
            # Reading first could pair old content with a newer revision and overwrite someone else's change.
            try:
                revision = None
                if self._reads_carry_revision is not False:
                    # A read that carries its own revision needs no stat.
                    file_data, revision, mime_type = await self._fetch_rev(file_path)
                if revision is None:
                    stat = await self._ops.stat(uri)
                    file_data = await self._fetch(file_path)
                    revision, mime_type = stat.revision, stat.resource.mime_type
            except MCPError as error:
                if error.code == INVALID_PARAMS:
                    return EditResult(error=f"Error: File '{file_path}' not found")
                return EditResult(error=f"Error: {error.message}")
            if file_data["encoding"] == "base64":
                return EditResult(error="Error: Cannot edit binary files with text replacements.")
            replaced = perform_string_replacement(file_data["content"], old_string, new_string, replace_all)
            if isinstance(replaced, str):
                return EditResult(error=replaced)
            new_content, occurrences = replaced
            try:
                result = await self._ops.write(
                    uri, TextContents(text=new_content, mime_type=mime_type), if_match=revision
                )
            except RevisionMismatch:
                self.edit_conflicts += 1
                continue
            except MCPError as error:
                return EditResult(error=_refused(error))
            self._seen[uri] = (result.revision, mime_type)
            return EditResult(path=file_path, occurrences=occurrences)
        return EditResult(error=f"Error: '{file_path}' kept changing during the edit. Read it and try again.")

    async def _edit_cached(self, file_path: str, old_string: str, new_string: str, replace_all: bool) -> EditResult:
        uri = self._uri(file_path)
        for _ in range(self._max_edit_retries + 1):
            # Write against the cached revision without a stat. The precondition is the check: a stale entry
            # fails with revisionMismatch and the next pass reads the current revision.
            entry = self._cache.get(uri)
            checked = entry is None or entry.fresh
            try:
                if entry is None:
                    entry = await self._read_tracked(file_path)
            except MCPError as error:
                if error.code == INVALID_PARAMS:
                    return EditResult(error=f"Error: File '{file_path}' not found")
                return EditResult(error=f"Error: {error.message}")
            if entry.data["encoding"] == "base64":
                return EditResult(error="Error: Cannot edit binary files with text replacements.")
            replaced = perform_string_replacement(entry.data["content"], old_string, new_string, replace_all)
            if isinstance(replaced, str):
                if checked:
                    return EditResult(error=replaced)
                # The cached copy may be out of date. Drop it and try against the current file.
                del self._cache[uri]
                continue
            new_content, occurrences = replaced
            changes = self._changes.get(uri, 0)
            try:
                result = await self._ops.write(
                    uri, TextContents(text=new_content, mime_type=entry.mime_type), if_match=entry.revision
                )
            except (RevisionMismatch, ResourceNotFound):
                self.edit_conflicts += 1
                self._cache.pop(uri, None)
                continue
            except MCPError as error:
                return EditResult(error=_refused(error))
            self._remember(uri, new_content, entry.mime_type, result.revision, changes)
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
                return DeleteResult(error=_refused(error))
            self._forget_under(self._uri(file_path))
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
                return DeleteResult(error=_refused(error))
        self._forget_under(self._uri(file_path))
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
