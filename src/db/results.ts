// Submitted results: pending uploads, boards, replays and best scores.
import { GRADES } from 'sonolus-minimai-engine'

import type { NoteCounts } from '../catalog/schema.js'
import type { Queryable } from './database.js'
import { bannedSql } from './players.js'
import { type ResourceRow, saveResources } from './resources.js'

export type Pending = { key: string; playerId: string; levelName: string; levelDataKey: string; dataHash: string; configurationHash: string }

/** A submit's pending upload. A pending upload lives an hour. */
export const addPending = async (db: Queryable, p: Pending) => {
    await db.query(
        `insert into pending_uploads (key, player_id, level_name, level_data_key, data_hash, configuration_hash) values ($1, $2, $3, $4, $5, $6)`,
        [p.key, p.playerId, p.levelName, p.levelDataKey, p.dataHash, p.configurationHash],
    )
}

export const findPending = async (db: Queryable, key: string): Promise<Pending | undefined> => {
    const rows = await db.query<{ key: string; player_id: string; level_name: string; level_data_key: string; data_hash: string; configuration_hash: string }>(
        `select * from pending_uploads where key = $1 and created_at > now() - interval '1 hour'`,
        [key],
    )
    const r = rows[0]
    return r && { key: r.key, playerId: r.player_id, levelName: r.level_name, levelDataKey: r.level_data_key, dataHash: r.data_hash, configurationHash: r.configuration_hash }
}

/** Deletes the pending upload, and any past its hour. */
export const deletePending = async (db: Queryable, key: string) => {
    await db.query(`delete from pending_uploads where key = $1 or created_at < now() - interval '1 hour'`, [key])
}

/**
 * The board a play on these notes goes on, under these rules: the level's open board when it has them; otherwise
 * the open board (if any) is archived, and the latest board with them is reopened, or, when there is none or an
 * admin archived it, a new one created with the counts (one epoch higher). Run in the upload's transaction; settling
 * boards takes the same lock.
 */
export const boardForPlay = async (tx: Queryable, levelName: string, notesHash: string, rules: string, notes: NoteCounts) => {
    await tx.query('lock table leaderboards in share row exclusive mode')
    const boards = await tx.query<{ id: string | number; notes_hash: string; score_rules: string; archived: boolean; archived_by: string | null; epoch: number }>(
        'select id, notes_hash, score_rules, archived, archived_by, epoch from leaderboards where level_name = $1',
        [levelName],
    )
    const open = boards.find((b) => !b.archived)
    if (open && open.notes_hash === notesHash && open.score_rules === rules) return Number(open.id)
    if (open) await tx.query('update leaderboards set archived = true, archived_at = now() where id = $1', [open.id])
    const latest = boards.filter((b) => b.notes_hash === notesHash && b.score_rules === rules).sort((a, b) => b.epoch - a.epoch)[0]
    if (latest && latest.archived_by === null) {
        await tx.query('update leaderboards set archived = false, archived_at = null where id = $1', [latest.id])
        return Number(latest.id)
    }
    const created = await tx.query<{ id: string | number }>(
        'insert into leaderboards (level_name, notes_hash, score_rules, notes, epoch) values ($1, $2, $3, $4, $5) returning id',
        [levelName, notesHash, rules, JSON.stringify(notes), latest ? latest.epoch + 1 : 0],
    )
    return Number(created[0]!.id)
}

export type Score = { achievementUnits: number; dxScore: number; maxCombo: number; grade: string; judgments: unknown; endedByChallenge: boolean }
export type Verdict = { accepted: true; score: Score } | { accepted: false; reason: string; detail: string }

export type ReplayRow = { playerId: string; leaderboardId: number; levelDataKey: string; dataKey: string; configurationKey: string } & Verdict

const verdictParams = (v: Verdict) =>
    v.accepted
        ? [true, null, null, v.score.achievementUnits, v.score.dxScore, v.score.maxCombo, v.score.grade, JSON.stringify(v.score.judgments), v.score.endedByChallenge]
        : [false, v.reason, v.detail, null, null, null, null, null, null]

/** Records a replay's two files (shared with any replay that has the same file) in the upload's transaction. */
export const saveReplayFiles = (tx: Queryable, files: ResourceRow[], playerId: string) => saveResources(tx, files, 'replay', playerId)

export const insertReplay = async (db: Queryable, r: ReplayRow) => {
    const rows = await db.query<{ id: string | number }>(
        `insert into replays (player_id, leaderboard_id, level_data_key, data_key, configuration_key, accepted, reason, detail,
             achievement_units, dx_score, max_combo, grade, judgments, ended_by_challenge)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         returning id`,
        [r.playerId, r.leaderboardId, r.levelDataKey, r.dataKey, r.configurationKey, ...verdictParams(r)],
    )
    return Number(rows[0]!.id)
}

