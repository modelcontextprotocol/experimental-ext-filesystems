import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import {
    InvalidUriError,
    NotSupportedError,
    ResourceMissingError,
    RevisionMismatchError,
    type WriteOutcome
} from '@modelcontextprotocol/ext-fs/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { nodeFileSystemStore, type NodeFileSystemStore } from '../src/index.js'

describe('nodeFileSystemStore', () => {
    let root: string
    let store: NodeFileSystemStore

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'ts-fs-ext-store-'))
        store = nodeFileSystemStore({ root }) as NodeFileSystemStore
    })

    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true })
    })

    it('creates, stats, updates and deletes a file', async () => {
        await expect(store.create('localfs://notes/a.txt', { text: 'one' })).rejects.toBeInstanceOf(ResourceMissingError)
        await fs.mkdir(path.join(root, 'notes'))
        const created = await store.create('localfs://notes/a.txt', { text: 'one' })
        expect(created.resource).toMatchObject({
            uri: 'localfs://notes/a.txt',
            name: 'a.txt',
            size: 3,
            mimeType: 'text/plain'
        })
        expect(created.revision).toMatch(/^sha256:[0-9a-f]{64}$/)
        expect(created.revision).toBe(
            `sha256:${createHash('sha256').update('text/plain').update('\0').update('one').digest('hex')}`
        )
        expect(created.changes).toEqual([{ uri: 'localfs://notes/a.txt', effect: 'created', revision: created.revision }])

        const stat = await store.stat('localfs://notes/a.txt')
        expect(stat.revision).toBe(created.revision)
        expect(stat.resource.annotations?.lastModified).toBeTypeOf('string')

        await expect(store.create('localfs://notes/a.txt', { text: 'again' })).rejects.toMatchObject({
            name: 'AlreadyExistsError',
            currentRevision: created.revision
        })

        const updated = await store.update('localfs://notes/a.txt', { text: 'two' }, created.revision)
        expect(updated.revision).not.toBe(created.revision)
        expect(updated.resource.size).toBe(3)
        expect((await store.read('localfs://notes/a.txt'))?.text).toBe('two')

        await expect(store.update('localfs://notes/a.txt', { text: 'three' }, created.revision)).rejects.toBeInstanceOf(
            RevisionMismatchError
        )

        const deleted = await store.delete('localfs://notes/a.txt', updated.revision)
        expect(deleted.changes).toEqual([
            { uri: 'localfs://notes/a.txt', effect: 'deleted', previousRevision: updated.revision }
        ])
        await expect(store.stat('localfs://notes/a.txt')).rejects.toBeInstanceOf(ResourceMissingError)
    })

    it('changes the revision when content or mime type changes', async () => {
        const created = await store.create('localfs://a.txt', { text: 'same' })
        const sameContent = await store.update('localfs://a.txt', { text: 'same' }, created.revision)
        expect(sameContent.revision).toBe(created.revision)

        const otherContent = await store.update('localfs://a.txt', { text: 'different' }, created.revision)
        expect(otherContent.revision).not.toBe(created.revision)

        const otherMime = await store.update(
            'localfs://a.txt',
            { text: 'different', mimeType: 'application/json' },
            otherContent.revision
        )
        expect(otherMime.revision).not.toBe(otherContent.revision)
        expect((await store.stat('localfs://a.txt')).resource.mimeType).toBe('application/json')
        expect((await store.stat('localfs://a.txt')).revision).toBe(otherMime.revision)
    })

    it('never reuses a revision after delete and recreate', async () => {
        const first = await store.create('localfs://a.txt', { text: 'same' })
        await store.delete('localfs://a.txt', first.revision)
        const second = await store.create('localfs://a.txt', { text: 'same' })
        expect(second.revision).not.toBe(first.revision)
        expect((await store.stat('localfs://a.txt')).revision).toBe(second.revision)
    })

    it('serializes concurrent updates and lets exactly one win', async () => {
        const created = await store.create('localfs://a.txt', { text: 'start' })
        const results = await Promise.allSettled([
            store.update('localfs://a.txt', { text: 'first' }, created.revision),
            store.update('localfs://a.txt', { text: 'second' }, created.revision)
        ])
        const fulfilled = results.filter(result => result.status === 'fulfilled')
        const rejected = results.filter(result => result.status === 'rejected')
        expect(fulfilled).toHaveLength(1)
        expect(rejected).toHaveLength(1)
        expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(RevisionMismatchError)
        expect((rejected[0] as PromiseRejectedResult).reason.currentRevision).toBe(
            (fulfilled[0] as PromiseFulfilledResult<WriteOutcome>).value.revision
        )
    })

    it('lets exactly one of two concurrent creates win', async () => {
        const results = await Promise.allSettled([
            store.create('localfs://race.txt', { text: 'first' }),
            store.create('localfs://race.txt', { text: 'second' })
        ])
        const fulfilled = results.filter(result => result.status === 'fulfilled')
        const rejected = results.filter(result => result.status === 'rejected')
        expect(fulfilled).toHaveLength(1)
        expect(rejected).toHaveLength(1)
        expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
            name: 'AlreadyExistsError',
            currentRevision: (fulfilled[0] as PromiseFulfilledResult<WriteOutcome>).value.revision
        })
    })

    it('preserves segment casing in URIs', async () => {
        await fs.mkdir(path.join(root, 'Notes'))
        await fs.writeFile(path.join(root, 'Notes', 'A.txt'), 'case')
        const stat = await store.stat('localfs://Notes/A.txt')
        expect(stat.resource.uri).toBe('localfs://Notes/A.txt')
        expect(stat.resource.name).toBe('A.txt')
        expect((await store.read('localfs://Notes/A.txt'))?.text).toBe('case')
    })

    it('rejects traversal and malformed URIs', async () => {
        await expect(store.stat('localfs://../x')).rejects.toBeInstanceOf(InvalidUriError)
        await expect(store.stat('localfs://%2e%2e/x')).rejects.toBeInstanceOf(InvalidUriError)
        await expect(store.stat('localfs://a/%2e%2e/x')).rejects.toBeInstanceOf(InvalidUriError)
        await expect(store.create('localfs://a/..%2fx', { text: 'x' })).rejects.toBeInstanceOf(InvalidUriError)
        await expect(store.stat('other://a.txt')).rejects.toBeInstanceOf(InvalidUriError)
        await expect(store.stat('localfs://a//b')).rejects.toBeInstanceOf(InvalidUriError)
        await expect(store.stat('localfs://a%5cb')).rejects.toBeInstanceOf(InvalidUriError)
    })

    it('refuses symlinks that escape the root', async () => {
        const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'ts-fs-ext-outside-'))
        try {
            await fs.writeFile(path.join(outside, 'secret.txt'), 'secret')
            await fs.symlink(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'))
            await fs.symlink(outside, path.join(root, 'escape'))

            await expect(store.stat('localfs://link.txt')).rejects.toBeInstanceOf(NotSupportedError)
            await expect(store.read('localfs://link.txt')).rejects.toBeInstanceOf(NotSupportedError)
            await expect(store.update('localfs://link.txt', { text: 'x' }, 'r')).rejects.toBeInstanceOf(NotSupportedError)
            await expect(store.delete('localfs://link.txt', 'r')).rejects.toBeInstanceOf(NotSupportedError)
            await expect(store.create('localfs://escape/new.txt', { text: 'x' })).rejects.toBeInstanceOf(NotSupportedError)
        } finally {
            await fs.rm(outside, { recursive: true, force: true })
        }
    })

    it('lists immediate children with pagination', async () => {
        await fs.mkdir(path.join(root, 'sub'))
        await fs.writeFile(path.join(root, 'sub', 'inner.txt'), 'inner')
        for (let index = 0; index < 105; index++) {
            const name = `file-${String(index).padStart(3, '0')}.txt`
            await fs.writeFile(path.join(root, name), name)
        }

        const first = await store.readDirectory('localfs://', {})
        expect(first?.resources).toHaveLength(100)
        expect(first?.nextCursor).toBeTypeOf('string')
        const names = first?.resources.map(resource => resource.name)
        expect(names).toContain('file-000.txt')
        expect(names).not.toContain('sub')

        const second = await store.readDirectory('localfs://', { cursor: first?.nextCursor })
        expect(second?.resources).toHaveLength(6)
        expect(second?.nextCursor).toBeUndefined()
        expect(second?.resources.map(resource => resource.name)).toContain('sub')
        expect(second?.resources.find(resource => resource.name === 'sub')).toMatchObject({
            mimeType: 'inode/directory',
            uri: 'localfs://sub'
        })
        const all = [...(names ?? []), ...(second?.resources.map(resource => resource.name) ?? [])]
        expect(all).toEqual([...new Set(all)].sort())
        expect(all).toHaveLength(106)

        await expect(store.readDirectory('localfs://file-000.txt', {})).rejects.toBeInstanceOf(NotSupportedError)
    })

    it('refuses mutations when read-only', async () => {
        const uri = 'localfs://present.txt'
        await fs.writeFile(path.join(root, 'present.txt'), 'present')
        const readOnlyStore = nodeFileSystemStore({ root, readOnly: true }) as NodeFileSystemStore

        await expect(readOnlyStore.create('localfs://new.txt', { text: 'x' })).rejects.toBeInstanceOf(NotSupportedError)
        await expect(readOnlyStore.update(uri, { text: 'x' }, 'r')).rejects.toBeInstanceOf(NotSupportedError)
        await expect(readOnlyStore.delete(uri, 'r')).rejects.toBeInstanceOf(NotSupportedError)

        const stat = await readOnlyStore.stat(uri)
        expect(stat.revision).toMatch(/^sha256:/)
        expect((await readOnlyStore.read(uri))?.text).toBe('present')
        expect((await readOnlyStore.readDirectory('localfs://', {}))?.resources.map(resource => resource.name)).toContain(
            'present.txt'
        )
    })

    it('derives a directory revision from child revisions', async () => {
        await fs.writeFile(path.join(root, 'a.txt'), 'one')
        await fs.writeFile(path.join(root, 'b.txt'), 'two')
        const first = await store.stat('localfs://')
        await fs.writeFile(path.join(root, 'b.txt'), 'changed')
        const second = await store.stat('localfs://')
        expect(second.revision).not.toBe(first.revision)
        expect(second.resource.mimeType).toBe('inode/directory')
        expect(second.resource.size).toBeUndefined()
    })

    it('serves a configured guide as a virtual Markdown root', async () => {
        const guide = '# localfs\n\nUse `resources/read` and `resources/create`.\n'
        const guided = nodeFileSystemStore({ root, guide }) as NodeFileSystemStore
        const revision = `sha256:${createHash('sha256').update(guide).digest('hex')}`

        const stat = await guided.stat('localfs://')
        expect(stat.resource).toEqual({
            uri: 'localfs://',
            name: 'README.md',
            size: Buffer.byteLength(guide),
            mimeType: 'text/markdown'
        })
        expect(stat.revision).toBe(revision)

        expect(await guided.read('localfs://')).toEqual({ text: guide, mimeType: 'text/markdown', revision })
        expect(await guided.revisionOf('localfs://')).toBe(revision)

        await fs.writeFile(path.join(root, 'seeded.txt'), 'seeded')
        await guided.create('localfs://other.txt', { text: 'other' })
        const listed = (await guided.readDirectory('localfs://', {}))?.resources.map(resource => resource.name) ?? []
        expect(listed).toContain('seeded.txt')
        expect(listed).toContain('other.txt')
        expect(listed).not.toContain('.ts-fs-ext-meta.json')
        expect(listed).not.toContain('README.md')

        await expect(guided.create('localfs://', { text: 'x' })).rejects.toMatchObject({ name: 'AlreadyExistsError' })
        await expect(guided.update('localfs://', { text: 'x' }, revision)).rejects.toBeInstanceOf(NotSupportedError)
        await expect(guided.delete('localfs://', revision)).rejects.toBeInstanceOf(NotSupportedError)
    })

    it('keeps the root a directory when no guide is configured', async () => {
        await fs.writeFile(path.join(root, 'seeded.txt'), 'seeded')
        const stat = await store.stat('localfs://')
        expect(stat.resource.mimeType).toBe('inode/directory')
        expect(stat.resource.name).toBe(path.basename(root))
        await expect(store.read('localfs://')).rejects.toBeInstanceOf(NotSupportedError)
        expect((await store.readDirectory('localfs://', {}))?.resources.map(resource => resource.name)).toEqual([
            'seeded.txt'
        ])
    })

    it('reads binary files as blobs and unknown extensions as text/plain', async () => {
        const bytes = Uint8Array.from([0, 1, 2, 255])
        await fs.writeFile(path.join(root, 'image.png'), bytes)
        const stat = await store.stat('localfs://image.png')
        expect(stat.resource.mimeType).toBe('image/png')
        const read = await store.read('localfs://image.png')
        expect(read?.blob).toEqual(bytes)
        expect(read?.text).toBeUndefined()

        await fs.writeFile(path.join(root, 'file.unknown'), 'plain')
        expect((await store.stat('localfs://file.unknown')).resource.mimeType).toBe('text/plain')
    })
})
