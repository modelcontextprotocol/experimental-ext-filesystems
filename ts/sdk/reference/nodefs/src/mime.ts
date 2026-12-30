import * as path from 'node:path'

import { DIRECTORY_MIME_TYPE } from '@modelcontextprotocol/ext-fs'

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
    '.avif': 'image/avif',
    '.bmp': 'image/bmp',
    '.cjs': 'text/javascript',
    '.css': 'text/css',
    '.csv': 'text/csv',
    '.gif': 'image/gif',
    '.gz': 'application/gzip',
    '.htm': 'text/html',
    '.html': 'text/html',
    '.ico': 'image/x-icon',
    '.jpeg': 'image/jpeg',
    '.jpg': 'image/jpeg',
    '.js': 'text/javascript',
    '.json': 'application/json',
    '.jsonl': 'application/x-ndjson',
    '.md': 'text/markdown',
    '.mjs': 'text/javascript',
    '.mp3': 'audio/mpeg',
    '.mp4': 'video/mp4',
    '.otf': 'font/otf',
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.tar': 'application/x-tar',
    '.toml': 'application/toml',
    '.ts': 'application/typescript',
    '.ttf': 'font/ttf',
    '.txt': 'text/plain',
    '.wasm': 'application/wasm',
    '.webm': 'video/webm',
    '.webp': 'image/webp',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.xml': 'application/xml',
    '.yaml': 'application/yaml',
    '.yml': 'application/yaml',
    '.zip': 'application/zip'
}

/** MIME type from a path's extension, falling back to `text/plain`. */
export function mimeTypeOf(filePath: string, isDirectory = false): string {
    if (isDirectory) return DIRECTORY_MIME_TYPE
    return MIME_BY_EXTENSION[path.extname(filePath).toLowerCase()] ?? 'text/plain'
}

const TEXTUAL_TYPES: Readonly<Record<string, true>> = {
    'application/json': true,
    'application/toml': true,
    'application/typescript': true,
    'application/x-ndjson': true,
    'application/xml': true,
    'application/yaml': true
}

/** Whether a MIME type is text printable as UTF-8, so `read` can return `text`. */
export function isTextualMimeType(mimeType: string): boolean {
    return mimeType.startsWith('text/') || TEXTUAL_TYPES[mimeType] === true
}
