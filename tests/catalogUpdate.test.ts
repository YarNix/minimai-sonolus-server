import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'

import type { ServiceUserId, ServiceUserProfile } from '@sonolus/core'

import { createActivity } from '../src/admin/activity.js'
import { Maintenance, type MaintenanceJob } from '../src/admin/maintenance.js'
import { MemorySessions } from '../src/admin/sessions.js'
import { ADMIN_POST } from '../src/admin/sonolus.js'
import { createBuilders } from '../src/files/builders.js'
import { createApp } from '../src/sonolus/server.js'
import { listActivity } from '../src/db/activity.js'
import {
    applyCatalog,
    buildCatalog,
    catalogSteps,
    catalogsDir,
    diffCatalog,
    discardStaged,
    guardsOf,
    listApplied,
    readApplied,
    readStaged,
    writeStaged,
} from '../src/admin/catalogUpdate.js'
import type { Catalog } from '../src/catalog/schema.js'
import { loadConfig } from '../src/config.js'
import { openBoard } from '../src/db/levels.js'
import { boardForPlay } from '../src/db/results.js'
import { MemoryStore } from '../src/storage/memoryStore.js'
import { FIXTURES, copyPack, fixtureDrive, ingestSample, migratedDatabase } from './support.js'

const setUp = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'catalog-update-'))
    const config = loadConfig({
        data: {
            songs: join(FIXTURES, 'songs.sample.json'),
            zetaraku: join(FIXTURES, 'zetaraku.sample.json'),
            catalog: join(dir, 'catalog.json'),
        },
    })
    const db = await migratedDatabase()
    const store = new MemoryStore()
    const build = () => buildCatalog(config, { drive: fixtureDrive(), store, db }, { all: true, log: () => undefined })
    const target = { db, catalogPath: config.catalogPath, dir: catalogsDir(config) }
    return { config, db, build, target }
}

/** The catalog without one level. */
const without = (catalog: Catalog, name: string): Catalog => {
    const next = structuredClone(catalog)
    for (const song of next.songs) song.charts = song.charts.filter((c) => c.name !== name)
    return next
}

/** A built chart with notes, to play and change. */
const playable = (catalog: Catalog) => catalog.songs.flatMap((s) => s.charts).find((c) => c.notesHash && !c.unbuildable)!

/** The catalog with one chart on other notes. */
const withNotesChanged = (catalog: Catalog, name: string): Catalog => {
    const next = structuredClone(catalog)
    const chart = next.songs.flatMap((s) => s.charts).find((c) => c.name === name)!
    chart.notesHash = `${chart.notesHash}-changed`
    return next
}

