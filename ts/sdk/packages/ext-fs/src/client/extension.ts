import type { ClientExtension } from '@modelcontextprotocol/client'
import { RESOURCE_OPERATIONS_EXTENSION_ID } from '../core/index.js'

/**
 * The client half of the resource operations extension. It declares the
 * extension, which is all a host must do; the facade in
 * {@linkcode ResourceOperationsClient} sends the extension's requests.
 */
export function createResourceOperationsClient(): ClientExtension {
    return {
        id: RESOURCE_OPERATIONS_EXTENSION_ID,
        setup(ctx) {
            ctx.capability({})
        }
    }
}
