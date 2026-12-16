// The deletion scan over built files (`resources`): a file nothing refers to is stamped, and deleted with its stored
// objects 7 days later unless something refers to it again. Run daily by the cleanup.
import type { Database } from '../db/database.js'
import { deleteUnreferenced, objectsOf, stampUnreferenced } from '../db/resources.js'
import type { ObjectStore } from '../storage/objectStore.js'

/** Days a built file is kept after the scan first finds nothing referring to it. */
export const FILE_GRACE_DAYS = 7

/** The bucket a recorded copy is deleted from; a copy recorded while no bucket is set up is reported. */
export const bucketOf = (deps: { bucket?: ObjectStore }, object: string): ObjectStore => {
    if (!deps.bucket) throw new Error(`${object} is in the bucket, but no public bucket is set up (publicBucket in config.json)`)
    return deps.bucket
}

/** Stamps the files nothing refers to, and deletes those stamped `graceDays` ago or more, their bucket copies too. */
export const sweepFiles = async (deps: { db: Database; store: ObjectStore; bucket?: ObjectStore }, graceDays = FILE_GRACE_DAYS) => {
    const stamped = await stampUnreferenced(deps.db)
    const deleted = await deleteUnreferenced(deps.db, graceDays, async (rows) => {
        for (const r of rows) {
            await Promise.all(objectsOf(r).map((name) => deps.store.delete(name)))
            if (r.resc_object !== null) await bucketOf(deps, r.resc_object).delete(r.resc_object)
        }
    })
    return { stamped, deleted }
}
