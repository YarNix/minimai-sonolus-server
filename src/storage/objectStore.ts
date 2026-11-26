import type { Readable } from 'node:stream'

/** How an object is served from a bucket; a store without HTTP serving ignores it. */
export type PutOptions = { contentType?: string; cacheControl?: string }

/** The only storage the server knows about. R2, MinIO, a folder and a Map all implement it. */
export interface ObjectStore {
    put(key: string, body: Buffer, opts?: PutOptions): Promise<void>
    /** Returns null when the key does not exist. The stream must be consumed or destroyed. */
    get(key: string): Promise<{ stream: Readable; size: number; contentType?: string; cacheControl?: string } | null>
    head(key: string): Promise<{ size: number } | null>
    /** Deleting a missing key is not an error. */
    delete(key: string): Promise<void>
    list(prefix: string): Promise<string[]>
}
