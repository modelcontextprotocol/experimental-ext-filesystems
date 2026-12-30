/**
 * Serializes async work per key inside one process. Used for compare-and-swap
 * on a path and for read-modify-write of the store's metadata file.
 */
export class KeyedMutex {
    private readonly tails = new Map<string, Promise<void>>()

    async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
        const previous = this.tails.get(key) ?? Promise.resolve()
        // ES2023 lib: Promise.withResolvers is ES2024, so keep the executor form.
        let release = (): void => { }
        const current = new Promise<void>(resolve => {
            release = resolve
        })
        const tail = previous.then(() => current)
        this.tails.set(key, tail)
        await previous
        try {
            return await fn()
        } finally {
            release()
            if (this.tails.get(key) === tail) this.tails.delete(key)
        }
    }
}
