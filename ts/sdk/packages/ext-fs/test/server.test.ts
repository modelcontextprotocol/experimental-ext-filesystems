import { Buffer } from 'node:buffer'

import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import {
    DIRECTORY_MIME_TYPE,
    RESOURCES_CREATE_METHOD,
    RESOURCES_DELETE_METHOD,
    RESOURCES_DIRECTORY_READ_METHOD,
    RESOURCES_STAT_METHOD,
    RESOURCES_UPDATE_METHOD,
    RESOURCE_OPERATIONS_EXTENSION_ID,
    RESOURCE_REVISION_META_KEY,
    DeleteResultSchema,
    DirectoryReadResultSchema,
    StatResultSchema,
    WriteResultSchema
} from '../src/index.js'
import type { ResourceOperationsOptions, ResourceStore } from '../src/server/index.js'
import { createResourceOperationsExtension, memoryStore, OperationFailedError } from '../src/server/index.js'
import { afterEach, describe, expect, it, vi } from 'vitest'

const MODERN = '2026-07-28'
const LEGACY = '2025-11-25'

const sessions: Array<{ close(): Promise<void> }> = []

afterEach(async () => {
    await Promise.all(sessions.splice(0).map(session => session.close()))
})

async function open(options: ResourceOperationsOptions, modern = true) {
    const resolved =
        options.roots === undefined && options.store?.read !== undefined && options.baseUri === undefined
            ? { ...options, baseUri: 'mem:///' }
            : options
    const server = new McpServer(
        { name: 'fs-test', version: '1.0.0' },
        { extensions: [createResourceOperationsExtension(resolved)], supportedProtocolVersions: [MODERN, LEGACY] }
    )
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    // InMemoryTransport carries no request classification; bind the modern era the way the HTTP entry does.
    if (modern) (server.server as unknown as { _negotiatedProtocolVersion?: string })._negotiatedProtocolVersion = MODERN
    const client = new Client(
        { name: 'fs-test-client', version: '1.0.0' },
        { versionNegotiation: { mode: modern ? { pin: MODERN } : 'legacy' } }
    )
    await client.connect(clientTransport)
    const session = {
        server,
        client,
        close: async () => {
            await client.close()
            await server.close()
        }
    }
    sessions.push(session)
    return session
}

function recordingNotifier() {
    return { resourceUpdated: vi.fn(), resourcesChanged: vi.fn() }
}

async function errorOf(promise: Promise<unknown>): Promise<{ code: number; data?: Record<string, unknown> }> {
    try {
        await promise
    } catch (error) {
        return error as { code: number; data?: Record<string, unknown> }
    }
    throw new Error('expected the request to fail')
}

describe('capability', () => {
    it('advertises directoryRead for a store that reads directories', async () => {
        const session = await open({ store: memoryStore({ 'mem:///dir/a.txt': 'a' }) })
        expect(session.client.getServerCapabilities()?.extensions?.[RESOURCE_OPERATIONS_EXTENSION_ID]).toEqual({
            directoryRead: true
        })
    })

    it('advertises no directoryRead for a store without readDirectory', async () => {
        const { readDirectory: _readDirectory, ...store } = memoryStore()
        const session = await open({ store })
        expect(session.client.getServerCapabilities()?.extensions?.[RESOURCE_OPERATIONS_EXTENSION_ID]).toEqual({
            directoryRead: false
        })
    })

    it('honors an explicit directoryRead: false', async () => {
        const session = await open({ store: memoryStore(), directoryRead: false })
        expect(session.client.getServerCapabilities()?.extensions?.[RESOURCE_OPERATIONS_EXTENSION_ID]).toEqual({
            directoryRead: false
        })
        expect(
            await errorOf(
                session.client.request(
                    { method: RESOURCES_DIRECTORY_READ_METHOD, params: { uri: 'mem:///dir/' } },
                    DirectoryReadResultSchema
                )
            )
        ).toMatchObject({ code: -32_601 })
    })

    it('rejects a store that reads resources without baseUri, and directoryRead: true without readDirectory', () => {
        expect(
            () => new McpServer({ name: 's', version: '1' }, { extensions: [createResourceOperationsExtension({ store: memoryStore() })] })
        ).toThrow(TypeError)
        const { readDirectory: _readDirectory, ...store } = memoryStore()
        expect(
            () =>
                new McpServer(
                    { name: 's', version: '1' },
                    { extensions: [createResourceOperationsExtension({ store, directoryRead: true })] }
                )
        ).toThrow(TypeError)
    })
})

