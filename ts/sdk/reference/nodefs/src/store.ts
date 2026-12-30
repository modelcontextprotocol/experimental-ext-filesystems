import { createHash, randomBytes } from 'node:crypto'
import { promises as fs, realpathSync, type Dirent, type Stats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import * as path from 'node:path'

import { DIRECTORY_MIME_TYPE, type ChangeEntry, type Resource } from '@modelcontextprotocol/ext-fs'
import {
    AlreadyExistsError,
    InvalidUriError,
    NotSupportedError,
    ResourceMissingError,
    RevisionMismatchError,
    type ResourceContentsInput,
    type ResourceStore,
    type StatOutcome,
    type WriteOutcome
} from '@modelcontextprotocol/ext-fs/server'

import { isTextualMimeType, mimeTypeOf } from './mime.js'
import { KeyedMutex } from './mutex.js'

const META_FILE_NAME = '.ts-fs-ext-meta.json'
const PAGE_SIZE = 100
const FILE_MODE = 0o644
const GUIDE_MIME_TYPE = 'text/markdown'

export interface NodeFileSystemStoreOptions {
    /** Folder exposed under `uriBase`. */
    root: string
    /** URI prefix, default `localfs://`. */
    uriBase?: string
    /** Refuse create/update/delete. */
    readOnly?: boolean
    /** Markdown served as a virtual resource at the bare `uriBase` root. */
    guide?: string
}

interface EntryMetadata {
    /** Every revision this path has carried, so a new incarnation never reuses one. */
    used: string[]
    /** Set only when a content digest would collide with a revision this path already used. */
    salt?: string
    /** MIME type chosen at write time, when it differs from the extension's guess. */
    mimeType?: string
}

type MetadataMap = Record<string, EntryMetadata>

interface ParsedUri {
    uri: string
    segments: string[]
    relativePath: string
}

interface ResolvedTarget {
    parsed: ParsedUri
    absolutePath: string
    stats: Stats
}

function hashRevision(mimeType: string | undefined, salt: string | undefined, bytes: Uint8Array): string {
    const hash = createHash('sha256')
    if (mimeType !== undefined) {
        hash.update(mimeType)
        hash.update('\0')
    }
    if (salt !== undefined) {
        hash.update(salt)
        hash.update('\0')
    }
    hash.update(bytes)
    return `sha256:${hash.digest('hex')}`
}

function withUsed(used: string[] | undefined, revision: string): string[] {
    const history = used ?? []
    return history.includes(revision) ? history : [...history, revision]
}

function contentsBytes(contents: ResourceContentsInput): Buffer {
    return 'text' in contents ? Buffer.from(contents.text, 'utf8') : Buffer.from(contents.blob)
}

function isMissing(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR'
}

function isMetadataEntry(value: unknown): value is EntryMetadata {
    if (typeof value !== 'object' || value === null) return false
    const entry = value as Record<string, unknown>
    return (
        Array.isArray(entry.used) &&
        entry.used.every(item => typeof item === 'string') &&
        (entry.salt === undefined || typeof entry.salt === 'string') &&
        (entry.mimeType === undefined || typeof entry.mimeType === 'string')
    )
}

/**
 * A {@linkcode ResourceStore} over a real folder. URIs map to paths under
 * `root`; writes are serialized per path and use write-to-temp plus rename, so
 * a reader never observes a half-written file and concurrent updates with the
 * same `ifMatch` produce exactly one winner.
 */
export class NodeFileSystemStore implements ResourceStore {
    readonly #root: string
    readonly #uriBase: string
    readonly #protocol: string
    readonly #readOnly: boolean
    readonly #guide: string | undefined
    readonly #pathMutex = new KeyedMutex()
    readonly #metaMutex = new KeyedMutex()

    constructor(options: NodeFileSystemStoreOptions) {
        this.#root = realpathSync(path.resolve(options.root))
        this.#readOnly = options.readOnly ?? false
        this.#guide = options.guide
        this.#uriBase = normalizeBase(options.uriBase ?? 'localfs://')
        this.#protocol = new URL(this.#uriBase).protocol
    }

    async stat(uri: string): Promise<StatOutcome> {
        const parsed = this.#parse(uri)
        const guide = this.#guideStat(parsed)
        if (guide !== undefined) return guide
        const target = await this.#resolveExisting(parsed)
        return await this.#statTarget(target)
    }

    async create(uri: string, contents: ResourceContentsInput): Promise<WriteOutcome> {
        this.#assertWritable(uri)
        const parsed = this.#parse(uri)
        if (parsed.segments.length === 0) {
            const revision = await this.revisionOf(uri)
            throw new AlreadyExistsError(uri, revision ?? '')
        }
        return await this.#pathMutex.run(parsed.relativePath, async () => {
            const absolutePath = await this.#resolveForCreate(parsed)
            const bytes = contentsBytes(contents)
            const mimeType = contents.mimeType ?? mimeTypeOf(absolutePath)
            const existing = (await this.#loadMetadata())[parsed.relativePath]
            const used = existing?.used ?? []
            let salt: string | undefined
            let revision = hashRevision(mimeType, undefined, bytes)
            while (used.includes(revision)) {
                salt = randomBytes(16).toString('hex')
                revision = hashRevision(mimeType, salt, bytes)
            }

            let handle: FileHandle
            try {
                handle = await fs.open(absolutePath, 'wx', FILE_MODE)
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
                    throw new AlreadyExistsError(uri, (await this.revisionOf(uri)) ?? '')
                }
                if (isMissing(error)) throw new ResourceMissingError(uri)
                throw error
            }
            try {
                await handle.writeFile(bytes)
            } finally {
                await handle.close()
            }

            try {
                await this.#updateMetadata(metadata => {
                    metadata[parsed.relativePath] = {
                        used: withUsed(used, revision),
                        ...(salt === undefined ? {} : { salt }),
                        ...(contents.mimeType === undefined ? {} : { mimeType: contents.mimeType })
                    }
                })
            } catch (error) {
                await fs.unlink(absolutePath).catch(() => { })
                throw error
            }

            const stats = await fs.stat(absolutePath)
            return {
                resource: this.#fileResource(parsed, mimeType, stats),
                revision,
                changes: [{ uri: parsed.uri, effect: 'created', revision }]
            }
        })
    }

    async update(uri: string, contents: ResourceContentsInput, ifMatch: string): Promise<WriteOutcome> {
        this.#assertWritable(uri)
        const parsed = this.#parse(uri)
        return await this.#pathMutex.run(parsed.relativePath, async () => {
            const target = await this.#resolveExisting(parsed)
            if (target.stats.isDirectory()) throw new NotSupportedError(uri)

            const previous = await this.#readFileState(target, parsed)
            if (previous.revision !== ifMatch) {
                throw new RevisionMismatchError(uri, previous.revision)
            }

            const bytes = contentsBytes(contents)
            const metadata = await this.#loadMetadata()
            const existing = metadata[parsed.relativePath]
            const mimeType = contents.mimeType ?? existing?.mimeType ?? mimeTypeOf(target.absolutePath)
            let salt = existing?.salt
            let revision = hashRevision(mimeType, salt, bytes)
            if (revision !== previous.revision && (existing?.used ?? []).includes(revision)) {
                salt = randomBytes(16).toString('hex')
                revision = hashRevision(mimeType, salt, bytes)
            }
            const directory = path.dirname(target.absolutePath)
            const temporaryPath = path.join(directory, `.${path.basename(target.absolutePath)}.${randomBytes(8).toString('hex')}.tmp`)

            try {
                await fs.writeFile(temporaryPath, bytes, { mode: FILE_MODE })
                await fs.rename(temporaryPath, target.absolutePath)
            } catch (error) {
                await fs.unlink(temporaryPath).catch(() => { })
                throw error
            }

            await this.#updateMetadata(entries => {
                entries[parsed.relativePath] = {
                    used: withUsed(existing?.used, revision),
                    ...(salt === undefined ? {} : { salt }),
                    ...(contents.mimeType === undefined
                        ? existing?.mimeType === undefined
                            ? {}
                            : { mimeType: existing.mimeType }
                        : { mimeType: contents.mimeType })
                }
            })

            const stats = await fs.stat(target.absolutePath)
            return {
                resource: this.#fileResource(parsed, mimeType, stats),
                revision,
                changes: [
                    {
                        uri: parsed.uri,
                        effect: 'updated',
                        previousRevision: previous.revision,
                        revision
                    }
                ]
            }
        })
    }

    async delete(uri: string, ifMatch: string): Promise<{ changes: ChangeEntry[] }> {
        this.#assertWritable(uri)
        const parsed = this.#parse(uri)
        return await this.#pathMutex.run(parsed.relativePath, async () => {
            const target = await this.#resolveExisting(parsed)
            if (target.stats.isDirectory()) throw new NotSupportedError(uri)

            const current = await this.#readFileState(target, parsed)
            if (current.revision !== ifMatch) {
                throw new RevisionMismatchError(uri, current.revision)
            }
            await fs.unlink(target.absolutePath)
            const existing = (await this.#loadMetadata())[parsed.relativePath]
            await this.#updateMetadata(metadata => {
                metadata[parsed.relativePath] = { used: withUsed(existing?.used, current.revision) }
            })
            return {
                changes: [
                    {
                        uri: parsed.uri,
                        effect: 'deleted',
                        previousRevision: current.revision
                    }
                ]
            }
        })
    }

    /** File bytes, or a directory listing only when `readDirectory` is used. */
    async read(
        uri: string
    ): Promise<{ text?: string; blob?: Uint8Array; mimeType?: string; revision?: string } | undefined> {
        const parsed = this.#parse(uri)
        const guide = this.#guideRead(parsed)
        if (guide !== undefined) return guide
        const target = await this.#resolveExisting(parsed)
        if (target.stats.isDirectory()) throw new NotSupportedError(uri)
        const state = await this.#readFileState(target, parsed)
        if (isTextualMimeType(state.mimeType)) {
            return { text: state.bytes.toString('utf8'), mimeType: state.mimeType, revision: state.revision }
        }
        return { blob: new Uint8Array(state.bytes), mimeType: state.mimeType, revision: state.revision }
    }

    async revisionOf(uri: string): Promise<string | undefined> {
        const parsed = this.#parse(uri)
        if (parsed.segments.length === 0 && this.#guide !== undefined) {
            return this.#guideRevision(this.#guide)
        }
        let target: ResolvedTarget
        try {
            target = await this.#resolveExisting(parsed)
        } catch (error) {
            if (error instanceof ResourceMissingError) return undefined
            throw error
        }
        if (target.stats.isDirectory()) {
            return await this.#directoryRevision(target.absolutePath)
        }
        return (await this.#readFileState(target, parsed)).revision
    }

    async readDirectory(
        uri: string,
        params: { cursor?: string }
    ): Promise<{ resources: Resource[]; nextCursor?: string } | undefined> {
        const parsed = this.#parse(uri)
        const target = await this.#resolveExisting(parsed)
        if (!target.stats.isDirectory()) throw new NotSupportedError(uri)

        const metadata = await this.#loadMetadata()
        const dirents = await this.#readDirents(target.absolutePath)
        const names = dirents
            .map(dirent => dirent.name)
            .filter(name => !(target.absolutePath === this.#root && name === META_FILE_NAME))
            .sort(compareNames)

        const afterCursor = params.cursor === undefined ? undefined : decodeCursor(params.cursor, uri)
        const remaining = afterCursor === undefined ? names : names.filter(name => compareNames(name, afterCursor) > 0)
        const page = remaining.slice(0, PAGE_SIZE)
        const resources: Resource[] = []
        for (const name of page) {
            const resource = await this.#childResource(target.absolutePath, name, metadata)
            if (resource !== undefined) resources.push(resource)
        }
        const last = page.at(-1)
        const nextCursor = remaining.length > PAGE_SIZE && last !== undefined ? Buffer.from(last, 'utf8').toString('base64') : undefined
        return nextCursor === undefined ? { resources } : { resources, nextCursor }
    }

    #assertWritable(uri: string): void {
        if (this.#readOnly) throw new NotSupportedError(uri)
    }

    #guideRevision(guide: string): string {
        return hashRevision(undefined, undefined, Buffer.from(guide, 'utf8'))
    }

    #guideStat(parsed: ParsedUri): StatOutcome | undefined {
        const guide = this.#guide
        if (guide === undefined || parsed.segments.length !== 0) return undefined
        return {
            resource: {
                uri: parsed.uri,
                name: 'README.md',
                size: Buffer.byteLength(guide),
                mimeType: GUIDE_MIME_TYPE
            },
            revision: this.#guideRevision(guide)
        }
    }

    #guideRead(parsed: ParsedUri): { text: string; mimeType: string; revision: string } | undefined {
        const guide = this.#guide
        if (guide === undefined || parsed.segments.length !== 0) return undefined
        return { text: guide, mimeType: GUIDE_MIME_TYPE, revision: this.#guideRevision(guide) }
    }

    #parse(raw: string): ParsedUri {
        let url: URL
        try {
            url = new URL(raw)
        } catch {
            throw new InvalidUriError(raw)
        }
        if (url.protocol !== this.#protocol) throw new InvalidUriError(raw)
        if (url.username !== '' || url.password !== '' || url.port !== '' || url.search !== '' || url.hash !== '') {
            throw new InvalidUriError(raw)
        }

        const rawSegments = rawParts(raw)
        for (const part of rawSegments) {
            let decoded: string
            try {
                decoded = decodeURIComponent(part)
            } catch {
                throw new InvalidUriError(raw)
            }
            if (decoded === '.' || decoded === '..') throw new InvalidUriError(raw)
        }

        const segments: string[] = []
        const push = (encoded: string): void => {
            let decoded: string
            try {
                decoded = decodeURIComponent(encoded)
            } catch {
                throw new InvalidUriError(raw)
            }
            if (
                decoded === '' ||
                decoded === '.' ||
                decoded === '..' ||
                decoded.includes('/') ||
                decoded.includes('\\') ||
                decoded.includes('\0')
            ) {
                throw new InvalidUriError(raw)
            }
            segments.push(decoded)
        }

        const separator = raw.indexOf('://')
        if (separator === -1) throw new InvalidUriError(raw)
        const rest = raw.slice(separator + 3)
        const slash = rest.indexOf('/')
        const authority = slash === -1 ? rest : rest.slice(0, slash)
        const pathPart = slash === -1 ? '' : rest.slice(slash + 1)

        if (authority !== '') push(authority)
        if (pathPart !== '') {
            for (const part of pathPart.split('/')) push(part)
        }

        if (segments.length === 1 && segments[0] === META_FILE_NAME) throw new InvalidUriError(raw)
        const relativePath = segments.join('/')
        return { uri: this.#canonicalUri(segments), segments, relativePath }
    }

    #canonicalUri(segments: string[]): string {
        return this.#uriBase + segments.map(encodeURIComponent).join('/')
    }

    async #resolveExisting(parsed: ParsedUri): Promise<ResolvedTarget> {
        if (parsed.segments.length === 0) {
            return { parsed, absolutePath: this.#root, stats: await fs.stat(this.#root) }
        }
        const absolutePath = path.join(this.#root, ...parsed.segments)
        const parent = path.dirname(absolutePath)
        let parentReal: string
        try {
            parentReal = await fs.realpath(parent)
        } catch (error) {
            if (isMissing(error)) throw new ResourceMissingError(parsed.uri)
            throw error
        }
        this.#assertInside(parentReal, parsed.uri)

        let candidate = path.join(parentReal, path.basename(absolutePath))
        let stats: Stats
        try {
            stats = await fs.lstat(candidate)
        } catch (error) {
            if (isMissing(error)) throw new ResourceMissingError(parsed.uri)
            throw error
        }
        if (stats.isSymbolicLink()) {
            try {
                candidate = await fs.realpath(candidate)
            } catch (error) {
                throw new ResourceMissingError(parsed.uri)
            }
            this.#assertInside(candidate, parsed.uri)
            stats = await fs.stat(candidate)
        }
        return { parsed, absolutePath: candidate, stats }
    }

    async #resolveForCreate(parsed: ParsedUri): Promise<string> {
        const absolutePath = path.join(this.#root, ...parsed.segments)
        const parent = path.dirname(absolutePath)
        let parentReal: string
        try {
            parentReal = await fs.realpath(parent)
        } catch (error) {
            if (isMissing(error)) throw new ResourceMissingError(parsed.uri)
            throw error
        }
        this.#assertInside(parentReal, parsed.uri)
        return path.join(parentReal, path.basename(absolutePath))
    }

    #assertInside(realPath: string, uri: string): void {
        const relative = path.relative(this.#root, realPath)
        if (relative.startsWith('..') || path.isAbsolute(relative)) throw new NotSupportedError(uri)
        if (realPath !== this.#root && !realPath.startsWith(this.#root + path.sep)) throw new NotSupportedError(uri)
    }

    async #statTarget(target: ResolvedTarget): Promise<StatOutcome> {
        const { parsed, absolutePath, stats } = target
        if (stats.isDirectory()) {
            const revision = await this.#directoryRevision(absolutePath)
            return {
                resource: {
                    uri: parsed.uri,
                    name: this.#nameOf(parsed),
                    mimeType: DIRECTORY_MIME_TYPE
                },
                revision
            }
        }
        const metadata = await this.#loadMetadata()
        const bytes = await fs.readFile(absolutePath)
        const mimeType = metadata[parsed.relativePath]?.mimeType ?? mimeTypeOf(absolutePath)
        return {
            resource: this.#fileResource(parsed, mimeType, stats),
            revision: hashRevision(mimeType, metadata[parsed.relativePath]?.salt, bytes)
        }
    }

    async #readFileState(
        target: ResolvedTarget,
        parsed: ParsedUri
    ): Promise<{ bytes: Buffer; mimeType: string; revision: string }> {
        const bytes = await fs.readFile(target.absolutePath)
        const metadata = await this.#loadMetadata()
        const entry = metadata[parsed.relativePath]
        const mimeType = entry?.mimeType ?? mimeTypeOf(target.absolutePath)
        return { bytes, mimeType, revision: hashRevision(mimeType, entry?.salt, bytes) }
    }

    #fileResource(parsed: ParsedUri, mimeType: string, stats: Stats): Resource {
        return {
            uri: parsed.uri,
            name: this.#nameOf(parsed),
            size: stats.size,
            mimeType,
            annotations: { lastModified: stats.mtime.toISOString() }
        }
    }

    #nameOf(parsed: ParsedUri): string {
        return parsed.segments.at(-1) ?? path.basename(this.#root)
    }

    async #readDirents(directory: string): Promise<Dirent[]> {
        return await fs.readdir(directory, { withFileTypes: true })
    }

    async #childResource(directory: string, name: string, metadata: MetadataMap): Promise<Resource | undefined> {
        let absolutePath = path.join(directory, name)
        const relativePath = toPosixRelative(this.#root, absolutePath)
        let stats: Stats
        try {
            stats = await fs.lstat(absolutePath)
            if (stats.isSymbolicLink()) {
                absolutePath = await fs.realpath(absolutePath)
                this.#assertInside(absolutePath, this.#canonicalUri(relativePath.split('/')))
                stats = await fs.stat(absolutePath)
            }
        } catch {
            return undefined
        }
        const parsed: ParsedUri = {
            uri: this.#canonicalUri(relativePath.split('/')),
            segments: relativePath.split('/'),
            relativePath
        }
        if (stats.isDirectory()) {
            return { uri: parsed.uri, name, mimeType: DIRECTORY_MIME_TYPE }
        }
        if (!stats.isFile()) return undefined
        const mimeType = metadata[relativePath]?.mimeType ?? mimeTypeOf(absolutePath)
        return {
            uri: parsed.uri,
            name,
            size: stats.size,
            mimeType,
            annotations: { lastModified: stats.mtime.toISOString() }
        }
    }

    /**
     * Revision over the directory's direct children: names, types, sizes and
     * mtimes. Cheap (one stat per child, no content reads, no subtree walk) and
     * changes when a child is added, removed, renamed or modified.
     */
    async #directoryRevision(directory: string): Promise<string> {
        let real: string
        try {
            real = await fs.realpath(directory)
        } catch {
            return hashRevision(DIRECTORY_MIME_TYPE, undefined, Buffer.alloc(0))
        }
        const names = (await this.#readDirents(real))
            .map(dirent => dirent.name)
            .filter(name => !(real === this.#root && name === META_FILE_NAME))
            .sort(compareNames)
        const hash = createHash('sha256')
        for (const name of names) {
            let stats: Stats
            try {
                const absolutePath = path.join(real, name)
                stats = await fs.lstat(absolutePath)
                if (stats.isSymbolicLink()) {
                    const resolved = await fs.realpath(absolutePath)
                    const relative = path.relative(this.#root, resolved)
                    if (relative.startsWith('..') || path.isAbsolute(relative)) continue
                    stats = await fs.stat(resolved)
                }
            } catch {
                continue
            }
            const kind = stats.isDirectory() ? 'd' : stats.isFile() ? 'f' : 'o'
            hash.update(name)
            hash.update('\0')
            hash.update(`${kind}\0${stats.isDirectory() ? 0 : stats.size}\0${stats.mtimeMs}\n`)
        }
        return `sha256:${hash.digest('hex')}`
    }

    async #loadMetadata(): Promise<MetadataMap> {
        const metadataPath = path.join(this.#root, META_FILE_NAME)
        let raw: string
        try {
            raw = await fs.readFile(metadataPath, 'utf8')
        } catch (error) {
            if (isMissing(error)) return {}
            throw error
        }
        let parsed: unknown
        try {
            parsed = JSON.parse(raw)
        } catch {
            return {}
        }
        if (typeof parsed !== 'object' || parsed === null) return {}
        const metadata: MetadataMap = {}
        for (const [key, value] of Object.entries(parsed)) {
            if (isMetadataEntry(value)) metadata[key] = value
        }
        return metadata
    }

    async #updateMetadata(mutate: (metadata: MetadataMap) => void): Promise<void> {
        await this.#metaMutex.run(META_FILE_NAME, async () => {
            const metadata = await this.#loadMetadata()
            mutate(metadata)
            const metadataPath = path.join(this.#root, META_FILE_NAME)
            const temporaryPath = path.join(this.#root, `${META_FILE_NAME}.${randomBytes(8).toString('hex')}.tmp`)
            try {
                await fs.writeFile(temporaryPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 })
                await fs.rename(temporaryPath, metadataPath)
            } catch (error) {
                await fs.unlink(temporaryPath).catch(() => { })
                throw error
            }
        })
    }
}

