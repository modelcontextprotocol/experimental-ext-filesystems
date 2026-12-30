import { Buffer } from 'node:buffer'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import type { McpServer } from '@modelcontextprotocol/server'
import { DIRECTORY_MIME_TYPE, RESOURCE_REVISION_META_KEY } from '@modelcontextprotocol/ext-fs'
import { AlreadyExistsError, createResourceOperationsClient, ResourceOperationsClient, RevisionMismatchError } from '@modelcontextprotocol/ext-fs/client'
import type { SftpConnectInput, SftpConnector, SftpConnection, SftpStats } from '@modelcontextprotocol/ext-fs-sftp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createLocalFileSystemServer } from '../src/index.js'

const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist/cli.js')

describe('localfs stdio server', () => {
    let root: string
    let client: Client
    let transport: StdioClientTransport

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'ts-fs-ext-localfs-'))
        await fs.writeFile(path.join(root, 'seeded.txt'), 'seeded content')
        transport = new StdioClientTransport({
            command: process.execPath,
            args: [cliPath, root],
            stderr: 'pipe'
        })
        client = new Client(
            { name: 'localfs-e2e', version: '1.0.0' },
            { extensions: [createResourceOperationsClient()] }
        )
        await client.connect(transport)
    })

    afterEach(async () => {
        await client.close()
        await fs.rm(root, { recursive: true, force: true })
    })

    it('serves resources/read with the revision metadata', async () => {
        const result = await client.readResource({ uri: 'localfs://seeded.txt' })
        expect(result.contents).toHaveLength(1)
        const content = result.contents[0]
        expect(content).toMatchObject({ uri: 'localfs://seeded.txt', text: 'seeded content', mimeType: 'text/plain' })
        const revision = await new ResourceOperationsClient(client).stat('localfs://seeded.txt')
        expect(revision.revision).toMatch(/^sha256:/)
        expect(content?._meta?.[RESOURCE_REVISION_META_KEY]).toBe(revision.revision)
    })

    it('round-trips stat, create, update and conflicts', async () => {
        const operations = new ResourceOperationsClient(client)
        const created = await operations.create('localfs://created.txt', { text: 'one' })
        expect(created.resource).toMatchObject({ uri: 'localfs://created.txt', size: 3, mimeType: 'text/plain' })
        expect((await operations.stat('localfs://created.txt')).revision).toBe(created.revision)

        await expect(operations.create('localfs://created.txt', { text: 'again' })).rejects.toBeInstanceOf(
            AlreadyExistsError
        )

        const updated = await operations.update('localfs://created.txt', { text: 'two' }, created.revision)
        expect(updated.revision).not.toBe(created.revision)
        await expect(operations.update('localfs://created.txt', { text: 'three' }, created.revision)).rejects.toBeInstanceOf(
            RevisionMismatchError
        )

        await operations.delete('localfs://created.txt', updated.revision)
        await expect(operations.stat('localfs://created.txt')).rejects.toThrow()
    })

    it('lists root resources through resources/list', async () => {
        const listed = await client.listResources()
        const seeded = listed.resources.find(resource => resource.uri === 'localfs://seeded.txt')
        expect(seeded).toMatchObject({ name: 'seeded.txt', mimeType: 'text/plain' })
    })

    it('lists a directory through the extension', async () => {
        const operations = new ResourceOperationsClient(client)
        const resources = await operations.readDirectory('localfs://')
        const names = resources.map(resource => resource.name)
        expect(names).toContain('seeded.txt')
        expect(resources.find(resource => resource.name === 'seeded.txt')?.mimeType).toBe('text/plain')
    })

    it('serves the root guide and instructions while listing real children', async () => {
        const result = await client.readResource({ uri: 'localfs://' })
        expect(result.contents).toHaveLength(1)
        const content = result.contents[0]
        expect(content).toMatchObject({
            uri: 'localfs://',
            mimeType: 'text/markdown',
            text: expect.stringContaining('resources/create')
        })
        expect(content !== undefined && 'text' in content ? content.text : '').toContain('`--read-only`')
        expect(client.getInstructions()).toContain('localfs://')

        const operations = new ResourceOperationsClient(client)
        const resources = await operations.readDirectory('localfs://')
        expect(resources.map(resource => resource.name)).toContain('seeded.txt')
    })

    it('serves both scheme guides and lists both roots', async () => {
        const instructions = client.getInstructions()
        expect(instructions).toContain('localfs://')
        expect(instructions).toContain('sftp://')

        const local = await client.readResource({ uri: 'localfs://' })
        const localContent = local.contents[0]
        expect(localContent).toMatchObject({ uri: 'localfs://', mimeType: 'text/markdown' })
        expect(localContent !== undefined && 'text' in localContent ? localContent.text : '').toContain(
            'localfs://<relative-path>'
        )

        const remote = await client.readResource({ uri: 'sftp://' })
        const remoteContent = remote.contents[0]
        expect(remoteContent).toMatchObject({ uri: 'sftp://', mimeType: 'text/markdown' })
        const remoteText = remoteContent !== undefined && 'text' in remoteContent ? remoteContent.text : ''
        expect(remoteText).toContain('resources/create')
        expect(remoteText).toContain('localfs://')

        const listed = (await client.listResources()).resources.map(resource => resource.uri)
        expect(listed).toContain('localfs://')
        expect(listed).toContain('sftp://')
        expect(listed).toContain('localfs://seeded.txt')
    })
})

interface FakeNode {
    bytes?: Buffer
    stats: SftpStats
}

