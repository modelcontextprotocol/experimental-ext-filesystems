# Implementations

Servers, SDKs, and hosts that implement Resource operations. This list is community-maintained.

**Status:** `prototype` demo or fork · `in progress` open PR · `planned` issue only. A link after the status points to the issue or PR tracking the work.

To add or update a row, open a pull request. Keep notes to one line.

## SDKs and frameworks

| Implementation | Language | Status | Notes |
| :--- | :--- | :--- | :--- |
| [`python/sdk/`](../python/sdk/) | Python | `prototype` | Reference implementation of the [strawman](proposals/resource-operations.md) in this repository |
| [`ts/sdk/`](../ts/sdk/) | TypeScript | `prototype` | Client/server SDK plus `localfs`, `memory`, `nodefs`, and `sftp` reference servers (snapshot of [`quantcompute/mcp-ext-fs`](https://github.com/quantcompute/mcp-ext-fs)) |

## Servers

| Implementation | Language | Status | Notes |
| :--- | :--- | :--- | :--- |
| [`ts/sdk/reference/`](../ts/sdk/reference/) | TypeScript | `prototype` | Reference `localfs://`, `mem:///`, and `sftp://` stdio servers, including runtime SFTP mounts in `localfs` |

## Hosts

| Implementation | Status | Notes |
| :--- | :--- | :--- |
| [`opencode-ext-fs-plugin`](https://github.com/quantcompute/mcp-ext-fs-oc-plugin) | `prototype` | OpenCode plugin that installs the client extension and exposes resource-operation tools; demo harness in [`quantcompute/mcp-ext-fs-oc-example`](https://github.com/quantcompute/mcp-ext-fs-oc-example) |