describe('resources/stat', () => {
    it('returns the resource and its revision, with cache fields on the modern era', async () => {
        const store = memoryStore({ 'mem:///a.txt': { text: 'alpha', mimeType: 'text/plain' } })
        const session = await open({ store, cacheHint: { ttlMs: 5_000, cacheScope: 'public' } })
        const result = await session.client.request(
            { method: RESOURCES_STAT_METHOD, params: { uri: 'mem:///a.txt' } },
            StatResultSchema
        )
        expect(result.resource).toEqual({ uri: 'mem:///a.txt', name: 'a.txt', mimeType: 'text/plain', size: 5 })
        expect(result.revision).toMatch(/^sha256:[0-9a-f]{64}$/)
        expect(result).toMatchObject({ ttlMs: 5_000, cacheScope: 'public' })
    })

    it('omits cache fields on a legacy connection', async () => {
        const store = memoryStore({ 'mem:///a.txt': 'alpha' })
        const session = await open({ store, cacheHint: { ttlMs: 5_000, cacheScope: 'public' } }, false)
        const result = await session.client.request(
            { method: RESOURCES_STAT_METHOD, params: { uri: 'mem:///a.txt' } },
            StatResultSchema
        )
        expect(result).not.toHaveProperty('ttlMs')
        expect(result).not.toHaveProperty('cacheScope')
    })
})

describe('write path', () => {
    it('creates, updates, and deletes with change entries tied to revisions', async () => {
        const session = await open({ store: memoryStore() })
        const uri = 'mem:///notes.txt'
        const created = await session.client.request(
            {
                method: RESOURCES_CREATE_METHOD,
                params: { uri, contents: { text: 'one', mimeType: 'text/plain' } }
            },
            WriteResultSchema
        )
        expect(created.resource).toEqual({ uri, name: 'notes.txt', mimeType: 'text/plain', size: 3 })
        expect(created.changes).toEqual([{ uri, effect: 'created', revision: created.revision }])

        const updated = await session.client.request(
            {
                method: RESOURCES_UPDATE_METHOD,
                params: { uri, contents: { text: 'three', mimeType: 'text/plain' }, ifMatch: created.revision }
            },
            WriteResultSchema
        )
        expect(updated.revision).not.toBe(created.revision)
        expect(updated.resource).toEqual({ uri, name: 'notes.txt', mimeType: 'text/plain', size: 5 })
        expect(updated.changes).toEqual([
            { uri, effect: 'updated', previousRevision: created.revision, revision: updated.revision }
        ])

        const removed = await session.client.request(
            { method: RESOURCES_DELETE_METHOD, params: { uri, ifMatch: updated.revision } },
            DeleteResultSchema
        )
        expect(removed.changes).toEqual([{ uri, effect: 'deleted', previousRevision: updated.revision }])
        expect(
            await errorOf(
                session.client.request({ method: RESOURCES_STAT_METHOD, params: { uri } }, StatResultSchema)
            )
        ).toMatchObject({ code: -32_602, data: { uri, reason: 'notFound' } })
    })

    it('passes the raw create params through to the store', async () => {
        const base = memoryStore()
        let captured: Readonly<Record<string, unknown>> | undefined
        const store: ResourceStore = {
            ...base,
            async create(uri, contents, params) {
                captured = params
                return await base.create(uri, contents)
            }
        }
        const session = await open({ store })
        const uri = 'mem:///notes/seam.txt'

        await session.client.request(
            {
                method: RESOURCES_CREATE_METHOD,
                params: { uri, contents: { text: 'x' }, arguments: { password: 'secret' } }
            },
            WriteResultSchema
        )

        expect(captured?.arguments).toEqual({ password: 'secret' })
        expect(captured?.uri).toBe(uri)
    })

    it('maps a store OperationFailedError to InvalidParams without a reason', async () => {
        const base = memoryStore()
        const store: ResourceStore = {
            ...base,
            async create() {
                throw new OperationFailedError('mem://x', 'boom')
            }
        }
        const session = await open({ store })

        const error = await errorOf(
            session.client.request(
                { method: RESOURCES_CREATE_METHOD, params: { uri: 'mem://x', contents: { text: 'x' } } },
                WriteResultSchema
            )
        )

        expect(error).toMatchObject({ code: -32_602, message: expect.stringContaining('boom') })
        expect(error.data).toBeUndefined()
    })

    it('stores blob contents from the base64 wire form', async () => {
        const session = await open({ store: memoryStore(), baseUri: 'mem:///' })
        const uri = 'mem:///bin'
        const bytes = Buffer.from([0, 1, 2, 255])
        const created = await session.client.request(
            {
                method: RESOURCES_CREATE_METHOD,
                params: { uri, contents: { blob: bytes.toString('base64'), mimeType: 'application/octet-stream' } }
            },
            WriteResultSchema
        )
        expect(created.resource).toMatchObject({ uri, mimeType: 'application/octet-stream', size: 4 })
        const read = await session.client.readResource({ uri })
        expect(read.contents).toEqual([
            {
                uri,
                mimeType: 'application/octet-stream',
                blob: bytes.toString('base64'),
                _meta: { [RESOURCE_REVISION_META_KEY]: created.revision }
            }
        ])
    })
})

