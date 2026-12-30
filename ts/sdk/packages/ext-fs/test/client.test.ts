import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import {
    DirectoryReadResultSchema,
    RESOURCE_OPERATIONS_EXTENSION_ID,
    RESOURCES_DIRECTORY_READ_METHOD
} from '../src/index.js'
import {
    createResourceOperationsExtension,
    memoryStore,
    type MemorySeedValue,
    type ResourceStore
} from '../src/server/index.js'
import { afterEach, describe, expect, it } from 'vitest'

import {
    AlreadyExistsError,
    createResourceOperationsClient,
    encodeContents,
    ExtensionNotDeclaredError,
    ResourceNotFoundError,
    ResourceOperationsClient,
    RevisionMismatchError
} from '../src/client/index.js'

const SERVER_INFO = { name: 'resource-operations-test', version: '1.0.0' }
const CLIENT_INFO = { name: 'resource-operations-test-client', version: '1.0.0' }

interface Harness {
    client: Client
    server: McpServer
    ops: ResourceOperationsClient
    close(): Promise<void>
}

const connected: Harness[] = []

afterEach(async () => {
    while (connected.length > 0) await connected.pop()?.close()
})

async function connect(
    options: { declare?: boolean; seed?: Record<string, MemorySeedValue>; store?: ResourceStore } = {}
): Promise<Harness> {
    const server = new McpServer(SERVER_INFO, {
        extensions:
            options.declare === false
                ? []
                : [
                    createResourceOperationsExtension({
                        store: options.store ?? memoryStore(options.seed),
                        baseUri: 'mem:///'
                    })
                ]
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)

    const client = new Client(CLIENT_INFO, { extensions: [createResourceOperationsClient()] })
    await client.connect(clientTransport)

    const harness: Harness = {
        client,
        server,
        ops: new ResourceOperationsClient(client),
        async close() {
            await client.close()
            await server.close()
        }
    }
    connected.push(harness)
    return harness
}

describe('createResourceOperationsClient', () => {
    it('declares the extension on the client', async () => {
        const { client } = await connect()
        const capabilities = client.getServerCapabilities()
        expect(capabilities?.extensions?.[RESOURCE_OPERATIONS_EXTENSION_ID]).toBeDefined()
    })
})

describe('ResourceOperationsClient without the extension', () => {
    it('throws ExtensionNotDeclaredError before requesting anything', async () => {
        const { ops } = await connect({ declare: false })
        await expect(ops.stat('mem:///a.txt')).rejects.toBeInstanceOf(ExtensionNotDeclaredError)
        await expect(ops.create('mem:///a.txt', { text: 'x' })).rejects.toBeInstanceOf(ExtensionNotDeclaredError)
        await expect(ops.update('mem:///a.txt', { text: 'x' }, 'r1')).rejects.toBeInstanceOf(ExtensionNotDeclaredError)
        await expect(ops.delete('mem:///a.txt', 'r1')).rejects.toBeInstanceOf(ExtensionNotDeclaredError)
        await expect(ops.readDirectory('mem:///')).rejects.toBeInstanceOf(ExtensionNotDeclaredError)
    })
})

describe('write path', () => {
    it('creates, stats, updates and deletes a resource', async () => {
        const { ops } = await connect()
        const uri = 'mem:///docs/a.txt'

        const created = await ops.create(uri, { text: 'hello', mimeType: 'text/plain' })
        expect(created.resource).toMatchObject({ uri, mimeType: 'text/plain', size: 5 })
        expect(created.revision).toEqual(expect.any(String))
        expect(created.changes).toEqual([expect.objectContaining({ uri, effect: 'created' })])

        const stat = await ops.stat(uri)
        expect(stat.resource).toMatchObject({ uri, mimeType: 'text/plain', size: 5 })
        expect(stat.revision).toBe(created.revision)

        const updated = await ops.update(uri, { text: 'goodbye', mimeType: 'text/plain' }, created.revision)
        expect(updated.revision).not.toBe(created.revision)
        expect(updated.resource.size).toBe(7)
        expect(updated.changes).toEqual([
            expect.objectContaining({ uri, effect: 'updated', previousRevision: created.revision, revision: updated.revision })
        ])

        const deleted = await ops.delete(uri, updated.revision)
        expect(deleted.changes).toEqual([expect.objectContaining({ uri, effect: 'deleted', previousRevision: updated.revision })])
        await expect(ops.stat(uri)).rejects.toBeInstanceOf(ResourceNotFoundError)
    })

    it('maps revision mismatch to RevisionMismatchError with the current revision', async () => {
        const { ops } = await connect()
        const uri = 'mem:///docs/b.txt'
        const created = await ops.create(uri, { text: 'one' })

        const error = await ops.update(uri, { text: 'two' }, 'stale').catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(RevisionMismatchError)
        expect(error).toMatchObject({ uri, currentRevision: created.revision })
    })

    it('forwards extra create params without letting them override uri or contents', async () => {
        const base = memoryStore()
        let captured: Readonly<Record<string, unknown>> | undefined
        const store: ResourceStore = {
            ...base,
            async create(uri, contents, params) {
                captured = params
                return await base.create(uri, contents)
            }
        }
        const { ops } = await connect({ store })
        const uri = 'mem:///docs/with-arguments.txt'

        await ops.create(uri, { text: 'x' }, {
            uri: 'evil://',
            contents: { text: 'evil' },
            arguments: { password: 'secret' }
        })

        expect(captured?.arguments).toEqual({ password: 'secret' })
        expect(captured?.uri).toBe(uri)
        expect(captured?.contents).toEqual({ text: 'x' })
    })

    it('maps create of an existing resource to AlreadyExistsError with the current revision', async () => {
        const { ops } = await connect()
        const uri = 'mem:///docs/c.txt'
        const created = await ops.create(uri, { text: 'one' })

        const error = await ops.create(uri, { text: 'two' }).catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(AlreadyExistsError)
        expect(error).toMatchObject({ uri, currentRevision: created.revision })
    })
})

describe('readDirectory', () => {
    const seedOf = (count: number): Record<string, MemorySeedValue> => {
        const seed: Record<string, MemorySeedValue> = {}
        for (let index = 0; index < count; index++) {
            seed[`mem:///dir/file-${String(index).padStart(3, '0')}.txt`] = { text: String(index) }
        }
        return seed
    }

    it('walks every page and aggregates the children', async () => {
        const seed = seedOf(101)
        const { ops } = await connect({ seed })

        const resources = await ops.readDirectory('mem:///dir/')

        expect(resources).toHaveLength(101)
        expect(new Set(resources.map(resource => resource.uri)).size).toBe(101)
        expect(resources.map(resource => resource.uri).sort()).toEqual(Object.keys(seed).sort())
    })

    it('continues from a cursor and returns the remaining page', async () => {
        const seed = seedOf(101)
        const { client, ops } = await connect({ seed })
        const uri = 'mem:///dir/'

        const firstPage = await client.request(
            { method: RESOURCES_DIRECTORY_READ_METHOD, params: { uri } },
            DirectoryReadResultSchema
        )
        expect(firstPage.resources).toHaveLength(100)
        expect(firstPage.nextCursor).toEqual(expect.any(String))

        const remaining = await ops.readDirectory(uri, firstPage.nextCursor)
        expect(remaining).toHaveLength(1)
        expect(new Set([...firstPage.resources, ...remaining].map(resource => resource.uri)).size).toBe(101)
    })
})

describe('contents round-trip', () => {
    it('writes and reads text', async () => {
        const { client, ops } = await connect()
        const uri = 'mem:///notes/hello.txt'

        await ops.create(uri, { text: 'hello', mimeType: 'text/plain' })

        const read = await client.readResource({ uri })
        expect(read.contents[0]).toMatchObject({ uri, text: 'hello', mimeType: 'text/plain' })
    })

    it('encodes blob bytes as base64 and reads the same bytes back', async () => {
        const { client, ops } = await connect()
        const uri = 'mem:///notes/blob.bin'
        const bytes = new Uint8Array([0x00, 0x01, 0x02, 0xfd, 0xfe, 0xff])

        await ops.create(uri, { blob: bytes, mimeType: 'application/octet-stream' })

        const read = await client.readResource({ uri })
        expect(read.contents[0]).toMatchObject({ uri, mimeType: 'application/octet-stream', blob: 'AAEC/f7/' })
    })
})

describe('contents encoding', () => {
    it('encodes blob bytes as base64 and leaves text alone', () => {
        expect(encodeContents({ text: 'hello', mimeType: 'text/plain' })).toEqual({ text: 'hello', mimeType: 'text/plain' })
        expect(encodeContents({ blob: new Uint8Array([0x68, 0x69, 0x21]) })).toEqual({ blob: 'aGkh' })
        const binary = new Uint8Array([0x00, 0x01, 0x02, 0xfd, 0xfe, 0xff])
        expect(encodeContents({ blob: binary, mimeType: 'application/octet-stream' })).toEqual({
            blob: 'AAEC/f7/',
            mimeType: 'application/octet-stream'
        })
    })
})
