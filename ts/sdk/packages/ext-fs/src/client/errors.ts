import { ProtocolError } from '@modelcontextprotocol/client'
import { errorDataOf, RESOURCE_OPERATIONS_EXTENSION_ID } from '../core/index.js'

/** Base class for errors the extension's `data.reason` maps to. */
export class ResourceOperationError extends Error {
    readonly uri: string

    constructor(name: string, uri: string, message: string, options?: ErrorOptions) {
        super(message, options)
        this.name = name
        this.uri = uri
    }
}

/** The server has no resource at `uri`. */
export class ResourceNotFoundError extends ResourceOperationError {
    constructor(uri: string, options?: ErrorOptions) {
        super('ResourceNotFoundError', uri, `Resource not found: ${uri}`, options)
    }
}

/** The server rejected `uri` as malformed. */
export class InvalidUriError extends ResourceOperationError {
    constructor(uri: string, options?: ErrorOptions) {
        super('InvalidUriError', uri, `Invalid resource URI: ${uri}`, options)
    }
}

/** `ifMatch` did not name the resource's current revision. */
export class RevisionMismatchError extends ResourceOperationError {
    readonly currentRevision: string | undefined

    constructor(uri: string, currentRevision: string | undefined, options?: ErrorOptions) {
        super(
            'RevisionMismatchError',
            uri,
            `Revision mismatch for ${uri}${currentRevision === undefined ? '' : ` (current revision: ${currentRevision})`}`,
            options
        )
        this.currentRevision = currentRevision
    }
}

/** `create` found a resource already at `uri`. */
export class AlreadyExistsError extends ResourceOperationError {
    readonly currentRevision: string | undefined

    constructor(uri: string, currentRevision: string | undefined, options?: ErrorOptions) {
        super(
            'AlreadyExistsError',
            uri,
            `Resource already exists: ${uri}${currentRevision === undefined ? '' : ` (current revision: ${currentRevision})`}`,
            options
        )
        this.currentRevision = currentRevision
    }
}

/** The server cannot perform the operation on `uri`. */
export class NotSupportedError extends ResourceOperationError {
    constructor(uri: string, options?: ErrorOptions) {
        super('NotSupportedError', uri, `Operation not supported for ${uri}`, options)
    }
}

/** The connected server did not declare the resource operations extension. */
export class ExtensionNotDeclaredError extends Error {
    readonly extensionId: string

    constructor(extensionId: string = RESOURCE_OPERATIONS_EXTENSION_ID) {
        super(`Server did not declare the ${extensionId} extension`)
        this.name = 'ExtensionNotDeclaredError'
        this.extensionId = extensionId
    }
}

/**
 * Maps a protocol error's stable `data.reason` to a typed error. The numeric
 * code is deliberately ignored: it is provisional, while `reason` is stable.
 * Errors that are not the extension's pass through unchanged.
 */
export function classifyError(error: unknown): Error {
    if (error instanceof ProtocolError) {
        const data = errorDataOf(error.data)
        if (data !== undefined) {
            const options: ErrorOptions = { cause: error }
            switch (data.reason) {
                case 'notFound':
                    return new ResourceNotFoundError(data.uri, options)
                case 'invalidUri':
                    return new InvalidUriError(data.uri, options)
                case 'revisionMismatch':
                    return new RevisionMismatchError(data.uri, data.currentRevision, options)
                case 'alreadyExists':
                    return new AlreadyExistsError(data.uri, data.currentRevision, options)
                case 'notSupported':
                    return new NotSupportedError(data.uri, options)
            }
        }
    }
    if (error instanceof Error) return error
    return new Error(`Non-Error thrown: ${String(error)}`, { cause: error })
}
