import { McpServer } from '@modelcontextprotocol/server'
import { RESOURCE_REVISION_META_KEY } from '@modelcontextprotocol/ext-fs'
import { nodeFileSystemStore } from '@modelcontextprotocol/ext-fs-nodefs'
import { createResourceOperationsExtension, type ResourceRoot } from '@modelcontextprotocol/ext-fs/server'
import { SftpStore, sftpGuide, type SftpConnector } from '@modelcontextprotocol/ext-fs-sftp'

const VERSION = '0.1.0'
const LOCAL_BASE_URI = 'localfs://'
const SFTP_BASE_URI = 'sftp://'

const LOCAL_GUIDE = `# myfs: localfs:// and sftp:// resources

This server exposes one folder on this machine as \`localfs://\` resources and
runtime-mounted SFTP servers as \`sftp://\` resources. This document covers
\`localfs://\`; read \`sftp://\` for the SFTP guide and the live list of mounted
servers.

## localfs

\`localfs://<relative-path>\` addresses a path under the served folder. The
bare root \`localfs://\` is this guide; use \`resources/directory/read\` on it
to list the folder's children.

### Reading

- \`resources/read\` with a \`localfs://<relative-path>\` URI returns the file contents and its revision in the \`io.modelcontextprotocol/resource-revision\` metadata.
- \`resources/stat\` reports the resource (name, size, mime type) and its \`revision\`. Take the revision from here before editing.
- \`resources/directory/read\` on \`localfs://\` or any folder URI lists that folder's immediate children; pass the returned \`cursor\` to page.

### Writing

- \`resources/create\` takes \`{ "text": "..." }\` or \`{ "blob": "<base64>" }\`, plus an optional \`mimeType\`. The parent folder must already exist.
- \`resources/update\` and \`resources/delete\` require \`ifMatch\` set to the revision from \`stat\`. A stale revision fails and the response carries the current revision.
- Revisions are opaque \`sha256:\` strings that change with content or mime type. Always re-read \`stat\` after a write.
- When the server runs with \`--read-only\`, create, update and delete are refused on both schemes; reading and listing still work, and SFTP mounting and unmounting stay available.

## sftp

This same server also serves \`sftp://\`. \`resources/create\` at an authority
root such as \`sftp://user@host:2222/\` mounts that server; \`params.arguments\`
must carry one of \`password\`, \`privateKey\` or \`agent\` (credentials never go
in the URI). After mounting, \`sftp://host/a/b.md\` is \`/a/b.md\` on the remote
server, and the same stat, read, create, update, delete and directory-read
operations apply. Read \`sftp://\` for the SFTP guide and the current mount
list.
`

/** The sftp guide with a note that this process also serves `localfs://`. */
function sftpGuideFor(readOnly: boolean): string {
    return `This same server also serves \`localfs://\` for a folder on this machine; read \`localfs://\` for that guide. This document covers the \`sftp://\` scheme.

${sftpGuide(readOnly)}`
}

export interface LocalFileSystemServerOptions {
    /** Folder to expose as `localfs://`. Must already exist. */
    root: string
    /** Server name reported during initialization. */
    name?: string
    /** Refuse create, update and delete on both schemes. Mounting stays available. */
    readOnly?: boolean
    /** Opens SFTP connections; defaults to the ssh2 client. */
    sftpConnector?: SftpConnector
    /** Serve the `sftp://` scheme. Defaults to true. */
    sftp?: boolean
}

/**
 * An MCP server exposing one folder as `localfs://` resources and
 * runtime-mounted SFTP servers as `sftp://` resources, both through the
 * resource operations extension and with no tools. The bare scheme roots are
 * Markdown guides; SFTP mounts are created with `resources/create` at an
 * authority root and carry their connection `arguments`.
 */
export function createLocalFileSystemServer(options: LocalFileSystemServerOptions): McpServer {
    const local = nodeFileSystemStore({ root: options.root, readOnly: options.readOnly, guide: LOCAL_GUIDE })
    const sftp =
        options.sftp === false
            ? undefined
            : new SftpStore({
                readOnly: options.readOnly,
                connector: options.sftpConnector,
                guide: sftpGuideFor(options.readOnly ?? false)
            })

    const roots: ResourceRoot[] = [
        {
            store: local,
            baseUri: LOCAL_BASE_URI,
            directoryRead: true,
            list: async () => (await local.readDirectory?.(LOCAL_BASE_URI, {}))?.resources ?? []
        }
    ]
    if (sftp !== undefined) {
        roots.push({
            store: sftp,
            baseUri: SFTP_BASE_URI,
            directoryRead: true,
            list: () => sftp.mounts()
        })
    }

    const instructions =
        sftp === undefined
            ? `${LOCAL_GUIDE.trimEnd()}\n\nRead \`localfs://\` for the live guide.\n`
            : `${LOCAL_GUIDE.trimEnd()}\n\n${sftpGuideFor(options.readOnly ?? false).trimEnd()}\n\nRead \`localfs://\` or \`sftp://\` for the live guides.\n`

    const server = new McpServer(
        { name: options.name ?? 'myfs', version: VERSION },
        {
            instructions,
            extensions: [createResourceOperationsExtension({ roots })]
        }
    )

    // The extension's `localfs://{+path}` template does not match the bare
    // scheme roots, so they need literal resources. Their list callbacks cover
    // the scheme contents; these registrations put the guides in the listing.
    server.registerResource(
        'README.md',
        LOCAL_BASE_URI,
        { title: 'localfs guide', mimeType: 'text/markdown' },
        async uri => {
            const revision = (await local.read?.(LOCAL_BASE_URI))?.revision
            const meta = revision === undefined ? {} : { _meta: { [RESOURCE_REVISION_META_KEY]: revision } }
            return { contents: [{ uri: uri.href, mimeType: 'text/markdown', ...meta, text: LOCAL_GUIDE }] }
        }
    )
    if (sftp !== undefined) {
        server.registerResource(
            'README.md',
            SFTP_BASE_URI,
            { title: 'sftp guide', mimeType: 'text/markdown' },
            async uri => {
                const read = await sftp.read(SFTP_BASE_URI)
                const meta =
                    read?.revision === undefined ? {} : { _meta: { [RESOURCE_REVISION_META_KEY]: read.revision } }
                return {
                    contents: [{ uri: uri.href, mimeType: 'text/markdown', ...meta, text: sftp.guideText() }]
                }
            }
        )
    }
    return server
}
