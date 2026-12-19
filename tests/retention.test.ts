import assert from 'node:assert/strict'
import { migratedDatabase, recording } from './support.js'
import { describe, it } from 'node:test'

import { saveResources } from '../src/db/resources.js'
import { insertReplay, raiseBest, saveReplayFiles } from '../src/db/results.js'
import { REPLAY_FILES_LOCK, type Retention, replaysToEvict } from '../src/db/retention.js'
import { evictReplays, runCleanup } from '../src/results/retention.js'
import { MemoryStore } from '../src/storage/memoryStore.js'

const RULES: Retention = { cap: 3, maxAgeDays: 30, protectTop: 2 }

/**
 * A database with two levels, each with a board, and three players, and a store; `replay` adds one with its files,
 * `days` old. `shared` gives it the configuration file of the replay before.
 */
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
    for (const p of ['p1', 'p2', 'p3']) await db.query(`insert into players (id, handle, name) values ($1, $1, $1)`, [p])
    const store = new MemoryStore()
    let n = 0
    const replay = async (playerId: string, days: number, best?: { level: string; units: number }, shared = false) => {
        n++
        const dataKey = `d${n}`
        const configurationKey = shared ? `c${n - 1}` : `c${n}`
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
        const leaderboardId = boards[best?.level ?? 'a']!
        const id = await insertReplay(db, {
            playerId,
            leaderboardId,
            levelDataKey: 'level',
            dataKey,
            configurationKey,
            accepted: true,
            score: { achievementUnits: best?.units ?? 0, dxScore: 0, maxCombo: 0, grade: 'NONE', judgments: {}, endedByChallenge: false },
        })
        // Older than now by `days`, and in the order made (ids break ties).
        await db.query(`update replays set created_at = now() - $2 * interval '1 day' + $1 * interval '1 second' where id = $1`, [id, days])
        if (best)
            await raiseBest(db, {
                playerId,
                leaderboardId,
                achievementUnits: best.units,
                dxScore: 0,
                maxCombo: 0,
                grade: 'NONE',
                replayId: id,
            })
        return id
    }
    const ids = async () => (await db.query<{ id: string }>('select id from replays order by id')).map((r) => Number(r.id))
    return { db, store, replay, ids }
}