describe('conflicts', () => {
    it('RO-CONFLICT-1: create is create-if-absent', async () => {
        const session = await open({ store: memoryStore() })
        const uri = 'mem:///a.txt'
        const created = await session.client.request(
            { method: RESOURCES_CREATE_METHOD, params: { uri, contents: { text: 'first' } } },
            WriteResultSchema
        )
        const conflict = await errorOf(
            session.client.request({ method: RESOURCES_CREATE_METHOD, params: { uri, contents: { text: 'second' } } }, WriteResultSchema)
        )
        expect(conflict).toMatchObject({
            code: -32_010,
            data: { uri, reason: 'alreadyExists', currentRevision: created.revision }
        })
        const stat = await session.client.request({ method: RESOURCES_STAT_METHOD, params: { uri } }, StatResultSchema)
        expect(stat.revision).toBe(created.revision)
    })

    it('RO-CONFLICT-2: a stale ifMatch is rejected with the current revision, and the retry succeeds', async () => {
        const session = await open({ store: memoryStore() })
        const uri = 'mem:///a.txt'
        const created = await session.client.request(
            { method: RESOURCES_CREATE_METHOD, params: { uri, contents: { text: 'one' } } },
            WriteResultSchema
        )
        const second = await session.client.request(
            {
                method: RESOURCES_UPDATE_METHOD,
                params: { uri, contents: { text: 'two' }, ifMatch: created.revision }
            },
            WriteResultSchema
        )
        const stale = await errorOf(
            session.client.request(
                {
                    method: RESOURCES_UPDATE_METHOD,
                    params: { uri, contents: { text: 'three' }, ifMatch: created.revision }
                },
                WriteResultSchema
            )
        )
        expect(stale).toMatchObject({
            code: -32_010,
            data: { uri, reason: 'revisionMismatch', currentRevision: second.revision }
        })
        const retried = await session.client.request(
            {
                method: RESOURCES_UPDATE_METHOD,
                params: { uri, contents: { text: 'three' }, ifMatch: second.revision }
            },
            WriteResultSchema
        )
        expect(retried.changes[0]?.previousRevision).toBe(second.revision)
    })

    it('serializes concurrent writes, so exactly one of two updates from the same revision wins', async () => {
        const session = await open({ store: memoryStore() })
        const uri = 'mem:///a.txt'
        const created = await session.client.request(
            { method: RESOURCES_CREATE_METHOD, params: { uri, contents: { text: 'one' } } },
            WriteResultSchema
        )
        const results = await Promise.allSettled([
            session.client.request(
                { method: RESOURCES_UPDATE_METHOD, params: { uri, contents: { text: 'left' }, ifMatch: created.revision } },
                WriteResultSchema
            ),
            session.client.request(
                { method: RESOURCES_UPDATE_METHOD, params: { uri, contents: { text: 'right' }, ifMatch: created.revision } },
                WriteResultSchema
            )
        ])
        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
        const rejected = results.find(result => result.status === 'rejected')
        expect(rejected).toBeDefined()
        expect((rejected as PromiseRejectedResult).reason).toMatchObject({
            code: -32_010,
            data: { uri, reason: 'revisionMismatch' }
        })
    })
})