/** Replaces a stored replay's verdict (after a re-check). */
export const updateReplayVerdict = async (db: Queryable, id: number, v: Verdict) => {
    await db.query(
        `update replays set accepted = $2, reason = $3, detail = $4, achievement_units = $5, dx_score = $6, max_combo = $7, grade = $8,
             judgments = $9, ended_by_challenge = $10
         where id = $1`,
        [id, ...verdictParams(v)],
    )
}

export type Best = { playerId: string; leaderboardId: number; achievementUnits: number; dxScore: number; maxCombo: number; grade: string; replayId?: number }

/** Where a grade ranks: lower is better (AP_PLUS first, NONE last). */
export const gradeRank = (grade: string) => {
    const i = GRADES.indexOf(grade as (typeof GRADES)[number])
    return i < 0 ? GRADES.length : i
}

/**
 * Stores the score as the player's best on the board when it beats the one there (achievement, then DX score), and
 * raises the best grade and the best DX score on their own whenever the play beats them. Returns whether it is the
 * new best.
 */
export const raiseBest = async (db: Queryable, b: Best) => {
    const rows = await db.query(
        `insert into best_scores (player_id, leaderboard_id, achievement_units, dx_score, max_combo, grade, replay_id, top_grade, top_dx_score)
         values ($1, $2, $3, $4, $5, $6, $7, $6, $4)
         on conflict (player_id, leaderboard_id) do update set
             achievement_units = excluded.achievement_units, dx_score = excluded.dx_score, max_combo = excluded.max_combo,
             grade = excluded.grade, replay_id = excluded.replay_id, updated_at = now()
         where (excluded.achievement_units, excluded.dx_score) > (best_scores.achievement_units, best_scores.dx_score)
         returning 1`,
        [b.playerId, b.leaderboardId, b.achievementUnits, b.dxScore, b.maxCombo, b.grade, b.replayId ?? null],
    )
    await db.query(
        `update best_scores set
             top_grade = case when array_position($3::text[], $4) < array_position($3::text[], top_grade) then $4 else top_grade end,
             top_dx_score = greatest(top_dx_score, $5)
         where player_id = $1 and leaderboard_id = $2`,
        [b.playerId, b.leaderboardId, GRADES, b.grade, b.dxScore],
    )
    return rows.length > 0
}

/**
 * When the player's best on a board comes from replay `replayId`, sets it again from their other accepted live replays
 * there (the best of them, dated by when it was played), or removes it when none is left. For a replay a re-check
 * rejects. The best grade and DX score come from those replays too, but one the dropped play didn't reach was set by
 * another play, whose replay may have expired: it is kept. Returns whether the best changed.
 */
export const dropBestFrom = async (db: Queryable, replayId: number, playerId: string, leaderboardId: number) => {
    const dropped = await db.query<{ grade: string; dx_score: number; top_grade: string; top_dx_score: number }>(
        'delete from best_scores where player_id = $1 and leaderboard_id = $2 and replay_id = $3 returning grade, dx_score, top_grade, top_dx_score',
        [playerId, leaderboardId, replayId],
    )
    const old = dropped[0]
    if (!old) return false
    const others = await db.query<{ grade: string; dx_score: number }>(
        'select grade, dx_score from replays where player_id = $1 and leaderboard_id = $2 and accepted and deleted_at is null and id <> $3',
        [playerId, leaderboardId, replayId],
    )
    if (others.length === 0) return true
    const grades = [...others.map((r) => r.grade), ...(gradeRank(old.top_grade) < gradeRank(old.grade) ? [old.top_grade] : [])]
    const topGrade = grades.reduce((a, g) => (gradeRank(g) < gradeRank(a) ? g : a))
    const topDxScore = Math.max(...others.map((r) => r.dx_score), ...(old.top_dx_score > old.dx_score ? [old.top_dx_score] : []))
    await db.query(
        `insert into best_scores (player_id, leaderboard_id, achievement_units, dx_score, max_combo, grade, replay_id, updated_at, top_grade, top_dx_score)
         select player_id, leaderboard_id, achievement_units, dx_score, max_combo, grade, id, created_at, $4, $5 from replays
          where player_id = $1 and leaderboard_id = $2 and accepted and deleted_at is null and id <> $3
          order by achievement_units desc, dx_score desc, created_at, id limit 1`,
        [playerId, leaderboardId, replayId, topGrade, topDxScore],
    )
    return true
}

