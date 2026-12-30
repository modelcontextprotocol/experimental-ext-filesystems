# @modelcontextprotocol/ext-fs-sftp

Stdio MCP server and CLI that expose **runtime-mounted SFTP servers** as `sftp://` resources through the
Resource operations extension (`resources/stat|create|update|delete`, `resources/directory/read`). Transfers use
[`ssh2-sftp-client`](https://github.com/theophilusx/ssh2-sftp-client); nothing is persisted and no remote path is
mapped ahead of time — a client mounts a server, then addresses files below it.

```bash
pnpm --filter @modelcontextprotocol/ext-fs-sftp build
node reference/sftp/dist/cli.js          # flags: --read-only, --name <server-name>, --help
```

The server starts with **no mounts**. Clients create and drop mounts at runtime over MCP, so the process holds
credentials only while a mount exists.

## Root guide

The server can also serve other schemes; this guide covers only the `sftp://` scheme. Reading `sftp://` (or
`sftp:///`) returns a **live** Markdown how-to document: the URI grammar, mounting with `resources/create` and
`params.arguments`, navigation and file operations, revisions, unmounting, whether this server is read-only, and
a `## Mounted servers` section generated from the current mounts. Each mount is listed with its canonical URI and
concrete `resources/directory/read`, `resources/stat` and `resources/read` examples; with no mounts the section
says so and repeats the create call shape with a password argument. Re-reading the root after a mount or unmount
therefore changes both the text and its content-hash revision. `resources/stat` reports the same URI as
`text/markdown`, and `resources/list` includes it ahead of the mounts. `resources/directory/read` of the authority
root still lists the mounted servers, not the guide. `resources/create`, `resources/update` and `resources/delete`
on `sftp://` are rejected as `invalidUri`; the root is not a mount target.

The server `instructions` are sent once at initialize, so they point at `sftp://` for the live mount list instead
of embedding a snapshot that would immediately go stale.

## URI grammar

```
sftp://<user>@<host>[:<port>]/<path>
```

- **The authority is the mount.** `sftp://deploy@example.com/` is one mounted server. Two mounts differ when
  user, host or port differ; `sftp://deploy@example.com:22/` and `sftp://deploy@example.com/` are the same mount.
- **The path below the authority is the remote absolute path.** There is no extra virtual segment:
  `sftp://deploy@example.com/var/data/a.md` is `/var/data/a.md` on that server, and the mount root lists remote
  `/`.
- The username is required. URL credentials (`sftp://user:password@host/`) are rejected: passwords, private keys
  and other connection data travel in the `resources/create` request's `arguments`, never in a URI.
- Port 22 is canonicalized away. Returned resource URIs are canonical: `<mount>/<encoded segments>` with no
  trailing slash; the mount root itself always ends in `/`.
- A directory path may be written with one trailing slash on input; it resolves to the same canonical URI.
- URIs carrying a query or fragment, empty segments (`//`), `.` or `..` segments, backslashes, NUL/control
  characters, or malformed percent escapes are rejected as `invalidUri`.

## Mount lifecycle

Mount create is a `resources/create` at the authority root. `contents` is ignored; `arguments` is required and
must carry one of `password`, `privateKey` or `agent`. Every other `arguments` member is forwarded as an
`ssh2` connect option, while `host`, `port` and `username` always come from the URI. Mounts live in process
memory only and are never persisted.

Password:

```json
{
  "uri": "sftp://deploy@example.com/",
  "contents": { "text": "" },
  "arguments": { "password": "s3cret" }
}
```

Private key:

```json
{
  "uri": "sftp://deploy@example.com:2222/",
  "contents": { "text": "" },
  "arguments": {
    "privateKey": "-----BEGIN OPENSSH PRIVATE KEY-----\n...",
    "passphrase": "key-passphrase",
    "readyTimeout": 20000
  }
}
```

On success the mount is registered and the result is a directory resource named `<user>@<host>[:<port>]` with a
random `sha256:` revision and a `created` change. Mounting an already-mounted authority fails with
`alreadyExists` carrying the current mount revision; a connection failure fails the request with the
connector's message and registers nothing.

`resources/list` returns the root guide and every mount (mount revision in
`_meta["io.modelcontextprotocol/resource-revision"]`), and `resources/directory/read` on a mount root lists remote
`/`. `resources/update` on a mount root is `notSupported`. `resources/delete` on the mount root requires the mount
revision (`ifMatch`), closes the connection best-effort, unmounts, and reports a `deleted` change.

Typed client round trip:

```ts
import { createResourceOperationsClient, ResourceOperationsClient } from '@modelcontextprotocol/ext-fs/client'

const ops = new ResourceOperationsClient(client)
const mount = await ops.create('sftp://deploy@example.com/', { text: '' }, {
    arguments: { password: 's3cret' }
})

const stat = await ops.stat('sftp://deploy@example.com/var/data/report.csv')
const read = await client.readResource({ uri: 'sftp://deploy@example.com/var/data/report.csv' })
const page = await ops.readDirectory('sftp://deploy@example.com/var/data')

await ops.delete('sftp://deploy@example.com/', mount.revision)
```

## Files and revisions

- **stat** returns the extension's MIME type and a revision; files also carry `size` and
  `annotations.lastModified`, while directories report `inode/directory`. Revisions hash
  `size \0 modifyTime \0 isDirectory` from `stat`/`list` metadata, so content is never downloaded to compute one
  and a directory listing and a later stat agree. A successful create/update also mints a fresh random revision
  held in an in-process override keyed by mount and remote path, so the write is detectable even when SFTP
  metadata did not change.
- **read** returns `text` for textual MIME types and `blob` for everything else.
- **create** writes text or blob bytes and returns a fresh stat. It fails with `alreadyExists` when the path is
  already taken (files and directories alike). Directories are never created: the remote parent must exist.
- **update**/**delete** stat the path first, then require `ifMatch` to equal the current revision. Directories
  are `notSupported` for both.
- **resources/directory/read** pages 100 entries, sorts by name, skips `.`/`..`, and returns
  `base64(last name)` as `nextCursor` only while more entries remain. Directory children carry no revision;
  file children carry the listing-derived revision in `_meta`.
- Writes and deletes are serialized per remote path **inside this process**. That is the only ordering
  guarantee; see Limitations.

## readOnly

`createSftpServer({ readOnly: true })` or `--read-only` refuses remote-file `create`, `update` and `delete` with
`notSupported`. Mounting and unmounting stay available (a read-only server still needs to mount something),
and `stat`, `read` and directory listings are unaffected. The root guide says so explicitly.

## Security

- **Credentials arrive in requests.** They are stored only in the live connection in memory, never in a URI,
  resource, change set or error message.
- **The server can reach arbitrary hosts.** Mount targets are not allowlisted: anything the process's network
  can reach is in scope. Run it with the network access you intend to grant.
- **Protect the MCP transport.** Anyone who can call `resources/create` can mount a server and read or write
  its files. Prefer stdio under a trusted host, and gate any network transport with authentication and
  authorization.
- **Mounts are ephemeral.** A restart forgets every mount (and its credentials). Re-create mounts for each
  process.

## Limitations

- Mounts are in memory only: no persistence, no reconnect, no retry after a dropped SSH session.
- Revisions come from SFTP metadata plus an in-process salted override for writes. A write made through this
  process mints a fresh revision even when size and modify time are unchanged, but an **external** change that
  keeps size and the second-resolution mtime identical is not detected without downloading the file.
- No atomic cross-network compare-and-swap: `update`/`delete` check `ifMatch` and then act, so another client
  can race between the two calls. The in-process lock does not extend across processes.
- Directories cannot be created, renamed or deleted; no recursive delete; parents must exist.
- No symlink policy, permission mapping, ownership or mode preservation on writes.
- MIME types come from file extensions only (`mimeTypeOf`), never from content sniffing.
- `privateKey` must be the key material itself (string or `Buffer`); local key file paths are not read.

## Library use

```ts
import { createSftpServer, SftpStore, ssh2SftpConnector } from '@modelcontextprotocol/ext-fs-sftp'

const server = createSftpServer({ readOnly: true, name: 'sftp' })

// Or embed the store with a custom connector (tests, proxies):
const store = new SftpStore({ connector: ssh2SftpConnector })
```

Exports: `SftpStore`, `SftpStoreOptions`, `SftpConnector`, `SftpConnection`, `SftpConnectInput`, `SftpStats`,
`SftpEntry`, `sftpGuide`, `ssh2SftpConnector`, `createSftpServer`, `SftpServerOptions`.
