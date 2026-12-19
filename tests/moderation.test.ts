import assert from 'node:assert/strict'
import { migratedDatabase } from './support.js'
import { describe, it } from 'node:test'

import {
    deletePlayerReplays,
    deleteReplay,
    recordsWithoutReplay,
    removeRecord,
    restorePlayerReplays,
    restoreReplay,
} from '../src/db/moderation.js'
import { saveResources } from '../src/db/resources.js'
import {
    bestScore,
    countDeletedReplays,
    deletedReplays,
    dropBestFrom,
    insertReplay,
    raiseBest,
    recentReplays,
    saveReplayFiles,
    watchableReplay,
} from '../src/db/results.js'
import type { Retention } from '../src/db/retention.js'
import { evictReplays, runCleanup } from '../src/results/retention.js'
import { MemoryStore } from '../src/storage/memoryStore.js'

const RULES: Retention = { cap: 3, maxAgeDays: 30, protectTop: 2 }
const MOD = 'mod'

/** A database with two boards (`a` open, `b` archived), players p1 and p2 and a moderator; `play` adds an accepted replay, its best raised. */
const setUp = async () => {
    const db = await migratedDatabase()
    await db.query(`insert into songs (song_key, folder_id) values ('s', 'f')`)
    await saveResources(db, [{ kind: 'level_data', key: 'level', size: 1, sha1: 'l' }])
    const boards: Record<string, number> = {}
    for (const level of ['a', 'b']) {
        await db.query(`insert into levels (name, song_key, slot, inote, data_key) values ($1, 's', 4, 5, 'level')`, [level])
        const rows = await db.query<{ id: string }>(
            `insert into leaderboards (level_name, notes_hash, score_rules, notes) values ($1, 'n', 'r', '{}') returning id`,
            [level],
        )
        boards[level] = Number(rows[0]!.id)
    }
    await db.query(`update leaderboards set archived = true where level_name = 'b'`)
    for (const p of ['p1', 'p2', MOD]) await db.query(`insert into players (id, handle, name) values ($1, $1, $1)`, [p])
    const store = new MemoryStore()
    let n = 0
    const play = async (playerId: string, units: number, o: { grade?: string; dx?: number; level?: string; days?: number } = {}) => {
        n++
        const [dataKey, configurationKey] = [`d${n}`, `c${n}`]
        await store.put(`replay/data/${dataKey}`, Buffer.from('d'))
        await store.put(`replay/configuration/${configurationKey}`, Buffer.from('c'))
        await saveReplayFiles(
            db,
            [
                { kind: 'replay_data', key: dataKey, size: 1, sha1: dataKey },
                { kind: 'replay_configuration', key: configurationKey, size: 1, sha1: configurationKey },
            ],
            playerId,
        )
        const leaderboardId = boards[o.level ?? 'a']!
        const score = { achievementUnits: units, dxScore: o.dx ?? 0, maxCombo: 0, grade: o.grade ?? 'NONE' }
        const id = await insertReplay(db, {
            playerId,
            leaderboardId,
            levelDataKey: 'level',
            dataKey,
            configurationKey,
            accepted: true,
            score: { ...score, judgments: {}, endedByChallenge: false },
        })
        await db.query(`update replays set created_at = now() - $2 * interval '1 day' + $1 * interval '1 second' where id = $1`, [
            id,
            o.days ?? 0,
        ])
        await raiseBest(db, { playerId, leaderboardId, ...score, replayId: id })
        return id
    }
    const best = async (playerId = 'p1', level = 'a') => {
        const b = await bestScore(db, playerId, boards[level]!)
        return b && { units: b.achievementUnits, replay: b.replayId, grade: b.grade, topGrade: b.topGrade, topDx: b.topDxScore }
    }
    const ids = async () => (await db.query<{ id: string }>('select id from replays order by id')).map((r) => Number(r.id))
    return { db, store, boards, play, best, ids }
}

