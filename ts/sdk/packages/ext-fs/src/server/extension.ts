import type { McpServer, ServerExtension, ServerExtensionContext } from '@modelcontextprotocol/server'
import { ProtocolError, ProtocolErrorCode, ResourceTemplate } from '@modelcontextprotocol/server'
import {
    NOT_SUPPORTED_CODE,
    PRECONDITION_FAILED_CODE,
    RESOURCES_CREATE_METHOD,
    RESOURCES_DELETE_METHOD,
    RESOURCES_DIRECTORY_READ_METHOD,
    RESOURCES_STAT_METHOD,
    RESOURCES_UPDATE_METHOD,
    RESOURCE_OPERATIONS_EXTENSION_ID,
    RESOURCE_REVISION_META_KEY,
    CreateParamsSchema,
    DeleteParamsSchema,
    DirectoryReadParamsSchema,
    StatParamsSchema,
    UpdateParamsSchema,
    decodeBase64,
    encodeBase64,
    type Contents,
    type Resource
} from '../core/index.js'

import {
    AlreadyExistsError,
    InvalidUriError,
    NotSupportedError,
    OperationFailedError,
    ResourceMissingError,
    RevisionMismatchError
} from './errors.js'
import type { ResourceContentsInput, ResourceOperationsOptions, ResourceRoot, ResourceStore } from './types.js'

interface ReadableContent {
    uri?: unknown
    _meta?: Record<string, unknown>
}

interface ReadResultLike {
    contents?: ReadableContent[]
    ttlMs?: number
    cacheScope?: 'public' | 'private'
}

/** The negotiated protocol revision, when the server exposes it. */
function negotiatedVersion(mcp: Pick<McpServer, 'server'>): string | undefined {
    const server = mcp.server as { getNegotiatedProtocolVersion?: () => string | undefined } | undefined
    return typeof server?.getNegotiatedProtocolVersion === 'function' ? server.getNegotiatedProtocolVersion() : undefined
}

/** 2026-07-28 and later: the era whose results carry cache fields. */
function isModernVersion(version: string | undefined): boolean {
    return version !== undefined && version >= '2026-07-28'
}

function mapError(error: unknown): unknown {
    if (error instanceof ResourceMissingError) {
        return new ProtocolError(ProtocolErrorCode.InvalidParams, error.message, { uri: error.uri, reason: 'notFound' })
    }
    if (error instanceof InvalidUriError) {
        return new ProtocolError(ProtocolErrorCode.InvalidParams, error.message, { uri: error.uri, reason: 'invalidUri' })
    }
    if (error instanceof RevisionMismatchError) {
        return new ProtocolError(PRECONDITION_FAILED_CODE, error.message, {
            uri: error.uri,
            reason: 'revisionMismatch',
            currentRevision: error.currentRevision
        })
    }
    if (error instanceof AlreadyExistsError) {
        return new ProtocolError(PRECONDITION_FAILED_CODE, error.message, {
            uri: error.uri,
            reason: 'alreadyExists',
            currentRevision: error.currentRevision
        })
    }
    if (error instanceof NotSupportedError) {
        return new ProtocolError(NOT_SUPPORTED_CODE, error.message, { uri: error.uri, reason: 'notSupported' })
    }
    if (error instanceof OperationFailedError) {
        // No `data`: a lone `uri` member makes the client SDK turn this into ResourceNotFound.
        return new ProtocolError(ProtocolErrorCode.InvalidParams, error.message)
    }
    return error
}

function toStoreContents(contents: Contents): ResourceContentsInput {
    if ('text' in contents) {
        return contents.mimeType === undefined ? { text: contents.text } : { mimeType: contents.mimeType, text: contents.text }
    }
    const blob = decodeBase64(contents.blob)
    return contents.mimeType === undefined ? { blob } : { mimeType: contents.mimeType, blob }
}

type WireContent =
    | { uri: string; mimeType?: string; _meta?: Record<string, unknown>; text: string }
    | { uri: string; mimeType?: string; _meta?: Record<string, unknown>; blob: string }

function toResource(
    uri: string,
    result: { text?: string; blob?: Uint8Array; mimeType?: string; revision?: string }
): WireContent {
    const meta =
        result.revision === undefined ? {} : { _meta: { [RESOURCE_REVISION_META_KEY]: result.revision } }
    const mimeType = result.mimeType === undefined ? {} : { mimeType: result.mimeType }
    if (result.blob !== undefined) {
        return { uri, ...mimeType, ...meta, blob: encodeBase64(result.blob) }
    }
    return { uri, ...mimeType, ...meta, text: result.text ?? '' }
}

function notify(call: () => void): void {
    try {
        call()
    } catch {
        // A change notification is best effort: it must never fail a completed write.
    }
}

interface NormalizedRoot {
    store: ResourceStore
    /** Normalized prefix, or undefined for the legacy single-root form without one. */
    baseUri: string | undefined
    list: ResourceRoot['list']
    directoryRead: boolean
}

/**
 * Resolves either option form to roots. The single-root form keeps its legacy
 * catch-all routing; the multi-root form requires distinct, non-overlapping
 * scheme prefixes.
 */
