import { Buffer } from 'node:buffer'
import { createHash, randomBytes } from 'node:crypto'
import { TextDecoder } from 'node:util'

import { DIRECTORY_MIME_TYPE, RESOURCE_REVISION_META_KEY, type ChangeEntry, type Resource } from '@modelcontextprotocol/ext-fs'
import { isTextualMimeType, mimeTypeOf } from '@modelcontextprotocol/ext-fs-nodefs'
import {
    AlreadyExistsError,
    InvalidUriError,
    NotSupportedError,
    OperationFailedError,
    ResourceMissingError,
    RevisionMismatchError,
    type ResourceContentsInput,
    type ResourceStore,
    type StatOutcome,
    type WriteOutcome
} from '@modelcontextprotocol/ext-fs/server'

import {
    ssh2SftpConnector,
    type SftpConnectInput,
    type SftpConnector,
    type SftpConnection,
    type SftpEntry,
    type SftpStats
} from './connector.js'
import { sftpGuide } from './guide.js'

const DEFAULT_PORT = 22
const PAGE_SIZE = 100
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/
const GUIDE_URI = 'sftp://'
const decoder = new TextDecoder()

export interface SftpStoreOptions {
    /** Opens connections; defaults to {@linkcode ssh2SftpConnector}. */
    connector?: SftpConnector
    /** Refuse remote-file create, update and delete. Mounting stays available. */
    readOnly?: boolean
    /** How-to document for `sftp://`; defaults to {@linkcode sftpGuide}. */
    guide?: string
}

interface ParsedUri {
    /** Canonical resource URI. */
    uri: string
    /** Canonical mount URI: `sftp://<user>@<host>[:<port>]/`. */
    mountUri: string
    /** Decoded path segments below the mount; empty for the mount root. */
    segments: string[]
    /** Remote absolute path: `'/' + segments.join('/')`, or `/` for the root. */
    remotePath: string
    host: string
    port: number
    username: string
}

interface Mount {
    uri: string
    name: string
    revision: string
    connection: SftpConnection
}

type RevisionFields = Pick<SftpStats, 'size' | 'modifyTime' | 'isDirectory'>

interface RevisionOverride {
    signature: string
    revision: string
}

/**
 * The metadata a revision is derived from. It excludes mode because a `list`
 * entry carries none, so a stat revision and a listing revision agree.
 */
function signatureOf(stats: RevisionFields): string {
    return `${stats.size}\0${stats.modifyTime}\0${stats.isDirectory}`
}

/** Revision over the fields `stat` and `list` share; content is never read for it. */
function revisionOfStats(stats: RevisionFields): string {
    return `sha256:${createHash('sha256').update(signatureOf(stats)).digest('hex')}`
}

function decodeSegment(raw: string, uri: string): string {
    if (raw === '') throw new InvalidUriError(uri)
    if (/%(?![0-9A-Fa-f]{2})/.test(raw)) throw new InvalidUriError(uri)
    let decoded: string
    try {
        decoded = decodeURIComponent(raw)
    } catch {
        throw new InvalidUriError(uri)
    }
    if (decoded === '.' || decoded === '..') throw new InvalidUriError(uri)
    if (decoded.includes('/') || decoded.includes('\\')) throw new InvalidUriError(uri)
    if (CONTROL_CHARACTERS.test(decoded)) throw new InvalidUriError(uri)
    return decoded
}

/** The URI's raw path, before WHATWG URL folds dot segments away. */
function rawPathOf(uri: string): string {
    const schemeEnd = uri.indexOf('://')
    if (schemeEnd === -1) return ''
    const pathStart = uri.indexOf('/', schemeEnd + 3)
    return pathStart === -1 ? '' : uri.slice(pathStart)
}

function rawSegmentsOf(rawPath: string): string[] {
    if (rawPath === '' || rawPath === '/') return []
    if (!rawPath.startsWith('/')) return [rawPath]
    const segments = rawPath.slice(1).split('/')
    // A directory URI may carry one trailing slash; the canonical URI never does.
    if (segments.at(-1) === '') segments.pop()
    return segments
}

