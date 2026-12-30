import { Buffer } from 'node:buffer'

import { DIRECTORY_MIME_TYPE, RESOURCE_REVISION_META_KEY } from '@modelcontextprotocol/ext-fs'
import {
    AlreadyExistsError,
    InvalidUriError,
    NotSupportedError,
    OperationFailedError,
    ResourceMissingError,
    RevisionMismatchError
} from '@modelcontextprotocol/ext-fs/server'
import { describe, expect, it } from 'vitest'

import {
    SftpStore,
    type SftpConnectInput,
    type SftpConnector,
    type SftpConnection,
    type SftpEntry,
    type SftpStats
} from '../src/index.js'

const MOUNT_URI = 'sftp://u@h:2222/'
const PLAIN_MOUNT_URI = 'sftp://u@h/'
const REVISION_KEY = RESOURCE_REVISION_META_KEY

interface FakeNode {
    bytes?: Buffer
    stats: SftpStats
}

const missingWithCode = (code: number | string) => (): unknown =>
    Object.assign(new Error('No such file'), { code })

/**
 * In-memory stand-in for an SFTP server. Files and directories live in one
 * `path -> node` map; `list` derives the direct children of a directory.
 */
class FakeSftp {
    readonly nodes = new Map<string, FakeNode>()
    readonly connectOptions: SftpConnectInput[] = []
    readonly statsAsked: string[] = []
    readonly lists: string[] = []
    readonly puts: Array<{ path: string; bytes: Buffer }> = []
    readonly deletes: string[] = []
    readonly ends: number[] = []
    connectError: Error | undefined
    operationError: Error | undefined
    endError: Error | undefined
    /** Keep the old size and modifyTime when `put` overwrites a file. */
    preservePutMetadata = false
    missingError: () => unknown = missingWithCode(2)
    #clock = 1_700_000_000_000
    #connections = 0

    constructor() {
        this.directory('/')
    }

