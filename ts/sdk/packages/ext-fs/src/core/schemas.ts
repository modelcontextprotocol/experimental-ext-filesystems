import * as z from 'zod/v4'

import { CHANGE_EFFECTS } from './constants.js'

/**
 * Core `Resource` shape (spec 2026-07-28). Kept structural and loose on
 * purpose: the extension must be able to return resources the core schema
 * later grows fields for.
 */
export const ResourceSchema = z.looseObject({
    uri: z.string(),
    name: z.string(),
    title: z.string().optional(),
    description: z.string().optional(),
    mimeType: z.string().optional(),
    size: z.number().int().nonnegative().optional(),
    annotations: z.looseObject({ lastModified: z.string().optional() }).optional(),
    _meta: z.record(z.string(), z.unknown()).optional()
})
export type Resource = z.infer<typeof ResourceSchema>

/**
 * Content of a create/update request: core `TextResourceContents` or
 * `BlobResourceContents` without `uri` (the method's `uri` names the target).
 * `blob` is base64 on the wire.
 */
export const ContentsSchema = z.union([
    z.object({ mimeType: z.string().optional(), text: z.string() }),
    z.object({ mimeType: z.string().optional(), blob: z.string() })
])
export type Contents = z.infer<typeof ContentsSchema>

export const ChangeEntrySchema = z.object({
    uri: z.string(),
    effect: z.enum(CHANGE_EFFECTS),
    previousRevision: z.string().optional(),
    revision: z.string().optional()
})
export type ChangeEntry = z.infer<typeof ChangeEntrySchema>

export const ChangesSchema = z.array(ChangeEntrySchema)
export type Changes = z.infer<typeof ChangesSchema>

const CacheFieldsSchema = z.object({
    ttlMs: z.number().int().nonnegative().optional(),
    cacheScope: z.enum(['public', 'private']).optional()
})

export const StatParamsSchema = z.looseObject({ uri: z.string() })
export type StatParams = z.infer<typeof StatParamsSchema>

/** `resources/stat` result: a core `Resource` plus the current revision. */
export const StatResultSchema = z.looseObject({
    resource: ResourceSchema,
    revision: z.string(),
    ttlMs: z.number().int().nonnegative().optional(),
    cacheScope: z.enum(['public', 'private']).optional()
})
export type StatResult = z.infer<typeof StatResultSchema>

export const CreateParamsSchema = z.looseObject({
    uri: z.string(),
    contents: ContentsSchema
})
export type CreateParams = z.infer<typeof CreateParamsSchema>

export const UpdateParamsSchema = z.looseObject({
    uri: z.string(),
    contents: ContentsSchema,
    ifMatch: z.string()
})
export type UpdateParams = z.infer<typeof UpdateParamsSchema>

export const DeleteParamsSchema = z.looseObject({ uri: z.string(), ifMatch: z.string() })
export type DeleteParams = z.infer<typeof DeleteParamsSchema>

/** Result of a successful `resources/create` or `resources/update`. */
export const WriteResultSchema = z.looseObject({
    resource: ResourceSchema,
    revision: z.string(),
    changes: ChangesSchema
})
export type WriteResult = z.infer<typeof WriteResultSchema>

/** Result of a successful `resources/delete`. */
export const DeleteResultSchema = z.looseObject({ changes: ChangesSchema })
export type DeleteResult = z.infer<typeof DeleteResultSchema>

export const DirectoryReadParamsSchema = z.looseObject({ uri: z.string(), cursor: z.string().optional() })
export type DirectoryReadParams = z.infer<typeof DirectoryReadParamsSchema>

export const DirectoryReadResultSchema = z.looseObject({
    resources: z.array(ResourceSchema),
    nextCursor: z.string().optional()
})
export type DirectoryReadResult = z.infer<typeof DirectoryReadResultSchema>

/**
 * Value at `capabilities.extensions["io.modelcontextprotocol/resource-operations"]`.
 * Declaring the extension commits the server to serving the four write-path
 * methods; `directoryRead` additionally promises `resources/directory/read`.
 */
export const ResourceOperationsCapabilitySchema = z.looseObject({
    directoryRead: z.boolean().optional()
})
export type ResourceOperationsCapability = z.infer<typeof ResourceOperationsCapabilitySchema>

export const ERROR_REASONS = ['notFound', 'invalidUri', 'revisionMismatch', 'alreadyExists', 'notSupported'] as const

/** `data` of a JSON-RPC error the extension defines. `reason` is the stable discriminator. */
export const ResourceOperationErrorDataSchema = z.looseObject({
    uri: z.string(),
    reason: z.enum(ERROR_REASONS),
    currentRevision: z.string().optional()
})
export type ResourceOperationErrorData = z.infer<typeof ResourceOperationErrorDataSchema>

export { CacheFieldsSchema }
