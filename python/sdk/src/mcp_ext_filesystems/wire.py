"""Wire types for the Resource operations strawman (docs/proposals/resource-operations.md)."""

from __future__ import annotations

from typing import Any, Literal

from mcp_types import (
    BlobResourceContents,
    CacheableResult,
    PaginatedRequestParams,
    PaginatedResult,
    Request,
    RequestParams,
    Resource,
    Result,
    TextResourceContents,
)
from pydantic import BaseModel, ConfigDict, Field, model_validator
from pydantic.alias_generators import to_camel

EXTENSION_ID = "io.modelcontextprotocol/resource-operations"
"""Provisional identifier, advertised under `capabilities.extensions` (SEP-2133)."""

REVISION_META_KEY = "io.modelcontextprotocol/resource-revision"
"""`_meta` key that carries a revision on core shapes this extension may not retype (read contents, list entries)."""

DIRECTORY_MIME_TYPE = "inode/directory"
"""Marks a directory resource, as in SEP-2640."""

METHOD_STAT = "resources/stat"
METHOD_WRITE = "resources/write"
METHOD_DELETE = "resources/delete"
METHOD_READ_DIRECTORY = "resources/directory/read"
"""Defined by SEP-2640 (Skills). Served here unchanged; see the proposal's Listing section."""
METHOD_READ_RANGE = "resources/range/read"
"""Experimental, not in the strawman: a line range of a text resource, with its revision (PS3.2 to PS3.4)."""

SKILLS_EXTENSION_ID = "io.modelcontextprotocol/skills"
"""SEP-2640's extension, which can also advertise `directoryRead`."""

ResourceContents = TextResourceContents | BlobResourceContents
Effect = Literal["created", "updated", "deleted"]


class _WireModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)


class TextContents(_WireModel):
    """Write payload: core `TextResourceContents` without `uri`. The method's `uri` names the target."""

    mime_type: str | None = None
    text: str
    meta: dict[str, Any] | None = Field(alias="_meta", default=None)


class BlobContents(_WireModel):
    """Write payload: core `BlobResourceContents` without `uri`. The method's `uri` names the target."""

    mime_type: str | None = None
    blob: str
    meta: dict[str, Any] | None = Field(alias="_meta", default=None)


WriteContents = TextContents | BlobContents


class ResourceChange(_WireModel):
    """One entry of a change set, in the vocabulary of Kryspin Ziemski's working document."""

    uri: str
    effect: Effect
    previous_revision: str | None = None
    revision: str | None = None


class StatParams(RequestParams):
    uri: str


class StatResult(CacheableResult):
    resource: Resource
    revision: str


class WriteParams(RequestParams):
    """Exactly one precondition, as with HTTP PUT: `ifMatch` updates that revision, `ifNoneMatch: "*"` creates."""

    uri: str
    contents: WriteContents
    if_match: str | None = None
    if_none_match: Literal["*"] | None = None

    @model_validator(mode="after")
    def _exactly_one_precondition(self) -> WriteParams:
        if (self.if_match is None) == (self.if_none_match is None):
            raise ValueError('exactly one of ifMatch or ifNoneMatch: "*" is required')
        return self


class WriteResult(Result):
    resource: Resource
    revision: str
    changes: list[ResourceChange]


class DeleteParams(RequestParams):
    uri: str
    if_match: str


class DeleteResult(Result):
    changes: list[ResourceChange]


class ReadDirectoryParams(PaginatedRequestParams):
    uri: str


class ReadDirectoryResult(PaginatedResult):
    resources: list[Resource]


class LineRange(_WireModel):
    """Lines `offset` (0-based) to `offset + limit`, split as Python's `str.splitlines(keepends=True)` splits."""

    offset: int = Field(default=0, ge=0)
    limit: int = Field(ge=1)


class ReadRangeParams(RequestParams):
    """`ifMatch` pins the read to a revision, so a sequence of partial reads sees one version (PS3.4)."""

    uri: str
    lines: LineRange
    if_match: str | None = None


class ReadRangeResult(Result):
    contents: TextResourceContents
    revision: str
    total_lines: int
    size: int
    """Size of the whole resource in bytes (PS3.3)."""
    next_offset: int | None = None
    """The first line after this range, or absent when the range reached the end."""


class StatRequest(Request[StatParams, Literal["resources/stat"]]):
    method: Literal["resources/stat"] = "resources/stat"
    params: StatParams


class WriteRequest(Request[WriteParams, Literal["resources/write"]]):
    method: Literal["resources/write"] = "resources/write"
    params: WriteParams


class DeleteRequest(Request[DeleteParams, Literal["resources/delete"]]):
    method: Literal["resources/delete"] = "resources/delete"
    params: DeleteParams


class ReadDirectoryRequest(Request[ReadDirectoryParams, Literal["resources/directory/read"]]):
    method: Literal["resources/directory/read"] = "resources/directory/read"
    params: ReadDirectoryParams


class ReadRangeRequest(Request[ReadRangeParams, Literal["resources/range/read"]]):
    method: Literal["resources/range/read"] = "resources/range/read"
    params: ReadRangeParams
