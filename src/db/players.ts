// Players as the Players screen and profiles show them, and their bans.
import type { NoteCounts } from 'sonolus-minimai-engine'

import type { Role } from '../admin/permissions.js'
import type { ProfileBest } from '../scoring/stats.js'
import type { Database, Queryable } from './database.js'

/** A ban in force: since when, until when (none: until lifted), why, and by whom. */
export type Ban = { at: Date; until?: Date; reason?: string; by?: string }

export type Player = { id: string; handle: string; name: string; roles: readonly Role[]; ban?: Ban; rating: number }

/** Whether the player row `alias` is banned at `at` (an SQL time). Every query that hides banned players asks this. */
export const bannedSql = (alias: string, at = 'now()') =>
    `(${alias}.banned_at is not null and (${alias}.banned_until is null or ${alias}.banned_until > ${at}))`

type PlayerRow = {
    id: string
    handle: string
    name: string
    roles: Role[]
    rating: number
    banned: boolean
    banned_at: Date | string | null
    banned_until: Date | string | null
    ban_reason: string | null
    banned_by: string | null
}

const COLUMNS = `id, handle, name, roles, rating, banned_at, banned_until, ban_reason, banned_by, ${bannedSql('players')} as banned`
/** Newest first: by when they first signed in. */
const NEWEST = 'first_seen desc, id desc'

const banOf = (r: Omit<PlayerRow, 'id' | 'handle' | 'name' | 'roles' | 'banned' | 'rating'>): Ban => ({
    at: new Date(r.banned_at!),
    ...(r.banned_until === null ? {} : { until: new Date(r.banned_until) }),
    ...(r.ban_reason === null ? {} : { reason: r.ban_reason }),
    ...(r.banned_by === null ? {} : { by: r.banned_by }),
})

const toPlayer = (r: PlayerRow): Player => ({
    id: r.id,
    handle: r.handle,
    name: r.name,
    roles: r.roles,
    rating: r.rating,
    ...(r.banned ? { ban: banOf(r) } : {}),
})

export const playerById = async (db: Queryable, id: string) => {
    const rows = await db.query<PlayerRow>(`select ${COLUMNS} from players where id = $1`, [id])
    return rows[0] && toPlayer(rows[0])
}

/** Everyone holding the role, by name. */
export const playersWithRole = async (db: Queryable, role: Role) =>
    (await db.query<PlayerRow>(`select ${COLUMNS} from players where $1 = any(roles) order by name, id`, [role])).map(toPlayer)

/**
 * Which players a list holds: `keywords` (case ignored) in their name or handle, or everyone; banned players only
 * with `withBanned`.
 */
const matching = (o: { keywords?: string; withBanned?: boolean }, param: number) => {
    const where = [
        ...(o.keywords ? [`(name ilike $${param} or handle ilike $${param})`] : []),
        ...(o.withBanned ? [] : [`not ${bannedSql('players')}`]),
    ]
    return where.length ? `where ${where.join(' and ')}` : ''
}
const pattern = (keywords = '') => (keywords ? [`%${keywords.replace(/[\\%_]/g, (c) => `\\${c}`)}%`] : [])

type ListOptions = { keywords?: string; withBanned?: boolean }

/** A page of players, newest first. */
export const newestPlayers = async (db: Queryable, o: ListOptions & { limit: number; offset?: number }) =>
    (
        await db.query<PlayerRow>(`select ${COLUMNS} from players ${matching(o, 3)} order by ${NEWEST} limit $1 offset $2`, [
            o.limit,
            o.offset ?? 0,
            ...pattern(o.keywords),
        ])
    ).map(toPlayer)

export const countPlayers = async (db: Queryable, o: ListOptions = {}) =>
    Number((await db.query<{ n: string | number }>(`select count(*) as n from players ${matching(o, 1)}`, pattern(o.keywords)))[0]!.n)

