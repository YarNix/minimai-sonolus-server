import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { openDatabase } from '../src/db/database.js'
import {
    type BoardRecord,
    archivedBoardsOf,
    boardById,
    boardRecord,
    boardRecords,
    countBoardRecords,
    openBoardOf,
    recordsAround,
} from '../src/db/leaderboards.js'
import { migrate } from '../src/db/migrations.js'
import { leaderboardsOf, parseBoardName, parseRecordName, recordName, toRecordModel } from '../src/sonolus/leaderboardItem.js'

const NOTES = { tap: 1, hold: 2, slide: 3, touch: 4, break: 5 }

/** A level with one board, and records given as [player, achievement units, DX score], each a second later than the last. */
const setUp = async (records: [string, number, number][]) => {
    const db = await openDatabase('pglite:memory')
    await migrate(db)
    await db.query(`insert into songs (song_key, folder_id) values ('s', 'f')`)
    await db.query(`insert into levels (name, song_key, slot, inote) values ('lv', 's', 4, 5)`)
    const board = Number(
        (
            await db.query<{ id: string }>(
                `insert into leaderboards (level_name, notes_hash, score_rules, notes) values ('lv', 'n', 'r', $1) returning id`,
                [JSON.stringify(NOTES)],
            )
        )[0]!.id,
    )
    let t = 0
    for (const [player, units, dx] of records) {
        await db.query(`insert into players (id, handle, name) values ($1, $2, $3)`, [player, `h${player}`, `Name ${player}`])
        await db.query(
            `insert into best_scores (player_id, leaderboard_id, achievement_units, dx_score, max_combo, grade, updated_at, top_grade, top_dx_score)
             values ($1, $2, $3, $4, 0, 'NONE', timestamptz '2026-01-01' + $5 * interval '1 second', 'NONE', $4)`,
            [player, board, units, dx, t++],
        )
    }
    return { db, board }
}

const rows = (records: { rank: number; playerId: string }[]) => records.map((r) => `${r.rank} ${r.playerId}`)

describe('board records', () => {
    it('rank by achievement, the DX score breaking ties; equal on both share a rank, the earlier listed first', async () => {
        const { db, board } = await setUp([
            ['late', 1_010_000, 1200],
            ['third', 1_009_580, 1150],
            ['early', 1_010_000, 1200],
            ['dx', 1_009_580, 1160],
        ])
        // late and early tie (both 1, the earlier first); dx beats third on DX score alone.
        assert.deepEqual(rows(await boardRecords(db, board, { limit: 10 })), ['1 late', '1 early', '3 dx', '4 third'])
        const [first] = await boardRecords(db, board, { limit: 1 })
        assert.deepEqual(first, {
            rank: 1,
            position: 1,
            boardId: board,
            playerId: 'late',
            playerName: 'Name late',
            playerHandle: 'hlate',
            achievementUnits: 1_010_000,
            dxScore: 1200,
            grade: 'NONE',
        })
    })
    it('keep their rank across pages, a tie split by a page too', async () => {
        const { db, board } = await setUp([
            ['a', 100, 0],
            ['b', 90, 0],
            ['c', 90, 0],
            ['d', 80, 0],
        ])
        assert.deepEqual(rows(await boardRecords(db, board, { limit: 2 })), ['1 a', '2 b'])
        assert.deepEqual(rows(await boardRecords(db, board, { limit: 2, offset: 2 })), ['2 c', '4 d'])
        assert.equal(await countBoardRecords(db, board), 4)
    })
    it('leave out banned players while the ban lasts', async () => {
        const { db, board } = await setUp([
            ['a', 100, 0],
            ['b', 90, 0],
            ['c', 80, 0],
        ])
        await db.query(`update players set banned_at = now() where id = 'b'`)
        assert.deepEqual(rows(await boardRecords(db, board, { limit: 10 })), ['1 a', '2 c'])
        assert.equal(await countBoardRecords(db, board), 2)
        assert.equal(await boardRecord(db, board, 'b'), undefined)
        assert.deepEqual(rows(await recordsAround(db, board, 'c', 3)), ['1 a', '2 c'])
        await db.query(`update players set banned_until = now() - interval '1 minute' where id = 'b'`)
        assert.deepEqual(rows(await boardRecords(db, board, { limit: 10 })), ['1 a', '2 b', '3 c'], 'an ended ban hides nothing')
    })
    it("give one player's record with its rank, or none", async () => {
        const { db, board } = await setUp([
            ['a', 100, 0],
            ['b', 100, 0],
            ['c', 90, 0],
        ])
        assert.deepEqual([(await boardRecord(db, board, 'c'))?.rank, (await boardRecord(db, board, 'c'))?.position], [3, 3])
        assert.equal(await boardRecord(db, board, 'nobody'), undefined)
    })
})

