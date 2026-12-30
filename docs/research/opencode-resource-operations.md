# OpenCode Resource operations: client-extension seam and external plugin

**Status:** Implementation finding, not a decision
**Updated:** 2026-12-30
**Extension:** `io.modelcontextprotocol/resource-operations` (provisional)
**Related:** [MCP SDK extension adoption](mcp-sdk-extension-adoption.md)

## Summary

The Resource operations extension lives outside OpenCode core. OpenCode's fork carries only a generic
client-extension seam; the wire contract, tools, permission names, error mapping, and client shape live in the
external `mcp-ext-fs` SDK and `mcp-ext-fs-oc-plugin` package.

The first implementation had five typed service methods and five built-in tools in core. Those were deleted,
not shimmed. Core now exposes a plugin-scoped way to install a `ClientExtension`; the plugin registers the
extension, declares the client capability, captures the SDK client when a matching server enables it, and
publishes model-facing tools.

| Layer | Where | Contents |
| :--- | :--- | :--- |
| SDK | `quantcompute/mcp-ext-fs` (`ts/sdk/` snapshot) | `@modelcontextprotocol/ext-fs` core/client/server, reference servers |
| Host seam | `quantcompute/opencode` branch `mcp-client-extensions` | `ClientExtension` installation and per-server matching, MCP SDK `2.6.0` |
| Plugin | `quantcompute/mcp-ext-fs-oc-plugin` | extension registration, five tools, gating, pagination, error text |
| Demo harness | `quantcompute/mcp-ext-fs-oc-example` | submodules, example projects, release bundles, Docker, session logs |

## OpenCode client-extension seam

The branch is small and contains no Resource operations identifiers, schemas, tools, or error handling.
It adds the following generic pieces.

### Plugin-scoped registration

Both plugin APIs expose an extension registration method:

```ts
// Promise plugin API
ctx.mcp.extension(extension): Promise<Registration>

// Effect plugin API
ctx.mcp.extension(extension): Effect.Effect<Registration, never, Scope>
```

The extension object has an `id`, a `setup(ctx, server)`, and an optional `enable(ctx, server)`. `server` is
the configured MCP server name.

- `setup` runs during client construction, like the SDK's `ClientExtension.setup`. It receives the SDK
  extension context, so it can call `ctx.capability(settings)` and install request handlers. This is where
  the client capability declaration is advertised.
- `enable` runs after `client.connect` only when the server's `capabilities.extensions` map contains the same
  extension ID. It receives the same context and the configured server name, giving the plugin access to the
  connected `client` without a second lookup.
- Installing or disposing an extension restarts configured, non-disabled MCP servers and is serialized per
  server. Extension registration is scoped to the plugin; disposal is idempotent.
- Connection pooling is disabled while any extension is installed (`share: extensions.size === 0`) so
  extension contexts remain scoped to the connection that enabled them.
- Registration fails with a defect when an extension with the same ID is already installed.

The branch also pins `@modelcontextprotocol/*` to `2.6.0` through the workspace catalog and keeps the
OpenCode client patch rebased on `2.6.0`.

### Why OpenCode is forked

Upstream OpenCode has no plugin-facing way to install a client extension and no way to enable an extension
only for servers that advertise it. The `mcp-client-extensions` branch adds that generic seam without
putting extension-specific behaviour in core. `mcp-ext-fs-oc-example` vendors the branch as its
`vendor/opencode` submodule, builds the local binary, and stamps release metadata at build time. The example
repository does not carry its own OpenCode source patch.

## The external plugin

`quantcompute/mcp-ext-fs-oc-plugin` exports a default OpenCode plugin (`opencode.ext-fs-plugin`). The
package is named `@qcomp/opencode-ext-fs-plugin` and currently links OpenCode workspace packages with `link:`
dependencies, so it builds inside a checkout that also has the OpenCode monorepo.

### Tools

