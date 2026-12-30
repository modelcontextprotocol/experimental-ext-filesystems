# MCP SDK extension adoption: generic requests and method catalogues

**Status:** Implementation finding and problem statement, not a decision
**Updated:** 2026-12-30
**Audience:** MCP SDK maintainers, extension authors, harness implementors
**Related:** [OpenCode Resource operations](opencode-resource-operations.md)

## Summary

MCP client SDKs expose hard-typed methods as the integration contract, and harnesses integrate against that
facade. An extension adds methods the facade cannot express, so every harness absorbs the extension with
bespoke code. When the extension adds an out-of-band method such as a Resource operation, the harness must
also invent a client capability declaration, a service method, and model-facing tool aliases.

Three changes remove that per-extension cost without giving up typing:

1. **Keep the generic request handler as a first-class, documented primitive** —
   `request({ method, params }, schema)`.
2. **Enumerate methods as data** — publish a generated method catalogue for core methods, and let an extension
   carry descriptors for its methods.
3. **Let a client extension carry its own descriptors** — the extension object already exists before the
   connection is opened.

Under that split, a harness supports a new extension with the same descriptor-driven registration loop it
already uses for `tools/list`. Hard typing stays available as generated sugar; it becomes an implementor
preference rather than a requirement for extension adoption.

## Problem: hard typing makes extension adoption a code change

MCP defines no method-discovery RPC. The enumerable surfaces are instance-oriented:

| Surface | Shape | Enumerable |
| :--- | :--- | :--- |
| `tools/list` | `{ name, description, inputSchema, outputSchema? }` | yes |
| `prompts/list` | prompt templates | yes |
| `resources/list`, `resources/templates/list` | data entries (URI, MIME type) | yes |
| `capabilities.extensions[id]` | an opaque settings object | **no method names, no schemas** |

The Resource operations extension is a concrete example: its capability value is only
`{ directoryRead?: boolean }`. The methods and their schemas exist only as code in the extension package. A
harness cannot discover them from the wire; it must learn them from the SDK or from an extension package the
host was constructed with. Both are available before `initialize`.

A typed `Client` is convenient and safe, but it is a closed set. When an extension adds `resources/stat`,
`resources/write`, `skills/get`, or an event subscription, the typed facade has no surface for it. Each
harness then transcribes the same fact at several layers:

| Layer | Today's form |
| :--- | :--- |
| Connect options | One boolean per extension (`events: true`, `skills: true`) |
| Capability declaration | A hand-written `capabilities.extensions` entry per extension ID |
| Client service facade | One typed method per extension method |
| Model-facing surface | One tool alias per extension method |

The same fact — "this extension exists and has these methods" — is re-expressed per extension and per harness.
With $n$ extensions and $m$ harnesses, that is $n \cdot m$ bespoke integrations instead of one descriptor
consumed $m$ times.

### Why the current shape persists

1. **The generic handler exists but is not the documented surface.** Typed methods are sugar over one
   `request` call, yet implementors are steered to the facade.
2. **The method catalogue is generated, then discarded.** Code generation knows every method's name, params,
   and result schema; usually only the class is published.
3. **Extensions are constructor arguments, but carry no descriptors.** The object the host already holds has
   an ID and a capability value, not a method list, so the host cannot register anything from it.

## Observation: typed methods and the generic handler are the same handler

A typed client method is sugar over one generic request. Extension clients and host integrations that call an
arbitrary method both end up sending `{ method, params }` and validating the result against a schema:

```ts
const result = await client.request({ method, params }, resultSchema)
```

The runtime already accepts arbitrary methods. The barrier is not dispatch; it is **knowing which methods
exist and what shape their arguments and results take**. Resource operations are also commonly exposed to a
model as one tool alias per operation in the same tool registry used for `tools/call`. The registrar,
namespacing, permission gate, and dispatch already exist; only a catalog source for extension methods is
missing.

## Observation: the catalogue exists before the connection