describe('deleting and restoring replays', () => {
    it("replaces a deleted best with the player's next best live replay, and restore puts it back exactly", async () => {
        const { db, boards, play, best } = await setUp()
        const first = await play('p1', 990_000, { dx: 50 })
        const second = await play('p1', 980_000, { dx: 40 })
        const before = await db.query('select * from best_scores')
        assert.deepEqual(await deleteReplay(db, { id: first, by: MOD, reason: 'cheating' }), { playerId: 'p1', leaderboardId: boards.a })
        assert.deepEqual(await best(), { units: 980_000, replay: second, grade: 'NONE', topGrade: 'NONE', topDx: 40 })
        assert.ok(await restoreReplay(db, first))
        assert.deepEqual(await db.query('select * from best_scores'), before, 'the row as it was, its date too')
        assert.equal(await restoreReplay(db, first), undefined, 'not deleted')
        await db.close()
    })
    it('removes the best when no live replay is left, and restores it', async () => {
        const { db, play, best } = await setUp()
        const only = await play('p1', 990_000, { grade: 'FC', dx: 70 })
        assert.ok(await deleteReplay(db, { id: only, by: MOD }))
        assert.equal(await best(), undefined)
        assert.equal(await deleteReplay(db, { id: only, by: MOD }), undefined, 'already deleted')
        assert.ok(await restoreReplay(db, only))
        assert.deepEqual(await best(), { units: 990_000, replay: only, grade: 'FC', topGrade: 'FC', topDx: 70 })
        await db.close()
    })
    it('puts a restored best back only if it beats the best there now', async () => {
        const { db, play, best } = await setUp()
        const old = await play('p1', 990_000)
        await deleteReplay(db, { id: old, by: MOD })
        const better = await play('p1', 995_000)
        await restoreReplay(db, old)
        assert.equal((await best())?.replay, better)
        await db.close()
    })
    it('lowers the best grade and DX score a deleted non-best replay set, and restore raises them again', async () => {
        const { db, play, best } = await setUp()
        const top = await play('p1', 990_000, { dx: 50 })
        const fc = await play('p1', 980_000, { grade: 'FC', dx: 90 })
        assert.deepEqual(await best(), { units: 990_000, replay: top, grade: 'NONE', topGrade: 'FC', topDx: 90 })
        await deleteReplay(db, { id: fc, by: MOD })
        assert.deepEqual(await best(), { units: 990_000, replay: top, grade: 'NONE', topGrade: 'NONE', topDx: 50 })
        await restoreReplay(db, fc)
        assert.deepEqual(await best(), { units: 990_000, replay: top, grade: 'NONE', topGrade: 'FC', topDx: 90 })
        await db.close()
    })
    it('leaves deleted replays out when a best is set again from the others', async () => {
        const { db, boards, play, best } = await setUp()
        const top = await play('p1', 990_000)
        const deleted = await play('p1', 980_000)
        await deleteReplay(db, { id: deleted, by: MOD })
        await db.query('update replays set accepted = false where id = $1', [top])
        assert.equal(await dropBestFrom(db, top, 'p1', boards.a!), true)
        assert.equal(await best(), undefined)
        await db.close()
    })
    it('hides deleted replays from every list, and lists them for moderators, latest deleted first', async () => {
        const { db, play } = await setUp()
        const [one, two] = [await play('p1', 990_000), await play('p2', 980_000)]
        await deleteReplay(db, { id: one, by: MOD, reason: 'cheating', at: new Date(Date.now() - 1000) })
        await deleteReplay(db, { id: two, by: MOD })
        assert.deepEqual(await recentReplays(db, { limit: 10 }), [])
        assert.deepEqual(await recentReplays(db, { playerId: 'p1', limit: 10 }), [])
        assert.equal(await watchableReplay(db, one), undefined)
        const listed = await deletedReplays(db, { limit: 10 })
        assert.deepEqual(
            listed.map((r) => [r.id, r.deleted?.reason, r.deleted?.by]),
            [
                [two, undefined, MOD],
                [one, 'cheating', MOD],
            ],
        )
        assert.equal(await countDeletedReplays(db), 2)
        // By author, as the Advanced search finds one: name, handle, or both.
        await db.query(`update players set name = 'Cheat' where id = 'p1'`)
        for (const author of ['cheat', 'P1', 'Cheat#p1']) {
            assert.deepEqual(
                (await deletedReplays(db, { limit: 10, author })).map((r) => r.id),
                [one],
                author,
            )
            assert.equal(await countDeletedReplays(db, author), 1)
        }
        assert.deepEqual(await deletedReplays(db, { limit: 10, author: 'Cheat#p2' }), [])
        await db.close()
    })
    it("deletes all of a player's live replays at once", async () => {
        const { db, play, best, ids } = await setUp()
        await play('p1', 990_000)
        await play('p1', 980_000, { level: 'b' })
        await play('p2', 970_000)
        assert.equal(await deletePlayerReplays(db, { playerId: 'p1', by: MOD, reason: 'ban' }), 2)
        assert.equal(await best('p1'), undefined)
        assert.equal(await best('p1', 'b'), undefined, 'an archived board too')
        assert.ok(await best('p2'))
        assert.equal((await ids()).length, 3, 'kept, to restore')
        assert.equal(await deletePlayerReplays(db, { playerId: 'p1', by: MOD }), 0)
        await db.close()
    })
})