describe('error shapes', () => {
    it('maps missing resources, invalid URIs, and unsupported operations', async () => {
        const session = await open({ store: memoryStore({ 'mem:///dir/a.txt': 'a' }) })

        expect(
            await errorOf(
                session.client.request({ method: RESOURCES_STAT_METHOD, params: { uri: 'mem:///none' } }, StatResultSchema)
            )
        ).toMatchObject({ code: -32_602, data: { uri: 'mem:///none', reason: 'notFound' } })

        expect(
            await errorOf(
                session.client.request(
                    { method: RESOURCES_CREATE_METHOD, params: { uri: 'not a uri', contents: { text: 'x' } } },
                    WriteResultSchema
                )
            )
        ).toMatchObject({ code: -32_602, data: { uri: 'not a uri', reason: 'invalidUri' } })

        expect(
            await errorOf(
                session.client.request(
                    { method: RESOURCES_DIRECTORY_READ_METHOD, params: { uri: 'mem:///dir/a.txt' } },
                    DirectoryReadResultSchema
                )
            )
        ).toMatchObject({ code: -32_011, data: { uri: 'mem:///dir/a.txt', reason: 'notSupported' } })
    })
})

describe('resources/read template', () => {
    it('serves text and blobs with the revision in _meta and cache fields on the modern era', async () => {
        const bytes = Buffer.from([0, 1, 2, 255])
        const store = memoryStore({
            'mem:///files/a.txt': { text: 'alpha', mimeType: 'text/plain' },
            'mem:///files/bin': { blob: bytes, mimeType: 'application/octet-stream' }
        })
        const session = await open({ store, baseUri: 'mem:///files', cacheHint: { ttlMs: 1_000, cacheScope: 'private' } })
        const stat = await session.client.request(
            { method: RESOURCES_STAT_METHOD, params: { uri: 'mem:///files/a.txt' } },
            StatResultSchema
        )
        const text = await session.client.readResource({ uri: 'mem:///files/a.txt' })
        expect(text.contents).toEqual([
            {
                uri: 'mem:///files/a.txt',
                mimeType: 'text/plain',
                text: 'alpha',
                _meta: { [RESOURCE_REVISION_META_KEY]: stat.revision }
            }
        ])
        expect(text).toMatchObject({ ttlMs: 1_000, cacheScope: 'private' })

        const blob = await session.client.readResource({ uri: 'mem:///files/bin' })
        expect(blob.contents).toEqual([
            {
                uri: 'mem:///files/bin',
                mimeType: 'application/octet-stream',
                blob: bytes.toString('base64'),
                _meta: { [RESOURCE_REVISION_META_KEY]: expect.stringMatching(/^sha256:/) }
            }
        ])
    })

    it('omits cache fields on a legacy connection but still stamps revisions', async () => {
        const store = memoryStore({ 'mem:///files/a.txt': { text: 'alpha', mimeType: 'text/plain' } })
        const session = await open({ store, baseUri: 'mem:///files/', cacheHint: { ttlMs: 1_000, cacheScope: 'private' } }, false)
        const read = await session.client.readResource({ uri: 'mem:///files/a.txt' })
        expect(read).not.toHaveProperty('ttlMs')
        expect(read).not.toHaveProperty('cacheScope')
        expect(read.contents[0]?._meta?.[RESOURCE_REVISION_META_KEY]).toMatch(/^sha256:/)
    })

    it('answers notFound for a URI under the root that the store does not hold', async () => {
        const session = await open({ store: memoryStore({ 'mem:///files/a.txt': 'a' }), baseUri: 'mem:///files/' })
        expect(await errorOf(session.client.readResource({ uri: 'mem:///files/missing.txt' }))).toMatchObject({
            code: -32_602,
            data: { uri: 'mem:///files/missing.txt', reason: 'notFound' }
        })
    })
})

