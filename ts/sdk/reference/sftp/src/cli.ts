#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio'

import { createSftpServer, type SftpServerOptions } from './server.js'

const USAGE = `Usage: ext-fs-sftp [options]

Serve runtime-mounted SFTP servers as MCP resources (sftp://) over stdio.

Mounts are created by clients with resources/create at sftp://<user>@<host>/,
carrying connection arguments such as password or privateKey. The server
starts with no mounts.

Options:
  --read-only     Refuse remote-file create, update and delete
  --name <name>   Server name reported during initialization
  --help          Show this help
`

function parseArgs(argv: string[]): SftpServerOptions | undefined {
    let name: string | undefined
    let readOnly = false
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
        process.stderr.write(`error: unexpected argument: ${argument}\n\n${USAGE}`)
        process.exitCode = 2
        return undefined
    }
    return name === undefined ? { readOnly } : { name, readOnly }
}

async function main(): Promise<void> {
    const options = parseArgs(process.argv.slice(2))
    if (options === undefined) return
    // `serveStdio` owns the era decision: a `server/discover` probe is answered
    // for 2026-07-28, and an `initialize` opening is served as legacy.
    serveStdio(() => createSftpServer(options), {
        onerror: error => process.stderr.write(`error: ${error.message}\n`)
    })
}

try {
    await main()
} catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
}