describe('records around a player', () => {
    const many = Array.from({ length: 20 }, (_, i): [string, number, number] => [`p${String(i + 1).padStart(2, '0')}`, 1000 - i, 0])
    const players = (records: { playerId: string }[]) => records.map((r) => r.playerId)
    const range = (from: number, to: number) => many.slice(from - 1, to).map(([p]) => p)

    it('put theirs 5th of 10 in the middle of a board: 4 above, 5 below', async () => {
        const { db, board } = await setUp(many)
        assert.deepEqual(players(await recordsAround(db, board, 'p10', 10)), range(6, 15))
        assert.deepEqual(players(await recordsAround(db, board, 'p10', 5)), range(8, 12))
    })
    it('shift to stay full at the top and the bottom', async () => {
        const { db, board } = await setUp(many)
        assert.deepEqual(players(await recordsAround(db, board, 'p02', 10)), range(1, 10))
        assert.deepEqual(players(await recordsAround(db, board, 'p19', 10)), range(11, 20))
        assert.deepEqual(players(await recordsAround(db, board, 'p20', 5)), range(16, 20))
    })
    it('give the whole of a short board, and nothing without a record', async () => {
        const { db, board } = await setUp(many.slice(0, 3))
        assert.deepEqual(players(await recordsAround(db, board, 'p02', 10)), range(1, 3))
        assert.deepEqual(await recordsAround(db, board, 'nobody', 10), [])
    })
})

describe('boards of a level', () => {
    it('give the open board, and the archived ones latest archived first, with their counts', async () => {
        const { db, board } = await setUp([])
        const add = async (archivedAt: string | null) =>
            Number(
                (
                    await db.query<{ id: string }>(
                        `insert into leaderboards (level_name, notes_hash, score_rules, notes, archived, archived_at) values ('lv', $1, 'r', '{}', true, $2) returning id`,
                        [`n${archivedAt}`, archivedAt],
                    )
                )[0]!.id,
            )
        const older = await add('2026-01-01')
        const newer = await add('2026-02-01')
        assert.deepEqual((await openBoardOf(db, 'lv'))?.id, board)
        assert.deepEqual((await boardById(db, board))?.notes, NOTES)
        assert.deepEqual(
            (await archivedBoardsOf(db, 'lv')).map((b) => [b.id, b.archivedAt?.toISOString().slice(0, 10)]),
            [
                [newer, '2026-02-01'],
                [older, '2026-01-01'],
            ],
        )
        assert.equal(await openBoardOf(db, 'other'), undefined)
    })
})

describe('leaderboard items', () => {
    const record = (o: Partial<BoardRecord>): BoardRecord => ({
        rank: 3,
        position: 3,
        boardId: 12,
        playerId: 'p',
        playerName: 'Name',
        playerHandle: '0042',
        achievementUnits: 951_234,
        dxScore: 980,
        grade: 'NONE',
        ...o,
    })
    it("shows a record's grade when it has one, then the achievement and rank, then the DX score and stars", () => {
        assert.deepEqual(toRecordModel(record({ rank: 1, achievementUnits: 1_010_000, dxScore: 1200, grade: 'AP_PLUS' }), 400), {
            name: '12-p',
            rank: '1',
            player: 'Name#0042',
            value: 'AP+ 101.0000% SSS+ 1200/1200 ✧✧✧✧✧',
        })
        assert.equal(toRecordModel(record({}), 400).value, '95.1234% AAA 980/1200')
        assert.equal(toRecordModel(record({ grade: 'FC' }), undefined).value, 'FC 95.1234% AAA 980')
    })
    it('lists the open board, the player’s own, then archived boards by date, with the id when a day repeats', () => {
        const at = (d: string) => new Date(`${d}T12:00:00Z`)
        const boards = leaderboardsOf(
            [
                { id: 9, archivedAt: at('2026-03-01') },
                { id: 8, archivedAt: at('2026-02-01') },
                { id: 7, archivedAt: at('2026-02-01') },
            ],
            true,
        )
        assert.deepEqual(
            boards.map((b) => b.name),
            ['ranking', 'ranking-user', 'archived-9', 'archived-8', 'archived-7'],
        )
        assert.equal(boards[1]!.title, '#RANKING:#SEPARATOR_SPACE:#SURROUND_PARENTHESES:#USER')
        assert.match(boards[2]!.title as string, /"en":"Archived 2026-03-01"/)
        assert.match(boards[3]!.title as string, /"en":"Archived 2026-02-01 #8"/)
        assert.deepEqual(
            leaderboardsOf([], false).map((b) => b.name),
            ['ranking'],
        )
    })
    it('reads only its own board and record names', () => {
        assert.deepEqual(parseBoardName('archived-7'), { type: 'archived', id: 7 })
        for (const name of ['archived-07', 'archived-', 'archived-1x', 'ranking ', 'Ranking'])
            assert.equal(parseBoardName(name), undefined, name)
        assert.deepEqual(parseRecordName(`12-${'a'.repeat(64)}`), { boardId: 12, playerId: 'a'.repeat(64) })
        for (const name of ['12', '012-p', '12-', '12-p/q', 'x-p']) assert.equal(parseRecordName(name), undefined, name)
        assert.equal(recordName(12, 'p'), '12-p')
    })
})
