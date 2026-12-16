// Deleting replays past the cap or the age, with their files, and the nightly cleanup: those replays, expired
// sessions, stale pending uploads, built files nothing has referred to for a week, the local copies of files kept in
// the bucket, and the Drive downloads nothing will build from.
import type { Activity } from '../admin/activity.js'
import { trimActivity } from '../db/activity.js'
import type { Database } from '../db/database.js'
import { resourceObject } from '../db/resources.js'
import {
    type Retention,
    deleteExpiredSessions,
    deleteReplays,
    deleteStalePending,
    deleteUnusedReplayFiles,
    purgeDeletedReplays,
    replaysToEvict,
} from '../db/retention.js'
import type { Catalog } from '../catalog/schema.js'
import { dropLocalCopies, dropSources } from '../files/localCopies.js'
import { FILE_GRACE_DAYS, bucketOf, sweepFiles } from '../files/sweep.js'
import type { ObjectStore } from '../storage/objectStore.js'

export type RetentionDeps = {
    db: Database
    store: ObjectStore
    bucket?: ObjectStore
    /** The catalog served now, for deleting the Drive downloads nothing will build from (with a bucket). */
    catalog?: () => Catalog
    retention: Retention
    log?: (line: string) => void
    /** The activity log: a purge of deleted replays writes a row, and the cleanup trims it. */
    activity?: Activity
}

const deleteObjects = (deps: RetentionDeps) => async (rows: { kind: string; key: string; resc_object: string | null }[]) => {
    for (const r of rows) {
        await deps.store.delete(resourceObject(r.kind, r.key))
        if (r.resc_object !== null) await bucketOf(deps, r.resc_object).delete(r.resc_object)
    }
}

/**
 * Deletes the replays the rules evict, of one player or everyone, then the replay files no replay refers to any
 * more (a file left by an earlier failure goes too). For one player (after an upload), the files are swept only when
 * a replay went: the sweep takes the replay file lock alone, which would make every upload wait on the others; the
 * nightly cleanup (everyone) always sweeps.
 */
export const evictReplays = async (deps: RetentionDeps, playerId?: string) => {
    const evicted = await replaysToEvict(deps.db, deps.retention, playerId)
    await deleteReplays(deps.db, evicted)
    if (playerId === undefined || evicted.length > 0) await deleteUnusedReplayFiles(deps.db, deleteObjects(deps))
    return evicted.length
}

/**
 * Replays deleted by a moderator past the same age (a replay's files go with the evicted ones), replays past the age or
 * the cap, expired sessions, stale pending uploads, unreferenced files, local copies, downloads.
 */
export const runCleanup = async (deps: RetentionDeps) => {
    const purged = await purgeDeletedReplays(deps.db, deps.retention.maxAgeDays)
    if (purged > 0)
        await deps.activity?.write({ actor: 'server', kind: 'replay.purge', title: `${purged} deleted replays purged`, detail: { purged } })
    const replays = await evictReplays(deps)
    if (deps.activity) await trimActivity(deps.db)
    const sessions = Number(await deleteExpiredSessions(deps.db))
    const pending = Number(await deleteStalePending(deps.db))
    // After the pending uploads: their level data is referenced until they go.
    const files = await sweepFiles(deps)
    const local = deps.bucket && (await dropLocalCopies({ db: deps.db, store: deps.store, bucket: deps.bucket }))
    const sources = deps.bucket && deps.catalog && (await dropSources({ db: deps.db, store: deps.store, catalog: deps.catalog() }))
    deps.log?.(
        `cleanup: ${replays} replays, ${purged} deleted replays, ${sessions} expired sessions, ${pending} stale pending uploads deleted; ` +
            `${files.stamped} files no longer referenced, ${files.deleted} deleted after ${FILE_GRACE_DAYS} days` +
            (local
                ? `; ${local.deleted} local copies of bucket files deleted${local.unconfirmed ? `, ${local.unconfirmed} kept (not in the bucket as stored)` : ''}`
                : '') +
            (sources ? `; Drive downloads deleted: ${sources.tracks} tracks, ${sources.covers} covers, ${sources.unused} unused` : ''),
    )
    return { replays, purged, sessions, pending, files, ...(local ? { local } : {}), ...(sources ? { sources } : {}) }
}

const DAY = 24 * 60 * 60_000

/** Runs the cleanup a minute after start, then daily. Returns a stop function. */
export const scheduleCleanup = (deps: RetentionDeps, { firstMs = 60_000, everyMs = DAY } = {}) => {
    const run = () =>
        void runCleanup(deps).catch((error: unknown) =>
            deps.log?.(`cleanup failed: ${error instanceof Error ? error.message : String(error)}`),
        )
    const first = setTimeout(run, firstMs)
    const daily = setInterval(run, everyMs)
    first.unref()
    daily.unref()
    return () => (clearTimeout(first), clearInterval(daily))
}
