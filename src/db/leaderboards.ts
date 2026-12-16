// Leaderboard records: each player's best on a board, ranked.
import type { NoteCounts } from '../catalog/schema.js'
import type { Queryable } from './database.js'
import { bannedSql } from './players.js'

/**
 * How a board ranks: by achievement, the DX score only breaking ties. Records equal on both share a rank, and the
 * next one skips past them (`rank()`: 1, 1, 3). Replay retention protects by the same rank.
 */
export const RANK_ORDER = 'achievement_units desc, dx_score desc'
/** How a board lists: by rank, the earlier record first within a shared rank. */
export const LIST_ORDER = `${RANK_ORDER}, updated_at, player_id`

export type BoardRecord = {
    /** The rank shown, shared in a tie. */
    rank: number
    /** The place in the list, from 1, never shared. */
    position: number
    boardId: number
    playerId: string
    playerName: string
    playerHandle: string
    achievementUnits: number
    dxScore: number
    grade: string
    replayId?: number
}

type RecordRow = {
    rank: string | number
    position: string | number
    leaderboard_id: string | number
    player_id: string
    player_name: string
    player_handle: string
    achievement_units: number
    dx_score: number
    grade: string
    replay_id: string | number | null
}

/** A board's records with their rank and place, as a subquery on board `$1`. Banned players' are left out. */
const RANKED = `select s.leaderboard_id, s.player_id, p.name as player_name, p.handle as player_handle,
        s.achievement_units, s.dx_score, s.grade, s.replay_id,
        rank() over (order by ${RANK_ORDER}) as rank, row_number() over (order by ${LIST_ORDER}) as position
   from best_scores s join players p on p.id = s.player_id
  where s.leaderboard_id = $1 and not ${bannedSql('p')}`

const toRecord = (r: RecordRow): BoardRecord => ({
    rank: Number(r.rank),
    position: Number(r.position),
    boardId: Number(r.leaderboard_id),
    playerId: r.player_id,
    playerName: r.player_name,
    playerHandle: r.player_handle,
    achievementUnits: r.achievement_units,
    dxScore: r.dx_score,
    grade: r.grade,
    ...(r.replay_id === null ? {} : { replayId: Number(r.replay_id) }),
})

/** A page of a board's records, in list order. */
export const boardRecords = async (db: Queryable, boardId: number, page: { limit: number; offset?: number }) =>
    (
        await db.query<RecordRow>(`select * from (${RANKED}) r order by position limit $2 offset $3`, [
            boardId,
            page.limit,
            page.offset ?? 0,
        ])
    ).map(toRecord)

export const countBoardRecords = async (db: Queryable, boardId: number) =>
    Number(
        (
            await db.query<{ n: string | number }>(
                `select count(*) as n from best_scores s join players p on p.id = s.player_id where s.leaderboard_id = $1 and not ${bannedSql('p')}`,
                [boardId],
            )
        )[0]!.n,
    )

/** One player's record on a board, with its rank; undefined without one. */
export const boardRecord = async (db: Queryable, boardId: number, playerId: string) => {
    const rows = await db.query<RecordRow>(`select * from (${RANKED}) r where player_id = $2`, [boardId, playerId])
    return rows[0] && toRecord(rows[0])
}

/**
 * `size` records around a player's: theirs, with (size - 1) / 2 above (rounded down) and the rest below, the window
 * shifted to stay `size` long at the top or bottom of the board. Empty when the player has no record there.
 */
export const recordsAround = async (db: Queryable, boardId: number, playerId: string, size: number) => {
    const own = await boardRecord(db, boardId, playerId)
    if (!own) return []
    const count = await countBoardRecords(db, boardId)
    const first = Math.max(1, Math.min(own.position - Math.floor((size - 1) / 2), count - size + 1))
    return (
        await db.query<RecordRow>(`select * from (${RANKED}) r where position between $2 and $3 order by position`, [
            boardId,
            first,
            first + size - 1,
        ])
    ).map(toRecord)
}

export type Board = { id: number; levelName: string; notes: NoteCounts; archived: boolean; archivedAt?: Date }

type BoardDbRow = {
    id: string | number
    level_name: string
    notes: NoteCounts | string
    archived: boolean
    archived_at: Date | string | null
}

const toBoard = (r: BoardDbRow): Board => ({
    id: Number(r.id),
    levelName: r.level_name,
    notes: typeof r.notes === 'string' ? (JSON.parse(r.notes) as NoteCounts) : r.notes,
    archived: r.archived,
    ...(r.archived_at === null ? {} : { archivedAt: new Date(r.archived_at) }),
})

const BOARD_COLUMNS = 'id, level_name, notes, archived, archived_at'

export const boardById = async (db: Queryable, id: number) => {
    const rows = await db.query<BoardDbRow>(`select ${BOARD_COLUMNS} from leaderboards where id = $1`, [id])
    return rows[0] && toBoard(rows[0])
}

/** A level's open board, or undefined while nobody has played it on the notes it serves. */
export const openBoardOf = async (db: Queryable, levelName: string) => {
    const rows = await db.query<BoardDbRow>(`select ${BOARD_COLUMNS} from leaderboards where level_name = $1 and not archived`, [levelName])
    return rows[0] && toBoard(rows[0])
}

/** A level's archived boards, the latest archived first. */
export const archivedBoardsOf = async (db: Queryable, levelName: string) =>
    (
        await db.query<BoardDbRow>(
            `select ${BOARD_COLUMNS} from leaderboards where level_name = $1 and archived order by archived_at desc nulls last, id desc`,
            [levelName],
        )
    ).map(toBoard)

/** Archives a level's open board by hand (`boards.archive`): no play or ingest reopens it. Returns its id; none when no board is open. */
export const archiveBoard = async (db: Queryable, a: { levelName: string; by: string; reason?: string }) => {
    const rows = await db.query<{ id: string | number }>(
        `update leaderboards set archived = true, archived_at = now(), archived_by = $2, archive_reason = $3
          where level_name = $1 and not archived returning id`,
        [a.levelName, a.by, a.reason ?? null],
    )
    return rows[0] && Number(rows[0].id)
}

/** The level's latest board, when an admin archived it and no board is open: what Reopen Board reopens. */
const REOPENABLE = `select b.id from leaderboards b
  where b.level_name = $1 and b.archived_by is not null
    and b.id = (select max(l.id) from leaderboards l where l.level_name = $1)
    and not exists (select 1 from leaderboards o where o.level_name = $1 and not o.archived)`

/** Reopens the board an admin archived, while it is the level's latest and none is open. Returns its id, or none. */
export const reopenBoard = async (db: Queryable, levelName: string) => {
    const rows = await db.query<{ id: string | number }>(
        `update leaderboards set archived = false, archived_at = null, archived_by = null, archive_reason = null
          where id = (${REOPENABLE}) returning id`,
        [levelName],
    )
    return rows[0] && Number(rows[0].id)
}

/** What an admin can do to a level's boards: archive the open one, or reopen the one they archived. */
export const boardActions = async (db: Queryable, levelName: string): Promise<{ archive?: number; reopen?: number }> => {
    const open = await openBoardOf(db, levelName)
    if (open) return { archive: open.id }
    const [reopenable] = await db.query<{ id: string | number }>(REOPENABLE, [levelName])
    return reopenable ? { reopen: Number(reopenable.id) } : {}
}
