import { Buffer } from 'node:buffer'

import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import type { McpServer } from '@modelcontextprotocol/server'
import { capabilityOf, DIRECTORY_MIME_TYPE, RESOURCE_REVISION_META_KEY } from '@modelcontextprotocol/ext-fs'
import {
    AlreadyExistsError,
    createResourceOperationsClient,
    InvalidUriError,
    NotSupportedError,
    ResourceNotFoundError,
    ResourceOperationsClient,
    RevisionMismatchError
} from '@modelcontextprotocol/ext-fs/client'
import { afterEach, describe, expect, it } from 'vitest'

import {
    createSftpServer,
    type SftpConnectInput,
    type SftpConnector,
    type SftpConnection,
    type SftpStats
} from '../src/index.js'

const MOUNT_URI = 'sftp://u@h:2222/'

interface FakeNode {
    bytes?: Buffer
    stats: SftpStats
}

/** A minimal in-memory SFTP server: one path map, `list` derives direct children. */
class FakeSftp {
    readonly nodes = new Map<string, FakeNode>()
    readonly connectOptions: SftpConnectInput[] = []
    readonly ends: number[] = []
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
            stats: { size: bytes.length, modifyTime: modifyTime ?? this.#nextTime(), mode: 0o644, isDirectory: false }
        })
        return this
    }

    connector(): SftpConnector {
        return async options => {
            this.connectOptions.push(options)
            const connectionId = ++this.#connections
            const missing = (): Error => Object.assign(new Error('No such file'), { code: 2 })
            const connection: SftpConnection = {
                stat: async path => {
                    const node = this.nodes.get(path)
                    if (node === undefined) throw missing()
                    return node.stats
                },
                list: async path => {
                    const prefix = path === '/' ? '/' : `${path}/`
                    return [...this.nodes]
                        .map(([nodePath, node]) => ({ nodePath, node }))
                        .filter(({ nodePath }) => nodePath.startsWith(prefix))
                        .map(({ nodePath, node }) => ({ name: nodePath.slice(prefix.length), node }))
                        .filter(({ name }) => name !== '' && !name.includes('/'))
                        .map(({ name, node }) => ({
                            name,
                            type: node.stats.isDirectory ? 'd' : '-',
                            size: node.stats.size,
                            modifyTime: node.stats.modifyTime
                        }))
                },
                get: async path => {
                    const node = this.nodes.get(path)
                    if (node === undefined) throw missing()
                    if (node.bytes === undefined) throw new Error('Is a directory')
                    return node.bytes
                },
                put: async (data, path) => {
                    this.nodes.set(path, {
                        bytes: Buffer.from(data),
                        stats: { size: data.length, modifyTime: this.#nextTime(), mode: 0o644, isDirectory: false }
                    })
                },
                delete: async path => {
                    if (!this.nodes.has(path)) throw missing()
                    this.nodes.delete(path)
                },
                end: async () => {
                    this.ends.push(connectionId)
                }
            }
            return connection
        }
    }

    #nextTime(): number {
        this.#clock += 1_000
        return this.#clock
    }

    #directoryStats(): SftpStats {
        return { size: 0, modifyTime: this.#nextTime(), mode: 0o755, isDirectory: true }
    }
}

interface Harness {
    server: McpServer
    client: Client
    ops: ResourceOperationsClient
    close(): Promise<void>
}

const sessions: Harness[] = []

afterEach(async () => {
    while (sessions.length > 0) await sessions.pop()?.close()
})

