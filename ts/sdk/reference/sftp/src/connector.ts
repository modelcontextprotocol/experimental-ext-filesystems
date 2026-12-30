import { Buffer } from 'node:buffer'

import SftpClient from 'ssh2-sftp-client'

/** Remote metadata returned by `stat`. Times are milliseconds since the epoch. */
export interface SftpStats {
    size: number
    modifyTime: number
    mode: number
    isDirectory: boolean
}

/** One entry returned by `list`; `type` uses SFTP long-name types (`'d'`, `'-'`, `'l'`). */
export interface SftpEntry {
    name: string
    type: string
    size: number
    modifyTime: number
}

/** The SFTP operations the store needs: a thin slice of `ssh2-sftp-client`. */
export interface SftpConnection {
    stat(path: string): Promise<SftpStats>
    list(path: string): Promise<SftpEntry[]>
    get(path: string): Promise<Buffer>
    put(data: Uint8Array, path: string): Promise<void>
    delete(path: string): Promise<void>
    end(): Promise<void>
}

/**
 * Connection options handed to a connector. The store fills `host`, `port`
 * and `username` from the mount URI; authentication and any remaining ssh2
 * options come from the request's `arguments`.
 */
export interface SftpConnectInput {
    host: string
    port: number
    username: string
    password?: string
    privateKey?: string | Buffer
    passphrase?: string
    agent?: string
    readyTimeout?: number
    [key: string]: unknown
}

/** Opens one connection to an SFTP server; the store calls `connection.end()` to close it. */
export type SftpConnector = (options: SftpConnectInput) => Promise<SftpConnection>

/** Connects with `ssh2-sftp-client` and adapts it to {@linkcode SftpConnection}. */
export const ssh2SftpConnector: SftpConnector = async options => {
    const client = new SftpClient()
    await client.connect(options)
    return {
        async stat(path) {
            const stats = await client.stat(path)
            return { size: stats.size, modifyTime: stats.modifyTime, mode: stats.mode, isDirectory: stats.isDirectory }
        },
        async list(path) {
            return (await client.list(path)).map(entry => ({
                name: entry.name,
                type: entry.type,
                size: entry.size,
                modifyTime: entry.modifyTime
            }))
        },
        async get(path) {
            return await client.get(path)
        },
        async put(data, path) {
            await client.put(Buffer.from(data), path)
        },
        async delete(path) {
            await client.delete(path)
        },
        async end() {
            await client.end()
        }
    }
}