/** `localfs://a/b` only; the URI base may not carry a host, port, or query. */
function normalizeBase(base: string): string {
    let url: URL
    try {
        url = new URL(base)
    } catch {
        throw new TypeError(`Invalid URI base: ${base}`)
    }
    if (url.protocol === '') throw new TypeError(`Invalid URI base: ${base}`)
    if (url.hostname !== '' || url.username !== '' || url.password !== '' || url.port !== '' || url.search !== '' || url.hash !== '') {
        throw new TypeError(`URI base must name only a scheme and "//": ${base}`)
    }
    const normalized = `${url.protocol}//`
    if (!base.startsWith(normalized)) throw new TypeError(`URI base must be "${normalized}": ${base}`)
    return normalized
}

/** Every raw path component before URL normalisation, so `%2e%2e` is caught. */
function rawParts(raw: string): string[] {
    const separator = raw.indexOf('://')
    if (separator === -1) return []
    const rest = raw.slice(separator + 3)
    return rest.split('/').filter(part => part !== '')
}

function compareNames(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0
}

function decodeCursor(cursor: string, uri: string): string {
    if (cursor === '') throw new NotSupportedError(uri)
    const decoded = Buffer.from(cursor, 'base64').toString('utf8')
    if (decoded === '') throw new NotSupportedError(uri)
    return decoded
}

function toPosixRelative(root: string, absolutePath: string): string {
    return path.relative(root, absolutePath).split(path.sep).join('/')
}
