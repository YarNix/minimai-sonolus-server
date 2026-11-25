// Leaderboards on a level's details: its open board, the signed-in player's place on it, and its archived boards.
import type { ServerItemLeaderboardModel, ServerItemLeaderboardRecordModel } from '@sonolus/express'

import type { BoardRecord } from '../db/leaderboards.js'
import { recordScoreText } from '../scoring/display.js'
import { literal, localized, withNote } from './text.js'

/** The level's open board, whichever it is at the time of the request. */
export const OPEN_BOARD = 'ranking'
/** The signed-in player's place on the open board. */
export const USER_BOARD = 'ranking-user'
const ARCHIVED_PREFIX = 'archived-'

/** Records on a board's details. */
export const TOP_RECORDS = 5
/** Records on a page of a board's list, and on the player's own board. */
export const RECORDS_PER_PAGE = 10

export type BoardRef = { type: 'open' } | { type: 'user' } | { type: 'archived'; id: number }

const ID = /^[1-9][0-9]{0,15}$/
const idOf = (digits: string) => (ID.test(digits) && Number.isSafeInteger(Number(digits)) ? Number(digits) : undefined)

/** The board a leaderboard name refers to; undefined for a name that is not one of ours (only the exact forms). */
export const parseBoardName = (name: string): BoardRef | undefined => {
    if (name === OPEN_BOARD) return { type: 'open' }
    if (name === USER_BOARD) return { type: 'user' }
    if (!name.startsWith(ARCHIVED_PREFIX)) return undefined
    const id = idOf(name.slice(ARCHIVED_PREFIX.length))
    return id === undefined ? undefined : { type: 'archived', id }
}

/** A record is named by its board and player: `12-<player id>`. */
export const recordName = (boardId: number, playerId: string) => `${boardId}-${playerId}`
export const parseRecordName = (name: string) => {
    const m = /^([0-9]+)-([A-Za-z0-9_-]{1,128})$/.exec(name)
    const boardId = m ? idOf(m[1]!) : undefined
    return m && boardId !== undefined ? { boardId, playerId: m[2]! } : undefined
}

const day = (at: Date) => at.toISOString().slice(0, 10)

/**
 * A level's leaderboards, in order: the open board (`Achievement + DX Score`), the player's place on it
 * (`Ranking (User)`) when they have a record there, then the archived boards latest first (`Archived <date>`, with
 * the board's id when two of the level's boards were archived the same day).
 */
export const leaderboardsOf = (archived: { id: number; archivedAt?: Date }[], withUser: boolean): ServerItemLeaderboardModel[] => {
    const days = archived.map((b) => (b.archivedAt ? day(b.archivedAt) : undefined))
    const shared = (d: string | undefined) => d === undefined || days.filter((x) => x === d).length > 1
    return [
        { name: OPEN_BOARD, title: localized({ en: 'Achievement + DX Score', ja: '達成率 + でらっくスコア' }) },
        ...(withUser ? [{ name: USER_BOARD, title: withNote('#RANKING', '#USER') }] : []),
        ...archived.map((b, i) => {
            const d = days[i]
            const when = [...(d ? [d] : []), ...(shared(d) ? [`#${b.id}`] : [])].join(' ')
            return { name: `${ARCHIVED_PREFIX}${b.id}`, title: localized({ en: `Archived ${when}`, ja: `アーカイブ ${when}` }) }
        }),
    ]
}

/** A record row: its rank (shared in a tie), the player as the app writes them, and the score. */
export const toRecordModel = (r: BoardRecord, scoredNotes: number | undefined): ServerItemLeaderboardRecordModel => ({
    name: recordName(r.boardId, r.playerId),
    rank: literal(String(r.rank)),
    player: `${r.playerName}#${r.playerHandle}`,
    value: literal(recordScoreText(r, scoredNotes)),
})