/** Minimal in-memory SFTP server: one path map, `list` derives direct children. */
class FakeSftp {
    readonly nodes = new Map<string, FakeNode>()
    readonly connectOptions: SftpConnectInput[] = []
    #clock = 1_700_000_000_000

    constructor() {
        this.directory('/')
    }

    directory(path: string): this {
        this.nodes.set(path, { stats: { size: 0, modifyTime: this.#nextTime(), mode: 0o755, isDirectory: true } })
        return this
    }

    file(path: string, contents: string): this {
        const bytes = Buffer.from(contents)
        this.nodes.set(path, {
            bytes,
            stats: { size: bytes.length, modifyTime: this.#nextTime(), mode: 0o644, isDirectory: false }
        })
        return this
    }

    connector(): SftpConnector {
        return async options => {
            this.connectOptions.push(options)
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
                        .filter(([nodePath]) => nodePath.startsWith(prefix))
                        .map(([nodePath, node]) => ({ name: nodePath.slice(prefix.length), node }))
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
                end: async () => { }
            }
            return connection
        }
    }

    #nextTime(): number {
        this.#clock += 1_000
        return this.#clock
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

async function connect(server: McpServer): Promise<Harness> {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client(
        { name: 'myfs-e2e', version: '1.0.0' },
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

describe('myfs combined server', () => {
    let root: string

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'ts-fs-ext-myfs-'))
        await fs.writeFile(path.join(root, 'seeded.txt'), 'seeded content')
    })

    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true })
    })

    it('mounts sftp and serves both schemes through one client', async () => {
        const fake = new FakeSftp().directory('/a').file('/a/b.md', '# remote')
        const { client, ops } = await connect(createLocalFileSystemServer({ root, sftpConnector: fake.connector() }))

        const mounted = await ops.create('sftp://u@h:2222/', { text: '' }, { arguments: { password: 'secret' } })
        expect(mounted.resource).toMatchObject({
            uri: 'sftp://u@h:2222/',
            name: 'u@h:2222',
            mimeType: DIRECTORY_MIME_TYPE
        })
        expect(fake.connectOptions[0]).toMatchObject({ host: 'h', port: 2222, username: 'u', password: 'secret' })

        const remoteStat = await ops.stat('sftp://u@h:2222/a/b.md')
        expect(remoteStat.resource).toMatchObject({
            uri: 'sftp://u@h:2222/a/b.md',
            name: 'b.md',
            mimeType: 'text/markdown'
        })
        const remoteRead = await client.readResource({ uri: 'sftp://u@h:2222/a/b.md' })
        expect(remoteRead.contents[0]).toMatchObject({
            uri: 'sftp://u@h:2222/a/b.md',
            text: '# remote',
            mimeType: 'text/markdown'
        })
        expect(remoteRead.contents[0]?._meta?.[RESOURCE_REVISION_META_KEY]).toBe(remoteStat.revision)

        await ops.create('sftp://u@h:2222/a/new.md', { text: '# new' })
        const remoteNames = (await ops.readDirectory('sftp://u@h:2222/a')).map(resource => resource.name)
        expect(remoteNames).toEqual(['b.md', 'new.md'])
        expect(await client.readResource({ uri: 'sftp://u@h:2222/a/new.md' })).toMatchObject({
            contents: [{ uri: 'sftp://u@h:2222/a/new.md', text: '# new' }]
        })

        const localStat = await ops.stat('localfs://seeded.txt')
        expect(localStat.resource).toMatchObject({ uri: 'localfs://seeded.txt', name: 'seeded.txt' })
        const localRead = await client.readResource({ uri: 'localfs://seeded.txt' })
        expect(localRead.contents[0]).toMatchObject({
            uri: 'localfs://seeded.txt',
            text: 'seeded content',
            mimeType: 'text/plain'
        })
        expect(localRead.contents[0]?._meta?.[RESOURCE_REVISION_META_KEY]).toBe(localStat.revision)

        await ops.create('localfs://created.txt', { text: 'local' })
        expect(await fs.readFile(path.join(root, 'created.txt'), 'utf8')).toBe('local')
        const localNames = (await ops.readDirectory('localfs://')).map(resource => resource.name)
        expect(localNames).toEqual(expect.arrayContaining(['created.txt', 'seeded.txt']))

        const listed = (await client.listResources()).resources.map(resource => resource.uri)
        expect(listed).toContain('localfs://')
        expect(listed).toContain('sftp://')
        expect(listed).toContain('localfs://seeded.txt')
        expect(listed).toContain('sftp://u@h:2222/')

        const guide = await client.readResource({ uri: 'sftp://' })
        const guideContent = guide.contents[0]
        const guideText = guideContent !== undefined && 'text' in guideContent ? guideContent.text : ''
        expect(guideText).toContain('sftp://u@h:2222/')
        expect(guideText).toContain('/a/b.md')
        expect(guide.contents[0]?._meta?.[RESOURCE_REVISION_META_KEY]).toBe((await ops.stat('sftp://')).revision)
    })

    it('serves only localfs when sftp is disabled', async () => {
        const { client } = await connect(createLocalFileSystemServer({ root, sftp: false }))

        const listed = (await client.listResources()).resources.map(resource => resource.uri)
        expect(listed).toContain('localfs://')
        expect(listed).toContain('localfs://seeded.txt')
        expect(listed.some(uri => uri.startsWith('sftp://'))).toBe(false)

        await expect(client.readResource({ uri: 'sftp://' })).rejects.toThrow()
        const local = await client.readResource({ uri: 'localfs://' })
        expect(local.contents[0]).toMatchObject({ uri: 'localfs://', mimeType: 'text/markdown' })
    })
})
