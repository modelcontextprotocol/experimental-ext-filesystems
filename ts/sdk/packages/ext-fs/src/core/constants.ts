/**
 * Provisional extension identifier and wire names from the Filesystems WG
 * "resource operations" strawman:
 * https://github.com/modelcontextprotocol/experimental-ext-filesystems/blob/main/docs/proposals/resource-operations.md
 *
 * Experimental: identifier, method names, error codes and `_meta` key may move
 * while the working group settles them.
 */

export const RESOURCE_OPERATIONS_EXTENSION_ID = 'io.modelcontextprotocol/resource-operations'

export const RESOURCES_STAT_METHOD = 'resources/stat'
export const RESOURCES_CREATE_METHOD = 'resources/create'
export const RESOURCES_UPDATE_METHOD = 'resources/update'
export const RESOURCES_DELETE_METHOD = 'resources/delete'
/** SEP-2640 method, reused unchanged. Gated by the extension's own `directoryRead` flag. */
export const RESOURCES_DIRECTORY_READ_METHOD = 'resources/directory/read'

/** `_meta` key carrying a resource revision on wire shapes the extension may not retype. */
export const RESOURCE_REVISION_META_KEY = 'io.modelcontextprotocol/resource-revision'

/** Provisional implementation-defined code for precondition failures (`revisionMismatch`, `alreadyExists`). */
export const PRECONDITION_FAILED_CODE = -32_010
/** Provisional implementation-defined code for operations a server cannot perform on a URI. */
export const NOT_SUPPORTED_CODE = -32_011

/** Directory resources use this mime type, per SEP-2640. */
export const DIRECTORY_MIME_TYPE = 'inode/directory'

export const CHANGE_EFFECTS = ['created', 'updated', 'deleted'] as const
export type ChangeEffect = (typeof CHANGE_EFFECTS)[number]

export type ResourceOperationReason = 'notFound' | 'invalidUri' | 'revisionMismatch' | 'alreadyExists' | 'notSupported'