function decodeUsername(encoded: string): string {
    try {
        return decodeURIComponent(encoded)
    } catch {
        return encoded
    }
}

function parseUri(uri: string): ParsedUri {
    let url: URL
    try {
        url = new URL(uri)
    } catch {
        throw new InvalidUriError(uri)
    }
    if (url.protocol !== 'sftp:') throw new InvalidUriError(uri)
    if (url.username === '' || url.hostname === '') throw new InvalidUriError(uri)
    if (url.password !== '' || url.search !== '' || url.hash !== '') throw new InvalidUriError(uri)

    const segments = rawSegmentsOf(rawPathOf(uri)).map(raw => decodeSegment(raw, uri))
    const portSuffix = url.port === '' || url.port === String(DEFAULT_PORT) ? '' : `:${url.port}`
    const mountUri = `sftp://${url.username}@${url.hostname}${portSuffix}/`
    return {
        uri: segments.length === 0 ? mountUri : mountUri + segments.map(encodeURIComponent).join('/'),
        mountUri,
        segments,
        remotePath: segments.length === 0 ? '/' : `/${segments.join('/')}`,
        host: url.hostname,
        port: url.port === '' ? DEFAULT_PORT : Number(url.port),
        username: decodeUsername(url.username)
    }
}

function mountName(parsed: ParsedUri): string {
    const portSuffix = parsed.port === DEFAULT_PORT ? '' : `:${parsed.port}`
    return `${parsed.username}@${parsed.host}${portSuffix}`
}

function mountResource(mount: Mount): Resource {
    return { uri: mount.uri, name: mount.name, mimeType: DIRECTORY_MIME_TYPE }
}

function resourceOf(parsed: ParsedUri, stats: SftpStats): Resource {
    const name = parsed.segments.at(-1) ?? parsed.host
    if (stats.isDirectory) return { uri: parsed.uri, name, mimeType: DIRECTORY_MIME_TYPE }
    return {
        uri: parsed.uri,
        name,
        mimeType: mimeTypeOf(name),
        size: stats.size,
        annotations: { lastModified: new Date(stats.modifyTime).toISOString() }
    }
}

function isMissingError(error: unknown): boolean {
    const code = (error as { code?: unknown } | null)?.code
    if (code === 2 || code === 'ENOENT') return true
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
    return /no such file/i.test(message)
}

function remoteFailure(uri: string, error: unknown): Error {
    if (isMissingError(error)) return new ResourceMissingError(uri)
    const message = error instanceof Error ? error.message : String(error)
    return new OperationFailedError(uri, `SFTP operation failed for ${uri}: ${message}`, { cause: error })
}

function compareNames(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0
}

/** Both spellings of the virtual root document, before URI parsing rejects them. */
function isGuideUri(uri: string): boolean {
    return uri === GUIDE_URI || uri === `${GUIDE_URI}/`
}

/** Pages name-sorted entries; shared by remote listings and the mount list. */
function pageOf<T extends { name: string }>(
    sorted: T[],
    cursor: string | undefined
): { page: T[]; nextCursor?: string } {
    const decoded = cursor === undefined ? undefined : Buffer.from(cursor, 'base64').toString('utf8')
    let start = 0
    if (decoded !== undefined) {
        const index = sorted.findIndex(item => compareNames(item.name, decoded) > 0)
        start = index === -1 ? sorted.length : index
    }
    const page = sorted.slice(start, start + PAGE_SIZE)
    const more = start + PAGE_SIZE < sorted.length
    const nextCursor =
        more && page.length > 0 ? Buffer.from(page[page.length - 1]!.name, 'utf8').toString('base64') : undefined
    return { page, nextCursor }
}

function hasCredentials(argumentsRecord: Record<string, unknown>): boolean {
    const password = argumentsRecord.password
    if (typeof password === 'string' && password.length > 0) return true
    const privateKey = argumentsRecord.privateKey
    if (typeof privateKey === 'string' && privateKey.length > 0) return true
    if (privateKey instanceof Uint8Array && privateKey.length > 0) return true
    const agent = argumentsRecord.agent
    return typeof agent === 'string' && agent.length > 0
}

