import type { ResourceStore } from '@modelcontextprotocol/ext-fs/server'

import { NodeFileSystemStore, type NodeFileSystemStoreOptions } from './store.js'

/** Creates a store over `options.root`, the function form used by the localfs server. */
export function nodeFileSystemStore(options: NodeFileSystemStoreOptions): ResourceStore {
    return new NodeFileSystemStore(options)
}

export { NodeFileSystemStore, type NodeFileSystemStoreOptions }
export { isTextualMimeType, mimeTypeOf } from './mime.js'