All tools take `server` (the configured MCP server name) and `uri`. Tools are namespaced `opencode`, so the
model sees `opencode_<name>`.

| Tool | Extension method | Extra input | Permission action | Save scope | Code mode |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `stat_mcp_resource` | `resources/stat` | — | `opencode_read_mcp_resource` | `${server}:*` | idempotent |
| `read_mcp_directory` | `resources/directory/read` | — | `opencode_read_mcp_resource` | `${server}:*` | idempotent |
| `create_mcp_resource` | `resources/create` | `contents`, plus optional server-defined `arguments` | `opencode_create_mcp_resource` | — | — |
| `update_mcp_resource` | `resources/update` | `contents`, `ifMatch` | `opencode_update_mcp_resource` | — | — |
| `delete_mcp_resource` | `resources/delete` | `ifMatch` | `opencode_delete_mcp_resource` | — | — |

`contents` is `{ text, mimeType? }` or `{ blob, mimeType? }`, with `blob` base64 on the wire. The create
input is a loose object so a server-defined `arguments` bag can carry SFTP credentials without changing the
shared schema. Stat and create return the current revision; update and delete require it as `ifMatch`. A stale
revision is a server refusal that names the current revision, and the failure text tells the model to stat
again and retry.

Permission scope is always `${server}:${uri}`; metadata is `{ server, uri }`.

### Registration and gating

The plugin registers its extension with `ctx.mcp.extension` during activation:

1. `setup(ctx)` calls `ctx.capability({})` so the client advertises
   `io.modelcontextprotocol/resource-operations`.
2. `enable(ctx, server)` stores the connected SDK client for that server, but only when the server advertises
   the extension ID.
3. `reconcile()` reads `ctx.mcp.list()`, keeps servers with status `connected`, and reads each captured
   client's `getServerCapabilities()?.extensions`.
4. `ctx.tool.transform` removes any existing `opencode` tools with the five base names, then adds
   stat/create/update/delete when any connected server declares the extension. `read_mcp_directory` is added
   only when a server declares `directoryRead: true`.
5. Reconciliation runs once at activation and again on every `mcp.status.changed` event.

Each execute re-checks that the named server still has a captured client whose capability map includes the
extension before sending. A disconnected server, or one without the extension, fails with:

```text
MCP server "<name>" is not connected or does not declare io.modelcontextprotocol/resource-operations.
```

Directory reads additionally require `directoryRead` on that server and follow `nextCursor` until exhausted,
with a hard stop at 1000 pages. A listing that never ends fails with:

```text
Directory listing for <uri> did not end within 1000 pages.
```

### Call path

```mermaid
flowchart LR
  M[model] -->|typed tool call| T[tool registry]
  T -->|plugin execute| P[opencode-ext-fs-plugin]
  P -->|ctx.permission.assert| A[permission layer]
  P -->|captured SDK client.request| C[SDK Protocol.request]
  C -->|JSON-RPC| V[(MCP server)]
  V -->|"error.data.reason"| C
  C -->|error with code and data| P
```

The SDK supplies the generic request transport and the server's advertised `capabilities.extensions` map. The
plugin supplies everything the model perceives as the Resource operations client: tool identities, field
descriptions, permission actions, refusal text, runtime gating, and pagination. It is data added to a tool
registry, not a `ResourceOperationsClient` class in the harness, and it is reconciled rather than registered
once so a disconnected server withdraws its tools.

### Errors

The server's JSON-RPC error `data.reason` drives the failure text. The numeric codes `-32010` and `-32011` are
exported by the SDK but the plugin classifies by `reason`.

| `reason` | Tool failure |
| :--- | :--- |
| `notFound` | `No resource at <uri> on MCP server "<server>".` |
| `invalidUri` | `MCP server "<server>" rejected <uri> as an invalid resource URI.` |
| `revisionMismatch` | `Revision mismatch for <uri>: the server's current revision is <rev>. Run stat_mcp_resource and retry the <verb> with the returned revision.` |
| `alreadyExists` | `A resource already exists at <uri>. Use update_mcp_resource instead of create_mcp_resource.` |
| `notSupported` | `MCP server "<server>" cannot <verb> <uri>.` |

