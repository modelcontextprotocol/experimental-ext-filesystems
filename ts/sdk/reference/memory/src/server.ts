import { McpServer } from '@modelcontextprotocol/server'
import { createResourceOperationsExtension, memoryStore, type MemorySeedValue } from '@modelcontextprotocol/ext-fs/server'

const VERSION = '0.1.0'
const BASE_URI = 'mem:///'

const DEFAULT_GUIDE = `# memory: in-memory mem:/// resources

This server is backed by the \`memoryStore\` reference store. It is ephemeral:
resources live only for the lifetime of the server process.

\`mem:///<path>\` addresses an in-memory resource. Use \`resources/stat\`,
\`resources/read\`, \`resources/directory/read\`, \`resources/create\`,
\`resources/update\` and \`resources/delete\` through the resource operations
extension. Writes require the current revision from \`resources/stat\` or the
previous create/update response.
`

const DEFAULT_SEED: Record<string, MemorySeedValue> = {
    'mem:///hello.md': {
        text: '# Hello from memory\n\nThis resource lives in `memoryStore` and disappears when the server exits.\n',
        mimeType: 'text/markdown'
    },
    'mem:///notes/alpha.md': {
        text: '# Alpha\n\nA seeded note in an in-memory directory.\n',
        mimeType: 'text/markdown'
    },
    'mem:///notes/beta.txt': {
        text: 'A seeded plain-text note.\n',
        mimeType: 'text/plain'
    }
}

export interface MemoryServerOptions {
    /** Server name reported during initialization. */
    name?: string
    /** Seeded resources, keyed by absolute URI. Defaults to a small demo workspace. */
    seed?: Record<string, MemorySeedValue>
    /** Markdown guide in server instructions. */
    guide?: string
}

export function createMemoryServer(options: MemoryServerOptions = {}): McpServer {
    const store = memoryStore(options.seed ?? DEFAULT_SEED)
    return new McpServer(
        { name: options.name ?? 'memory', version: VERSION },
        {
            instructions: options.guide ?? DEFAULT_GUIDE,
            extensions: [
                createResourceOperationsExtension({
                    store,
                    baseUri: BASE_URI,
                    directoryRead: true,
                    list: async () => (await store.readDirectory?.(BASE_URI, {}))?.resources ?? []
                })
            ]
        }
    )
}
