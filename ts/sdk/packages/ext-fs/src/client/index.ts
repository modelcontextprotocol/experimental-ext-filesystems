export { ResourceOperationsClient, MAX_DIRECTORY_PAGES } from './client.js'
export { encodeBase64, encodeContents, type ResourceContentsInput } from './contents.js'
export {
    AlreadyExistsError,
    classifyError,
    ExtensionNotDeclaredError,
    InvalidUriError,
    NotSupportedError,
    ResourceNotFoundError,
    ResourceOperationError,
    RevisionMismatchError
} from './errors.js'
export { createResourceOperationsClient } from './extension.js'
