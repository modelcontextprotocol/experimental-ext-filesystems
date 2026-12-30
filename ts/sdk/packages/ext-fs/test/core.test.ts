import { describe, expect, it } from 'vitest'

import {
    RESOURCE_OPERATIONS_EXTENSION_ID,
    StatResultSchema,
    ContentsSchema,
    WriteResultSchema,
    DirectoryReadResultSchema,
    capabilityOf,
    errorDataOf
} from '../src/index.js'

describe('capability', () => {
    it('reads the declared settings', () => {
        expect(capabilityOf({ extensions: { [RESOURCE_OPERATIONS_EXTENSION_ID]: { directoryRead: true } } })).toEqual({
            directoryRead: true
        })
    })

    it('is undefined when not declared', () => {
        expect(capabilityOf({ extensions: {} })).toBeUndefined()
        expect(capabilityOf(undefined)).toBeUndefined()
    })

    it('degrades a malformed entry to no directoryRead', () => {
        expect(capabilityOf({ extensions: { [RESOURCE_OPERATIONS_EXTENSION_ID]: { directoryRead: 'yes' } } })).toEqual({
            directoryRead: false
        })
    })
})

describe('schemas', () => {
    it('accepts text and blob contents without uri', () => {
        expect(ContentsSchema.parse({ text: 'hi', mimeType: 'text/plain' })).toEqual({ text: 'hi', mimeType: 'text/plain' })
        expect(ContentsSchema.parse({ blob: 'aGk=' })).toEqual({ blob: 'aGk=' })
        // `uri` is not part of contents; unknown keys are stripped, not round-tripped.
        expect(ContentsSchema.parse({ uri: 'localfs://x', text: 'hi' })).toEqual({ text: 'hi' })
    })

    it('parses a stat result with cache fields', () => {
        const parsed = StatResultSchema.parse({
            resource: { uri: 'localfs://a.txt', name: 'a.txt', size: 2, mimeType: 'text/plain' },
            revision: 'sha256:00',
            ttlMs: 0,
            cacheScope: 'private'
        })
        expect(parsed.resource.uri).toBe('localfs://a.txt')
        expect(parsed.revision).toBe('sha256:00')
    })

    it('requires changes on write results and ifMatch is validated by callers', () => {
        expect(
            WriteResultSchema.safeParse({
                resource: { uri: 'localfs://a.txt', name: 'a.txt' },
                revision: 'r2',
                changes: [{ uri: 'localfs://a.txt', effect: 'updated', previousRevision: 'r1', revision: 'r2' }]
            }).success
        ).toBe(true)
    })

    it('parses directory pages', () => {
        expect(
            DirectoryReadResultSchema.parse({
                resources: [{ uri: 'localfs://dir', name: 'dir', mimeType: 'inode/directory' }],
                nextCursor: '2'
            }).nextCursor
        ).toBe('2')
    })

    it('recognises extension error data only', () => {
        expect(errorDataOf({ uri: 'localfs://a', reason: 'revisionMismatch', currentRevision: 'r2' })).toMatchObject({
            reason: 'revisionMismatch'
        })
        expect(errorDataOf({ code: 1 })).toBeUndefined()
    })
})
