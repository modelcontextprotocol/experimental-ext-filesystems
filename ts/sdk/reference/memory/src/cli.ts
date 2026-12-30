#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio'

import { createMemoryServer } from './server.js'

const USAGE = `Usage: ext-fs-memory [options]

Serve an ephemeral in-memory ResourceStore as MCP resources under mem:/// over
stdio, with the resource operations extension.

Options:
  --name <name>   Server name reported during initialization (default: memory)
  --help          Show this help
`

interface CliOptions {
    name?: string
}

function parseArgs(argv: string[]): CliOptions | undefined {
    let name: string | undefined
    for (let index = 0; index < argv.length; index++) {
        const argument = argv[index]
        if (argument === undefined) continue
        if (argument === '--help' || argument === '-h') {
            process.stdout.write(USAGE)
            return undefined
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
    return name === undefined ? {} : { name }
}

async function main(): Promise<void> {
    const options = parseArgs(process.argv.slice(2))
    if (options === undefined) return
    serveStdio(() => createMemoryServer(options), {
        onerror: error => process.stderr.write(`error: ${error.message}\n`)
    })
}

try {
    await main()
} catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
}
