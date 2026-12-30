/**
 * The base how-to document for the `sftp://` scheme, used as the server's
 * `instructions` and as the fixed part of the live `sftp://` guide. It never
 * names a specific mount: the store appends the current mounts on every read,
 * so this text can be cached at initialize time without going stale.
 */
export function sftpGuide(readOnly: boolean): string {
  const server = readOnly
    ? 'This server is read-only: remote-file create, update and delete are refused with notSupported, while mounting and unmounting still work.'
    : 'This server allows remote-file writes on mounted paths.'
  return `# sftp:// resources

This MCP server can serve more than one scheme; the SFTP functionality described here is served under \`sftp://\`. No SFTP server is reachable until it is mounted, and every \`sftp://\` URI below a mount names a path on that remote server.

The server exposes runtime-mounted SFTP servers as \`sftp://\` resources through the Resource operations extension (\`resources/stat\`, \`resources/create\`, \`resources/update\`, \`resources/delete\`, \`resources/directory/read\`).

## URI grammar

\`\`\`
sftp://<user>@<host>[:<port>]/<remote-absolute-path>
\`\`\`

- **The authority is the mount.** \`sftp://deploy@example.com:2222/\` names one mounted server. User, host and port identify it; port 22 is canonicalized away.
- **The path is the remote absolute path.** \`sftp://deploy@example.com/var/data/a.md\` is \`/var/data/a.md\` on that server. The mount root lists remote \`/\`.
- The username is required. Credentials are never part of a URI.

## Mounting a server

resources/create on the authority root (\`sftp://<user>@<host>[:<port>]/\`) mounts that server. The request's \`contents\` are ignored; \`params.arguments\` MUST carry one of \`password\`, \`privateKey\` or \`agent\`, plus any optional ssh2 connect options (\`passphrase\`, \`readyTimeout\`, ...). The URI supplies host, port and username; credentials never go in the URI.

\`\`\`json
{
  "method": "resources/create",
  "params": {
    "uri": "sftp://deploy@example.com:2222/",
    "contents": { "text": "" },
    "arguments": { "password": "s3cret", "readyTimeout": 20000 }
  }
}
\`\`\`

On success the mount is a directory resource whose \`uri\` is the mount root and whose revision is the mount revision.

## Navigating a mounted server

Once a server is mounted, the same URIs address its remote tree (examples use \`user@example.com\`):

- \`resources/directory/read\` on \`sftp://user@example.com/\` lists remote \`/\`.
- \`resources/directory/read\` on \`sftp://user@example.com/a/\` lists remote \`/a\`.
- \`resources/stat\` and \`resources/read\` on \`sftp://user@example.com/a/b.md\` address remote \`/a/b.md\`.
- \`resources/create\` on a non-root path creates that remote file; the parent directory must already exist.
- \`resources/update\` and \`resources/delete\` require \`ifMatch\` equal to the revision from \`resources/stat\` (or from the write that produced it).
- Directories are read-only: they cannot be created, updated or deleted.

## Files, revisions and directories

- \`resources/stat\` returns the resource and its current revision.
- \`resources/read\` returns file contents and \`resources/directory/read\` lists a remote directory.
- A successful write also mints a fresh revision, so the write is detectable even when remote metadata did not change.

## Unmounting

\`resources/delete\` on the mount root (\`sftp://<user>@<host>[:<port>]/\`) unmounts it. Pass the mount revision from \`resources/stat\` or from the mount itself as \`ifMatch\`.

## The root guide

This document is the live resource at \`sftp://\`. \`resources/read\` of \`sftp://\` or \`sftp:///\` returns it fresh on every read, \`resources/stat\` reports it as \`text/markdown\`, and \`resources/directory/read\` of the authority root lists the mounted servers. Re-read it after mounting: the "Mounted servers" section always reflects the current mounts.

${server}
`
}