export const bestScore = async (db: Queryable, playerId: string, leaderboardId: number) => {
    const rows = await db.query<{
        achievement_units: number
        dx_score: number
        max_combo: number
        grade: string
        replay_id: string | number | null
        top_grade: string
        top_dx_score: number
    }>('select achievement_units, dx_score, max_combo, grade, replay_id, top_grade, top_dx_score from best_scores where player_id = $1 and leaderboard_id = $2', [
        playerId,
        leaderboardId,
    ])
    const r = rows[0]
    return (
        r && {
            achievementUnits: r.achievement_units,
            dxScore: r.dx_score,
            maxCombo: r.max_combo,
            grade: r.grade,
            replayId: r.replay_id === null ? undefined : Number(r.replay_id),
            topGrade: r.top_grade,
            topDxScore: r.top_dx_score,
        }
    )
}

export type StoredReplay = {
    id: number
    playerId: string
    leaderboardId: number
    levelName: string
    boardOpen: boolean
    levelDataKey: string
    dataKey: string
    configurationKey: string
    accepted: boolean
}

export const storedReplays = async (db: Queryable, all: boolean): Promise<StoredReplay[]> =>
    (
        await db.query<{
            id: string | number
            player_id: string
            leaderboard_id: string | number
            level_name: string
            archived: boolean
            level_data_key: string
            data_key: string
            configuration_key: string
            accepted: boolean
        }>(
            `select r.id, r.player_id, r.leaderboard_id, b.level_name, b.archived, r.level_data_key, r.data_key, r.configuration_key, r.accepted
             from replays r join leaderboards b on b.id = r.leaderboard_id
             where r.deleted_at is null ${all ? '' : 'and not r.accepted'} order by r.id`,
        )
    ).map((r) => ({
        id: Number(r.id),
        playerId: r.player_id,
        leaderboardId: Number(r.leaderboard_id),
        levelName: r.level_name,
        boardOpen: !r.archived,
        levelDataKey: r.level_data_key,
        dataKey: r.data_key,
        configurationKey: r.configuration_key,
        accepted: r.accepted,
    }))

/** The player's best on each level's open board, by level name: the best achievement, grade and DX score, each from any play. */
export const bestsOnCurrentBoards = async (db: Queryable, playerId: string) =>
    new Map(
        (
            await db.query<{ level_name: string; achievement_units: number; dx_score: number; grade: string }>(
                `select b.level_name, s.achievement_units, s.top_dx_score as dx_score, s.top_grade as grade from best_scores s
                 join leaderboards b on b.id = s.leaderboard_id and not b.archived
                 where s.player_id = $1`,
                [playerId],
            )
        ).map((r) => [r.level_name, { achievementUnits: r.achievement_units, dxScore: r.dx_score, grade: r.grade }]),
    )

export type ListedReplay = {
    id: number
    playerId: string
    playerName: string
    playerHandle: string
    levelName: string
    /** The level data it was played on, which it plays back on (an archived board's replay too). */
    levelDataKey: string
    levelDataHash: string
    dataKey: string
    dataHash: string
    configurationKey: string
    configurationHash: string
    /** The bucket objects of the replay's files and its level data, once copied there. */
    rescObjects: { data?: string; configuration?: string; levelData?: string }
    accepted: boolean
    reason?: string
    achievementUnits?: number
    dxScore?: number
    maxCombo?: number
    grade?: string
    /** Judgments by kind of note. */
    judgments?: Partial<Record<string, Record<string, number>>>
    endedByChallenge?: boolean
    createdAt: Date
    /** When, by whom and why a moderator deleted it; only moderators are shown a deleted replay. */
    deleted?: { at: Date; by?: string; reason?: string }
}

type ListedRow = {
    id: string | number
    player_id: string
    player_name: string
    player_handle: string
    level_name: string
    level_data_key: string
    level_data_hash: string
    data_key: string
    data_hash: string
    configuration_key: string
    configuration_hash: string
    data_resc_object: string | null
    configuration_resc_object: string | null
    level_data_resc_object: string | null
    accepted: boolean
    reason: string | null
    achievement_units: number | null
    dx_score: number | null
    max_combo: number | null
    grade: string | null
    judgments: Partial<Record<string, Record<string, number>>> | string | null
    ended_by_challenge: boolean | null
    created_at: Date | string
    deleted_at: Date | string | null
    deleted_by: string | null
    delete_reason: string | null
}

