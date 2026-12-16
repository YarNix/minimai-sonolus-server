// Copying built files to the public bucket (R2), where the files route then redirects. A file is copied the first
// time it is served from the local store; until then, and whenever a copy fails, it is served locally.
import type { ObjectStore } from '../storage/objectStore.js'
import { objectName } from './keys.js'
import { contentTypeOf } from './route.js'
import { SingleFlight } from './singleFlight.js'
import { readAll } from './sources.js'

/** The bucket files are copied to, and the public address its objects are served from. */
export type Bucket = { store: ObjectStore; publicUrl: string }

export type PublisherDeps = {
    /** Where files are built and kept. */
    store: ObjectStore
    bucket: Bucket
    /** Records that a file is in the bucket under `object`; false when it has no row yet (it is copied again later). */
    record: (kind: string, key: string, object: string) => Promise<boolean>
    failurePauseMs?: number
    now?: () => number
    onError?: (error: unknown, object: string) => void
}

export type Publisher = {
    /** The bucket's store, where copies are deleted from. */
    bucket: ObjectStore
    /** The public address of an object in the bucket. */
    urlOf: (object: string) => string
    /** Copies a stored file to the bucket. Resolves to whether it is recorded there now; never rejects. */
    publish: (kind: string, key: string) => Promise<boolean>
}

/** Bucket objects never change: a key names one file's bytes. */
export const BUCKET_CACHE_CONTROL = 'public, max-age=31536000, immutable'

export const createPublisher = (deps: PublisherDeps): Publisher => {
    const flight = new SingleFlight()
    const failedAt = new Map<string, number>()
    const pause = deps.failurePauseMs ?? 10 * 60_000
    const now = deps.now ?? Date.now
    const base = deps.bucket.publicUrl.replace(/\/+$/, '')

    const copy = async (kind: string, key: string, object: string) => {
        const stored = await deps.store.get(object)
        if (!stored) throw new Error(`${object} is not in the store`)
        const body = await readAll(stored.stream)
        await deps.bucket.store.put(object, body, {
            contentType: stored.contentType ?? contentTypeOf(kind),
            cacheControl: BUCKET_CACHE_CONTROL,
        })
        return deps.record(kind, key, object)
    }

    const publish = async (kind: string, key: string) => {
        const object = objectName(kind, key)
        const failed = failedAt.get(object)
        if (failed !== undefined && now() - failed < pause) return false
        try {
            const recorded = await flight.run(object, () => copy(kind, key, object))
            failedAt.delete(object)
            return recorded
        } catch (error) {
            failedAt.set(object, now())
            deps.onError?.(error, object)
            return false
        }
    }

    return { bucket: deps.bucket.store, urlOf: (object) => `${base}/${object}`, publish }
}