describe('the catalog update', () => {
    it('builds without writing the database or catalog.json, stages it, and applies it, keeping the catalog', async () => {
        const { config, db, build, target } = await setUp()
        const built = await build()
        assert.equal(existsSync(config.catalogPath), false)
        assert.equal((await db.query('select 1 from songs')).length, 0)
        assert.equal((await db.query('select 1 from leaderboards')).length, 0)
        const diff = await diffCatalog(undefined, built.catalog, db)
        assert.equal(diff.newSongs.length, built.catalog.songs.length)
        await writeStaged(target.dir, {
            runId: 'r1',
            builtAt: '2026-12-14T00:00:00Z',
            catalog: built.catalog,
            levelData: built.levelData,
            notesCheck: built.notesCheck,
            diff,
            guards: [],
        })
        const staged = await readStaged(target.dir)
        assert.equal(staged?.runId, 'r1')
        await applyCatalog(target, staged)
        await discardStaged(target.dir)
        assert.equal(await readStaged(target.dir), undefined)
        assert.ok(existsSync(config.catalogPath))
        assert.equal((await db.query('select 1 from songs')).length, built.catalog.songs.length)
        assert.ok((await db.query(`select 1 from resources where kind = 'level_data'`)).length > 0)
        assert.deepEqual(
            (await listApplied(target.dir)).map((a) => a.runId),
            ['r1'],
        )
        assert.equal((await readApplied(target.dir, 'r1'))?.catalog.songs.length, built.catalog.songs.length)
        await db.close()
    })
    it('takes newly found Easy charts as new levels, past every guard, on boards of their own', async () => {
        const { db, build, target } = await setUp()
        const built = await build()
        const withoutEasy = structuredClone(built.catalog)
        for (const song of withoutEasy.songs) song.charts = song.charts.filter((c) => c.slot !== 0)
        const easy = built.catalog.songs.flatMap((s) => s.charts).filter((c) => c.slot === 0)
        assert.ok(easy.length > 0, 'the sample has an Easy chart')
        await applyCatalog(target, { runId: 'r1', catalog: withoutEasy, notesCheck: built.notesCheck })
        const diff = await diffCatalog(withoutEasy, built.catalog, db)
        assert.equal(diff.newLevels, easy.length)
        assert.deepEqual(
            diff.addedLevels,
            easy.map((c) => c.name),
        )
        assert.deepEqual(diff.removedLevels, [])
        assert.deepEqual(diff.notesChanged, [])
        assert.deepEqual(diff.newSongs, [])
        const checks = { before: { ...built.notesCheck, noOfficial: built.notesCheck.noOfficial - easy.length }, after: built.notesCheck }
        assert.deepEqual(
            guardsOf(withoutEasy, built.catalog, diff, checks).filter((g) => g.failed),
            [],
        )
        await applyCatalog(target, { runId: 'r2', catalog: built.catalog, levelData: built.levelData, notesCheck: built.notesCheck })
        const rows = await db.query<{ name: string; slot: number; inote: number }>('select name, slot, inote from levels where slot = 0')
        assert.deepEqual(
            rows.map((r) => [r.name, r.slot, r.inote]),
            easy.map((c) => [c.name, 0, 1]),
        )
        await db.close()
    })
    it('counts the records on the boards a catalog would archive, and stops at the guards', async () => {
        const { db, build, target } = await setUp()
        const built = await build()
        await applyCatalog(target, { runId: 'r1', catalog: built.catalog, levelData: built.levelData, notesCheck: built.notesCheck })
        const chart = playable(built.catalog)
        const board = await db.transaction((tx) => boardForPlay(tx, chart.name, chart.notesHash!, built.catalog.scoreRules!, chart.notes!))
        await db.query(`insert into players (id, handle, name) values ('p', '1', 'P')`)
        await db.query(
            `insert into best_scores (player_id, leaderboard_id, achievement_units, dx_score, max_combo, grade, top_grade, top_dx_score) values ('p', $1, 1000000, 1, 1, 'NONE', 'NONE', 1)`,
            [board],
        )
        const next = withNotesChanged(built.catalog, chart.name)
        const diff = await diffCatalog(built.catalog, next, db)
        assert.deepEqual(diff.notesChanged, [{ level: chart.name, board, records: 1 }])
        const guards = guardsOf(built.catalog, next, diff, { before: built.notesCheck, after: built.notesCheck })
        assert.deepEqual(
            guards.filter((g) => g.failed).map((g) => g.name),
            ['boards with records archived'],
        )
        const unbuildable = structuredClone(built.catalog)
        unbuildable.songs.flatMap((s) => s.charts).find((c) => c.name === chart.name)!.unbuildable = 'broken'
        const worse = guardsOf(built.catalog, unbuildable, await diffCatalog(built.catalog, unbuildable, db), {
            before: built.notesCheck,
            after: built.notesCheck,
        })
        assert.ok(worse.some((g) => g.name === 'unbuildable charts rising' && g.failed))
        const fewerExact = guardsOf(built.catalog, built.catalog, await diffCatalog(built.catalog, built.catalog, db), {
            before: built.notesCheck,
            after: { ...built.notesCheck, exact: built.notesCheck.exact - 1 },
        })
        assert.ok(fewerExact.some((g) => g.name === 'exact zetaraku matches falling' && g.failed))
        assert.ok(
            guardsOf(built.catalog, built.catalog, await diffCatalog(built.catalog, built.catalog, db), { after: built.notesCheck }).every(
                (g) => !g.failed,
            ),
        )
        await db.close()
    })
    it('rolls back to an applied catalog, reopening the boards its notes match', async () => {
        const { db, build, target } = await setUp()
        const built = await build()
        await applyCatalog(target, { runId: 'r1', catalog: built.catalog, levelData: built.levelData, notesCheck: built.notesCheck })
        const chart = playable(built.catalog)
        const board = await db.transaction((tx) => boardForPlay(tx, chart.name, chart.notesHash!, built.catalog.scoreRules!, chart.notes!))
        const boardChanges = await applyCatalog(target, {
            runId: 'r2',
            catalog: withNotesChanged(built.catalog, chart.name),
            levelData: [],
        })
        assert.deepEqual(boardChanges.archived, [chart.name])
        assert.equal(await openBoard(db, chart.name), undefined)
        assert.deepEqual(
            (await listApplied(target.dir)).map((a) => a.runId),
            ['r2', 'r1'],
        )
        const back = await applyCatalog(target, { ...(await readApplied(target.dir, 'r1'))!, runId: 'r1' })
        assert.deepEqual(back.reopened, [chart.name])
        assert.equal((await openBoard(db, chart.name))?.id, board)
        await db.close()
    })
})