const listed = (r: ListedRow): ListedReplay => ({
    id: Number(r.id),
    playerId: r.player_id,
    playerName: r.player_name,
    playerHandle: r.player_handle,
    levelName: r.level_name,
    levelDataKey: r.level_data_key,
    levelDataHash: r.level_data_hash,
    dataKey: r.data_key,
    dataHash: r.data_hash,
    configurationKey: r.configuration_key,
    configurationHash: r.configuration_hash,
    rescObjects: {
        ...(r.data_resc_object === null ? {} : { data: r.data_resc_object }),
        ...(r.configuration_resc_object === null ? {} : { configuration: r.configuration_resc_object }),
        ...(r.level_data_resc_object === null ? {} : { levelData: r.level_data_resc_object }),
    },
    accepted: r.accepted,
    reason: r.reason ?? undefined,
    achievementUnits: r.achievement_units ?? undefined,
    dxScore: r.dx_score ?? undefined,
    maxCombo: r.max_combo ?? undefined,
    grade: r.grade ?? undefined,
    judgments: (typeof r.judgments === 'string' ? JSON.parse(r.judgments) : r.judgments) ?? undefined,
    endedByChallenge: r.ended_by_challenge ?? undefined,
    createdAt: new Date(r.created_at),
    ...(r.deleted_at === null
        ? {}
        : {
              deleted: {
                  at: new Date(r.deleted_at),
                  ...(r.deleted_by === null ? {} : { by: r.deleted_by }),
                  ...(r.delete_reason === null ? {} : { reason: r.delete_reason }),
              },
          }),
})

/** Replays of a view with the bucket objects of their files (`w` is the view). */
const listedFrom = (view: 'watchable_replays' | 'listed_replays') => `select w.*, d.resc_object as data_resc_object, c.resc_object as configuration_resc_object,
        l.resc_object as level_data_resc_object
   from ${view} w
   join resources d on d.key = w.data_key
   join resources c on c.key = w.configuration_key
   join resources l on l.key = w.level_data_key`
/** Watchable replays: those not deleted. */
const LISTED = listedFrom('watchable_replays')

/**
 * Which replays a list holds: everyone's accepted ones, or one player's: all of them (rejected ones are still theirs
 * to watch), or only the accepted ones (what anyone else sees). Narrowed by a search: text matches ignore case.
 */
export type ReplayFilter = {
    playerId?: string
    acceptedOnly?: boolean
    /** Each word: the replay is on one of its levels, or the word is in the player's name or handle. */
    words?: { text: string; levels: readonly string[] }[]
    /** The replay is on one of these levels. */
    levels?: readonly string[]
    /** In the player's name or handle, or their `name#handle`. */
    author?: string
    /** Banned players' replays too (for those who may ban); otherwise left out. */
    withBanned?: boolean
}

export const REPLAY_SORTS = ['newest', 'oldest', 'ratingHigh', 'ratingLow', 'rankHigh', 'rankLow', 'dxHigh', 'dxLow', 'gradeHigh', 'gradeLow'] as const
export type ReplaySort = (typeof REPLAY_SORTS)[number]
/** A list's order; the rating sorts need each level's rating (a level without one goes last). */
export type ReplayOrder = { sort?: ReplaySort; ratings?: ReadonlyMap<string, number> }

const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
/** Best grade first: its place in GRADES. */
const GRADE_PLACE = `array_position(array[${GRADES.map((g) => `'${g}'`).join(', ')}]::text[], w.grade)`
const ORDERS: Record<ReplaySort, string> = {
    newest: 'w.created_at desc, w.id desc',
    oldest: 'w.created_at, w.id',
    ratingHigh: 'lv.rating desc nulls last',
    ratingLow: 'lv.rating nulls last',
    rankHigh: 'w.achievement_units desc nulls last',
    rankLow: 'w.achievement_units nulls last',
    dxHigh: 'w.dx_score desc nulls last',
    dxLow: 'w.dx_score nulls last',
    gradeHigh: `${GRADE_PLACE} nulls last`,
    gradeLow: `${GRADE_PLACE} desc nulls last`,
}

/** Query values, numbered as they are added: `param(value)` gives its placeholder. */
const paramsOf = () => {
    const values: unknown[] = []
    return { values, param: (value: unknown) => (values.push(value), `$${values.length}`) }
}

/** The author `text` in view row `w`: in the player's name or handle (case ignored), or their exact `name#handle`. */
const authorSql = (text: string, param: (value: unknown) => string) => {
    const like = param(likePattern(text))
    const hash = text.lastIndexOf('#')
    const both = hash > 0 ? ` or (lower(w.player_name) = lower(${param(text.slice(0, hash))}) and w.player_handle = ${param(text.slice(hash + 1))})` : ''
    return `(w.player_name ilike ${like} or w.player_handle ilike ${like}${both})`
}