function connectionArguments(
    uri: string,
    params: Readonly<Record<string, unknown>> | undefined
): Record<string, unknown> {
    const candidate = params?.arguments
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
        throw new OperationFailedError(uri, `Creating a mount at ${uri} requires connection arguments`)
    }
    const argumentsRecord = candidate as Record<string, unknown>
    if (!hasCredentials(argumentsRecord)) {
        throw new OperationFailedError(
            uri,
            `Creating a mount at ${uri} requires one of password, privateKey or agent in its arguments`
        )
    }
    return argumentsRecord
}

/**
 * The `## Mounted servers` section of the live guide. Each mount shows its
 * canonical URI and concrete navigation/read examples; with none mounted it
 * repeats the create call shape instead.
 */
function mountedServersGuide(mounts: Mount[]): string {
    if (mounts.length === 0) {
        return `## Mounted servers

No mounts yet. Create an SFTP mount with \`resources/create\` at its authority root; \`contents\` is ignored and \`params.arguments\` carries the connection credentials:

\`\`\`json
{
  "method": "resources/create",
  "params": {
    "uri": "sftp://user@example.com/",
    "contents": { "text": "" },
    "arguments": { "password": "s3cret" }
  }
}
\`\`\`

Re-read this document after the mount succeeds to see the mount and its navigation examples.`
    }
    const examples = mounts.map(
        mount =>
            `- \`${mount.uri}\` — \`resources/directory/read\` on \`${mount.uri}\` lists remote \`/\`; \`resources/directory/read\` on \`${mount.uri}a/\` lists remote \`/a\`; \`resources/stat\` and \`resources/read\` on \`${mount.uri}a/b.md\` address remote \`/a/b.md\`.`
    )
    return `## Mounted servers

These mounts are live in this process; this section is regenerated whenever a mount is created or deleted.

${examples.join('\n')}`
}

/**
 * A {@linkcode ResourceStore} over runtime-mounted SFTP servers. The URI
 * authority names the mount and the path below it is the remote absolute
 * path: `sftp://<user>@<host>[:<port>]/dir/a.md` is `/dir/a.md` on that
 * server. Mounts live in memory for the life of the store.
 *
 * Revisions come from `stat` metadata (size, modify time, directory flag), so
 * a write compares against the state the client last saw. A successful write
 * also mints a fresh random revision held in an in-process override, so a
 * same-size, same-timestamp rewrite is still detectable. There is no
 * cross-network compare-and-swap: writes and deletes are serialized per remote
 * path inside this process only.
 */
export class SftpStore implements ResourceStore {
    readonly #connector: SftpConnector
    readonly #readOnly: boolean
    readonly #baseGuide: string
    readonly #mounts = new Map<string, Mount>()
    readonly #overrides = new Map<string, RevisionOverride>()
    readonly #tails = new Map<string, Promise<void>>()

    constructor(options: SftpStoreOptions = {}) {
        this.#connector = options.connector ?? ssh2SftpConnector
        this.#readOnly = options.readOnly ?? false
        this.#baseGuide = options.guide ?? sftpGuide(this.#readOnly)
    }

    /**
     * The live `sftp://` document: the base how-to plus a `## Mounted servers`
     * section generated from the current mounts. Re-reading it after a mount
     * changes therefore changes its content and revision.
     */
    guideText(): string {
        const mounts = [...this.#mounts.values()].sort((left, right) => compareNames(left.uri, right.uri))
        return `${this.#baseGuide.trimEnd()}\n\n${mountedServersGuide(mounts)}\n`
    }

    /** The virtual `sftp://` how-to document, for `resources/list`. */
    guideResource(): Resource {
        return this.#guideDocument().resource
    }

    /** The guide text, its revision and root resource, computed fresh each call. */
    #guideDocument(): { text: string; revision: string; resource: Resource } {
        const text = this.guideText()
        const revision = `sha256:${createHash('sha256').update(text).digest('hex')}`
        return {
            text,
            revision,
            resource: {
                uri: GUIDE_URI,
                name: 'README.md',
                mimeType: 'text/markdown',
                size: Buffer.byteLength(text),
                _meta: { [RESOURCE_REVISION_META_KEY]: revision }
            }
        }
    }