describe('catalog update runs', () => {
    /** A maintenance whose runs are the catalog update's, serving what they apply. */
    const runner = async () => {
        const base = await setUp()
        let served: Catalog | undefined
        const reloads: number[] = []
        const activity = createActivity(base.db)
        const m = new Maintenance(
            catalogSteps({
                config: base.config,
                drive: fixtureDrive,
                store: new MemoryStore(),
                db: base.db,
                served: () => served,
                reload: (catalog) => {
                    served = catalog
                    reloads.push(catalog.songs.length)
                },
                activity,
            }),
            { onLog: () => undefined, activity },
        )
        const run = async (job: Parameters<Maintenance['start']>[2]) => {
            assert.equal(m.start('test', 'script', job), true)
            await m.running
            return m.status()
        }
        const kinds = async () => (await listActivity(base.db, { limit: 20 })).filter((r) => r.kind !== 'maintenance').map((r) => r.kind)
        return { ...base, run, reloads, kinds, served: () => served, setServed: (c: Catalog) => (served = c) }
    }

    it('build only: stages, applying nothing; then Apply staged applies it and serves it', async () => {
        const r = await runner()
        const built = await r.run({ kind: 'build' })
        assert.equal(built.ok, true, built.error)
        assert.ok(await readStaged(r.target.dir))
        assert.equal(existsSync(r.config.catalogPath), false)
        assert.deepEqual(r.reloads, [])
        const applied = await r.run({ kind: 'applyStaged' })
        assert.equal(applied.ok, true, applied.error)
        assert.equal(await readStaged(r.target.dir), undefined)
        assert.ok(existsSync(r.config.catalogPath))
        assert.equal(r.reloads.length, 1)
        assert.deepEqual(await r.kinds(), ['catalog.apply', 'catalog.stage'])
        assert.equal((await r.run({ kind: 'applyStaged' })).ok, false, 'nothing staged')
        await r.db.close()
    })
    it('a scheduled update applies by itself when the guards pass, and stops staged when one fails', async () => {
        const r = await runner()
        assert.equal((await r.run({ kind: 'update', apply: 'guarded' })).ok, true)
        assert.equal(r.reloads.length, 1, 'the first catalog has nothing to compare: applied')
        // As if the catalog applied last had one more exact zetaraku match: the next build has fewer.
        const file = join(
            r.target.dir,
            (await readdir(r.target.dir)).find((f) => f.startsWith('applied-'))!,
        )
        const applied = JSON.parse(await readFile(file, 'utf8')) as { notesCheck: { exact: number } }
        applied.notesCheck.exact++
        await writeFile(file, JSON.stringify(applied))
        const guarded = await r.run({ kind: 'update', apply: 'guarded' })
        assert.equal(guarded.ok, true)
        assert.ok(
            guarded.summary.some((l) => /staged for review: exact zetaraku matches falling/.test(l)),
            guarded.summary.join('\n'),
        )
        assert.equal(r.reloads.length, 1)
        assert.ok(await readStaged(r.target.dir))
        assert.equal((await r.run({ kind: 'update', apply: 'always' })).ok, true, "an admin's build and apply applies")
        assert.equal(r.reloads.length, 2)
        assert.equal(await readStaged(r.target.dir), undefined, 'a newer catalog applied: the staged one goes')
        await r.db.close()
    })
    it('records the levels a run changed in its log row, a staged catalog saved before the lists too', async () => {
        const r = await runner()
        await r.run({ kind: 'update', apply: 'always' })
        const [first] = await listActivity(r.db, { kinds: ['catalog.apply'], limit: 1 })
        const levels = first!.detail.levels as Record<string, { name: string }[]>
        assert.equal(levels.added!.length, r.served()!.songs.flatMap((s) => s.charts).length, 'the first catalog adds every level')
        assert.equal('archived' in first!.detail, false)
        // A staged catalog saved before the diff named its levels: applying it works them out.
        r.setServed(without(r.served()!, r.served()!.songs[0]!.charts[0]!.name))
        await r.run({ kind: 'build' })
        const staged = (await readStaged(r.target.dir))!
        const { addedLevels: _a, removedLevels: _r, ...oldDiff } = staged.diff
        await writeStaged(r.target.dir, { ...staged, diff: oldDiff as typeof staged.diff })
        assert.equal((await r.run({ kind: 'applyStaged' })).ok, true)
        const [second] = await listActivity(r.db, { kinds: ['catalog.apply'], limit: 1 })
        assert.deepEqual(
            (second!.detail.levels as Record<string, { name: string }[]>).added!.map((l) => l.name),
            [staged.catalog.songs[0]!.charts[0]!.name],
        )
        await r.db.close()
    })
    it('rolls back to an applied catalog, and re-ingests one song into the catalog served', async () => {
        const r = await runner()
        await r.run({ kind: 'update', apply: 'always' })
        const [first] = await listApplied(r.target.dir)
        const song = r.served()!.songs[0]!
        const reingested = await r.run({ kind: 'reingest', folderId: song.folderId, songKey: song.songKey })
        assert.equal(reingested.ok, true, reingested.error)
        assert.equal(r.served()!.songs.length, song ? r.reloads[0] : 0, 'the other songs kept')
        const back = await r.run({ kind: 'rollback', runId: first!.runId })
        assert.equal(back.ok, true, back.error)
        assert.deepEqual(await r.kinds(), ['catalog.rollback', 'song.reingest', 'catalog.apply'])
        assert.equal((await r.run({ kind: 'rollback', runId: 'nope' })).ok, false)
        await r.db.close()
    })
})

