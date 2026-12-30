import { RESOURCE_OPERATIONS_EXTENSION_ID, type ResourceOperationReason } from './constants.js'
import {
    ResourceOperationErrorDataSchema,
    ResourceOperationsCapabilitySchema,
    type ResourceOperationErrorData,
    type ResourceOperationsCapability
} from './schemas.js'

/** The slice of a negotiated capabilities object this extension reads. */
export interface CapabilitiesWithExtensions {
    extensions?: Record<string, unknown>
}

/**
 * Reads the extension's advertised settings from a peer's capabilities.
 *
 * Returns `undefined` when the peer did not declare the extension. A declared
 * but malformed entry degrades to `{ directoryRead: false }` rather than
 * throwing: a peer that advertises the extension still serves the four
 * write-path methods, and only the optional listing flag is lost.
 */
export function capabilityOf(capabilities: CapabilitiesWithExtensions | undefined): ResourceOperationsCapability | undefined {
    const raw = capabilities?.extensions?.[RESOURCE_OPERATIONS_EXTENSION_ID]
    if (raw === undefined) return undefined
    const parsed = ResourceOperationsCapabilitySchema.safeParse(raw)
    return parsed.success ? parsed.data : { directoryRead: false }
}

/** True when the peer declared the extension (regardless of settings). */
export function isDeclared(capabilities: CapabilitiesWithExtensions | undefined): boolean {
    return capabilities?.extensions?.[RESOURCE_OPERATIONS_EXTENSION_ID] !== undefined
}

/** Parses a JSON-RPC error `data` payload, or returns `undefined` when it is not ours. */
export function errorDataOf(data: unknown): ResourceOperationErrorData | undefined {
    const parsed = ResourceOperationErrorDataSchema.safeParse(data)
    return parsed.success ? parsed.data : undefined
}

export type { ResourceOperationErrorData, ResourceOperationReason }