/** A page of the players banned now, the latest banned first. */
export const bannedPlayers = async (db: Queryable, o: { limit: number; offset?: number }) =>
    (
        await db.query<PlayerRow>(
            `select ${COLUMNS} from players where ${bannedSql('players')} order by banned_at desc, id limit $1 offset $2`,
            [o.limit, o.offset ?? 0],
        )
    ).map(toPlayer)

export const countBanned = async (db: Queryable) =>
    Number((await db.query<{ n: string | number }>(`select count(*) as n from players where ${bannedSql('players')}`))[0]!.n)

/** The player's ban in force at `at`; undefined when there is none. */
export const activeBan = async (db: Queryable, playerId: string, at = new Date()) => {
    const rows = await db.query<PlayerRow>(
        `select banned_at, banned_until, ban_reason, banned_by from players where id = $1 and ${bannedSql('players', '$2')}`,
        [playerId, at.toISOString()],
    )
    return rows[0] && banOf(rows[0])
}

/** Bans a player (replacing a ban they have) and ends their sessions. No `until`: until lifted. */
export const banPlayer = (db: Database, b: { playerId: string; by: string; reason?: string; until?: Date; at?: Date }) =>
    db.transaction(async (tx) => {
        await tx.query('update players set banned_at = $2, banned_by = $3, ban_reason = $4, banned_until = $5 where id = $1', [
            b.playerId,
            (b.at ?? new Date()).toISOString(),
            b.by,
            b.reason ?? null,
            b.until?.toISOString() ?? null,
        ])
        await tx.query('delete from sessions where player_id = $1', [b.playerId])
    })

export const unbanPlayer = async (db: Queryable, playerId: string) => {
    await db.query('update players set banned_at = null, banned_by = null, ban_reason = null, banned_until = null where id = $1', [
        playerId,
    ])
}

/** Stores players' ratings; only those that changed are written (with when). */
export const setRatings = async (db: Queryable, ratings: { playerId: string; rating: number }[]) => {
    if (ratings.length === 0) return
    await db.query(
        `update players p set rating = x.rating, rating_at = now()
           from jsonb_to_recordset($1::jsonb) as x (id text, rating int)
          where p.id = x.id and p.rating <> x.rating`,
        [JSON.stringify(ratings.map((r) => ({ id: r.playerId, rating: r.rating })))],
    )
}

/** Players with a rating, the highest first, ties by who reached it first; banned players only with `withBanned`. */
const RANKED = (withBanned: boolean) => `from players where rating > 0${withBanned ? '' : ` and not ${bannedSql('players')}`}`

export const rankedPlayers = async (db: Queryable, o: { limit: number; offset?: number; withBanned?: boolean }) =>
    (
        await db.query<PlayerRow>(
            `select ${COLUMNS} ${RANKED(o.withBanned ?? false)} order by rating desc, rating_at, id limit $1 offset $2`,
            [o.limit, o.offset ?? 0],
        )
    ).map(toPlayer)

export const countRanked = async (db: Queryable, withBanned = false) =>
    Number((await db.query<{ n: string | number }>(`select count(*) as n ${RANKED(withBanned)}`))[0]!.n)

/** The player's best on each open board, with the board's note counts: what their profile's stats count. */
export const profileBests = async (db: Queryable, playerId: string): Promise<ProfileBest[]> =>
    (
        await db.query<{
            level_name: string
            achievement_units: number
            top_grade: string
            top_dx_score: number
            notes: NoteCounts | string
        }>(
            `select b.level_name, s.achievement_units, s.top_grade, s.top_dx_score, b.notes from best_scores s
             join leaderboards b on b.id = s.leaderboard_id and not b.archived
             where s.player_id = $1`,
            [playerId],
        )
    ).map((r) => ({
        levelName: r.level_name,
        achievementUnits: r.achievement_units,
        topGrade: r.top_grade,
        topDxScore: r.top_dx_score,
        notes: typeof r.notes === 'string' ? (JSON.parse(r.notes) as NoteCounts) : r.notes,
    }))
