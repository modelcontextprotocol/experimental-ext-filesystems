# Related Work

SEPs, extensions, and discussions that Resource operations build on or must stay consistent with. The SEPs named in the charter, with their current status, are tracked in [Related proposals](problem-statements.md#related-proposals) in the problem statements; this file covers the rest. Add entries by pull request; keep each to a line or two.

## Extension framework

- [SEP-2133](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2133) (merged): extensions framework (naming, capability negotiation). Resource operations would ship as an extension under it.
- [SEP-3371](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371) (open): consistent SDK extension points (extension registration, custom request and notification methods, middleware). The reference implementations here should be built on these extension points rather than on changes to the SDKs.

## Extensions and groups

- [Skills extension](https://github.com/modelcontextprotocol/ext-skills): reads skill files through Resources and defines an optional directory read (`resources/directory/read`). The charter asks this group to coordinate on any Resource operation that affects skills.
- [File Uploads extension](https://github.com/modelcontextprotocol/experimental-ext-file-uploads): continues SEP-2631. The charter asks this group to coordinate on where an upload flow ends and a resource write begins.
- [Interceptors extension](https://github.com/modelcontextprotocol/experimental-ext-interceptors): repository layout this one follows for per-language reference implementations.

## Example servers and hosts

- [Hugging Face MCP Server](https://github.com/huggingface/hf-mcp-server/tree/a882167/packages/mcp/content/hf-fs): exposes the Hub as a filesystem over `hf://` URIs through two tools, `hf_fs` and `hf_fs_write`, with `ls`, `find`, `search`, byte-range `cat`, `stat`, batched operations, and writes with an optional `--parent-commit` check. It registers Resources only for `skill://` and `ui://`. Problems 1 to 5 as tools.
- [VS Code](https://github.com/microsoft/vscode/blob/d70ca378e04/src/vs/workbench/contrib/mcp/common/mcpResourceFilesystem.ts): mounts Resources as a read-only `mcp-resource:` file system. `stat` reads the whole resource and returns `mtime: 0`, and a directory is a `resources/read` that returns several contents. Problems 1 and 4 from the host side.
- [openai/mcpfs](https://github.com/openai/mcpfs/tree/48b359f): mounts one or more MCP servers as a read-only FUSE or virtio-fs file system. Resources sit at paths built from their URIs, Skills are read through `resources/directory/read`, each tool is an executable script under `tools/`, and a `search` command matches the names and descriptions of tools, resources and skills.
- [deepagents](https://github.com/langchain-ai/deepagents/blob/ad1559a69/libs/deepagents/deepagents/backends/composite.py) `CompositeBackend` and [Mastra](https://github.com/mastra-ai/mastra/blob/6396523741/packages/core/src/workspace/filesystem/composite-filesystem.ts) `CompositeFilesystem`: route the model's file tools to different backends by path prefix. Neither has an MCP Resources backend.
- [Eve](https://github.com/vercel/eve/tree/8fae94fd5): a filesystem-first agent framework whose MCP client uses tools only and does not call `resources/*`. Its MCP server can serve Skills with `resources/directory/read`.
- Generic resource tools: Claude Code, Codex, opencode, Kilo Code, pi, goose, Hermes and OpenClaw give the model list and read tools for Resources, separate from their file tools, and fast-agent has an opt-in `get_resource`. None of these tools lists a directory, searches, reads a range or writes. opencode also loads Skills over MCP into its file `read` tool at `skill://` paths, with directory listing and paging ([opencode](https://github.com/anomalyco/opencode/blob/edb8d036c3/packages/core/src/tool/read-filesystem.ts#L117-L128)).