Other errors keep their message.

## Session evidence: model-facing client shape

A committed OpenCode session in `quantcompute/mcp-ext-fs-oc-example` exercises the SFTP example:

- `logs/sftp/session-ccb7a0b8-07c8-48d9-98ed-8efb49b6fd52.md`
- `logs/sftp/session-ff6c0df3-d99f-49da-ada6-ac2b77cab083.json`

A model with no prior knowledge of the extension discovered the extension's tools through the harness
catalogue, read the server's live `sftp://` guide, mounted `test.rebex.net` with its public demo password
passed through the opaque `arguments` bag, listed the remote root, and read `readme.txt`. The session ran
against the post-deletion shape: OpenCode core contained no Resource operations constant or tool; the plugin
supplied the tools.

What the session demonstrates:

- Runtime tool injection reaches the model through the same catalogue as built-in tools.
- Server-defined create arguments survive the generic request path (SFTP credentials in `arguments`).
- Directory read and revision plumbing work against a real remote server.
- The failure vocabulary and tool descriptions make revisions and read-only refusals meaningful to the model.

What the session does not prove:

- The model did not call `stat_mcp_resource`; it used the revision returned by create. That is valid, but the
  stale-revision recovery path is covered by the plugin E2E rather than this transcript.
- The server snapshot does not gate operations on the client capability advertisement. The plugin now
  declares the client capability through `setup`, so this is ready for a server that does gate, but the
  snapshot's server does not exercise that check.

## Verification

The prototype has been checked with the following commands. Results are recorded as last run against the
current snapshots.

| Command | Result |
| :--- | :--- |
| `cd ts/sdk && pnpm run check` | Build plus 7 Vitest files / 106 tests pass |
| `cd mcp-ext-fs-oc-plugin && bun run typecheck && bun test` | Typecheck passes; 3 tests pass (revision workflow, SFTP create arguments, withdrawal when no server declares the extension) |
| `cd oc && bun run check` | Passes; targeted MCP tests pass (32 tests) |

The plugin E2E covers stat revision, create plus file contents, stale-revision update failing with a revision
mismatch, update with the returned revision, directory listing, delete plus file removal, missing-resource
stat, all five code-mode catalogue paths, SFTP mount arguments, and withdrawal of the tools when no connected
server declares the extension.

## Known limits and follow-up

- **No published plugin.** `@qcomp/opencode-ext-fs-plugin` is `private` and uses `link:` dependencies into the
  OpenCode checkout. A published package needs version ranges, a build to `dist`, and CI.
- **Test harness coupling.** The plugin E2E imports OpenCode's test harness by relative path; that is a
  development arrangement, not part of the published package surface.
- **OpenCode fork.** The `mcp-client-extensions` branch must be upstreamed or maintained alongside OpenCode
  releases. The SDK `2.6.0` client patch must be checked against each new SDK release and hunks removed when
  upstream adopts them.
- **Descriptor catalogue.** The plugin still hard-codes its five tool descriptors. The SDK extension object
  carries no method-descriptor list yet; the design discussion is in
  [MCP SDK extension adoption](mcp-sdk-extension-adoption.md).
- **Protocol drift.** This snapshot implements the earlier `resources/create` / `resources/update` strawman.
  The working group's current draft merges those into `resources/write` with `ifMatch` / `ifNoneMatch`. The
  TypeScript SDK, plugin, example, and committed session exports need an aligned update when that draft
  settles.
- **Session exports.** Export capture from a running Compose container uses `docker cp`; `logs/` is ignored
  by default in the example repository and only the two SFTP logs are tracked.