    /** Mount resources for `resources/list`; the mount revision travels in `_meta`. */
    mounts(): Resource[] {
        return [...this.#mounts.values()].map(mount => ({
            ...mountResource(mount),
            _meta: { [RESOURCE_REVISION_META_KEY]: mount.revision }
        }))
    }

    async stat(uri: string): Promise<StatOutcome> {
        if (isGuideUri(uri)) {
            const guide = this.#guideDocument()
            return { resource: guide.resource, revision: guide.revision }
        }
        const parsed = parseUri(uri)
        const mount = this.#mountOf(parsed)
        if (parsed.segments.length === 0) {
            return { resource: mountResource(mount), revision: mount.revision }
        }
        const stats = await this.#statRemote(mount, parsed)
        return { resource: resourceOf(parsed, stats), revision: this.#revisionFor(mount, parsed.remotePath, stats) }
    }

    async create(
        uri: string,
        contents: ResourceContentsInput,
        params?: Readonly<Record<string, unknown>>
    ): Promise<WriteOutcome> {
        const parsed = parseUri(uri)
        if (parsed.segments.length === 0) {
            return await this.#serialize(parsed.mountUri, () => this.#createMount(parsed, params))
        }

        this.#assertWritable(parsed.uri)
        const mount = this.#mountOf(parsed)
        return await this.#serialize(parsed.remotePath, async () => {
            const existing = await this.#statOrUndefined(mount, parsed)
            if (existing !== undefined) {
                throw new AlreadyExistsError(parsed.uri, this.#revisionFor(mount, parsed.remotePath, existing))
            }
            const bytes = 'text' in contents ? Buffer.from(contents.text, 'utf8') : contents.blob
            await this.#remote(parsed.uri, () => mount.connection.put(bytes, parsed.remotePath))
            return await this.#writeOutcome(parsed, mount, 'created')
        })
    }

    async update(uri: string, contents: ResourceContentsInput, ifMatch: string): Promise<WriteOutcome> {
        const parsed = parseUri(uri)
        if (parsed.segments.length === 0) throw new NotSupportedError(parsed.uri)

        this.#assertWritable(parsed.uri)
        const mount = this.#mountOf(parsed)
        return await this.#serialize(parsed.remotePath, async () => {
            const stats = await this.#statRemote(mount, parsed)
            if (stats.isDirectory) throw new NotSupportedError(parsed.uri)
            const current = this.#revisionFor(mount, parsed.remotePath, stats)
            if (current !== ifMatch) throw new RevisionMismatchError(parsed.uri, current)
            const bytes = 'text' in contents ? Buffer.from(contents.text, 'utf8') : contents.blob
            await this.#remote(parsed.uri, () => mount.connection.put(bytes, parsed.remotePath))
            return await this.#writeOutcome(parsed, mount, 'updated', current)
        })
    }

    async delete(uri: string, ifMatch: string): Promise<{ changes: ChangeEntry[] }> {
        const parsed = parseUri(uri)
        if (parsed.segments.length === 0) {
            return await this.#serialize(parsed.mountUri, () => this.#deleteMount(parsed, ifMatch))
        }

        this.#assertWritable(parsed.uri)
        const mount = this.#mountOf(parsed)
        return await this.#serialize(parsed.remotePath, async () => {
            const stats = await this.#statRemote(mount, parsed)
            const current = this.#revisionFor(mount, parsed.remotePath, stats)
            if (current !== ifMatch) throw new RevisionMismatchError(parsed.uri, current)
            if (stats.isDirectory) throw new NotSupportedError(parsed.uri)
            await this.#remote(parsed.uri, () => mount.connection.delete(parsed.remotePath))
            this.#overrides.delete(`${mount.uri}${parsed.remotePath}`)
            return { changes: [{ uri: parsed.uri, effect: 'deleted', previousRevision: current }] }
        })
    }

    async read(
        uri: string
    ): Promise<{ text?: string; blob?: Uint8Array; mimeType?: string; revision?: string } | undefined> {
        if (isGuideUri(uri)) {
            const guide = this.#guideDocument()
            return { text: guide.text, mimeType: 'text/markdown', revision: guide.revision }
        }
        const parsed = parseUri(uri)
        const mount = this.#mountOf(parsed)
        if (parsed.segments.length === 0) throw new NotSupportedError(parsed.uri)

        const stats = await this.#statRemote(mount, parsed)
        if (stats.isDirectory) throw new NotSupportedError(parsed.uri)
        const bytes = await this.#remote(parsed.uri, () => mount.connection.get(parsed.remotePath))
        const mimeType = mimeTypeOf(parsed.segments.at(-1) ?? '')
        const revision = this.#revisionFor(mount, parsed.remotePath, stats)
        return isTextualMimeType(mimeType)
            ? { text: decoder.decode(bytes), mimeType, revision }
            : { blob: bytes, mimeType, revision }
    }

    async readDirectory(
        uri: string,
        params: { cursor?: string } = {}
    ): Promise<{ resources: Resource[]; nextCursor?: string } | undefined> {
        if (isGuideUri(uri)) {
            const sorted = this.mounts().sort((left, right) => compareNames(left.name, right.name))
            const { page, nextCursor } = pageOf(sorted, params.cursor)
            return { resources: page, ...(nextCursor === undefined ? {} : { nextCursor }) }
        }
        const parsed = parseUri(uri)
        const mount = this.#mountOf(parsed)
        if (parsed.segments.length > 0) {
            const stats = await this.#statRemote(mount, parsed)
            if (!stats.isDirectory) throw new NotSupportedError(parsed.uri)
        }

        const entries = await this.#remote(parsed.uri, () => mount.connection.list(parsed.remotePath))
        const sorted = entries
            .filter(entry => entry.name !== '.' && entry.name !== '..')
            .sort((left, right) => compareNames(left.name, right.name))
        const { page, nextCursor } = pageOf(sorted, params.cursor)
        return {
            resources: page.map(entry => this.#childResource(mount, parsed, entry)),
            ...(nextCursor === undefined ? {} : { nextCursor })
        }
    }

    #childResource(mount: Mount, directory: ParsedUri, entry: SftpEntry): Resource {
        const uri = directory.mountUri + [...directory.segments, entry.name].map(encodeURIComponent).join('/')
        if (entry.type === 'd') return { uri, name: entry.name, mimeType: DIRECTORY_MIME_TYPE }
        const remotePath = directory.remotePath === '/' ? `/${entry.name}` : `${directory.remotePath}/${entry.name}`
        return {
            uri,
            name: entry.name,
            mimeType: mimeTypeOf(entry.name),
            size: entry.size,
            annotations: { lastModified: new Date(entry.modifyTime).toISOString() },
            _meta: {
                [RESOURCE_REVISION_META_KEY]: this.#revisionFor(mount, remotePath, {
                    size: entry.size,
                    modifyTime: entry.modifyTime,
                    isDirectory: false
                })
            }
        }
    }

    /** The minted revision while the metadata signature still matches, else the metadata hash. */
    #revisionFor(mount: Mount, remotePath: string, stats: RevisionFields): string {
        const override = this.#overrides.get(`${mount.uri}${remotePath}`)
        return override !== undefined && override.signature === signatureOf(stats)
            ? override.revision
            : revisionOfStats(stats)
    }

    /** Mints a fresh revision for a completed write and remembers it until the metadata changes. */
    #recordRevision(mount: Mount, remotePath: string, stats: RevisionFields): string {
        const revision = `sha256:${randomBytes(32).toString('hex')}`
        this.#overrides.set(`${mount.uri}${remotePath}`, { signature: signatureOf(stats), revision })
        return revision
    }

    #assertWritable(uri: string): void {
        if (this.#readOnly) throw new NotSupportedError(uri)
    }

    #mountOf(parsed: ParsedUri): Mount {
        const mount = this.#mounts.get(parsed.mountUri)
        if (mount === undefined) throw new ResourceMissingError(parsed.uri)
        return mount
    }

    /** Serializes writes and deletes per remote path inside this process. */
    #serialize<T>(key: string, work: () => Promise<T> | T): Promise<T> {
        const previous = this.#tails.get(key) ?? Promise.resolve()
        const next = previous.then(work, work)
        const tail = next.then(
            () => undefined,
            () => undefined
        )
        this.#tails.set(key, tail)
        void tail.then(() => {
            if (this.#tails.get(key) === tail) this.#tails.delete(key)
        })
        return next
    }

    async #remote<T>(uri: string, work: () => Promise<T>): Promise<T> {
        try {
            return await work()
        } catch (error) {
            throw remoteFailure(uri, error)
        }
    }

    async #statRemote(mount: Mount, parsed: ParsedUri): Promise<SftpStats> {
        return await this.#remote(parsed.uri, () => mount.connection.stat(parsed.remotePath))
    }

    async #statOrUndefined(mount: Mount, parsed: ParsedUri): Promise<SftpStats | undefined> {
        try {
            return await mount.connection.stat(parsed.remotePath)
        } catch (error) {
            if (isMissingError(error)) return undefined
            throw remoteFailure(parsed.uri, error)
        }
    }

    async #createMount(parsed: ParsedUri, params?: Readonly<Record<string, unknown>>): Promise<WriteOutcome> {
        const existing = this.#mounts.get(parsed.mountUri)
        if (existing !== undefined) throw new AlreadyExistsError(parsed.uri, existing.revision)

        const argumentsRecord = connectionArguments(parsed.uri, params)
        // ssh2 wants a bare IPv6 address; the canonical mount URI keeps its brackets.
        const host =
            parsed.host.startsWith('[') && parsed.host.endsWith(']') ? parsed.host.slice(1, -1) : parsed.host
        const input = {
            ...argumentsRecord,
            host,
            port: parsed.port,
            username: parsed.username
        } as SftpConnectInput
        let connection: SftpConnection
        try {
            connection = await this.#connector(input)
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            throw new OperationFailedError(parsed.uri, `Failed to connect to ${mountName(parsed)}: ${message}`, {
                cause: error
            })
        }

        const revision = `sha256:${randomBytes(32).toString('hex')}`
        const mount: Mount = { uri: parsed.mountUri, name: mountName(parsed), revision, connection }
        this.#mounts.set(parsed.mountUri, mount)
        return {
            resource: mountResource(mount),
            revision,
            changes: [{ uri: parsed.uri, effect: 'created', revision }]
        }
    }

    async #deleteMount(parsed: ParsedUri, ifMatch: string): Promise<{ changes: ChangeEntry[] }> {
        const mount = this.#mountOf(parsed)
        if (mount.revision !== ifMatch) throw new RevisionMismatchError(parsed.uri, mount.revision)
        try {
            await mount.connection.end()
        } catch {
            // Closing is best effort: the mount is gone either way.
        }
        this.#mounts.delete(parsed.mountUri)
        for (const key of this.#overrides.keys()) {
            if (key.startsWith(mount.uri)) this.#overrides.delete(key)
        }
        return { changes: [{ uri: parsed.uri, effect: 'deleted', previousRevision: mount.revision }] }
    }

    async #writeOutcome(
        parsed: ParsedUri,
        mount: Mount,
        effect: 'created' | 'updated',
        previousRevision?: string
    ): Promise<WriteOutcome> {
        const stats = await this.#statRemote(mount, parsed)
        const revision = this.#recordRevision(mount, parsed.remotePath, stats)
        const change: ChangeEntry =
            effect === 'created'
                ? { uri: parsed.uri, effect, revision }
                : { uri: parsed.uri, effect, previousRevision, revision }
        return { resource: resourceOf(parsed, stats), revision, changes: [change] }
    }
}
