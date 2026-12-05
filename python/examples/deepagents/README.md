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

**Status:** Prototype. Built on the reference implementation in [`python/sdk/`](../../sdk/) and changes with it.

## How each tool maps

| Tool | Core MCP only | With Resource operations |
| :--- | :--- | :--- |
| `ls` | `resources/list`, filtered by prefix | `resources/directory/read` |
| `read_file` | `resources/read` of the whole resource, sliced to the requested lines | Same |
| `grep` | List, then `resources/read` of every candidate file | Walk with `resources/directory/read`, then read every candidate |
| `glob` | `resources/list`, matched locally | Walk with `resources/directory/read`, matched locally |
| `write_file` | Refused | `resources/write` with `ifNoneMatch: "*"`. If the file exists, write again with `ifMatch` set to the `currentRevision` from the error |
| `edit_file` | Refused | `resources/stat`, `resources/read`, replace, `resources/write` with `ifMatch`. Retries on `revisionMismatch` |
| `delete` | Refused | `resources/stat`, then `resources/delete` with `ifMatch`. A directory is walked and each file deleted |

The backend is async only. Run the agent with `ainvoke` or `astream`.

## Files

- `mcp_resources_backend.py`: the backend, and `WireLog`, which records each request the client sends and the size of its JSON result.
- `servers.py`: the same files on two servers. `plain_server()` has static resources only. `wg_server()` serves Resource operations over an `InMemoryStore`, plus a `resources/read` template (see "SDK extension points" 3 in the proposal).
- `run.py`: one scripted task on both servers, with a fake model that plays back fixed tool calls. No API calls.
- `run_live.py`: the same task with `claude-opus-5-5`. Needs `ANTHROPIC_API_KEY`.
- `tests/test_backend.py`: read-only behaviour, `ls` parity between servers, edit retry after a concurrent write, recursive delete.

## Run

```bash
uv sync
uv run pytest
uv run python run.py
```