describe('replay retention', () => {
    it('keeps each player’s newest replays up to the cap, and evicts the oldest with their files', async () => {
        const { db, store, replay, ids } = await setUp()
        const mine = [await replay('p1', 5), await replay('p1', 4), await replay('p1', 3), await replay('p1', 2)]
        const theirs = await replay('p2', 9)
        assert.deepEqual(await evictReplays({ db, store, retention: RULES }, 'p1'), 1)
        assert.deepEqual(await ids(), [...mine.slice(1), theirs])
        assert.equal(await store.head('replay/data/d1'), null)
        assert.equal(await store.head('replay/configuration/c1'), null)
        assert.ok(await store.head('replay/data/d2'))
        assert.deepEqual((await db.query(`select 1 from resources where key in ('d1', 'c1')`)).length, 0, 'their rows go too')
    })

    it('sweeps replay files under the replay file lock taken alone: after an eviction, and in the nightly cleanup', async () => {
        // Taken alone, no upload can be reusing a file the sweep deletes (uploads take it shared).
        const alone = `select pg_advisory_xact_lock(${REPLAY_FILES_LOCK})`
        const { db, store, replay } = await setUp()
        for (const days of [5, 4, 3, 2]) await replay('p1', days)
        const queries: string[] = []
        assert.equal(await evictReplays({ db: recording(db, queries), store, retention: RULES }, 'p1'), 1)
        assert.ok(queries.includes(alone), "an upload's eviction that removed a replay")
        queries.length = 0
        await evictReplays({ db: recording(db, queries), store, retention: RULES })
        assert.ok(queries.includes(alone), 'the nightly cleanup, which always sweeps')
        queries.length = 0
        assert.equal(await evictReplays({ db: recording(db, queries), store, retention: RULES }, 'p1'), 0)
        assert.ok(!queries.some((q) => q.includes(`(${REPLAY_FILES_LOCK})`)), 'an eviction that removed nothing takes no lock')
    })

    it('keeps a configuration file another replay still shares', async () => {
        const { db, store, replay, ids } = await setUp()
        await replay('p1', 40)
        const sharing = await replay('p1', 1, undefined, true)
        await evictReplays({ db, store, retention: RULES })
        assert.deepEqual(await ids(), [sharing])
        assert.equal(await store.head('replay/data/d1'), null)
        assert.ok(await store.head('replay/configuration/c1'), 'still used by the second')
    })

    it('deletes a replay past the age, for every player', async () => {
        const { db, store, replay, ids } = await setUp()
        const old = await replay('p1', 31)
        const recent = await replay('p1', 29)
        const otherOld = await replay('p2', 40)
        assert.deepEqual(await replaysToEvict(db, RULES), [old, otherOld])
        await evictReplays({ db, store, retention: RULES })
        assert.deepEqual(await ids(), [recent])
    })

    it('protects a record’s replay from the cap and the age while it is in its board’s top N', async () => {
        const { db, store, replay, ids } = await setUp()
        // Board a: p1 first, p2 second (protected, top 2), p3 third (not).
        const first = await replay('p1', 60, { level: 'a', units: 1_000_000 })
        const second = await replay('p2', 60, { level: 'a', units: 990_000 })
        const third = await replay('p3', 60, { level: 'a', units: 980_000 })
        // p1 is over the cap with newer plays; the protected one does not count toward it.
        const newer = [await replay('p1', 3), await replay('p1', 2), await replay('p1', 1)]
        await evictReplays({ db, store, retention: RULES })
        assert.deepEqual(await ids(), [first, second, ...newer])
        // The third record keeps its score, without its replay.
        const best = await db.query<{ replay_id: string | null }>(`select replay_id from best_scores where player_id = 'p3'`)
        assert.deepEqual(best, [{ replay_id: null }])
        assert.ok(!(await ids()).includes(third))
    })

    it('protects a tie at the edge of the top N whole', async () => {
        const { db, store, replay, ids } = await setUp()
        // Board a: p1 first; p2 and p3 tie for second (both rank 2), so both are within the top 2.
        const first = await replay('p1', 40, { level: 'a', units: 1_000_000 })
        const tied = [await replay('p2', 40, { level: 'a', units: 990_000 }), await replay('p3', 40, { level: 'a', units: 990_000 })]
        await evictReplays({ db, store, retention: RULES })
        assert.deepEqual(await ids(), [first, ...tied])
    })
    it("gives a banned player's record no place in the top N, and keeps its own replay protected for an unban", async () => {
        const { db, store, replay, ids } = await setUp()
        // Board a: p1 first but banned, p2 and p3 then first and second among the rest: all within the top 2.
        const all = [
            await replay('p1', 60, { level: 'a', units: 1_000_000 }),
            await replay('p2', 60, { level: 'a', units: 990_000 }),
            await replay('p3', 60, { level: 'a', units: 980_000 }),
        ]
        await db.query(`update players set banned_at = now() where id = 'p1'`)
        await evictReplays({ db, store, retention: RULES })
        assert.deepEqual(await ids(), all)
    })
    it('lets a record pushed out of the top N lose its replay', async () => {
        const { db, store, replay, ids } = await setUp()
        const pushed = await replay('p1', 60, { level: 'b', units: 900_000 })
        await replay('p2', 60, { level: 'b', units: 950_000 })
        assert.ok((await ids()).includes(pushed))
        await evictReplays({ db, store, retention: RULES })
        assert.ok((await ids()).includes(pushed), 'still second')
        await replay('p3', 1, { level: 'b', units: 1_000_000 })
        await evictReplays({ db, store, retention: RULES })
        assert.ok(!(await ids()).includes(pushed), 'third now')
    })

    it('cleans up expired sessions and stale pending uploads with the replays', async () => {
        const { db, store, replay } = await setUp()
        await replay('p1', 31)
        await db.query(
            `insert into sessions (token_hash, player_id, expires_at) values ('old', 'p1', now() - interval '1 minute'), ('live', 'p1', now() + interval '1 day')`,
        )
        await db.query(
            `insert into pending_uploads (key, player_id, level_name, level_data_key, data_hash, configuration_hash, created_at)
             values ('stale', 'p1', 'a', 'level', 'h', 'h', now() - interval '2 hours'), ('fresh', 'p1', 'a', 'level', 'h', 'h', now())`,
        )
        const lines: string[] = []
        assert.deepEqual(await runCleanup({ db, store, retention: RULES, log: (l) => lines.push(l) }), {
            replays: 1,
            purged: 0,
            sessions: 1,
            pending: 1,
            files: { stamped: 0, deleted: 0 },
        })
        assert.deepEqual(
            (await db.query<{ token_hash: string }>('select token_hash from sessions')).map((r) => r.token_hash),
            ['live'],
        )
        assert.deepEqual(
            (await db.query<{ key: string }>('select key from pending_uploads')).map((r) => r.key),
            ['fresh'],
        )
        assert.match(
            lines[0]!,
            /1 replays, 0 deleted replays, 1 expired sessions, 1 stale pending uploads deleted; 0 files no longer referenced, 0 deleted after 7 days$/,
        )
    })
})
