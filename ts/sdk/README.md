# MCP Filesystems TypeScript SDK and reference servers

This directory is a one-off snapshot of [`quantcompute/mcp-ext-fs`](https://github.com/quantcompute/mcp-ext-fs)
taken for the Filesystems Working Group repository. It contains a TypeScript client/server SDK for the
experimental MCP Resource operations extension, plus reference MCP servers built on it.

**Status:** Prototype. Nothing in this repository is a specification yet. The extension identifier, method
names, error codes, and `_meta` keys are provisional.

The snapshot implements the earlier Resource operations strawman (`resources/stat`, `resources/create`,
`resources/update`, `resources/delete`, and `resources/directory/read`). The working group's current draft has
since merged create and update into `resources/write`; aligning this TypeScript snapshot with that change is
tracked as follow-up work, not as part of this snapshot.

## Packages in this snapshot

| Path | Package | Role |
| :--- | :--- | :--- |
| `packages/ext-fs/` | `@modelcontextprotocol/ext-fs` | Core wire contract, client extension, server extension, and portable in-memory store; exports `.`, `./core`, `./client`, and `./server` |
| `reference/localfs/` | `@modelcontextprotocol/ext-fs-localfs` | `myfs` stdio server exposing a local folder as `localfs://` resources |
| `reference/memory/` | `@modelcontextprotocol/ext-fs-memory` | Ephemeral `mem:///` stdio server backed by `memoryStore` |
| `reference/nodefs/` | `@modelcontextprotocol/ext-fs-nodefs` | Node filesystem store with revisions, atomic compare-and-swap, and directory listing |
| `reference/sftp/` | `@modelcontextprotocol/ext-fs-sftp` | Standalone `sftp://` stdio server and CLI with runtime-mounted SFTP servers |

The TypeScript SDK uses `@modelcontextprotocol/client` and `@modelcontextprotocol/server` v2 extension points
(`ClientExtension` and `ServerExtension`). The workspace pins the MCP TypeScript SDK to `2.6.0` through the
pnpm catalog.

## Build and test

Requires Node.js and pnpm.

```bash
pnpm install --frozen-lockfile
pnpm run check
```

`pnpm run check` builds all packages and runs the Vitest suite. Use `pnpm run build` or `pnpm run test`
separately when iterating. The reference CLIs are built to `reference/*/dist/cli.js`.

## The three `quantcompute` repositories

The TypeScript work is split across three repositories:

1. **[`quantcompute/mcp-ext-fs`](https://github.com/quantcompute/mcp-ext-fs)** — canonical TypeScript SDK and
   reference servers. It contains `@modelcontextprotocol/ext-fs` (`core`, `client`, `server`) and the
   `localfs`, `memory`, `nodefs`, and `sftp` reference servers. It has no host-specific integration. This
   directory is a one-off copy of its tracked source.

2. **[`quantcompute/mcp-ext-fs-oc-plugin`](https://github.com/quantcompute/mcp-ext-fs-oc-plugin)** — the
   OpenCode plugin package (`@qcomp/opencode-ext-fs-plugin`). The plugin registers the resource operations
   client extension through OpenCode's plugin API, declares the client capability, and exposes the extension
   methods as tools: `stat_mcp_resource`, `read_mcp_directory`, `create_mcp_resource`,
   `update_mcp_resource`, and `delete_mcp_resource`. Tools are registered only while a connected server
   declares the extension, `read_mcp_directory` only when the server declares `directoryRead`, and
   registration is reconciled on MCP status changes. The plugin currently links OpenCode workspace packages
   with `link:` dependencies, so it builds inside a checkout that also has the OpenCode monorepo beside it.

3. **[`quantcompute/mcp-ext-fs-oc-example`](https://github.com/quantcompute/mcp-ext-fs-oc-example)** — a pnpm
   monorepo and demo harness that wires the pieces together. It includes the SDK, the plugin, and a vendored
   OpenCode branch as git submodules, builds isolated release artifacts into `examples/*/.opencode/`, and
   provides `localfs`, `memory`, and `sftp` OpenCode demo projects plus Docker and Compose workflows. It is
   the integration example, not the canonical SDK. The committed SFTP session exports under
   `logs/sftp/` show a test run of the extension and plugin in OpenCode.

## The OpenCode `mcp-client-extensions` branch

OpenCode lives in [`quantcompute/opencode`](https://github.com/quantcompute/opencode) on the
`mcp-client-extensions` branch. The branch is a small set of generic changes on top of upstream OpenCode and
contains no resource-operations-specific identifiers, schemas, tools, or error handling. It adds:

- plugin-scoped `ctx.mcp.extension(...)` registration in both the Effect and Promise plugin APIs;
- `ClientExtension` with `setup(ctx, server)` at client construction and optional `enable(ctx, server)` that
  runs after the connection only when the server advertises the same extension ID in
  `capabilities.extensions`;
- restart of configured MCP servers when an extension is installed or disposed, and no connection pooling
  while extensions are installed so extension contexts stay scoped to their connection;
- MCP TypeScript SDK `2.6.0` with the workspace catalog and the client patch rebased onto `2.6.0`.

The `mcp-ext-fs-oc-example` repository vendors this branch as its `vendor/opencode` submodule and builds a
local OpenCode binary from it. The fork exists because upstream OpenCode does not yet expose a plugin-facing
way to install client extensions or to enable them only for matching servers. The example repository does not
carry OpenCode source changes of its own; it pins the branch, stamps the built binary with OpenCode's release
version and channel at build time, and builds minified plugin and MCP server release artifacts into each
example's `.opencode/` directory for the demos.

## Clone and run the OpenCode example

Clone [`quantcompute/mcp-ext-fs-oc-example`](https://github.com/quantcompute/mcp-ext-fs-oc-example) with all
submodules:

```bash
git clone --recurse-submodules https://github.com/quantcompute/mcp-ext-fs-oc-example.git
cd mcp-ext-fs-oc-example
```

If the repository was cloned without submodules, initialize them from the repository root:

```bash
git submodule update --init --recursive
```

`pnpm run setup` requires Node.js, pnpm, Bun, and Git. It initializes submodules if needed, installs the
vendored OpenCode dependencies and the pnpm workspace, builds the TypeScript packages, builds the minified
release plugin/server artifacts into each example, and builds the vendored OpenCode binary for the current
platform:

```bash
pnpm run setup
```

Run a demo from the repository root:

```bash
pnpm start:localfs
pnpm start:memory
pnpm start:sftp
```

Or use the isolated Docker workflow:

```bash
pnpm run docker:build
pnpm run docker:demo
# persistent container:
pnpm run docker:up
pnpm run docker:attach
pnpm run docker:down
```

See the example repository's [`README.md`](https://github.com/quantcompute/mcp-ext-fs-oc-example/blob/monorepo/README.md)
and [`EXAMPLES.md`](https://github.com/quantcompute/mcp-ext-fs-oc-example/blob/monorepo/EXAMPLES.md) for the
demo prompts, session export capture, and container details. The SFTP demo uses the public
`demo@test.rebex.net` server with its documented demo password; that credential is only for the public test
server.

## SDK usage

```ts
import { McpServer } from '@modelcontextprotocol/server'
import { createResourceOperationsExtension } from '@modelcontextprotocol/ext-fs/server'
import { nodeFileSystemStore } from '@modelcontextprotocol/ext-fs-nodefs'
import { createResourceOperationsClient, ResourceOperationsClient } from '@modelcontextprotocol/ext-fs/client'

const server = new McpServer({ name: 'files', version: '1.0.0' }, {
  extensions: [
    createResourceOperationsExtension({
      store: nodeFileSystemStore({ root: '/srv/files' }),
      baseUri: 'file://',
    }),
  ],
})

const client = new Client({ name: 'app', version: '1.0.0' }, {
  extensions: [createResourceOperationsClient()],
})

const fs = new ResourceOperationsClient(client)
const { revision } = await fs.stat('file:///srv/files/a.md')
await fs.update('file:///srv/files/a.md', { text: '# next\n' }, revision)
```

The snapshot's package-level documentation (localfs and SFTP stdio servers, configuration, and wire contract)
is in [`PACKAGES.md`](PACKAGES.md); the instructions above describe how the three repositories and the
OpenCode branch fit together.

## Research notes

Background notes on SDK extension adoption, harness integration, and the OpenCode plugin implementation are in
[`docs/research/`](../../docs/research/). They record implementation findings, not working-group decisions.
