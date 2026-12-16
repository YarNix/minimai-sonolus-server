// Local copies of files that live in the bucket. Music, covers, previews and backgrounds are only downloaded, and
// each can be rebuilt from its Drive source; a replay's files are read from the bucket when a play is checked again.
// So once one is in the bucket, its local copy is deleted. Level data stays: validating plays reads it here.
// The Drive downloads behind them go too: a track once its music and preview are in the bucket, a cover once its
// cover and background are, and any download the catalog no longer names. Charts stay, as ingest reads them.
import type { Catalog } from '../catalog/schema.js'
import type { Database } from '../db/database.js'
import { type ResourceKind, copiedFiles } from '../db/resources.js'
import type { ObjectStore } from '../storage/objectStore.js'
import { backgroundKey, bgmKey, coverKey, objectName, previewKey } from './keys.js'
import { sourceObject } from './sources.js'

/** The kinds kept only in the bucket once copied there. */
export const BUCKET_ONLY_KINDS: readonly ResourceKind[] = [
    'level_bgm',
    'level_cover',
    'level_preview',
    'background_image',
    'replay_data',
    'replay_configuration',
]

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
        const copy = await deps.bucket.head(file.bucketObject)
        if (copy?.size !== local.size) {
            unconfirmed++
            continue
        }
        await deps.store.delete(name)
        deleted++
    }
    return { deleted, unconfirmed }
}

/**
 * Deletes the Drive downloads nothing will build from: a song's track once its music and preview (if it has one) are
 * in the bucket, its cover once its cover and background are, and every download the catalog doesn't name (an older
 * version, a song gone). Charts stay. A download deleted here is fetched from Drive again if a rebuild needs it.
 * Returns how many of each were deleted.
 */
export const dropSources = async (deps: { db: Database; store: ObjectStore; catalog: Catalog }) => {
    const kinds = ['level_bgm', 'level_preview', 'level_cover', 'background_image']
    const copied = new Set((await copiedFiles(deps.db, kinds)).map((f) => objectName(f.kind, f.key)))
    const inBucket = (kind: string, key: string | undefined) => key === undefined || copied.has(objectName(kind, key))
    const counts = { tracks: 0, covers: 0, unused: 0 }
    const drop = async (name: string, count: keyof typeof counts) => {
        if (!(await deps.store.head(name))) return
        await deps.store.delete(name)
        counts[count]++
    }
    const named = new Set<string>()
    for (const song of deps.catalog.songs) {
        const { maidata, track, cover } = song.files
        named.add(sourceObject(maidata))
        named.add(sourceObject(track))
        if (inBucket('level_bgm', bgmKey(song)) && inBucket('level_preview', previewKey(song))) await drop(sourceObject(track), 'tracks')
        if (cover) {
            named.add(sourceObject(cover))
            if (inBucket('level_cover', coverKey(song)) && inBucket('background_image', backgroundKey(song)))
                await drop(sourceObject(cover), 'covers')
        }
    }
    for (const name of await deps.store.list('source/')) if (!named.has(name)) await drop(name, 'unused')
    return counts
}