async function connect(connector: SftpConnector, readOnly = false): Promise<Harness> {
    const server = createSftpServer({ connector, readOnly, name: 'sftp-e2e' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client(
        { name: 'sftp-e2e-client', version: '1.0.0' },
        { extensions: [createResourceOperationsClient()] }
    )
    await client.connect(clientTransport)
    const harness: Harness = {
        server,
        client,
        ops: new ResourceOperationsClient(client),
        async close() {
            await client.close()
            await server.close()
        }
    }
    sessions.push(harness)
    return harness
}

async function mount(ops: ResourceOperationsClient, uri = MOUNT_URI, password = 'secret') {
    return await ops.create(uri, { text: '' }, { arguments: { password } })
}

describe('sftp over the resource operations extension', () => {
    it('serves the root guide before any mount and still lists mounts beside it', async () => {
        const fake = new FakeSftp()
        const { client, ops } = await connect(fake.connector())

        const guide = await client.readResource({ uri: 'sftp://' })
        const root = guide.contents[0]
        expect(root).toMatchObject({ uri: 'sftp://', mimeType: 'text/markdown' })
        const text = root !== undefined && 'text' in root ? root.text : ''
        expect(text).toContain('resources/create')
        expect(text).toContain('params.arguments')

        const stat = await ops.stat('sftp://')
        expect(stat.resource).toMatchObject({
            uri: 'sftp://',
            name: 'README.md',
            mimeType: 'text/markdown',
            size: Buffer.byteLength(text)
        })
        expect(stat.revision).toBe(root?._meta?.[RESOURCE_REVISION_META_KEY])

        const listed = await client.listResources()
        const guideEntries = listed.resources.filter(resource => resource.uri === 'sftp://')
        expect(guideEntries).toHaveLength(1)
        expect(guideEntries[0]?._meta?.[RESOURCE_REVISION_META_KEY]).toBe(stat.revision)
        expect(fake.connectOptions).toHaveLength(0)

        expect(await ops.readDirectory('sftp://')).toEqual([])
        await expect(ops.create('sftp://', { text: '' })).rejects.toBeInstanceOf(InvalidUriError)
        await expect(ops.update('sftp://', { text: 'x' }, 'sha256:x')).rejects.toBeInstanceOf(InvalidUriError)
        await expect(ops.delete('sftp://', 'sha256:x')).rejects.toBeInstanceOf(InvalidUriError)
        expect(fake.connectOptions).toHaveLength(0)

        await mount(ops)
        const mounts = await ops.readDirectory('sftp://')
        expect(mounts.map(resource => resource.uri)).toEqual([MOUNT_URI])

        await expect(client.readResource({ uri: 'sftp:///' })).resolves.toMatchObject({
            contents: [{ uri: 'sftp:///' }]
        })
    })

    it('serves a live root guide whose revision tracks mounts', async () => {
        const fake = new FakeSftp().directory('/a').file('/a/b.md', '# hi')
        const { client, ops } = await connect(fake.connector())

        const before = await client.readResource({ uri: 'sftp://' })
        const beforeContent = before.contents[0]
        const beforeText = beforeContent !== undefined && 'text' in beforeContent ? beforeContent.text : ''
        expect(beforeText).toContain('resources/create')
        expect(beforeText).toContain('params.arguments')
        expect(beforeText).toContain('No mounts yet')
        const beforeRevision = beforeContent?._meta?.[RESOURCE_REVISION_META_KEY]
        expect(beforeRevision).toMatch(/^sha256:/)
        expect((await ops.stat('sftp://')).revision).toBe(beforeRevision)

        const mounted = await mount(ops)

        const after = await client.readResource({ uri: 'sftp://' })
        const afterContent = after.contents[0]
        const afterText = afterContent !== undefined && 'text' in afterContent ? afterContent.text : ''
        expect(afterText).toContain(MOUNT_URI)
        expect(afterText).toContain('/a/b.md')
        expect(afterText).not.toContain('No mounts yet')
        const afterRevision = afterContent?._meta?.[RESOURCE_REVISION_META_KEY]
        expect(afterRevision).toMatch(/^sha256:/)
        expect(afterRevision).not.toBe(beforeRevision)
        expect((await ops.stat('sftp://')).revision).toBe(afterRevision)

        const mounts = await ops.readDirectory('sftp://')
        expect(mounts.map(resource => resource.uri)).toEqual([MOUNT_URI])

        await ops.delete(MOUNT_URI, mounted.revision)
        const removed = await client.readResource({ uri: 'sftp://' })
        const removedContent = removed.contents[0]
        const removedText = removedContent !== undefined && 'text' in removedContent ? removedContent.text : ''
        expect(removedText).not.toContain(MOUNT_URI)
        expect(removedText).toContain('No mounts yet')
    })

    it('serves a read-only guide that refuses writes but still mounts', async () => {
        const fake = new FakeSftp()
        const { client, ops } = await connect(fake.connector(), true)

        const read = await client.readResource({ uri: 'sftp://' })
        const content = read.contents[0]
        const text = content !== undefined && 'text' in content ? content.text : ''
        expect(text).toContain('read-only')
        expect(text).toContain('notSupported')
        expect(client.getInstructions()).toContain('read-only')

        await mount(ops)
        expect(fake.connectOptions).toHaveLength(1)
    })

    it('declares directoryRead and mounts with connection arguments', async () => {
        const fake = new FakeSftp()
        const { client, ops } = await connect(fake.connector())

        expect(capabilityOf(client.getServerCapabilities())).toEqual({ directoryRead: true })
        expect(client.getInstructions()).toContain('sftp://<user>@<host>')
        expect(client.getInstructions()).toContain('resources/create on the authority root')

        const created = await mount(ops)
        expect(created.resource).toMatchObject({
            uri: MOUNT_URI,
            name: 'u@h:2222',
            mimeType: DIRECTORY_MIME_TYPE
        })
        expect(fake.connectOptions[0]).toMatchObject({ host: 'h', port: 2222, username: 'u', password: 'secret' })

        const listed = await client.listResources()
        const mounted = listed.resources.find(resource => resource.uri === MOUNT_URI)
        expect(mounted).toMatchObject({ name: 'u@h:2222', mimeType: DIRECTORY_MIME_TYPE })
        expect(mounted?._meta?.[RESOURCE_REVISION_META_KEY]).toBe(created.revision)
    })

    it('stats, reads and lists the remote tree through the typed client', async () => {
        const fake = new FakeSftp()
            .directory('/docs')
            .file('/docs/readme.md', '# hi', 1_700_000_000_000)
        const { client, ops } = await connect(fake.connector())
        await mount(ops, 'sftp://u@h/')

        const stat = await ops.stat('sftp://u@h:22/docs/readme.md')
        expect(stat.resource).toMatchObject({
            uri: 'sftp://u@h/docs/readme.md',
            name: 'readme.md',
            mimeType: 'text/markdown',
            size: 4,
            annotations: { lastModified: new Date(1_700_000_000_000).toISOString() }
        })
        expect(stat.revision).toMatch(/^sha256:/)

        const read = await client.readResource({ uri: 'sftp://u@h/docs/readme.md' })
        expect(read.contents[0]).toMatchObject({
            uri: 'sftp://u@h/docs/readme.md',
            text: '# hi',
            mimeType: 'text/markdown'
        })
        expect(read.contents[0]?._meta?.[RESOURCE_REVISION_META_KEY]).toBe(stat.revision)

        const listed = await ops.readDirectory('sftp://u@h/docs')
        expect(listed).toHaveLength(1)
        expect(listed[0]).toMatchObject({
            uri: 'sftp://u@h/docs/readme.md',
            name: 'readme.md',
            mimeType: 'text/markdown'
        })
        expect(listed[0]?._meta?.[RESOURCE_REVISION_META_KEY]).toMatch(/^sha256:/)

        const root = await ops.readDirectory('sftp://u@h/')
        expect(root.map(resource => resource.name)).toEqual(['docs'])
    })

    it('round-trips create, update and delete, classifying conflicts', async () => {
        const fake = new FakeSftp().directory('/docs')
        const { ops } = await connect(fake.connector())
        await mount(ops, 'sftp://u@h/')
        const uri = 'sftp://u@h/docs/notes.txt'

        const created = await ops.create(uri, { text: 'one' })
        expect(created.resource).toMatchObject({ uri, name: 'notes.txt', mimeType: 'text/plain', size: 3 })
        await expect(ops.create(uri, { text: 'again' })).rejects.toBeInstanceOf(AlreadyExistsError)

        const updated = await ops.update(uri, { text: 'two' }, created.revision)
        expect(updated.resource.size).toBe(3)
        expect(updated.revision).not.toBe(created.revision)

        const conflict = await ops.update(uri, { text: 'x' }, created.revision).catch(caught => caught)
        expect(conflict).toBeInstanceOf(RevisionMismatchError)
        expect(conflict.currentRevision).toBe(updated.revision)

        await expect(ops.delete(uri, created.revision)).rejects.toBeInstanceOf(RevisionMismatchError)
        const deleted = await ops.delete(uri, updated.revision)
        expect(deleted.changes).toEqual([{ uri, effect: 'deleted', previousRevision: updated.revision }])
        await expect(ops.stat(uri)).rejects.toBeInstanceOf(ResourceNotFoundError)
    })

    it('refuses directory writes and deletes a mount only with its revision', async () => {
        const fake = new FakeSftp().directory('/dir')
        const { ops } = await connect(fake.connector())
        const mounted = await mount(ops)

        const directory = await ops.stat('sftp://u@h:2222/dir')
        expect(directory.resource.mimeType).toBe(DIRECTORY_MIME_TYPE)
        await expect(ops.update('sftp://u@h:2222/dir', { text: 'x' }, directory.revision)).rejects.toBeInstanceOf(
            NotSupportedError
        )
        await expect(ops.delete('sftp://u@h:2222/dir', directory.revision)).rejects.toBeInstanceOf(
            NotSupportedError
        )
        await expect(ops.update(MOUNT_URI, { text: 'x' }, mounted.revision)).rejects.toBeInstanceOf(NotSupportedError)

        await expect(ops.delete(MOUNT_URI, 'sha256:wrong')).rejects.toBeInstanceOf(RevisionMismatchError)
        await ops.delete(MOUNT_URI, mounted.revision)
        expect(fake.ends).toEqual([1])
        await expect(ops.stat(MOUNT_URI)).rejects.toBeInstanceOf(ResourceNotFoundError)
    })

    it('serves a read-only store that still accepts mounts', async () => {
        const fake = new FakeSftp().file('/seed.txt', 'seed', 1_700_000_000_000)
        const { ops } = await connect(fake.connector(), true)
        await mount(ops)

        await expect(ops.create('sftp://u@h:2222/new.txt', { text: 'x' })).rejects.toBeInstanceOf(NotSupportedError)
        const seed = await ops.stat('sftp://u@h:2222/seed.txt')
        await expect(ops.delete('sftp://u@h:2222/seed.txt', seed.revision)).rejects.toBeInstanceOf(NotSupportedError)
        const listed = await ops.readDirectory('sftp://u@h:2222/')
        expect(listed.map(resource => resource.name)).toEqual(['seed.txt'])
    })
})