/** The where clause of a filter. */
const filterSql = (f: ReplayFilter, param: (value: unknown) => string) => {
    const where = [f.playerId ? `w.player_id = ${param(f.playerId)}${f.acceptedOnly ? ' and w.accepted' : ''}` : 'w.accepted']
    for (const word of f.words ?? []) {
        const like = param(likePattern(word.text))
        where.push(`(w.level_name = any(${param(word.levels)}::text[]) or w.player_name ilike ${like} or w.player_handle ilike ${like})`)
    }
    if (f.levels) where.push(`w.level_name = any(${param(f.levels)}::text[])`)
    if (!f.withBanned) where.push(`not exists (select 1 from players b where b.id = w.player_id and ${bannedSql('b')})`)
    if (f.author) where.push(authorSql(f.author, param))
    return where.join(' and ')
}

/** Replays, newest first unless sorted (`watchable_replays`: every stored one, an archived board's too). */
export const recentReplays = async (db: Queryable, o: ReplayFilter & ReplayOrder & { limit: number; offset?: number }) => {
    const { values, param } = paramsOf()
    const sort = o.sort ?? 'newest'
    const ratings = sort === 'ratingHigh' || sort === 'ratingLow' ? [...(o.ratings ?? [])] : undefined
    const join = ratings
        ? ` left join unnest(${param(ratings.map(([name]) => name))}::text[], ${param(ratings.map(([, rating]) => rating))}::float8[]) as lv(level_name, rating)
              on lv.level_name = w.level_name`
        : ''
    const where = filterSql(o, param)
    const order = sort === 'newest' ? ORDERS.newest : `${ORDERS[sort]}, ${ORDERS.newest}`
    const page = `limit ${param(o.limit)} offset ${param(o.offset ?? 0)}`
    return (await db.query<ListedRow>(`${LISTED}${join} where ${where} order by ${order} ${page}`, values)).map(listed)
}

export const countRecentReplays = async (db: Queryable, f: ReplayFilter = {}) => {
    const { values, param } = paramsOf()
    const where = filterSql(f, param)
    return Number((await db.query<{ n: string | number }>(`select count(*) as n from watchable_replays w where ${where}`, values))[0]!.n)
}

export const watchableReplay = async (db: Queryable, id: number) => {
    const rows = await db.query<ListedRow>(`${LISTED} where w.id = $1`, [id])
    return rows[0] && listed(rows[0])
}

/** A stored replay, deleted or not: for moderators. */
export const storedReplay = async (db: Queryable, id: number) => {
    const rows = await db.query<ListedRow>(`${listedFrom('listed_replays')} where w.id = $1`, [id])
    return rows[0] && listed(rows[0])
}

/** Which deleted replays: all, or an author's (as the Advanced search finds one). */
const deletedSql = (author: string | undefined, param: (value: unknown) => string) =>
    `w.deleted_at is not null${author ? ` and ${authorSql(author, param)}` : ''}`

/** Deleted replays not yet purged, the latest deleted first; an author's with `author`. */
export const deletedReplays = async (db: Queryable, o: { limit: number; offset?: number; author?: string }) => {
    const { values, param } = paramsOf()
    const where = deletedSql(o.author, param)
    const page = `limit ${param(o.limit)} offset ${param(o.offset ?? 0)}`
    return (await db.query<ListedRow>(`${listedFrom('listed_replays')} where ${where} order by w.deleted_at desc, w.id desc ${page}`, values)).map(listed)
}

export const countDeletedReplays = async (db: Queryable, author?: string) => {
    const { values, param } = paramsOf()
    const where = deletedSql(author, param)
    return Number((await db.query<{ n: string | number }>(`select count(*) as n from listed_replays w where ${where}`, values))[0]!.n)
}

/**
 * A replay file a watchable replay has, with its copy in the bucket if it was copied there; undefined for any other
 * file, so that only those files are served.
 */
export const watchableReplayFile = async (db: Queryable, kind: 'replay_data' | 'replay_configuration', key: string) => {
    const rows = await db.query<{ resc_object: string | null }>(
        `select f.resc_object from resources f
          where f.key = $1 and exists (select 1 from listed_replays w where w.${kind === 'replay_data' ? 'data_key' : 'configuration_key'} = $1)`,
        [key],
    )
    return rows[0] && { rescObject: rows[0].resc_object ?? undefined }
}