const profile = (id: string, handle: string) => ({ id: id as ServiceUserId, handle, name: handle }) as ServiceUserProfile

describe('the server post: the catalog update', () => {
    let base: () => string
    let close: () => void
    let session: string
    let staged = true
    let discarded = 0
    const jobs: MaintenanceJob[] = []
    let maintenance: Maintenance
    const sample = { songs: [] as Catalog['songs'] }

    before(async () => {
        const ingested = await ingestSample()
        sample.songs = ingested.catalog.songs
        const sessions = new MemorySessions()
        session = (await sessions.create(profile('a'.repeat(64), 'admin'))).session
        maintenance = new Maintenance((job) => (jobs.push(job), []), { onLog: () => undefined })
        const { app } = createApp({
            config: { address: 'http://localhost', packDir: await copyPack() },
            catalog: ingested.catalog,
            store: ingested.store,
            builders: createBuilders(ingested.sources, (await import('../src/converter/index.js')).simaiConverter),
            admin: {
                sessions,
                adminIds: new Set(['a'.repeat(64)]),
                maintenance,
                reloadCatalog: async () => 0,
                catalog: {
                    staged: async () =>
                        staged
                            ? {
                                  runId: 'r2',
                                  builtAt: '2026-12-14T00:00:00Z',
                                  diff: {
                                      newSongs: ['x'],
                                      removedSongs: [],
                                      notesChanged: [],
                                      newLevels: 3,
                                      addedLevels: [],
                                      removedLevels: [],
                                      dataChanged: 0,
                                      newlyUnbuildable: [],
                                      fixed: [],
                                      metadata: [],
                                  },
                                  guards: [{ name: 'unbuildable charts rising', failed: true, detail: '0 → 1' }],
                              }
                            : undefined,
                    applied: async () => [{ runId: 'r1', appliedAt: '2026-12-13T00:00:00Z', songs: 5 }],
                    discard: async () => void (discarded++, (staged = false)),
                },
            },
        })
        const server = app.listen(0)
        base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        close = () => server.close()
    })
    after(() => close())

    type Form = { type: string; options: { query: string; values?: { name: string }[] }[] }
    const details = async (name = ADMIN_POST) =>
        (await (await fetch(`${base()}/sonolus/${name}`, { headers: { 'sonolus-session': session } })).json()) as {
            item: { tags: { title: string }[] }
            description: string
            actions: Form[]
        }
    const act = async (path: string, values: string) => {
        const status = (
            await fetch(`${base()}/sonolus/${path}/submit`, {
                method: 'POST',
                headers: { 'sonolus-session': session, 'content-type': 'application/json' },
                body: JSON.stringify({ values }),
            })
        ).status
        // The next job waits for this one: maintenance runs one at a time.
        await maintenance.running
        return status
    }

    it('shows the staged catalog with its diff and guards, tagged for review, with what can be done to it', async () => {
        const post = await details(`posts/${ADMIN_POST}`)
        assert.ok(post.item.tags.some((t) => t.title === '#REVIEWING'))
        assert.match(post.description, /Staged, waiting for review/)
        assert.match(post.description, /Run: r2/)
        assert.match(post.description, /1 new songs/)
        assert.match(post.description, /✗ Unbuildable charts rising: 0 → 1/)
        assert.match(post.description, /\nr1 · 5 songs\n##TIME_FULL:\d+/)
        assert.deepEqual(
            post.actions.map((a) => a.type),
            ['run', 'applyStaged', 'discardStaged', 'rollback', 'reload'],
        )
        assert.deepEqual(
            post.actions.find((a) => a.type === 'rollback')!.options[0]!.values!.map((v) => v.name),
            ['r1'],
        )
    })
    it('starts the run each action names, and discards the staged catalog', async () => {
        assert.equal(await act(`posts/${ADMIN_POST}`, 'type=run&mode=build'), 200)
        assert.equal(await act(`posts/${ADMIN_POST}`, 'type=run&mode=apply'), 200)
        assert.equal(await act(`posts/${ADMIN_POST}`, 'type=applyStaged'), 200)
        assert.equal(await act(`posts/${ADMIN_POST}`, 'type=rollback&runId=r1'), 200)
        assert.deepEqual(jobs, [
            { kind: 'build' },
            { kind: 'update', apply: 'always' },
            { kind: 'applyStaged' },
            { kind: 'rollback', runId: 'r1' },
        ])
        assert.equal(await act(`posts/${ADMIN_POST}`, 'type=discardStaged&reason=bad build'), 200)
        assert.equal(discarded, 1)
        assert.deepEqual(
            (await details(`posts/${ADMIN_POST}`)).actions.map((a) => a.type),
            ['run', 'rollback', 'reload'],
        )
    })
    it('re-ingests one song from its level', async () => {
        const song = sample.songs.find((x) => x.charts.some((c) => !c.unbuildable))!
        const level = song.charts.find((c) => !c.unbuildable)!.name
        assert.ok((await details(`levels/${level}`)).actions.some((a) => a.type === 'reingest'))
        assert.equal(await act(`levels/${level}`, 'type=reingest'), 200)
        assert.deepEqual(jobs.at(-1), { kind: 'reingest', folderId: song.folderId, songKey: song.songKey })
    })
})
