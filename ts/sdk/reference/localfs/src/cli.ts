#!/usr/bin/env node
import { statSync } from 'node:fs'

import { serveStdio } from '@modelcontextprotocol/server/stdio'

import { createLocalFileSystemServer } from './server.js'

const USAGE = `Usage: ext-fs-myfs <folder> [options]

Serve a folder as MCP resources (localfs://) and runtime-mounted SFTP servers
as sftp:// over stdio, from one process.

The folder maps to localfs://<relative-path>. The sftp:// scheme starts empty:
create a mount with resources/create at sftp://<user>@<host>[:<port>]/ and
connection arguments (password, privateKey or agent). Read localfs:// or
sftp:// for the guides.

Options:
  --read-only     Refuse create, update and delete on both schemes
  --no-sftp       Serve only localfs://; do not expose sftp://
  --name <name>   Server name reported during initialization (default: myfs)
  --help          Show this help
`

interface CliOptions {
    root: string
    name?: string
    readOnly: boolean
    sftp: boolean
}

function parseArgs(argv: string[]): CliOptions | undefined {
    let root: string | undefined
    let name: string | undefined
    let readOnly = false
    let sftp = true
    for (let index = 0; index < argv.length; index++) {
        const argument = argv[index]
        if (argument === undefined) continue
        if (argument === '--help' || argument === '-h') {
            process.stdout.write(USAGE)
            return undefined
        }
        if (argument === '--read-only') {
            readOnly = true
            continue
        }
        if (argument === '--no-sftp') {
            sftp = false
            continue
        }
        if (argument === '--name') {
            const value = argv[index + 1]
            if (value === undefined || value.startsWith('-')) {
                process.stderr.write('error: --name requires a value\n')
                process.exitCode = 2
                return undefined
            }
            name = value
            index++
            continue
        }
        if (argument.startsWith('-')) {
            process.stderr.write(`error: unknown option: ${argument}\n\n${USAGE}`)
            process.exitCode = 2
            return undefined
        }
        if (root !== undefined) {
            process.stderr.write(`error: unexpected argument: ${argument}\n\n${USAGE}`)
            process.exitCode = 2
            return undefined
        }
        root = argument
    }

    if (root === undefined) {
        process.stderr.write(`error: a folder is required\n\n${USAGE}`)
        process.exitCode = 2
        return undefined
    }
    let isDirectory = false
    try {
        isDirectory = statSync(root).isDirectory()
    } catch {
        process.stderr.write(`error: folder does not exist: ${root}\n`)
        process.exitCode = 2
        return undefined
    }
    if (!isDirectory) {
        process.stderr.write(`error: not a directory: ${root}\n`)
        process.exitCode = 2
        return undefined
    }
    return name === undefined ? { root, readOnly, sftp } : { root, name, readOnly, sftp }
}

async function main(): Promise<void> {
    const options = parseArgs(process.argv.slice(2))
    if (options === undefined) return
    // `serveStdio` owns the era decision: a `server/discover` probe is answered
    // for 2026-07-28, and an `initialize` opening is served as legacy. Handing
    // the transport to `McpServer.connect` would serve the legacy era only.
    serveStdio(() => createLocalFileSystemServer(options), {
        onerror: error => process.stderr.write(`error: ${error.message}\n`)
    })
}

try {
    await main()
} catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
}
