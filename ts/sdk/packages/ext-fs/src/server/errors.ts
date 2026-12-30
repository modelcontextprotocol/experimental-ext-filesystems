/**
 * Expected losses a {@linkcode ResourceStore} reports. The extension maps
 * each to the extension's JSON-RPC error shape; a store throws these instead
 * of inventing wire codes.
 */

export class ResourceMissingError extends Error {
    readonly uri: string

    constructor(uri: string) {
        super(`No resource exists at ${uri}`)
        this.name = 'ResourceMissingError'
        this.uri = uri
    }
}

/** A URI the store cannot address at all (malformed, outside its scheme, traversal). */
export class InvalidUriError extends Error {
    readonly uri: string

    constructor(uri: string) {
        super(`Invalid resource URI: ${uri}`)
        this.name = 'InvalidUriError'
        this.uri = uri
    }
}

export class RevisionMismatchError extends Error {
    readonly uri: string
    readonly currentRevision: string

    constructor(uri: string, currentRevision: string) {
        super(`Revision mismatch for ${uri}: current revision is ${currentRevision}`)
        this.name = 'RevisionMismatchError'
        this.uri = uri
        this.currentRevision = currentRevision
    }
}

export class AlreadyExistsError extends Error {
    readonly uri: string
    readonly currentRevision: string

    constructor(uri: string, currentRevision: string) {
        super(`${uri} already exists at revision ${currentRevision}`)
        this.name = 'AlreadyExistsError'
        this.uri = uri
        this.currentRevision = currentRevision
    }
}

export class NotSupportedError extends Error {
    readonly uri: string

    constructor(uri: string) {
        super(`The operation is not supported for ${uri}`)
        this.name = 'NotSupportedError'
        this.uri = uri
    }
}

/**
 * A store-level failure outside the typed resource losses. Maps to a plain
 * `InvalidParams` carrying the store's message and no `data`, so the client
 * receives the message instead of a reclassified not-found error.
 */
export class OperationFailedError extends Error {
    readonly uri: string

    constructor(uri: string, message: string, options?: ErrorOptions) {
        super(message, options)
        this.name = 'OperationFailedError'
        this.uri = uri
    }
}
