// Deleting replays past the cap or the age, with their files, and the nightly cleanup: those replays, expired
// sessions, stale pending uploads, and built files nothing has referred to for a week.
import type { Database } from '../db/database.js'
import { resourceObject } from '../db/resources.js'
import { type Retention, deleteExpiredSessions, deleteReplays, deleteStalePending, deleteUnusedReplayFiles, replaysToEvict } from '../db/retention.js'
import { FILE_GRACE_DAYS, sweepFiles } from '../files/sweep.js'
import type { ObjectStore } from '../storage/objectStore.js'

export type RetentionDeps = { db: Database; store: ObjectStore; retention: Retention; log?: (line: string) => void }

const deleteObjects = (store: ObjectStore) => async (rows: { kind: string; key: string }[]) => {
    for (const r of rows) await store.delete(resourceObject(r.kind, r.key))
}

/**
 * Deletes the replays the rules evict, of one player or everyone, then the replay files no replay refers to any
 * more (a file left by an earlier failure goes too).
 */
export const evictReplays = async (deps: RetentionDeps, playerId?: string) => {
    const evicted = await replaysToEvict(deps.db, deps.retention, playerId)
    await deleteReplays(deps.db, evicted)
    await deleteUnusedReplayFiles(deps.db, deleteObjects(deps.store))
    return evicted.length
}

/** Replays past the age or the cap, expired sessions, stale pending uploads, then unreferenced files. */
export const runCleanup = async (deps: RetentionDeps) => {
    const replays = await evictReplays(deps)
    const sessions = Number(await deleteExpiredSessions(deps.db))
    const pending = Number(await deleteStalePending(deps.db))
    // After the pending uploads: their level data is referenced until they go.
    const files = await sweepFiles(deps)
    deps.log?.(
        `cleanup: ${replays} replays, ${sessions} expired sessions, ${pending} stale pending uploads deleted; ` +
            `${files.stamped} files no longer referenced, ${files.deleted} deleted after ${FILE_GRACE_DAYS} days`,
    )
    return { replays, sessions, pending, files }
}

const DAY = 24 * 60 * 60_000

/** Runs the cleanup a minute after start, then daily. Returns a stop function. */
export const scheduleCleanup = (deps: RetentionDeps, { firstMs = 60_000, everyMs = DAY } = {}) => {
    const run = () =>
        void runCleanup(deps).catch((error: unknown) => deps.log?.(`cleanup failed: ${error instanceof Error ? error.message : String(error)}`))
    const first = setTimeout(run, firstMs)
    const daily = setInterval(run, everyMs)
    first.unref()
    daily.unref()
    return () => (clearTimeout(first), clearInterval(daily))
}
