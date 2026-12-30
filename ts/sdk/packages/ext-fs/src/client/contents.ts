import { encodeBase64, type Contents } from '../core/index.js'

export { encodeBase64 }

/**
 * Content accepted by {@linkcode ResourceOperationsClient.create} and
 * {@linkcode ResourceOperationsClient.update}: the core text or blob shape,
 * with blob bytes as a `Uint8Array` rather than the wire's base64 string.
 */
export type ResourceContentsInput = { mimeType?: string; text: string } | { mimeType?: string; blob: Uint8Array }

/** Converts caller content to the wire shape, base64-encoding blob bytes. */
export function encodeContents(contents: ResourceContentsInput): Contents {
    if ('text' in contents) {
        return contents.mimeType === undefined ? { text: contents.text } : { mimeType: contents.mimeType, text: contents.text }
    }
    const blob = encodeBase64(contents.blob)
    return contents.mimeType === undefined ? { blob } : { mimeType: contents.mimeType, blob }
}
