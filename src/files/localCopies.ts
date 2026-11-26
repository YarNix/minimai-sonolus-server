// Local copies of files that live in the bucket. Music, covers, previews and backgrounds are only downloaded, and
// each can be rebuilt from its Drive source; a replay's files are read from the bucket when a play is checked again.
// So once one is in the bucket, its local copy is deleted. Level data stays: validating plays reads it here.
import type { Database } from '../db/database.js'
import { copiedFiles } from '../db/resources.js'
import type { ObjectStore } from '../storage/objectStore.js'
import type { ResourceKind } from '../db/resources.js'
import { objectName } from './keys.js'

/** The kinds kept only in the bucket once copied there. */
export const BUCKET_ONLY_KINDS: readonly ResourceKind[] = ['level_bgm', 'level_cover', 'level_preview', 'background_image', 'replay_data', 'replay_configuration']

/**
 * Deletes the local copy of each file of those kinds that the bucket has, at the same size. One whose copy is
 * missing or differs is kept, and counted. Returns how many were deleted and how many were kept that way.
 */
export const dropLocalCopies = async (deps: { db: Database; store: ObjectStore; bucket: ObjectStore }) => {
    let deleted = 0
    let unconfirmed = 0
    for (const file of await copiedFiles(deps.db, BUCKET_ONLY_KINDS)) {
        const name = objectName(file.kind, file.key)
        const local = await deps.store.head(name)
        if (!local) continue
        const copy = await deps.bucket.head(file.rescObject)
        if (copy?.size !== local.size) {
            unconfirmed++
            continue
        }
        await deps.store.delete(name)
        deleted++
    }
    return { deleted, unconfirmed }
}