function normalizeRoots(options: ResourceOperationsOptions): { roots: NormalizedRoot[]; multi: boolean } {
    if (options.roots !== undefined) {
        if (options.store !== undefined || options.baseUri !== undefined || options.list !== undefined) {
            throw new TypeError('roots cannot be combined with store, baseUri, or list')
        }
        const normalized = options.roots.map((root, index): NormalizedRoot => {
            if (root === null || typeof root !== 'object' || root.store === undefined) {
                throw new TypeError(`roots[${index}] requires a store`)
            }
            if (typeof root.baseUri !== 'string' || root.baseUri.length === 0) {
                throw new TypeError(`roots[${index}] requires a baseUri`)
            }
            const setting = root.directoryRead ?? options.directoryRead ?? 'auto'
            if (setting === true && root.store.readDirectory === undefined) {
                throw new TypeError(
                    `roots[${index}] directoryRead: true requires the store to implement readDirectory()`
                )
            }
            return {
                store: root.store,
                baseUri: root.baseUri.endsWith('/') ? root.baseUri : `${root.baseUri}/`,
                list: root.list,
                directoryRead: setting === 'auto' ? root.store.readDirectory !== undefined : setting
            }
        })
        for (let index = 0; index < normalized.length; index++) {
            const baseUri = normalized[index]!.baseUri!
            for (let other = index + 1; other < normalized.length; other++) {
                const otherBaseUri = normalized[other]!.baseUri!
                if (baseUri === otherBaseUri) throw new TypeError(`Duplicate resource root: ${baseUri}`)
                if (baseUri.startsWith(otherBaseUri) || otherBaseUri.startsWith(baseUri)) {
                    throw new TypeError(`Overlapping resource roots: ${baseUri} and ${otherBaseUri}`)
                }
            }
        }
        return { roots: normalized, multi: true }
    }

    if (options.store === undefined) throw new TypeError('store is required when roots is not supplied')
    const baseUri = options.baseUri
    if (options.store.read !== undefined && baseUri === undefined) {
        throw new TypeError('baseUri is required when the store implements read()')
    }
    const setting = options.directoryRead ?? 'auto'
    if (setting === true && options.store.readDirectory === undefined) {
        throw new TypeError('directoryRead: true requires the store to implement readDirectory()')
    }
    const normalizedBaseUri = baseUri === undefined || baseUri.endsWith('/') ? baseUri : `${baseUri}/`
    return {
        multi: false,
        roots: [
            {
                store: options.store,
                baseUri: normalizedBaseUri,
                list: options.list,
                directoryRead: setting === 'auto' ? options.store.readDirectory !== undefined : setting
            }
        ]
    }
}

/**
 * Selects the root owning `uri`: the longest matching `baseUri` prefix in the
 * multi-root form, and the sole store in the legacy single-root form.
 */
function rootFor(roots: NormalizedRoot[], multi: boolean, uri: string): NormalizedRoot {
    if (!multi) return roots[0]!
    let selected: NormalizedRoot | undefined
    let length = -1
    for (const root of roots) {
        if (root.baseUri !== undefined && uri.startsWith(root.baseUri) && root.baseUri.length > length) {
            selected = root
            length = root.baseUri.length
        }
    }
    if (selected === undefined) throw new InvalidUriError(uri)
    return selected
}

/** Index of the root owning `uri`, or undefined when no prefix matches. */
function ownerOf(roots: NormalizedRoot[], uri: string): number | undefined {
    let owner: number | undefined
    let length = -1
    for (let index = 0; index < roots.length; index++) {
        const baseUri = roots[index]!.baseUri
        if (baseUri !== undefined && uri.startsWith(baseUri) && baseUri.length > length) {
            owner = index
            length = baseUri.length
        }
    }
    return owner
}

/**
 * The server-side Resource operations extension: stat/create/update/delete,
 * optional `resources/directory/read`, and a `resources/read` template per
 * {@linkcode ResourceStore}. Multiple roots route by URI prefix.
 */