    directory(path: string): this {
        this.nodes.set(path, { stats: this.#directoryStats() })
        return this
    }

    file(path: string, contents: string | Uint8Array, modifyTime?: number): this {
        const bytes = Buffer.from(contents)
        this.nodes.set(path, {
            bytes,
            stats: {
                size: bytes.length,
                modifyTime: modifyTime ?? this.#nextTime(),
                mode: 0o644,
                isDirectory: false
            }
        })
        return this
    }

    modifyTimeOf(path: string): number {
        const node = this.nodes.get(path)
        if (node === undefined) throw new Error(`no fake node at ${path}`)
        return node.stats.modifyTime
    }

    bytesOf(path: string): Buffer | undefined {
        return this.nodes.get(path)?.bytes
    }

    connector(): SftpConnector {
        return async options => {
            this.connectOptions.push(options)
            if (this.connectError !== undefined) throw this.connectError
            const connectionId = ++this.#connections
            const connection: SftpConnection = {
                stat: async path => {
                    this.#fail()
                    this.statsAsked.push(path)
                    const node = this.nodes.get(path)
                    if (node === undefined) throw this.missingError()
                    return node.stats
                },
                list: async path => {
                    this.#fail()
                    this.lists.push(path)
                    const prefix = path === '/' ? '/' : `${path}/`
                    const entries: SftpEntry[] = [
                        { name: '.', type: 'd', size: 0, modifyTime: 0 },
                        { name: '..', type: 'd', size: 0, modifyTime: 0 }
                    ]
                    for (const [nodePath, node] of this.nodes) {
                        if (!nodePath.startsWith(prefix)) continue
                        const name = nodePath.slice(prefix.length)
                        if (name === '' || name.includes('/')) continue
                        entries.push({
                            name,
                            type: node.stats.isDirectory ? 'd' : '-',
                            size: node.stats.size,
                            modifyTime: node.stats.modifyTime
                        })
                    }
                    return entries
                },
                get: async path => {
                    this.#fail()
                    const node = this.nodes.get(path)
                    if (node === undefined) throw this.missingError()
                    if (node.bytes === undefined) throw new Error('Is a directory')
                    return node.bytes
                },
                put: async (data, path) => {
                    this.#fail()
                    this.puts.push({ path, bytes: Buffer.from(data) })
                    const previous = this.nodes.get(path)
                    const stats =
                        previous !== undefined && this.preservePutMetadata
                            ? previous.stats
                            : { size: data.length, modifyTime: this.#nextTime(), mode: 0o644, isDirectory: false }
                    this.nodes.set(path, { bytes: Buffer.from(data), stats })
                },
                delete: async path => {
                    this.#fail()
                    if (!this.nodes.has(path)) throw this.missingError()
                    this.nodes.delete(path)
                    this.deletes.push(path)
                },
                end: async () => {
                    if (this.endError !== undefined) throw this.endError
                    this.ends.push(connectionId)
                }
            }
            return connection
        }
    }

    #fail(): void {
        if (this.operationError !== undefined) throw this.operationError
    }

    #nextTime(): number {
        this.#clock += 1_000
        return this.#clock
    }

    #directoryStats(): SftpStats {
        return { size: 0, modifyTime: this.#nextTime(), mode: 0o755, isDirectory: true }
    }
}

function createStore(options: { readOnly?: boolean } = {}): { server: FakeSftp; store: SftpStore } {
    const server = new FakeSftp()
    return { server, store: new SftpStore({ connector: server.connector(), ...options }) }
}

async function mount(
    store: SftpStore,
    uri = MOUNT_URI,
    args: Record<string, unknown> = { password: 'secret' }
) {
    return await store.create(uri, { text: '' }, { arguments: args })
}

describe('mount creation', () => {
    it('connects with the URI authority and the request arguments', async () => {
        const { server, store } = createStore()

        const created = await mount(store, MOUNT_URI, {
            password: 'secret',
            readyTimeout: 5_000,
            host: 'ignored',
            port: 1,
            username: 'ignored'
        })

        expect(server.connectOptions).toEqual([
            { password: 'secret', readyTimeout: 5_000, host: 'h', port: 2222, username: 'u' }
        ])
        expect(created.resource).toEqual({
            uri: MOUNT_URI,
            name: 'u@h:2222',
            mimeType: DIRECTORY_MIME_TYPE
        })
        expect(created.revision).toMatch(/^sha256:[0-9a-f]{64}$/)
        expect(created.changes).toEqual([{ uri: MOUNT_URI, effect: 'created', revision: created.revision }])
        expect(store.mounts()).toEqual([
            {
                uri: MOUNT_URI,
                name: 'u@h:2222',
                mimeType: DIRECTORY_MIME_TYPE,
                _meta: { [REVISION_KEY]: created.revision }
            }
        ])
        await expect(store.stat(MOUNT_URI)).resolves.toEqual({
            resource: { uri: MOUNT_URI, name: 'u@h:2222', mimeType: DIRECTORY_MIME_TYPE },
            revision: created.revision
        })
    })

    it('accepts privateKey and agent credentials and canonicalizes the mount URI', async () => {
        const { server, store } = createStore()
        const key = Buffer.from('private key')

        const withKey = await mount(store, 'sftp://a@h', { privateKey: key })
        expect(withKey.resource).toMatchObject({ uri: 'sftp://a@h/', name: 'a@h' })
        const withAgent = await mount(store, 'sftp://b@h/', { agent: '/tmp/agent.sock' })
        expect(withAgent.resource).toMatchObject({ uri: 'sftp://b@h/', name: 'b@h' })
        expect(server.connectOptions[0]).toMatchObject({ username: 'a', privateKey: key, host: 'h', port: 22 })
        expect(server.connectOptions[1]).toMatchObject({ username: 'b', agent: '/tmp/agent.sock' })
        expect(store.mounts().map(resource => resource.uri)).toEqual(['sftp://a@h/', 'sftp://b@h/'])
    })

    it('keeps IPv6 brackets in the mount URI but connects with the bare address', async () => {
        const { server, store } = createStore()

        const created = await mount(store, 'sftp://u@[::1]:2222/')

        expect(created.resource).toMatchObject({ uri: 'sftp://u@[::1]:2222/', name: 'u@[::1]:2222' })
        expect(server.connectOptions[0]).toMatchObject({ host: '::1', port: 2222, username: 'u' })
    })

    it('rejects a duplicate mount with the current revision', async () => {
        const { server, store } = createStore()
        const first = await mount(store, PLAIN_MOUNT_URI)

        const error = await store
            .create('sftp://u@h:22/', { text: '' }, { arguments: { password: 'other' } })
            .catch(caught => caught)

        expect(error).toBeInstanceOf(AlreadyExistsError)
        expect(error).toMatchObject({ uri: PLAIN_MOUNT_URI, currentRevision: first.revision })
        expect(server.connectOptions).toHaveLength(1)
    })

    it('rejects missing or invalid arguments without connecting', async () => {
        const { server, store } = createStore()
        const invalid: Array<Readonly<Record<string, unknown>> | undefined> = [
            undefined,
            {},
            { arguments: undefined },
            { arguments: null },
            { arguments: [] },
            { arguments: 'password' },
            { arguments: {} },
            { arguments: { password: '' } },
            { arguments: { privateKey: '' } },
            { arguments: { agent: '' } },
            { arguments: { password: 42 } }
        ]

        for (const params of invalid) {
            await expect(store.create(MOUNT_URI, { text: '' }, params)).rejects.toBeInstanceOf(OperationFailedError)
        }
        expect(server.connectOptions).toEqual([])
        expect(store.mounts()).toEqual([])
    })

    it('reports connector failures without registering a mount', async () => {
        const { server, store } = createStore()
        const failure = new Error('authentication failed')
        server.connectError = failure

        const error = await mount(store, MOUNT_URI, { password: 'hunter2' }).catch(caught => caught)

        expect(error).toBeInstanceOf(OperationFailedError)
        expect(error.message).toContain('authentication failed')
        expect(error.message).not.toContain('hunter2')
        expect(error.cause).toBe(failure)
        expect(store.mounts()).toEqual([])
    })

    it('serializes concurrent mount creates for one authority', async () => {
        const { server, store } = createStore()

        const results = await Promise.allSettled([
            mount(store, MOUNT_URI),
            mount(store, 'sftp://u@h:2222')
        ])

        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
        const rejected = results.find(result => result.status === 'rejected')
        expect(rejected?.status).toBe('rejected')
        if (rejected?.status === 'rejected') expect(rejected.reason).toBeInstanceOf(AlreadyExistsError)
        expect(server.connectOptions).toHaveLength(1)
        expect(store.mounts()).toHaveLength(1)
    })
})

describe('remote files', () => {
    it('maps canonical URIs to remote absolute paths with mime, size and revision', async () => {
        const server = new FakeSftp().directory('/dir').file('/dir/a.md', '# hi', 1_700_000_000_000)
        const store = new SftpStore({ connector: server.connector() })
        await mount(store, PLAIN_MOUNT_URI)

        const outcome = await store.stat('sftp://u@h:22/dir/a.md')

        expect(server.statsAsked).toContain('/dir/a.md')
        expect(outcome.resource).toEqual({
            uri: 'sftp://u@h/dir/a.md',
            name: 'a.md',
            mimeType: 'text/markdown',
            size: 4,
            annotations: { lastModified: new Date(1_700_000_000_000).toISOString() }
        })
        expect(outcome.revision).toMatch(/^sha256:[0-9a-f]{64}$/)
    })

    it('reads textual files as text and binary files as blobs with the stat revision', async () => {
        const server = new FakeSftp()
            .directory('/notes')
            .file('/notes/a.md', '# hi\n', 1_700_000_000_000)
            .directory('/assets')
            .file('/assets/pic.png', Buffer.from([1, 2, 3, 4]), 1_700_000_100_000)
        const store = new SftpStore({ connector: server.connector() })
        await mount(store, PLAIN_MOUNT_URI)

        const textStat = await store.stat('sftp://u@h/notes/a.md')
        const text = await store.read('sftp://u@h/notes/a.md')
        expect(text).toEqual({ text: '# hi\n', mimeType: 'text/markdown', revision: textStat.revision })

        const blobStat = await store.stat('sftp://u@h/assets/pic.png')
        const blob = await store.read('sftp://u@h/assets/pic.png')
        expect(blob?.mimeType).toBe('image/png')
        expect(blob?.revision).toBe(blobStat.revision)
        expect(blob?.text).toBeUndefined()
        expect(Buffer.from(blob!.blob!)).toEqual(Buffer.from([1, 2, 3, 4]))
    })

    it('creates text and blob files and rejects a second create', async () => {
        const { server, store } = createStore()
        await mount(store)

        const created = await store.create('sftp://u@h:2222/new.txt', { text: 'hello' })
        expect(server.puts).toEqual([{ path: '/new.txt', bytes: Buffer.from('hello') }])
        expect(created.resource).toMatchObject({
            uri: 'sftp://u@h:2222/new.txt',
            name: 'new.txt',
            mimeType: 'text/plain',
            size: 5
        })
        expect(created.changes).toEqual([
            { uri: 'sftp://u@h:2222/new.txt', effect: 'created', revision: created.revision }
        ])
        await expect(store.stat('sftp://u@h:2222/new.txt')).resolves.toMatchObject({
            revision: created.revision
        })

        const existing = await store.create('sftp://u@h:2222/new.txt', { text: 'again' }).catch(caught => caught)
        expect(existing).toBeInstanceOf(AlreadyExistsError)
        expect(existing.currentRevision).toBe(created.revision)

        const blobCreated = await store.create('sftp://u@h:2222/icon.png', {
            blob: Uint8Array.from([9, 8, 7])
        })
        expect(blobCreated.resource).toMatchObject({ mimeType: 'image/png', size: 3 })
        expect(server.bytesOf('/icon.png')).toEqual(Buffer.from([9, 8, 7]))
        const readBack = await store.read('sftp://u@h:2222/icon.png')
        expect(readBack?.revision).toBe(blobCreated.revision)
        expect(Buffer.from(readBack!.blob!)).toEqual(Buffer.from([9, 8, 7]))
    })

    it('rejects create over an existing directory with its revision', async () => {
        const { server, store } = createStore()
        server.directory('/docs')
        await mount(store)
        const stat = await store.stat('sftp://u@h:2222/docs')

        const error = await store.create('sftp://u@h:2222/docs', { text: 'x' }).catch(caught => caught)

        expect(error).toBeInstanceOf(AlreadyExistsError)
        expect(error.currentRevision).toBe(stat.revision)
        expect(server.puts).toEqual([])
    })

    it('updates a file when ifMatch names the current revision', async () => {
        const { server, store } = createStore()
        await mount(store)
        const uri = 'sftp://u@h:2222/a.txt'
        const created = await store.create(uri, { text: 'one' })

        const updated = await store.update(uri, { text: 'two' }, created.revision)

        expect(updated.resource.size).toBe(3)
        expect(updated.revision).not.toBe(created.revision)
        expect(updated.changes).toEqual([
            { uri, effect: 'updated', previousRevision: created.revision, revision: updated.revision }
        ])
        expect(server.bytesOf('/a.txt')).toEqual(Buffer.from('two'))

        const mismatch = await store.update(uri, { text: 'three' }, created.revision).catch(caught => caught)
        expect(mismatch).toBeInstanceOf(RevisionMismatchError)
        expect(mismatch.currentRevision).toBe(updated.revision)
        expect(server.bytesOf('/a.txt')).toEqual(Buffer.from('two'))
    })

    it('deletes a file only with the current revision', async () => {
        const { server, store } = createStore()
        await mount(store)
        const uri = 'sftp://u@h:2222/a.txt'
        const created = await store.create(uri, { text: 'one' })

        const mismatch = await store.delete(uri, 'sha256:stale').catch(caught => caught)
        expect(mismatch).toBeInstanceOf(RevisionMismatchError)
        expect(mismatch.currentRevision).toBe(created.revision)

        const deleted = await store.delete(uri, created.revision)
        expect(deleted.changes).toEqual([{ uri, effect: 'deleted', previousRevision: created.revision }])
        expect(server.deletes).toEqual(['/a.txt'])
        await expect(store.delete(uri, created.revision)).rejects.toBeInstanceOf(ResourceMissingError)
    })

    it('refuses to update or delete a directory', async () => {
        const { server, store } = createStore()
        server.directory('/docs')
        await mount(store)
        const uri = 'sftp://u@h:2222/docs'
        const stat = await store.stat(uri)
        expect(stat.resource).toEqual({ uri, name: 'docs', mimeType: DIRECTORY_MIME_TYPE })

        await expect(store.update(uri, { text: 'x' }, stat.revision)).rejects.toBeInstanceOf(NotSupportedError)
        await expect(store.delete(uri, stat.revision)).rejects.toBeInstanceOf(NotSupportedError)
        expect(server.deletes).toEqual([])
    })

    it('mints a fresh revision after a write even when metadata is unchanged', async () => {
        const { server, store } = createStore()
        server.preservePutMetadata = true
        await mount(store)
        const uri = 'sftp://u@h:2222/frozen.txt'

        const created = await store.create(uri, { text: 'aa' })
        const updated = await store.update(uri, { text: 'bb' }, created.revision)

        expect(updated.revision).not.toBe(created.revision)
        expect(server.bytesOf('/frozen.txt')).toEqual(Buffer.from('bb'))
        await expect(store.stat(uri)).resolves.toMatchObject({ revision: updated.revision })
        await expect(store.read(uri)).resolves.toMatchObject({ revision: updated.revision, text: 'bb' })
        const listed = await store.readDirectory('sftp://u@h:2222/', {})
        expect(listed?.resources.find(resource => resource.name === 'frozen.txt')?._meta?.[REVISION_KEY]).toBe(
            updated.revision
        )

        const stale = await store.update(uri, { text: 'cc' }, created.revision).catch(caught => caught)
        expect(stale).toBeInstanceOf(RevisionMismatchError)
        expect(stale.currentRevision).toBe(updated.revision)
        expect(server.bytesOf('/frozen.txt')).toEqual(Buffer.from('bb'))
    })

    it('serializes concurrent creates for one path', async () => {
        const { server, store } = createStore()
        await mount(store)
        const uri = 'sftp://u@h:2222/racy.txt'

        const results = await Promise.allSettled([
            store.create(uri, { text: 'first' }),
            store.create(uri, { text: 'second' })
        ])

        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
        const rejected = results.find(result => result.status === 'rejected')
        expect(rejected?.status).toBe('rejected')
        if (rejected?.status === 'rejected') expect(rejected.reason).toBeInstanceOf(AlreadyExistsError)
        expect(server.puts).toHaveLength(1)
    })
})

describe('directory reads', () => {
    it('lists the mount root and a subdirectory with mimes, sizes and revisions', async () => {
        const server = new FakeSftp()
            .file('/a.md', '# root', 1_700_000_000_000)
            .directory('/dir')
            .file('/dir/b.txt', 'bee', 1_700_000_100_000)
            .directory('/dir/nested')
        const store = new SftpStore({ connector: server.connector() })
        await mount(store, PLAIN_MOUNT_URI)

        const root = await store.readDirectory('sftp://u@h/', {})
        expect(root?.resources.map(resource => resource.name)).toEqual(['a.md', 'dir'])

        const file = root?.resources.find(resource => resource.name === 'a.md')
        expect(file).toMatchObject({
            uri: 'sftp://u@h/a.md',
            name: 'a.md',
            mimeType: 'text/markdown',
            size: 6,
            annotations: { lastModified: new Date(1_700_000_000_000).toISOString() }
        })
        expect(file?._meta?.[REVISION_KEY]).toMatch(/^sha256:[0-9a-f]{64}$/)

        const directory = root?.resources.find(resource => resource.name === 'dir')
        expect(directory).toEqual({ uri: 'sftp://u@h/dir', name: 'dir', mimeType: DIRECTORY_MIME_TYPE })
        expect(directory?._meta).toBeUndefined()
        expect(server.lists).toContain('/')

        // A listing revision backs update/delete for the same file.
        expect(file?._meta?.[REVISION_KEY]).toBe((await store.stat('sftp://u@h/a.md')).revision)

        const subdirectory = await store.readDirectory('sftp://u@h/dir', {})
        expect(subdirectory?.resources.map(resource => resource.name)).toEqual(['b.txt', 'nested'])
        const nested = subdirectory?.resources.find(resource => resource.name === 'nested')
        expect(nested).toEqual({ uri: 'sftp://u@h/dir/nested', name: 'nested', mimeType: DIRECTORY_MIME_TYPE })
        expect(subdirectory?.resources.find(resource => resource.name === 'b.txt')?.uri).toBe(
            'sftp://u@h/dir/b.txt'
        )
        expect(server.lists).toContain('/dir')

        const trailing = await store.stat('sftp://u@h/dir/')
        expect(trailing.resource).toEqual({ uri: 'sftp://u@h/dir', name: 'dir', mimeType: DIRECTORY_MIME_TYPE })
        const trailingDirectory = await store.readDirectory('sftp://u@h/dir/', {})
        expect(trailingDirectory?.resources.map(resource => resource.name)).toEqual(['b.txt', 'nested'])
    })

    it('pages 101 entries with a cursor holding the last name', async () => {
        const server = new FakeSftp().directory('/many')
        for (let index = 0; index < 101; index++) {
            server.file(`/many/file-${String(index).padStart(3, '0')}.txt`, `#${index}`)
        }
        const store = new SftpStore({ connector: server.connector() })
        await mount(store)

        const first = await store.readDirectory('sftp://u@h:2222/many', {})
        expect(first?.resources).toHaveLength(100)
        expect(first?.resources[0]?.name).toBe('file-000.txt')
        expect(first?.resources[99]?.name).toBe('file-099.txt')
        expect(first?.nextCursor).toBe(Buffer.from('file-099.txt', 'utf8').toString('base64'))

        const second = await store.readDirectory('sftp://u@h:2222/many', { cursor: first!.nextCursor })
        expect(second?.resources.map(resource => resource.name)).toEqual(['file-100.txt'])
        expect(second?.nextCursor).toBeUndefined()
    })

    it('refuses to list a file and refuses to read a directory', async () => {
        const server = new FakeSftp().file('/a.md', '# hi', 1_700_000_000_000).directory('/dir')
        const store = new SftpStore({ connector: server.connector() })
        await mount(store)

        await expect(store.readDirectory('sftp://u@h:2222/a.md', {})).rejects.toBeInstanceOf(NotSupportedError)
        await expect(store.read('sftp://u@h:2222/dir')).rejects.toBeInstanceOf(NotSupportedError)
        await expect(store.read('sftp://u@h:2222/')).rejects.toBeInstanceOf(NotSupportedError)
    })
})

describe('read-only stores', () => {
    it('refuses remote-file writes but still mounts and unmounts', async () => {
        const server = new FakeSftp().file('/seed.txt', 'seed', 1_700_000_000_000)
        const store = new SftpStore({ connector: server.connector(), readOnly: true })
        const created = await mount(store)
        const seeded = await store.stat('sftp://u@h:2222/seed.txt')

        await expect(store.create('sftp://u@h:2222/new.txt', { text: 'x' })).rejects.toBeInstanceOf(
            NotSupportedError
        )
        await expect(
            store.update('sftp://u@h:2222/seed.txt', { text: 'x' }, seeded.revision)
        ).rejects.toBeInstanceOf(NotSupportedError)
        await expect(store.delete('sftp://u@h:2222/seed.txt', seeded.revision)).rejects.toBeInstanceOf(
            NotSupportedError
        )

        const page = await store.readDirectory('sftp://u@h:2222/', {})
        expect(page?.resources.map(resource => resource.name)).toEqual(['seed.txt'])
        expect(server.puts).toEqual([])
        expect(server.deletes).toEqual([])

        await store.delete(MOUNT_URI, created.revision)
        expect(server.ends).toEqual([1])
        expect(store.mounts()).toEqual([])
    })
})

describe('mount deletion', () => {
    it('closes the connection and unmounts when ifMatch matches', async () => {
        const { server, store } = createStore()
        const created = await mount(store)

        const mismatch = await store.delete(MOUNT_URI, 'sha256:wrong').catch(caught => caught)
        expect(mismatch).toBeInstanceOf(RevisionMismatchError)
        expect(store.mounts()).toHaveLength(1)
        expect(server.ends).toEqual([])

        const deleted = await store.delete(MOUNT_URI, created.revision)
        expect(deleted.changes).toEqual([
            { uri: MOUNT_URI, effect: 'deleted', previousRevision: created.revision }
        ])
        expect(server.ends).toEqual([1])
        expect(store.mounts()).toEqual([])
        await expect(store.stat(MOUNT_URI)).rejects.toBeInstanceOf(ResourceMissingError)
    })

    it('unmounts even when closing the connection fails', async () => {
        const { server, store } = createStore()
        const created = await mount(store)
        server.endError = new Error('close failed')

        await store.delete(MOUNT_URI, created.revision)

        expect(store.mounts()).toEqual([])
    })
})

describe('unmounted authorities', () => {
    it('reports every operation as missing', async () => {
        const server = new FakeSftp()
        const store = new SftpStore({ connector: server.connector() })
        const fileUri = 'sftp://u@h/dir/a.md'

        await expect(store.stat('sftp://u@h/')).rejects.toBeInstanceOf(ResourceMissingError)
        await expect(store.stat(fileUri)).rejects.toBeInstanceOf(ResourceMissingError)
        await expect(store.read(fileUri)).rejects.toBeInstanceOf(ResourceMissingError)
        await expect(store.readDirectory('sftp://u@h/', {})).rejects.toBeInstanceOf(ResourceMissingError)
        await expect(store.readDirectory('sftp://u@h/dir', {})).rejects.toBeInstanceOf(ResourceMissingError)
        await expect(store.update(fileUri, { text: 'x' }, 'sha256:x')).rejects.toBeInstanceOf(ResourceMissingError)
        await expect(store.delete(fileUri, 'sha256:x')).rejects.toBeInstanceOf(ResourceMissingError)
        await expect(store.create(fileUri, { text: 'x' })).rejects.toBeInstanceOf(ResourceMissingError)
        expect(server.connectOptions).toEqual([])
    })
})

describe('URI validation', () => {
    it('rejects malformed, credentialed or traversing URIs', async () => {
        const { store } = createStore()
        const invalid = [
            'not a uri',
            'sftp://h/a.md',
            'sftp://u:p@h/a.md',
            'sftp://u@h/a.md?x=1',
            'sftp://u@h/a.md#frag',
            'sftp://u@h/a%2Fb.md',
            'sftp://u@h/a%5Cb.md',
            'sftp://u@h/a%00b.md',
            'sftp://u@h/a%zzb.md',
            'sftp://u@h//a.md',
            'sftp://u@h/dir//',
            'sftp://u@h/../a.md',
            'sftp://u@h/%2e%2e/a.md',
            'sftp://u@h/a/./b.md',
            'http://u@h/a.md'
        ]

        for (const uri of invalid) {
            await expect(store.stat(uri)).rejects.toBeInstanceOf(InvalidUriError)
        }
    })

    it('accepts a mount URI without a trailing slash', async () => {
        const { server, store } = createStore()
        const created = await mount(store, 'sftp://u@h', { password: 'secret' })
        expect(created.resource.uri).toBe(PLAIN_MOUNT_URI)
        expect(server.connectOptions).toHaveLength(1)
    })
})

describe('connector error mapping', () => {
    it('maps each missing-path shape to ResourceMissingError', async () => {
        const missingShapes: Array<() => unknown> = [
            missingWithCode(2),
            missingWithCode('ENOENT'),
            () => new Error('No such file')
        ]

        for (const missing of missingShapes) {
            const { server, store } = createStore()
            await mount(store)
            server.missingError = missing
            await expect(store.stat('sftp://u@h:2222/gone.txt')).rejects.toBeInstanceOf(ResourceMissingError)
        }
    })

    it('maps other connector failures to OperationFailedError with the cause message', async () => {
        const { server, store } = createStore()
        await mount(store)
        server.operationError = new Error('permission denied')

        const error = await store.stat('sftp://u@h:2222/gone.txt').catch(caught => caught)

        expect(error).toBeInstanceOf(OperationFailedError)
        expect(error.message).toContain('permission denied')
        expect(error.message).toContain('sftp://u@h:2222/gone.txt')
    })
})