describe('resources/directory/read', () => {
    it('lists immediate files and synthesizes subdirectory resources', async () => {
        const store = memoryStore({
            'mem:///dir/a.txt': 'a',
            'mem:///dir/sub/b.txt': 'b'
        })
        const session = await open({ store })
        const root = await session.client.request(
            { method: RESOURCES_DIRECTORY_READ_METHOD, params: { uri: 'mem:///dir/' } },
            DirectoryReadResultSchema
        )
        expect(root.resources).toEqual([
            { uri: 'mem:///dir/a.txt', name: 'a.txt', size: 1 },
            { uri: 'mem:///dir/sub/', name: 'sub', mimeType: DIRECTORY_MIME_TYPE }
        ])
        const sub = await session.client.request(
            { method: RESOURCES_DIRECTORY_READ_METHOD, params: { uri: 'mem:///dir/sub/' } },
            DirectoryReadResultSchema
        )
        expect(sub.resources).toEqual([{ uri: 'mem:///dir/sub/b.txt', name: 'b.txt', size: 1 }])
    })

    it('paginates with an opaque cursor', async () => {
        const seed: Record<string, string> = {}
        for (let index = 0; index < 101; index++) seed[`mem:///many/f${String(index).padStart(3, '0')}.txt`] = 'x'
        const session = await open({ store: memoryStore(seed) })
        const first = await session.client.request(
            { method: RESOURCES_DIRECTORY_READ_METHOD, params: { uri: 'mem:///many/' } },
            DirectoryReadResultSchema
        )
        expect(first.resources).toHaveLength(100)
        expect(first.nextCursor).toBeDefined()
        const second = await session.client.request(
            {
                method: RESOURCES_DIRECTORY_READ_METHOD,
                params: { uri: 'mem:///many/', cursor: first.nextCursor }
            },
            DirectoryReadResultSchema
        )
        expect(second.resources).toHaveLength(1)
        expect(second.nextCursor).toBeUndefined()
    })
})

describe('notifications', () => {
    it('publishes resourceUpdated after every write and resourcesChanged after create/delete', async () => {
        const notifier = recordingNotifier()
        const session = await open({ store: memoryStore(), notifier })
        const uri = 'mem:///a.txt'
        const created = await session.client.request(
            { method: RESOURCES_CREATE_METHOD, params: { uri, contents: { text: 'one' } } },
            WriteResultSchema
        )
        await session.client.request({ method: RESOURCES_CREATE_METHOD, params: { uri, contents: { text: 'again' } } }, WriteResultSchema).catch(() => { })
        expect(notifier.resourceUpdated.mock.calls).toEqual([[uri]])
        expect(notifier.resourcesChanged).toHaveBeenCalledTimes(1)

        const updated = await session.client.request(
            { method: RESOURCES_UPDATE_METHOD, params: { uri, contents: { text: 'two' }, ifMatch: created.revision } },
            WriteResultSchema
        )
        expect(notifier.resourceUpdated.mock.calls).toEqual([[uri], [uri]])
        expect(notifier.resourcesChanged).toHaveBeenCalledTimes(1)

        await session.client.request(
            { method: RESOURCES_DELETE_METHOD, params: { uri, ifMatch: updated.revision } },
            DeleteResultSchema
        )
        expect(notifier.resourceUpdated.mock.calls).toEqual([[uri], [uri], [uri]])
        expect(notifier.resourcesChanged).toHaveBeenCalledTimes(2)
    })

    it('never fails a completed write when the notifier throws, and works without a notifier', async () => {
        const throwing = {
            resourceUpdated: () => {
                throw new Error('notifier down')
            },
            resourcesChanged: () => {
                throw new Error('notifier down')
            }
        }
        const withNotifier = await open({ store: memoryStore(), notifier: throwing })
        const created = await withNotifier.client.request(
            { method: RESOURCES_CREATE_METHOD, params: { uri: 'mem:///a.txt', contents: { text: 'one' } } },
            WriteResultSchema
        )
        expect(created.changes[0]?.effect).toBe('created')

        const withoutNotifier = await open({ store: memoryStore() })
        const direct = await withoutNotifier.client.request(
            { method: RESOURCES_CREATE_METHOD, params: { uri: 'mem:///b.txt', contents: { text: 'two' } } },
            WriteResultSchema
        )
        expect(direct.resource).toMatchObject({ uri: 'mem:///b.txt' })
    })
})

describe('ResourceStore seam', () => {
    it('passes a custom store through unchanged', async () => {
        const store: ResourceStore = memoryStore({ 'mem:///custom.txt': 'custom' })
        const session = await open({ store })
        const result = await session.client.request(
            { method: RESOURCES_STAT_METHOD, params: { uri: 'mem:///custom.txt' } },
            StatResultSchema
        )
        expect(result.resource.uri).toBe('mem:///custom.txt')
    })
})

