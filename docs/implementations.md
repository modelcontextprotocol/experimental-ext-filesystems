# Implementations

Servers, SDKs, and hosts that implement Resource operations. This list is community-maintained.

**Status:** `prototype` demo or fork · `in progress` open PR · `planned` issue only. A link after the status points to the issue or PR tracking the work.

To add or update a row, open a pull request. Keep notes to one line.

## SDKs and frameworks

| Implementation | Language | Status | Notes |
| :--- | :--- | :--- | :--- |
| [`python/sdk/`](../python/sdk/) | Python | `prototype` | Reference implementation of the [strawman](proposals/resource-operations.md) in this repository |

## Servers

| Implementation | Language | Status | Notes |
| :--- | :--- | :--- | :--- |

## Hosts

| Implementation | Status | Notes |
| :--- | :--- | :--- |
| [deepagents backend](../python/examples/deepagents/) | `prototype` | deepagents' file tools over `resources/*` as a `CompositeBackend` route; read-only on servers without the extension |
