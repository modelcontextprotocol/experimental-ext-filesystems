import type { ChangeEntry, Resource } from '../core/index.js'
import type { ServerNotifier } from '@modelcontextprotocol/server'

/**
 * Contents handed to a {@linkcode ResourceStore}: the wire shape minus its
 * base64 encoding, so a store can hold bytes without decoding the envelope
 * itself.
 */
export type ResourceContentsInput =
    | { mimeType?: string; text: string }
    | { mimeType?: string; blob: Uint8Array }

export interface StatOutcome {
    resource: Resource
    revision: string
}

export interface WriteOutcome extends StatOutcome {
    changes: ChangeEntry[]
}

/**
 * Storage seam behind the resource-operations extension. Implementations
 * signal expected losses with the error classes from `./errors.js`.
 *
 * `revisionOf` and `read` back the `resources/read` middleware and template;
 * `readDirectory` opts the server into `resources/directory/read`.
 */
export interface ResourceStore {
    stat(uri: string): Promise<StatOutcome>
    /**
     * Creates `uri`. `params` is the raw `resources/create` request params,
     * so server-defined members such as `arguments` reach the store
     * unchanged. Implementations that need none may omit the parameter.
     */
    create(
        uri: string,
        contents: ResourceContentsInput,
        params?: Readonly<Record<string, unknown>>
    ): Promise<WriteOutcome>
    update(uri: string, contents: ResourceContentsInput, ifMatch: string): Promise<WriteOutcome>
    delete(uri: string, ifMatch: string): Promise<{ changes: ChangeEntry[] }>
    read?(uri: string): Promise<{ text?: string; blob?: Uint8Array; mimeType?: string; revision?: string } | undefined>
    revisionOf?(uri: string): Promise<string | undefined>
    readDirectory?(
        uri: string,
        params: { cursor?: string }
    ): Promise<{ resources: Resource[]; nextCursor?: string } | undefined>
}

/** One scheme root of a multi-root {@linkcode ResourceOperationsOptions}. */
export interface ResourceRoot {
    store: ResourceStore
    /** Scheme root ending in `//`, e.g. `localfs://` or `sftp://`. */
    baseUri: string
    /** Root resources contributed to `resources/list`, merged in root order. */
    list?: () => Promise<Resource[]> | Resource[]
    /**
     * Per-root directory capability. `'auto'` (the default) follows whether
     * the store implements `readDirectory`.
     */
    directoryRead?: 'auto' | true | false
}

/**
 * Options for the resource operations extension. Supply either the single
 * root (`store` plus its optional `baseUri`, `list`, and `directoryRead`) or
 * `roots`; the two forms are mutually exclusive.
 */
export interface ResourceOperationsOptions {
    /** Single-root form: the store serving every URI. Required unless `roots` is supplied. */
    store?: ResourceStore
    /** Root for the `resources/read` template. Required when `store.read` is present. */
    baseUri?: string
    /**
     * Advertise and serve `resources/directory/read`. `'auto'` (the default)
     * follows whether the store implements `readDirectory`. In the multi-root
     * form it is the default for roots without their own setting.
     */
    directoryRead?: 'auto' | true | false
    /** Receives change notifications after successful writes. */
    notifier?: Pick<ServerNotifier, 'resourceUpdated' | 'resourcesChanged'>
    /** Cache fields stamped on results served on the 2026-07-28 era. */
    cacheHint?: { ttlMs: number; cacheScope: 'public' | 'private' }
    /**
     * Root resources for `resources/list` in the single-root form (and the
     * `ResourceTemplate` list callback). Optional: without it, clients
     * discover children only through `resources/directory/read`.
     */
    list?: () => Promise<Resource[]> | Resource[]
    /**
     * Multi-root form: each root owns a distinct URI prefix and requests route
     * to the longest matching prefix. Mutually exclusive with `store`,
     * `baseUri`, and `list`.
     */
    roots?: ResourceRoot[]
}