export function createResourceOperationsExtension(options: ResourceOperationsOptions): ServerExtension {
    const { cacheHint } = options
    return {
        id: RESOURCE_OPERATIONS_EXTENSION_ID,
        setup(ctx: ServerExtensionContext): void {
            const { roots, multi } = normalizeRoots(options)
            const select = (uri: string): NormalizedRoot => {
                try {
                    return rootFor(roots, multi, uri)
                } catch (error) {
                    throw mapError(error)
                }
            }
            const addCacheFields = <T extends object>(result: T): T => {
                if (cacheHint === undefined || !isModernVersion(negotiatedVersion(ctx.mcp))) return result
                return { ...result, ttlMs: cacheHint.ttlMs, cacheScope: cacheHint.cacheScope }
            }

            const attempt = async <T>(work: () => Promise<T>): Promise<T> => {
                try {
                    return await work()
                } catch (error) {
                    throw mapError(error)
                }
            }

            // The server merges template list callbacks in registration order.
            // Each root contributes its own list; ownership filtering keeps a
            // URI emitted by exactly one root when roots return overlapping
            // entries.
            const listCallback = (root: NormalizedRoot, index: number): (() => Promise<{ resources: Resource[] }>) | undefined => {
                const list = root.list
                if (list === undefined) return undefined
                return async () => {
                    const seen = new Set<string>()
                    const resources: Resource[] = []
                    for (const resource of await list()) {
                        if (seen.has(resource.uri)) continue
                        seen.add(resource.uri)
                        if (multi) {
                            const owner = ownerOf(roots, resource.uri)
                            if (owner !== index && !(owner === undefined && index === 0)) continue
                        }
                        resources.push(resource)
                    }
                    return { resources }
                }
            }

            const registerTemplate = (root: NormalizedRoot, index: number): void => {
                // The legacy single-root form only advertises reading when the
                // store implements it; the multi-root form owns every prefix,
                // so each root gets a template.
                if (!multi && root.store.read === undefined) return
                const list = listCallback(root, index)
                ctx.mcp.registerResource(
                    index === 0 ? 'filesystems' : `filesystems:${index}`,
                    new ResourceTemplate(`${root.baseUri!}{+path}`, list === undefined ? { list: undefined } : { list }),
                    cacheHint === undefined ? {} : { cacheHint },
                    async uri => {
                        if (root.store.read === undefined) throw mapError(new NotSupportedError(uri.href))
                        const result = await attempt(() => root.store.read!(uri.href))
                        if (result === undefined) throw mapError(new ResourceMissingError(uri.href))
                        return { contents: [toResource(uri.href, result)] }
                    }
                )
            }
            for (let index = 0; index < roots.length; index++) registerTemplate(roots[index]!, index)

            ctx.setRequestHandler(RESOURCES_STAT_METHOD, { params: StatParamsSchema }, async params => {
                const root = select(params.uri)
                const outcome = await attempt(() => root.store.stat(params.uri))
                return addCacheFields({ resource: outcome.resource, revision: outcome.revision })
            })

            ctx.setRequestHandler(RESOURCES_CREATE_METHOD, { params: CreateParamsSchema }, async params => {
                const root = select(params.uri)
                const outcome = await attempt(() =>
                    root.store.create(params.uri, toStoreContents(params.contents), params)
                )
                notify(() => options.notifier?.resourceUpdated(params.uri))
                notify(() => options.notifier?.resourcesChanged())
                return { resource: outcome.resource, revision: outcome.revision, changes: outcome.changes }
            })

            ctx.setRequestHandler(RESOURCES_UPDATE_METHOD, { params: UpdateParamsSchema }, async params => {
                const root = select(params.uri)
                const outcome = await attempt(() =>
                    root.store.update(params.uri, toStoreContents(params.contents), params.ifMatch)
                )
                notify(() => options.notifier?.resourceUpdated(params.uri))
                return { resource: outcome.resource, revision: outcome.revision, changes: outcome.changes }
            })

            ctx.setRequestHandler(RESOURCES_DELETE_METHOD, { params: DeleteParamsSchema }, async params => {
                const root = select(params.uri)
                const outcome = await attempt(() => root.store.delete(params.uri, params.ifMatch))
                notify(() => options.notifier?.resourceUpdated(params.uri))
                notify(() => options.notifier?.resourcesChanged())
                return { changes: outcome.changes }
            })

            let directoryRead = roots.some(root => root.directoryRead)
            if (directoryRead) {
                try {
                    ctx.setRequestHandler(
                        RESOURCES_DIRECTORY_READ_METHOD,
                        { params: DirectoryReadParamsSchema },
                        async params => {
                            const root = select(params.uri)
                            if (!root.directoryRead) throw mapError(new NotSupportedError(params.uri))
                            const page = await attempt(() =>
                                root.store.readDirectory!(
                                    params.uri,
                                    params.cursor === undefined ? {} : { cursor: params.cursor }
                                )
                            )
                            if (page === undefined) throw mapError(new NotSupportedError(params.uri))
                            return {
                                resources: page.resources,
                                ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor })
                            }
                        }
                    )
                } catch {
                    // Another extension already owns the method; stop advertising it.
                    directoryRead = false
                }
            }
            ctx.capability({ directoryRead })

            ctx.use('resources/read', async (request, requestCtx, next) => {
                const result = await next(request, requestCtx)
                const read = result as unknown as ReadResultLike
                if (!Array.isArray(read.contents)) return result

                for (const content of read.contents) {
                    if (content === null || typeof content !== 'object' || typeof content.uri !== 'string') continue
                    const store = select(content.uri).store
                    if (store.revisionOf === undefined) continue
                    let revision: string | undefined
                    try {
                        revision = await store.revisionOf(content.uri)
                    } catch {
                        continue
                    }
                    if (revision === undefined) continue
                    content._meta = { ...content._meta, [RESOURCE_REVISION_META_KEY]: revision }
                }

                if (cacheHint !== undefined && isModernVersion(negotiatedVersion(ctx.mcp))) {
                    read.ttlMs = cacheHint.ttlMs
                    read.cacheScope = cacheHint.cacheScope
                }
                return result
            })
        }
    }
}