For core methods, code generation has the catalogue at build time: method name, params schema, result schema,
and description. Emitting that table alongside the typed client costs one artifact and keeps one source of
truth:

```ts
export const methods = {
  "resources/stat": { params: StatParams, result: StatResult, description: "…" },
  // …
} as const

class Client {
  stat(params: StatParams) {
    return this.#request("resources/stat", params)
  }
}
```

For extension methods, the SDK cannot generate the table because it does not know the extension. The extension
object is passed at construction, before any handshake:

```ts
const client = new Client(impl, { extensions: [createFilesystemClient()] })
```

If that object also carries method descriptors (name, schemas, description, permission class), the host holds
the complete catalogue before the first byte is sent. No post-connect discovery is needed for static extension
methods, and no later `tools/list` reconciliation is needed for methods the server advertised statically.

The current TypeScript SDK `2.6.0` extension surface still has `ClientExtension` with `id` and `setup(ctx)`: it
can declare capabilities and install request handlers through the client extension context, but it does not
publish a method-descriptor list. A host that wants descriptor-driven registration still has to maintain a
stand-in table or drive registration from its own integration.

## What a descriptor catalogue cannot supply

Only protocol-derived fields can survive code generation. The rest is policy and must be declared by the
extension author or decided by the host:

| Field | Source |
| :--- | :--- |
| method, params/result schema, description | generated or declared |
| read vs write permission class | extension author; not safely inferred from the name |
| tool name and namespace | host policy |
| pagination and size limits | extension author |
| error code or error reason to failure mapping | protocol + one host handler |

A manifest removes schema duplication and per-extension plumbing; it does not remove policy. It moves policy
into data, which is the future-proofing goal.

## Risks and open questions

- **Second source of truth.** A catalogue must be generated from the same source as the typed facade, or the
  two will drift. Prefer codegen for core methods and constructor objects for extensions.
- **Peer without the package.** If a server uses an extension the client was not constructed with, the client
  sees only the capability value. Construction-time descriptors do not cross that boundary. Either document
  the methods for humans or let the capability value optionally carry a compact descriptor list at the cost of
  wire size.
- **Capability value vs. descriptor.** Extensions may publish behavioural settings in
  `capabilities.extensions[id]`. Method descriptors are a separate concern; conflating the two makes
  negotiation carry schema weight.
- **Surface growth.** Per-method registration matches `tools/list`, but a host supporting many extensions
  should namespace tools (`<extension>.<method>`) and may prefer a single generic call tool once the registry
  becomes large.
- **Runtime discovery is not proposed.** The catalogue is construction-time data; no new JSON-RPC discovery
  method is required.

## Recommendations

For SDK and extension maintainers:

1. Publish the generated method catalogue (name, params/result schemas, description) alongside the typed
   client, from one source.
2. Add a descriptor hook to the client-extension API so an extension can declare its methods, schemas, and
   permission class.
3. Keep the generic `request` documented as the primitive; present typed methods as sugar over it.

For harness implementors:

1. Accept extension objects at client construction; do not reduce each extension to a boolean plus a
   hand-written capability entry.
2. If the extension API has no descriptor field, maintain one descriptor table per supported extension,
   clearly marked as a stand-in until the SDK or extension provides it.
3. Register those descriptors through the existing tool registrar, gated on the server's declared extension
   capability.
4. Keep the generic request handler public inside the MCP layer; route typed wrappers and descriptor-driven
   tools through it.

## Current prototype status

The TypeScript snapshot in [`ts/sdk/`](../../ts/sdk/README.md) demonstrates the client/server halves of the
extension with `@modelcontextprotocol/client` and `@modelcontextprotocol/server` `2.6.0`. The OpenCode branch
adds plugin-scoped extension registration and enables an extension only when the connected server advertises
the matching ID; see [OpenCode Resource operations](opencode-resource-operations.md) for the host-side
implementation and remaining gaps. The method-descriptor part of this proposal is still absent from both the
SDK and the OpenCode integration: the plugin defines its five tool descriptors itself.
