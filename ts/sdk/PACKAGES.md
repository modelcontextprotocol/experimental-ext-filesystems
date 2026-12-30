# mcp-ext-fs

TypeScript client + server extensions for MCP **Resource operations** — the Filesystems WG strawman
([experimental-ext-filesystems](https://github.com/modelcontextprotocol/experimental-ext-filesystems)):

- `resources/stat`, `resources/create`, `resources/update`, `resources/delete` with revision-based optimistic concurrency
- `resources/directory/read` (SEP-2640) under this extension's own `directoryRead` flag
- typed precondition errors (`-32010`), `notSupported` (`-32011`), change sets
- a reference Node filesystem store plus a stdio server, **myfs**, exposing a folder as `localfs://` resources and
  runtime-mounted SFTP servers as `sftp://` resources from one process
- a standalone SFTP-only stdio server for `sftp://` resources

Built on the TypeScript SDK v2 extension points (`ServerExtension`, `ClientExtension`). Experimental: the
extension id, error codes and `_meta` key are provisional.

## Packages

| Package / subpath | Role |
|---|---|
| `@modelcontextprotocol/ext-fs` | All-in-one package with tree-shaking-friendly subpath exports |
| `@modelcontextprotocol/ext-fs` (`.`) | Core wire contract: ids, Zod wire schemas, capability reader, error `data` parsing |
| `@modelcontextprotocol/ext-fs/core` | Explicit core subpath (same wire contract as `.`) |
| `@modelcontextprotocol/ext-fs/server` | `createResourceOperationsExtension({ store })`, the `ResourceStore` contract, `memoryStore` |
| `@modelcontextprotocol/ext-fs/client` | `createResourceOperationsClient()`, `ResourceOperationsClient` facade, typed errors |

Reference implementations live outside the packages directory:

- [`reference/localfs`](reference/localfs) (`@modelcontextprotocol/ext-fs-localfs`) — the `myfs` / `localfs://` stdio server
- [`reference/memory`](reference/memory) (`@modelcontextprotocol/ext-fs-memory`) — ephemeral `mem:///` stdio server backed by `memoryStore`
- [`reference/nodefs`](reference/nodefs) (`@modelcontextprotocol/ext-fs-nodefs`) — `nodeFileSystemStore({ root })`, revisions, atomic CAS, directory listing
- [`reference/sftp`](reference/sftp) (`@modelcontextprotocol/ext-fs-sftp`) — standalone `sftp://` stdio server / CLI

## Build

```bash
pnpm install
pnpm build      # builds packages and reference workspaces in dependency order
pnpm test       # vitest over packages/* and reference/*
```

## Use the myfs stdio server

```bash
node reference/localfs/dist/cli.js /path/to/folder
# flags: --read-only, --no-sftp, --name <server-name> (default: myfs)
```

One **myfs** process serves both schemes through the same resource operations extension:

- `localfs://<relative-path>` maps a path under the served folder (directories have no trailing slash); the
  bare `localfs://` root is a Markdown guide, and `resources/directory/read` on it lists the folder.
- `sftp://` starts empty. A client mounts a server with `resources/create` at the authority root
  `sftp://<user>@<host>[:<port>]/`, sending connection `arguments` (`password`, `privateKey` with optional
  `passphrase`, or `agent`); credentials never go in the URI. After mounting,
  `sftp://deploy@example.com/var/data/a.md` is `/var/data/a.md` on that server.

Read `localfs://` and `sftp://` first: each returns its Markdown guide (`sftp://` also carries the live mount
list and navigation examples). Both schemes support `resources/stat`, `resources/read`, `resources/create`,
`resources/update`, `resources/delete` and `resources/directory/read`, and `resources/list` reports the roots,
local children and mounted servers. A mount request looks like:

```json
{
  "method": "resources/create",
  "params": {
    "uri": "sftp://deploy@example.com:2222/",
    "contents": { "text": "" },
    "arguments": { "password": "s3cret" }
  }
}
```

Local writes create a hidden `.ts-fs-ext-meta.json` in the served folder recording revision history (so a
revision is never reused after delete) and MIME overrides; it is excluded from listings and cannot be
addressed. `--read-only` refuses create, update and delete on both schemes, while reading, listing and SFTP
mounting/unmounting still work. `--no-sftp` serves only `localfs://`.

opencode config (`~/.config/opencode/opencode.json` or project `.opencode/opencode.jsonc`). **The folder must
already exist** — the server fails fast with `folder does not exist` and exit code 2 rather than creating it:

```bash
mkdir -p /tmp/ext-fs-workspace
```

```json
{
  "mcp": {
    "servers": {
      "myfs": {
        "type": "local",
        "command": ["node", "/absolute/repo/mcp-ext-fs/reference/localfs/dist/cli.js", "/path/to/folder"],
        "protocol": "2026-07-28"
      }
    }
  },
  "permissions": [
    { "action": "opencode_list_mcp_resources", "resource": "myfs:*", "effect": "allow" },
    { "action": "opencode_read_mcp_resource", "resource": "myfs:*", "effect": "allow" },
    { "action": "opencode_create_mcp_resource", "resource": "myfs:*", "effect": "allow" },
    { "action": "opencode_update_mcp_resource", "resource": "myfs:*", "effect": "allow" },
    { "action": "opencode_delete_mcp_resource", "resource": "myfs:*", "effect": "allow" }
  ]
}
```

The standalone example project lives in
[`quantcompute/mcp-ext-fs-oc-example`](https://github.com/quantcompute/mcp-ext-fs-oc-example). It wires
the `myfs` server and the
[`@qcomp/opencode-ext-fs-plugin`](https://github.com/quantcompute/mcp-ext-fs-oc-plugin) plugin into
opencode.

opencode spawns `command` with the project directory as its working directory, so relative folder arguments resolve
there; an absolute path is less surprising.

The model then gets `list_mcp_resources` / `read_mcp_resource` from opencode's built-in MCP resource tools.
Stat/write tools require the `@qcomp/opencode-ext-fs-plugin` plugin; its
`create_mcp_resource` accepts the `arguments` object used to mount SFTP.

## Use the standalone SFTP server

The `@modelcontextprotocol/ext-fs-sftp` package still ships an `sftp://`-only server for deployments that do not need
`localfs://`:

```bash
node reference/sftp/dist/cli.js
# flags: --read-only, --name <server-name>
```

The process starts with no mounts. Reading the bare `sftp://` root returns the same Markdown guide used as the
server instructions: it explains mounting with `resources/create` and connection `arguments`, file operations,
and read-only behavior. A client creates a mount with `resources/create` at the authority root, sending
connection `arguments` (`password`, `privateKey` with optional `passphrase`, or `agent`); the URL never carries
credentials. The authority is the mount and the path below it is the remote absolute path, so
`sftp://deploy@example.com/var/data/a.md` is `/var/data/a.md` on that server. `resources/list` lists the
mounts, directory reads page remote directories, and deleting the mount root closes the connection. Mounts are
in-memory only. See [`reference/sftp/README.md`](reference/sftp/README.md) for the URI rules, examples,
read-only semantics and security notes.

## Use the library

```ts
import { McpServer } from '@modelcontextprotocol/server'
import { createResourceOperationsExtension } from '@modelcontextprotocol/ext-fs/server'
import { nodeFileSystemStore } from '@modelcontextprotocol/ext-fs-nodefs'
import { createResourceOperationsClient, ResourceOperationsClient } from '@modelcontextprotocol/ext-fs/client'

const server = new McpServer({ name: 'files', version: '1.0.0' }, {
    extensions: [createResourceOperationsExtension({ store: nodeFileSystemStore({ root: '/srv/files' }), baseUri: 'file://' })]
})

const client = new Client({ name: 'app', version: '1.0.0' }, { extensions: [createResourceOperationsClient()] })
const fs = new ResourceOperationsClient(client)
const { revision } = await fs.stat('file:///srv/files/a.md')
await fs.update('file:///srv/files/a.md', { text: '# next\n' }, revision)
```

## Wire contract

Extension id: `io.modelcontextprotocol/resource-operations`.
Capability: `{ "directoryRead"?: boolean }`; declaring the extension commits the server to the four write-path
methods. Revisions are opaque; compare only for equality. `contents` is `{ mimeType?, text }` or
`{ mimeType?, blob }` (base64 on the wire). Errors carry `data.reason` ∈
`notFound | invalidUri | revisionMismatch | alreadyExists | notSupported`; classify by reason, not by the
provisional numeric codes. `_meta` revision key: `io.modelcontextprotocol/resource-revision`.

`resources/create` is a loose object: server-defined members such as `arguments` travel with the request,
reach `ResourceStore.create` as its third parameter, and are merged by
`ResourceOperationsClient.create(uri, contents, params)`. A store failure outside the reason vocabulary
(`OperationFailedError`) is returned as `-32602` with the store's message and no `data`, so clients see the
message rather than a reclassified resource error.

## Status

Prototype. Not affiliated with or accepted by the MCP working group. Multiple SDK versions may shift the
extension surface. This snapshot's workspace pins `@modelcontextprotocol/*` to `2.6.0` through the pnpm catalog.
