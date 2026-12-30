import { DIRECTORY_MIME_TYPE, decodeBase64, encodeBase64, type ChangeEntry, type Resource } from '../core/index.js'

import { AlreadyExistsError, InvalidUriError, ResourceMissingError, RevisionMismatchError } from './errors.js'
import { sha256Hex } from './sha256.js'
import type { ResourceContentsInput, ResourceStore } from './types.js'

export type MemorySeedValue = { text?: string; blob?: Uint8Array; mimeType?: string } | Uint8Array | string

interface MemoryEntry {
    resource: Resource
    text?: string
    blob: Uint8Array
    revision: string
}

interface EntryInput {
    text?: string
    blob: Uint8Array
    mimeType?: string
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const PAGE_SIZE = 100

function digest(mimeType: string | undefined, bytes: Uint8Array): string {
    const prefix = encoder.encode(`${mimeType ?? ''}\0`)
    const input = new Uint8Array(prefix.length + bytes.length)
    input.set(prefix)
    input.set(bytes, prefix.length)
    return `sha256:${sha256Hex(input)}`
}

function parseUri(uri: string): URL {
    try {
        return new URL(uri)
    } catch {
        throw new InvalidUriError(uri)
    }
}

/** Display name from the last non-empty path segment, falling back to the host. */
function nameOf(uri: string): string {
    try {
        const parsed = new URL(uri)
        const last = parsed.pathname.split('/').filter(Boolean).at(-1)
        return last ?? (parsed.hostname === '' ? uri : parsed.hostname)
    } catch {
        return uri
    }
}

function toEntry(uri: string, input: EntryInput, previous?: MemoryEntry): MemoryEntry {
    const mimeType = input.mimeType ?? previous?.resource.mimeType
    const resource: Resource = {
        uri,
        name: nameOf(uri),
        ...(mimeType === undefined ? {} : { mimeType }),
        size: input.blob.length
    }
    return {
        resource,
        ...(input.text === undefined ? {} : { text: input.text }),
        blob: input.blob,
        revision: digest(mimeType, input.blob)
    }
}

function seedInput(value: MemorySeedValue): EntryInput {
    if (typeof value === 'string') return { text: value, blob: encoder.encode(value) }
    if (value instanceof Uint8Array) return { blob: Uint8Array.from(value) }
    if ((value.text === undefined) === (value.blob === undefined)) {
        throw new TypeError('a seeded resource needs exactly one of text or blob')
    }
    const mimeType = value.mimeType === undefined ? {} : { mimeType: value.mimeType }
    return value.text === undefined
        ? { blob: Uint8Array.from(value.blob!), ...mimeType }
        : { text: value.text, blob: encoder.encode(value.text), ...mimeType }
}

function contentsInput(contents: ResourceContentsInput): EntryInput {
    if ('text' in contents) {
        return {
            text: contents.text,
            blob: encoder.encode(contents.text),
            ...(contents.mimeType === undefined ? {} : { mimeType: contents.mimeType })
        }
    }
    return { blob: contents.blob, ...(contents.mimeType === undefined ? {} : { mimeType: contents.mimeType }) }
}

/** Serializes writes to the same URI while leaving other URIs concurrent. */
function createLock(): <T>(uri: string, work: () => Promise<T> | T) => Promise<T> {
    const tails = new Map<string, Promise<void>>()
    return <T>(uri: string, work: () => Promise<T> | T): Promise<T> => {
        const previous = tails.get(uri) ?? Promise.resolve()
        const next = previous.then(work, work)
        const tail = next.then(
            () => undefined,
            () => undefined
        )
        tails.set(uri, tail)
        void tail.then(() => {
            if (tails.get(uri) === tail) tails.delete(uri)
        })
        return next
    }
}

function cursorOffset(cursor: string | undefined): number {
    if (cursor === undefined) return 0
    const offset = Number(decoder.decode(decodeBase64(cursor)))
    return Number.isSafeInteger(offset) && offset >= 0 ? offset : 0
}

/**
 * A store backed by a map, for tests and small in-process servers. Revisions
 * are digests of `mimeType \0 bytes`; writes are serialized per URI so
 * `ifMatch` is a true compare-and-swap.
 *
 * Directory reads derive children from the stored URIs: a seeded or created
 * `mem:///dir/a.txt` appears under `mem:///dir/`, and a deeper path adds a
 * synthesized `inode/directory` entry for its segment. URIs must parse as
 * absolute URLs.
 */
export function memoryStore(seed: Record<string, MemorySeedValue> = {}): ResourceStore {
    const entries = new Map<string, MemoryEntry>()
    const withLock = createLock()

    for (const [uri, value] of Object.entries(seed)) {
        parseUri(uri)
        entries.set(uri, toEntry(uri, seedInput(value)))
    }

    return {
        async stat(uri) {
            parseUri(uri)
            const entry = entries.get(uri)
            if (entry === undefined) throw new ResourceMissingError(uri)
            return { resource: entry.resource, revision: entry.revision }
        },

        create(uri, contents) {
            parseUri(uri)
            return withLock(uri, () => {
                const current = entries.get(uri)
                if (current !== undefined) throw new AlreadyExistsError(uri, current.revision)
                const entry = toEntry(uri, contentsInput(contents))
                entries.set(uri, entry)
                const changes: ChangeEntry[] = [{ uri, effect: 'created', revision: entry.revision }]
                return { resource: entry.resource, revision: entry.revision, changes }
            })
        },

        update(uri, contents, ifMatch) {
            parseUri(uri)
            return withLock(uri, () => {
                const current = entries.get(uri)
                if (current === undefined) throw new ResourceMissingError(uri)
                if (current.revision !== ifMatch) throw new RevisionMismatchError(uri, current.revision)
                const entry = toEntry(uri, contentsInput(contents), current)
                entries.set(uri, entry)
                const changes: ChangeEntry[] = [
                    { uri, effect: 'updated', previousRevision: current.revision, revision: entry.revision }
                ]
                return { resource: entry.resource, revision: entry.revision, changes }
            })
        },

        delete(uri, ifMatch) {
            parseUri(uri)
            return withLock(uri, () => {
                const current = entries.get(uri)
                if (current === undefined) throw new ResourceMissingError(uri)
                if (current.revision !== ifMatch) throw new RevisionMismatchError(uri, current.revision)
                entries.delete(uri)
                const changes: ChangeEntry[] = [
                    { uri, effect: 'deleted', previousRevision: current.revision }
                ]
                return { changes }
            })
        },

        async read(uri) {
            parseUri(uri)
            const entry = entries.get(uri)
            if (entry === undefined) return undefined
            const mimeType = entry.resource.mimeType === undefined ? {} : { mimeType: entry.resource.mimeType }
            return entry.text === undefined
                ? { blob: entry.blob, ...mimeType, revision: entry.revision }
                : { text: entry.text, ...mimeType, revision: entry.revision }
        },

        async revisionOf(uri) {
            parseUri(uri)
            return entries.get(uri)?.revision
        },

        async readDirectory(uri, params) {
            const directory = parseUri(uri)
            if (!directory.pathname.endsWith('/')) return undefined
            const directoryPath = directory.pathname
            const children = new Map<string, Resource>()

            for (const entry of entries.values()) {
                let parsed: URL
                try {
                    parsed = new URL(entry.resource.uri)
                } catch {
                    continue
                }
                if (parsed.protocol !== directory.protocol || parsed.host !== directory.host) continue
                if (!parsed.pathname.startsWith(directoryPath)) continue
                const rest = parsed.pathname.slice(directoryPath.length)
                if (rest === '') continue
                const slash = rest.indexOf('/')
                if (slash === -1) {
                    children.set(entry.resource.uri, entry.resource)
                    continue
                }
                const child = new URL(uri)
                child.pathname = `${directoryPath}${rest.slice(0, slash)}/`
                child.search = ''
                child.hash = ''
                if (!children.has(child.href)) {
                    children.set(child.href, { uri: child.href, name: nameOf(child.href), mimeType: DIRECTORY_MIME_TYPE })
                }
            }

            const sorted = [...children.values()].sort((a, b) => a.uri.localeCompare(b.uri))
            const start = cursorOffset(params.cursor)
            const page = sorted.slice(start, start + PAGE_SIZE)
            const next = start + PAGE_SIZE < sorted.length ? start + PAGE_SIZE : undefined
            return {
                resources: page,
                ...(next === undefined ? {} : { nextCursor: encodeBase64(encoder.encode(String(next))) })
            }
        }
    }
}
