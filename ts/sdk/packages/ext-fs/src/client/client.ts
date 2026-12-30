import type { Client, StandardSchemaV1 } from '@modelcontextprotocol/client'
import {
    DeleteResultSchema,
    DirectoryReadResultSchema,
    isDeclared,
    RESOURCES_CREATE_METHOD,
    RESOURCES_DELETE_METHOD,
    RESOURCES_DIRECTORY_READ_METHOD,
    RESOURCES_STAT_METHOD,
    RESOURCES_UPDATE_METHOD,
    StatResultSchema,
    WriteResultSchema,
    type DeleteResult,
    type Resource,
    type StatResult,
    type WriteResult
} from '../core/index.js'

import { encodeContents, type ResourceContentsInput } from './contents.js'
import { classifyError, ExtensionNotDeclaredError } from './errors.js'

/** Hard stop for a directory listing whose pages never exhaust. */
export const MAX_DIRECTORY_PAGES = 1000

/**
 * Typed facade over an SDK {@linkcode Client} connected to a server declaring
 * the resource operations extension. Results are the core wire schemas;
 * extension errors are thrown as the typed errors in `./errors.js`.
 */
export class ResourceOperationsClient {
    readonly #client: Client

    constructor(client: Client) {
        this.#client = client
    }

    async stat(uri: string): Promise<StatResult> {
        this.#assertDeclared()
        return await this.#call(RESOURCES_STAT_METHOD, { uri }, StatResultSchema)
    }

    /**
     * Creates `uri`. `params` is merged into the request after `uri` and the
     * encoded `contents`, so a server-defined member such as `arguments`
     * reaches the store unchanged without replacing either.
     */
    async create(
        uri: string,
        contents: ResourceContentsInput,
        params: Readonly<Record<string, unknown>> = {}
    ): Promise<WriteResult> {
        this.#assertDeclared()
        return await this.#call(
            RESOURCES_CREATE_METHOD,
            { ...params, uri, contents: encodeContents(contents) },
            WriteResultSchema
        )
    }

    async update(uri: string, contents: ResourceContentsInput, ifMatch: string): Promise<WriteResult> {
        this.#assertDeclared()
        return await this.#call(
            RESOURCES_UPDATE_METHOD,
            { uri, contents: encodeContents(contents), ifMatch },
            WriteResultSchema
        )
    }

    async delete(uri: string, ifMatch: string): Promise<DeleteResult> {
        this.#assertDeclared()
        return await this.#call(RESOURCES_DELETE_METHOD, { uri, ifMatch }, DeleteResultSchema)
    }

    /**
     * Reads every page of a directory, starting at `cursor` when given.
     * Throws after {@linkcode MAX_DIRECTORY_PAGES} pages without an end.
     */
    async readDirectory(uri: string, cursor?: string): Promise<Resource[]> {
        this.#assertDeclared()
        const resources: Resource[] = []
        let nextCursor = cursor
        for (let page = 0; page < MAX_DIRECTORY_PAGES; page++) {
            const params: { uri: string; cursor?: string } = nextCursor === undefined ? { uri } : { uri, cursor: nextCursor }
            const result = await this.#call(RESOURCES_DIRECTORY_READ_METHOD, params, DirectoryReadResultSchema)
            resources.push(...result.resources)
            nextCursor = result.nextCursor
            if (nextCursor === undefined) return resources
        }
        throw new Error(`Directory listing for ${uri} did not end within ${MAX_DIRECTORY_PAGES} pages`)
    }

    #assertDeclared(): void {
        if (!isDeclared(this.#client.getServerCapabilities())) throw new ExtensionNotDeclaredError()
    }

    async #call<T extends StandardSchemaV1>(
        method: string,
        params: Record<string, unknown>,
        schema: T
    ): Promise<StandardSchemaV1.InferOutput<T>> {
        try {
            return await this.#client.request({ method, params }, schema)
        } catch (error) {
            throw classifyError(error)
        }
    }
}
