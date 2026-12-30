import { McpServer, ResourceTemplate } from '@modelcontextprotocol/server'
import { RESOURCE_REVISION_META_KEY } from '@modelcontextprotocol/ext-fs'
import { createResourceOperationsExtension } from '@modelcontextprotocol/ext-fs/server'

import { sftpGuide } from './guide.js'
import { SftpStore, type SftpStoreOptions } from './store.js'

const VERSION = '0.1.0'
const BASE_URI = 'sftp://'
const GUIDE_URI = 'sftp://'

export interface SftpServerOptions extends SftpStoreOptions {
    /** Server name reported during initialization. */
    name?: string
}

/**
 * An MCP server exposing runtime-mounted SFTP servers as `sftp://` resources:
 * the resource operations extension, mount listing, and no tools. Mounts are
 * created with `resources/create` at the authority root (`sftp://user@host/`)
 * and carry their connection `arguments`. Reading `sftp://` returns the guide
 * that is also the server's instructions.
 */
export function createSftpServer(options: SftpServerOptions = {}): McpServer {
    const store = new SftpStore(options)
    const guide = options.guide ?? sftpGuide(options.readOnly ?? false)
    // Instructions are sent only at initialize, so they name the live resource
    // instead of embedding a mount list that would immediately go stale.
    const instructions = `${guide.trimEnd()}\n\nRead \`sftp://\` for the live list of mounted servers and their navigation examples; this document is regenerated on every read.\n`
    const server = new McpServer(
        { name: options.name ?? 'sftp', version: VERSION },
        {
            instructions,
            extensions: [
                createResourceOperationsExtension({
                    store,
                    baseUri: BASE_URI,
                    directoryRead: true,
                    list: () => [store.guideResource(), ...store.mounts()]
                })
            ]
        }
    )

    // The extension's `sftp://{+path}` template does not match the bare
    // authority, so the root document needs its own literal resource. Its
    // empty list keeps `resources/list` to the extension's single guide entry.
    server.registerResource(
        'guide',
        new ResourceTemplate(GUIDE_URI, { list: async () => ({ resources: [] }) }),
        { mimeType: 'text/markdown' },
        async uri => {
            const read = await store.read(uri.href)
            const meta =
                read?.revision === undefined ? {} : { _meta: { [RESOURCE_REVISION_META_KEY]: read.revision } }
            return {
                contents: [{ uri: GUIDE_URI, mimeType: read?.mimeType, ...meta, text: read?.text ?? '' }]
            }
        }
    )
    return server
}
