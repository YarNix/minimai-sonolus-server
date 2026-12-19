// Writing the activity log: one row per thing admins, moderators and the server do. Writing never throws (a failed
// write is reported on stderr) and does nothing without a database. Stdout keeps its own lines, as before.
import type { Database } from '../db/database.js'
import { type ActivityPatch, type ActorKind, insertActivity, updateActivity } from '../db/activity.js'

/** Every kind, by the group the Activity search offers. */
export const ACTIVITY_GROUPS = {
    catalog: ['maintenance', 'catalog.stage', 'catalog.apply', 'catalog.discard', 'catalog.rollback', 'song.reingest'],
    songs: ['song.edit', 'song.hide', 'song.show', 'level.data'],
    moderation: [
        'player.ban',
        'player.unban',
        'replay.delete',
        'replay.restore',
        'replay.purge',
        'record.remove',
        'board.archive',
        'board.reopen',
    ],
    server: ['server.start', 'health.change', 'report.daily', 'cleanup'],
    posts: ['post.create', 'post.update', 'post.pin', 'post.unpin', 'post.delete'],
} as const

export type ActivityGroup = keyof typeof ACTIVITY_GROUPS
export type ActivityKind = (typeof ACTIVITY_GROUPS)[ActivityGroup][number]

/** What moderators see of the log (`activity.moderation`); admins see every kind (`activity.all`). */
export const MODERATION_KINDS: readonly string[] = ACTIVITY_GROUPS.moderation

/** The kinds a viewer may read: undefined for every kind. */
export const kindsVisibleTo = (may: { all: boolean; moderation: boolean }): readonly string[] | undefined =>
    may.all ? undefined : may.moderation ? MODERATION_KINDS : []

/** Whether one row of this kind may be read: the log's rule for a single row. */
export const mayReadKind = (may: { all: boolean; moderation: boolean }, kind: string) => {
    const kinds = kindsVisibleTo(may)
    return kinds === undefined || kinds.includes(kind)
}

/** Who did it: a player with a role, or the server itself, a schedule, or a script (the /admin routes). */
export type Actor = { id: string; name: string; handle: string } | Exclude<ActorKind, 'admin'>

export type ActivityEvent = {
    actor: Actor
    kind: ActivityKind
    target?: string
    title: string
    summary?: string
    detail?: Record<string, unknown>
    ok?: boolean
}

export type Activity = {
    /** Writes a row; returns its id (none without a database, or when the write failed). */
    write: (e: ActivityEvent, o?: { running?: boolean }) => Promise<number | undefined>
    update: (id: number, patch: ActivityPatch) => Promise<void>
}

export const createActivity = (
    db: Database | undefined,
    onError: (error: unknown) => void = (e) => console.error('activity:', e),
): Activity => ({
    write: async (e, o = {}) => {
        if (!db) return undefined
        const { actor, ...rest } = e
        try {
            return await insertActivity(db, {
                ...rest,
                ...(typeof actor === 'string' ? { actorKind: actor } : { actorKind: 'admin' as const, actorId: actor.id }),
                ...(o.running ? { running: true } : {}),
            })
        } catch (error) {
            onError(error)
            return undefined
        }
    },
    update: async (id, patch) => {
        if (!db) return
        try {
            await updateActivity(db, id, patch)
        } catch (error) {
            onError(error)
        }
    },
})

/** `Name#1234`, as log lines and titles name a player. */
export const who = (a: Actor) => (typeof a === 'string' ? a : `${a.name}#${a.handle}`)
