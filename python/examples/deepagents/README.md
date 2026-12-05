# deepagents backend over MCP Resources

`McpResourcesBackend` serves the file tools of [deepagents](https://github.com/langchain-ai/deepagents) (`ls`, `read_file`, `grep`, `glob`, `write_file`, `edit_file`, `delete`) from an MCP server's resources. It plugs in as a `CompositeBackend` route, so deepagents needs no changes:

```python
backend = CompositeBackend(
    default=StateBackend(),
    routes={"/tickets/": McpResourcesBackend(session, "mem://tickets")},
)
agent = create_deep_agent(model=model, backend=backend)
```

Against a server with only core `resources/list` and `resources/read`, the backend is read-only. Against a server that advertises the [Resource operations](../../../docs/proposals/resource-operations.md) extension, `ls` uses `resources/directory/read`, and writes, edits and deletes use `resources/stat`, `resources/write` and `resources/delete` with revision preconditions.

**Status:** Experimental. This branch tries things beyond the strawman, including two additions to [`python/sdk/`](../../sdk/) described below. Parts may be split off for review later.

## How each tool maps

| Tool | Core MCP only | With Resource operations |
| :--- | :--- | :--- |
| `ls` | `resources/list`, filtered by prefix | `resources/directory/read` |
| `read_file` | `resources/read` of the whole resource, sliced to the requested lines | Same, or `resources/range/read` for just those lines when the server advertises `rangeRead` |
| `grep` | List, then `resources/read` of every candidate file | Walk with `resources/directory/read`, then read every candidate |
| `glob` | `resources/list`, matched locally | Walk with `resources/directory/read`, matched locally |
| `write_file` | Refused | On a file the agent read or wrote, when the backend knows its revision: `resources/write` with `ifMatch` on that revision. Otherwise `ifNoneMatch: "*"`, and if the file exists, write again with `ifMatch` set to the `currentRevision` from the error |
| `edit_file` | Refused | `resources/read`, replace, `resources/write` with `ifMatch` on the revision in the read result. Without one, `resources/stat` first. Retries on `revisionMismatch` |
| `delete` | Refused | `resources/stat`, then `resources/delete` with `ifMatch`. A directory is walked and each file deleted |

The backend is async only. Run the agent with `ainvoke` or `astream`.

## Additions to the strawman

Both are on this branch only, to measure what they save:

- **Revision in read results.** `ResourceStore` gets a `read` method that returns contents and revision together. `servers.py`'s `RevisionedReads` serves `resources/read` from the store with the revision in `contents[]._meta`. It overrides `MCPServer.read_resource`, because an extension cannot add per-read `_meta` ("SDK extension points" 3 in the proposal).
- **`resources/range/read`.** `ResourceOperations(range_read=True)` advertises `rangeRead` and serves `{uri, lines: {offset, limit}, ifMatch?}`. The result has the lines, the revision, `totalLines`, `size` and `nextOffset`. `ifMatch` pins a sequence of partial reads to one revision. Lines are what agents' file tools count (PS3 lists bytes, lines and cursors as options).

`wg_server(revisions=True, ranges=True)` turns both on. `run.py` runs it as `wg-reads`.

## Cache

With `McpResourcesBackend(session, root, cache=True)` the backend keeps each file it reads or writes, with its revision:

- A cold read is `resources/stat` then `resources/read`, because read results carry no revision.
- Inside `async with backend.watching():`, a `subscriptions/listen` stream marks an entry stale when the server sends `notifications/resources/updated` for it. A fresh entry is served with no request. Outside `watching()`, or once stale, an entry is revalidated with `resources/stat`.
- `edit_file` writes against the cached revision with no `stat`. On `revisionMismatch` it drops the entry and retries on the current file.
- `write_file` on a file the agent has read uses `ifMatch` with that revision, and on mismatch tells the model to read the file again. On a file it has not read, it overwrites as above.

Subscriptions are per URI and a stream's filter is fixed when it opens, so each newly cached file opens a stream for the larger set and closes the old one.

## Files

- `mcp_resources_backend.py`: the backend, and `WireLog`, which records each request the client sends and the size of its JSON result.
- `servers.py`: the same files on two servers. `plain_server()` has static resources only. `wg_server()` serves Resource operations over an `InMemoryStore`, plus a `resources/read` template (see "SDK extension points" 3 in the proposal).
- `run.py`: one scripted task on the plain, wg and wg-reads servers, with a fake model that plays back fixed tool calls. No API calls.
- `run_live.py`: the same task with `claude-opus-5-5`, `--servers plain wg wg-reads`. Needs `ANTHROPIC_API_KEY`.
- `run_slide15.py`: the layout from slide 15 of the AGNTCon talk ([Unix Philosophy for AI Agents](https://hosted-files.sched.co/agntconmcpconeu26/eb/The%20Unix%20Philosophy%20for%20AI%20Agents%20-%20Filesystems%20as%20the%20Context%20Primitive%20-%202026-09-16.pdf#page=15)). Two agents run at once with `claude-opus-5-5`. Each mounts `/content/` from a server that answers writes with `notSupported` and `/thread/` from a shared writable server, over its own sessions, and keeps `/task/` in its own `StateBackend`. Both add to `/thread/themes.md`. `--mode cache` or `--mode plain`, and `--reads` for the additions above. Needs `ANTHROPIC_API_KEY`.
- `tests/test_backend.py`: read-only behaviour, `ls` parity between servers, edit retry after a concurrent write, recursive delete.
- `tests/test_reads.py`: edits from a read's revision, line-range reads, and `write_file` refused after another writer, without a cache.
- `tests/test_slide15.py`: `notSupported` on `/content/`, a lost update on `/thread/` without the cache and its refusal with it, change events, and edits against the cached revision.

## Run

```bash
uv sync
uv run pytest
uv run python run.py
```