describe('restoring the replays a ban deleted', () => {
    it('restores only those: not one deleted on its own, nor one another moderator deleted at the same time', async () => {
        const { db, play, best } = await setUp()
        const alone = await play('p1', 995_000)
        const [one, two] = [await play('p1', 990_000), await play('p1', 980_000)]
        await deleteReplay(db, { id: alone, by: MOD, at: new Date('2026-12-14T00:00:00Z') })
        const at = new Date('2026-12-14T01:00:00Z')
        assert.equal(await deletePlayerReplays(db, { playerId: 'p1', by: MOD, reason: 'ban', at }), 2)
        assert.equal(await restorePlayerReplays(db, { playerId: 'p1', by: 'p2', deletedAt: at }), 0, 'another moderator')
        assert.equal(await restorePlayerReplays(db, { playerId: 'p1', by: MOD, deletedAt: at }), 2)
        assert.equal((await best())?.replay, one, 'the best of those two; the one deleted on its own stays deleted')
        const deleted = await db.query<{ id: string }>('select id from replays where deleted_at is not null')
        assert.deepEqual(
            deleted.map((r) => Number(r.id)),
            [alone],
        )
        assert.ok(two)
        await db.close()
    })
})

describe('deleted replays and retention', () => {
    it('counts toward no cap and expire by age only from their deletion, then go with their files', async () => {
        const { db, store, play, ids } = await setUp()
        const deleted = await play('p1', 900_000, { days: 60 })
        const live = [await play('p1', 0, { days: 3 }), await play('p1', 0, { days: 2 }), await play('p1', 0, { days: 1 })]
        await deleteReplay(db, { id: deleted, by: MOD })
        await evictReplays({ db, store, retention: RULES })
        assert.deepEqual(await ids(), [deleted, ...live], 'the cap and the age left it alone')
        await db.query(`update replays set deleted_at = now() - interval '31 days' where id = $1`, [deleted])
        const r = await runCleanup({ db, store, retention: RULES })
        assert.equal(r.purged, 1)
        assert.deepEqual(await ids(), live)
        assert.equal(await store.get(`replay/data/d1`), null, 'its files with it')
        await db.close()
    })
})

describe('records without a replay', () => {
    it('place a removed record as the board ranks it: by achievement, then DX score, a shared score sharing its rank', async () => {
        const { db, boards, play } = await setUp()
        await play('p2', 995_000, { dx: 100 })
        await play(MOD, 990_000, { dx: 200 })
        await play('p1', 990_000, { dx: 100 })
        await db.query('update best_scores set replay_id = null')
        assert.deepEqual((await removeRecord(db, 'p1', boards.a!))?.place, { rank: 3, of: 3 })
        await play('p1', 990_000, { dx: 200 })
        await db.query('update best_scores set replay_id = null')
        assert.deepEqual((await removeRecord(db, 'p1', boards.a!))?.place, { rank: 2, of: 3 }, 'tied with the record above')
        await db.close()
    })
    it("place a removed record among the players the board shows: a banned player's record isn't counted, and a banned player has no place", async () => {
        const { db, boards, play } = await setUp()
        await play('p2', 995_000)
        await play('p1', 990_000)
        await db.query('update best_scores set replay_id = null')
        await db.query(`update players set banned_at = now() where id = 'p2'`)
        assert.deepEqual((await removeRecord(db, 'p1', boards.a!))?.place, { rank: 1, of: 1 })
        await play('p1', 990_000)
        await db.query('update best_scores set replay_id = null')
        await db.query(`update players set banned_at = now() where id = 'p1'`)
        const banned = await removeRecord(db, 'p1', boards.a!)
        assert.ok(banned)
        assert.equal(banned.place, undefined)
        await db.close()
    })
    it('are listed for a profile (open boards only) and removed one at a time; a record with a replay stays', async () => {
        const { db, boards, play } = await setUp()
        await play('p1', 990_000)
        await play('p1', 980_000, { level: 'b' })
        assert.deepEqual(await recordsWithoutReplay(db, 'p1'), [])
        await db.query('update best_scores set replay_id = null')
        assert.deepEqual(await recordsWithoutReplay(db, 'p1'), [{ boardId: boards.a, levelName: 'a' }])
        const removed = await removeRecord(db, 'p1', boards.a!)
        assert.deepEqual([removed?.levelName, removed?.achievementUnits, removed?.place], ['a', 990_000, { rank: 1, of: 1 }])
        assert.equal(typeof removed?.dxScore, 'number')
        assert.equal(typeof removed?.maxCombo, 'number')
        assert.deepEqual(await recordsWithoutReplay(db, 'p1'), [])
        assert.equal(await removeRecord(db, 'p1', boards.a!), undefined)
        const kept = await play('p2', 970_000)
        assert.equal(await removeRecord(db, 'p2', boards.a!), undefined, 'it has a replay: delete that instead')
        assert.ok(kept)
        await db.close()
    })
})
