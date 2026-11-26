// Submitted results: pending uploads, boards, replays and best scores.
import type { NoteCounts } from '../catalog/schema.js'
import type { Queryable } from './database.js'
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
 * the open board (if any) is archived, and the archived board with them is reopened, or a new one created with the
 * counts. Run in the upload's transaction; settling boards takes the same lock.
 */
export const boardForPlay = async (tx: Queryable, levelName: string, notesHash: string, rules: string, notes: NoteCounts) => {
    await tx.query('lock table leaderboards in share row exclusive mode')
    const boards = await tx.query<{ id: string | number; notes_hash: string; score_rules: string; archived: boolean }>(
        'select id, notes_hash, score_rules, archived from leaderboards where level_name = $1',
        [levelName],
    )
    const open = boards.find((b) => !b.archived)
    if (open && open.notes_hash === notesHash && open.score_rules === rules) return Number(open.id)
    if (open) await tx.query('update leaderboards set archived = true, archived_at = now() where id = $1', [open.id])
    const earlier = boards.find((b) => b.notes_hash === notesHash && b.score_rules === rules)
    if (earlier) {
        await tx.query('update leaderboards set archived = false, archived_at = null where id = $1', [earlier.id])
        return Number(earlier.id)
    }
    const created = await tx.query<{ id: string | number }>(
        'insert into leaderboards (level_name, notes_hash, score_rules, notes) values ($1, $2, $3, $4) returning id',
        [levelName, notesHash, rules, JSON.stringify(notes)],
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

/** Stores the score as the player's best on the board when it beats the one there (achievement, then DX score). */
export const raiseBest = async (db: Queryable, b: Best) => {
    const rows = await db.query(
        `insert into best_scores (player_id, leaderboard_id, achievement_units, dx_score, max_combo, grade, replay_id)
         values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (player_id, leaderboard_id) do update set
             achievement_units = excluded.achievement_units, dx_score = excluded.dx_score, max_combo = excluded.max_combo,
             grade = excluded.grade, replay_id = excluded.replay_id, updated_at = now()
         where (excluded.achievement_units, excluded.dx_score) > (best_scores.achievement_units, best_scores.dx_score)
         returning 1`,
        [b.playerId, b.leaderboardId, b.achievementUnits, b.dxScore, b.maxCombo, b.grade, b.replayId ?? null],
    )
    return rows.length > 0
}

/**
 * When the player's best on a board comes from replay `replayId`, sets it again from their other accepted replays
 * there (the best of them, dated by when it was played), or removes it when none is left. For a replay a re-check
 * rejects. Returns whether the best changed.
 */
export const dropBestFrom = async (db: Queryable, replayId: number, playerId: string, leaderboardId: number) => {
    const dropped = await db.query('delete from best_scores where player_id = $1 and leaderboard_id = $2 and replay_id = $3 returning 1', [playerId, leaderboardId, replayId])
    if (dropped.length === 0) return false
    await db.query(
        `insert into best_scores (player_id, leaderboard_id, achievement_units, dx_score, max_combo, grade, replay_id, updated_at)
         select player_id, leaderboard_id, achievement_units, dx_score, max_combo, grade, id, created_at from replays
          where player_id = $1 and leaderboard_id = $2 and accepted and id <> $3
          order by achievement_units desc, dx_score desc, created_at, id limit 1`,
        [playerId, leaderboardId, replayId],
    )
    return true
}

export const bestScore = async (db: Queryable, playerId: string, leaderboardId: number) => {
    const rows = await db.query<{ achievement_units: number; dx_score: number; max_combo: number; grade: string; replay_id: string | number | null }>(
        'select achievement_units, dx_score, max_combo, grade, replay_id from best_scores where player_id = $1 and leaderboard_id = $2',
        [playerId, leaderboardId],
    )
    const r = rows[0]
    return r && { achievementUnits: r.achievement_units, dxScore: r.dx_score, maxCombo: r.max_combo, grade: r.grade, replayId: r.replay_id === null ? undefined : Number(r.replay_id) }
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
             from replays r join leaderboards b on b.id = r.leaderboard_id ${all ? '' : 'where not r.accepted'} order by r.id`,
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

/** The player's best on each level's open board, by level name. */
export const bestsOnCurrentBoards = async (db: Queryable, playerId: string) =>
    new Map(
        (
            await db.query<{ level_name: string; achievement_units: number; dx_score: number; grade: string }>(
                `select b.level_name, s.achievement_units, s.dx_score, s.grade from best_scores s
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
})

/** Watchable replays with the bucket objects of their files (`w` is the view). */
const LISTED = `select w.*, d.resc_object as data_resc_object, c.resc_object as configuration_resc_object, l.resc_object as level_data_resc_object
   from watchable_replays w
   join resources d on d.key = w.data_key
   join resources c on c.key = w.configuration_key
   join resources l on l.key = w.level_data_key`

/**
 * The newest replays (`watchable_replays`: every stored one, an archived board's too): one player's (rejected ones included, they
 * are still theirs to watch), or everyone's accepted ones.
 */
export const recentReplays = async (db: Queryable, o: { playerId?: string; limit: number; offset?: number }) =>
    (
        await db.query<ListedRow>(
            `${LISTED} where ${o.playerId ? 'w.player_id = $3' : 'w.accepted'} order by w.created_at desc, w.id desc limit $1 offset $2`,
            [o.limit, o.offset ?? 0, ...(o.playerId ? [o.playerId] : [])],
        )
    ).map(listed)

export const countRecentReplays = async (db: Queryable, playerId?: string) =>
    Number((await db.query<{ n: string | number }>(`select count(*) as n from watchable_replays where ${playerId ? 'player_id = $1' : 'accepted'}`, playerId ? [playerId] : []))[0]!.n)

export const watchableReplay = async (db: Queryable, id: number) => {
    const rows = await db.query<ListedRow>(`${LISTED} where w.id = $1`, [id])
    return rows[0] && listed(rows[0])
}

/**
 * A replay file a watchable replay has, with its copy in the bucket if it was copied there; undefined for any other
 * file, so that only those files are served.
 */
export const watchableReplayFile = async (db: Queryable, kind: 'replay_data' | 'replay_configuration', key: string) => {
    const rows = await db.query<{ resc_object: string | null }>(
        `select f.resc_object from resources f
          where f.key = $1 and exists (select 1 from watchable_replays w where w.${kind === 'replay_data' ? 'data_key' : 'configuration_key'} = $1)`,
        [key],
    )
    return rows[0] && { rescObject: rows[0].resc_object ?? undefined }
}