describe('multi-root', () => {
    function roots() {
        const a = memoryStore({
            'mem-a:///docs/a.txt': 'alpha',
            'mem-a:///docs/sub/b.txt': 'bravo'
        })
        const b = memoryStore({
            'mem-b:///docs/c.txt': 'charlie',
            'mem-b:///docs/sub/d.txt': 'delta'
        })
        return { a, b }
    }

    function server(options: ResourceOperationsOptions) {
        return new McpServer(
            { name: 'multi-root', version: '1.0.0' },
            { extensions: [createResourceOperationsExtension(options)] }
        )
    }

    it('routes stat, create, update, and delete to the owning store', async () => {
        const { a, b } = roots()
        const session = await open({
            roots: [
                { store: a, baseUri: 'mem-a://' },
                { store: b, baseUri: 'mem-b://' }
            ]
        })

        const statA = await session.client.request(
            { method: RESOURCES_STAT_METHOD, params: { uri: 'mem-a:///docs/a.txt' } },
            StatResultSchema
        )
        expect(statA.resource).toMatchObject({ uri: 'mem-a:///docs/a.txt', name: 'a.txt', size: 5 })

        const created = await session.client.request(
            { method: RESOURCES_CREATE_METHOD, params: { uri: 'mem-b:///new.txt', contents: { text: 'new' } } },
            WriteResultSchema
        )
        expect(created.resource).toMatchObject({ uri: 'mem-b:///new.txt', name: 'new.txt' })
        expect((await b.stat('mem-b:///new.txt')).revision).toBe(created.revision)
        await expect(a.stat('mem-b:///new.txt')).rejects.toThrow()

        const updated = await session.client.request(
            {
                method: RESOURCES_UPDATE_METHOD,
                params: { uri: 'mem-a:///docs/a.txt', contents: { text: 'ALPHA' }, ifMatch: statA.revision }
            },
            WriteResultSchema
        )
        expect(updated.resource).toMatchObject({ uri: 'mem-a:///docs/a.txt', size: 5 })
        expect((await a.stat('mem-a:///docs/a.txt')).revision).toBe(updated.revision)
        await expect(b.stat('mem-a:///docs/a.txt')).rejects.toThrow()

        const removed = await session.client.request(
            { method: RESOURCES_DELETE_METHOD, params: { uri: 'mem-b:///new.txt', ifMatch: created.revision } },
            DeleteResultSchema
        )
        expect(removed.changes).toEqual([
            { uri: 'mem-b:///new.txt', effect: 'deleted', previousRevision: created.revision }
        ])
        await expect(b.stat('mem-b:///new.txt')).rejects.toThrow()
    })

    it('serves resources/read through the owning root template', async () => {
        const { a, b } = roots()
        const session = await open({
            roots: [
                { store: a, baseUri: 'mem-a://' },
                { store: b, baseUri: 'mem-b://' }
            ]
        })

        const readA = await session.client.readResource({ uri: 'mem-a:///docs/a.txt' })
        expect(readA.contents).toEqual([
            {
                uri: 'mem-a:///docs/a.txt',
                text: 'alpha',
                _meta: { [RESOURCE_REVISION_META_KEY]: expect.stringMatching(/^sha256:/) }
            }
        ])
        const readB = await session.client.readResource({ uri: 'mem-b:///docs/c.txt' })
        expect(readB.contents).toEqual([
            {
                uri: 'mem-b:///docs/c.txt',
                text: 'charlie',
                _meta: { [RESOURCE_REVISION_META_KEY]: expect.stringMatching(/^sha256:/) }
            }
        ])
    })

    it('lists each root through resources/directory/read', async () => {
        const { a, b } = roots()
        const session = await open({
            roots: [
                { store: a, baseUri: 'mem-a://' },
                { store: b, baseUri: 'mem-b://' }
            ]
        })

        const listedA = await session.client.request(
            { method: RESOURCES_DIRECTORY_READ_METHOD, params: { uri: 'mem-a:///docs/' } },
            DirectoryReadResultSchema
        )
        expect(listedA.resources.map(resource => resource.uri)).toEqual([
            'mem-a:///docs/a.txt',
            'mem-a:///docs/sub/'
        ])
        const listedB = await session.client.request(
            { method: RESOURCES_DIRECTORY_READ_METHOD, params: { uri: 'mem-b:///docs/' } },
            DirectoryReadResultSchema
        )
        expect(listedB.resources.map(resource => resource.uri)).toEqual([
            'mem-b:///docs/c.txt',
            'mem-b:///docs/sub/'
        ])
    })

    it('merges every root list in root order and dedupes URIs', async () => {
        const { a, b } = roots()
        const shared = { uri: 'mem-a:///shared.txt', name: 'shared.txt' }
        const session = await open({
            roots: [
                {
                    store: a,
                    baseUri: 'mem-a://',
                    list: () => [{ uri: 'mem-a:///one.txt', name: 'one.txt' }, shared]
                },
                {
                    store: b,
                    baseUri: 'mem-b://',
                    list: () => [shared, { uri: 'mem-b:///two.txt', name: 'two.txt' }]
                },
                { store: memoryStore(), baseUri: 'mem-c://' }
            ]
        })

        const listed = await session.client.listResources()
        expect(listed.resources.map(resource => resource.uri)).toEqual([
            'mem-a:///one.txt',
            'mem-a:///shared.txt',
            'mem-b:///two.txt'
        ])
    })

    it('includes a root without read in resources/list', async () => {
        const { a } = roots()
        const { read: _read, ...unreadable } = memoryStore({ 'mem-b:///hidden.txt': 'hidden' })
        const session = await open({
            roots: [
                { store: a, baseUri: 'mem-a://' },
                {
                    store: unreadable,
                    baseUri: 'mem-b://',
                    list: () => [{ uri: 'mem-b:///listed.txt', name: 'listed.txt' }]
                }
            ]
        })

        const listed = await session.client.listResources()
        expect(listed.resources.map(resource => resource.uri)).toContain('mem-b:///listed.txt')
    })

    it('rejects URIs outside every root with invalidUri', async () => {
        const { a, b } = roots()
        const session = await open({
            roots: [
                { store: a, baseUri: 'mem-a://' },
                { store: b, baseUri: 'mem-b://' }
            ]
        })

        expect(
            await errorOf(
                session.client.request(
                    { method: RESOURCES_STAT_METHOD, params: { uri: 'mem-c:///nope.txt' } },
                    StatResultSchema
                )
            )
        ).toMatchObject({ code: -32_602, data: { uri: 'mem-c:///nope.txt', reason: 'invalidUri' } })
        expect(
            await errorOf(
                session.client.request(
                    { method: RESOURCES_CREATE_METHOD, params: { uri: 'mem-c:///nope.txt', contents: { text: 'x' } } },
                    WriteResultSchema
                )
            )
        ).toMatchObject({ code: -32_602, data: { uri: 'mem-c:///nope.txt', reason: 'invalidUri' } })
    })

    it('rejects duplicate and overlapping roots, and mixed option forms', () => {
        const { a, b } = roots()
        expect(() =>
            server({
                roots: [
                    { store: a, baseUri: 'mem://' },
                    { store: b, baseUri: 'mem:///' }
                ]
            })
        ).toThrow(TypeError)
        expect(() =>
            server({
                roots: [
                    { store: a, baseUri: 'mem://' },
                    { store: b, baseUri: 'mem://nested/' }
                ]
            })
        ).toThrow(TypeError)
        expect(() => server({ roots: [{ store: a, baseUri: 'mem-a://' }], store: b })).toThrow(TypeError)
        expect(() => server({ roots: [{ store: a, baseUri: 'mem-a://' }], baseUri: 'mem-b://' })).toThrow(TypeError)
        expect(() => server({ roots: [{ store: a, baseUri: 'mem-a://' }], list: () => [] })).toThrow(TypeError)
        expect(() => server({})).toThrow(TypeError)
        expect(() => server({ roots: [{ store: a, baseUri: '' }] })).toThrow(TypeError)
    })

    it('disables directory reading only for the root that opts out', async () => {
        const { a, b } = roots()
        const { readDirectory: _readDirectory, ...bWithoutDirectory } = b
        const session = await open({
            roots: [
                { store: a, baseUri: 'mem-a://' },
                { store: bWithoutDirectory, baseUri: 'mem-b://', directoryRead: false }
            ]
        })

        expect(
            session.client.getServerCapabilities()?.extensions?.[RESOURCE_OPERATIONS_EXTENSION_ID]
        ).toEqual({ directoryRead: true })
        const listed = await session.client.request(
            { method: RESOURCES_DIRECTORY_READ_METHOD, params: { uri: 'mem-a:///docs/' } },
            DirectoryReadResultSchema
        )
        expect(listed.resources).toHaveLength(2)
        expect(
            await errorOf(
                session.client.request(
                    { method: RESOURCES_DIRECTORY_READ_METHOD, params: { uri: 'mem-b:///docs/' } },
                    DirectoryReadResultSchema
                )
            )
        ).toMatchObject({
            code: -32_011,
            data: { uri: 'mem-b:///docs/', reason: 'notSupported' }
        })
    })
})
