import assert from 'node:assert/strict'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import type { Catalog, Chart } from '../src/catalog/schema.js'
import { loadConfig } from '../src/config.js'
import { type Database, openDatabase } from '../src/db/database.js'
import { boardsOf, knownSongs, openBoard, recordLevels } from '../src/db/levels.js'
import { MIGRATIONS_DIR, loadMigrations, migrate } from '../src/db/migrations.js'
import { dataKeysBySha1, loadResources, saveResource, saveResources, setBucketObject } from '../src/db/resources.js'
import { bestScore, boardForPlay, dropBestFrom, insertReplay, raiseBest } from '../src/db/results.js'
import { activeBan, banPlayer, profileBests, unbanPlayer } from '../src/db/players.js'
import { DbSessions } from '../src/db/sessions.js'
import { KINDS, backgroundKey, bgmKey, coverKey, dataKey, previewKey } from '../src/files/keys.js'
import { ResourceIndex } from '../src/files/route.js'
import { runIngest } from '../src/ingest/run.js'
import { diffVersions, versionsOfCatalog } from '../src/ingest/versions.js'
import { dropLocalCopies, dropSources } from '../src/files/localCopies.js'
import { sourceObject } from '../src/files/sources.js'
import { sweepFiles } from '../src/files/sweep.js'
import { MemoryStore } from '../src/storage/memoryStore.js'
import type { DriveSource } from '../src/drive/source.js'
import { FIXTURES, fixtureDrive, ingestSample } from './support.js'

const { catalog } = await ingestSample()
const built = catalog.songs.flatMap((s) => s.charts).filter((c) => c.notesHash)

/** The catalog with `change` applied to a copy of the chart named `name`. */
const changed = (from: Catalog, name: string, change: (chart: Chart) => void): Catalog => {
    const copy = structuredClone(from)
    change(copy.songs.flatMap((s) => s.charts).find((c) => c.name === name)!)
    return copy
}

// PGlite in memory, or a real server: TEST_DATABASE_URL names a database the tests may empty (all its tables go).
const TEST_URL = process.env.TEST_DATABASE_URL
const empty = async () => {
    const db = await openDatabase(TEST_URL ?? 'pglite:memory')
    if (TEST_URL)
        await db.exec(
            `drop schema if exists supabase_migrations cascade; drop view if exists watchable_replays; drop table if exists best_scores, replays, pending_uploads, leaderboards, sessions, players, levels, songs, resources cascade`,
        )
    return db
}
const fresh = async () => {
    const db = await empty()
    await migrate(db)
    return db
}

describe('migrations', () => {
    const history = (db: Database) =>
        db.query<{ version: string; name: string }>('select version, name from supabase_migrations.schema_migrations order by version')

    it('apply once, then nothing, recorded where the Supabase CLI looks', async () => {
        const db = await empty()
        const files = await loadMigrations()
        assert.deepEqual(
            await migrate(db),
            files.map((m) => m.version),
        )
        assert.deepEqual(await migrate(db), [])
        assert.deepEqual(
            await history(db),
            files.map(({ version, name }) => ({ version, name })),
        )
        const tables = await db.query<{ tablename: string; rowsecurity: boolean }>(
            `select tablename, rowsecurity from pg_tables where schemaname = 'public'`,
        )
        assert.equal(tables.length, 11)
        assert.ok(
            tables.every((t) => t.rowsecurity),
            'row-level security on every table',
        )
        await db.close()
    })
    it('take a resources row of every kind the code builds or stores, and no other', async () => {
        const db = await fresh()
        const kinds = [...KINDS, 'replay_data', 'replay_configuration'] as const
        await saveResources(
            db,
            kinds.map((kind, i) => ({ kind, key: `k${i}`, size: 1, sha1: 's' })),
            'drive',
        )
        assert.equal((await db.query('select 1 from resources')).length, kinds.length)
        await assert.rejects(db.query(`insert into resources (key, kind, source, size, sha1) values ('x', 'video', 'drive', 1, 's')`))
        await db.close()
    })
    it('skip the files the CLI applied', async () => {
        const db = await empty()
        const [first, ...rest] = await loadMigrations()
        // As `supabase db push` does: the file's statements, then its row in the record.
        await db.exec(first!.sql)
        await db.exec(
            `create schema supabase_migrations; create table supabase_migrations.schema_migrations (version text not null primary key, statements text[], name text)`,
        )
        await db.query('insert into supabase_migrations.schema_migrations (version, name) values ($1, $2)', [first!.version, first!.name])
        assert.deepEqual(
            await migrate(db),
            rest.map((m) => m.version),
        )
        await db.close()
    })
    it('apply a file whole: a function body, and strings holding ; and --', async () => {
        const db = await empty()
        const dir = await mkdtemp(join(tmpdir(), 'migrations-'))
        await writeFile(
            join(dir, '20990101000000_whole.sql'),
            [
                '-- a comment; with a semicolon',
                'create table whole_note (note text);',
                "insert into whole_note values ('a; b -- not a comment');",
                'create function whole_one() returns int language plpgsql as $$ begin return 1; end; $$;',
            ].join('\n'),
        )
        assert.deepEqual(await migrate(db, dir), ['20990101000000'])
        assert.deepEqual(await db.query('select note from whole_note'), [{ note: 'a; b -- not a comment' }])
        assert.deepEqual(await db.query('select whole_one() as one'), [{ one: 1 }])
        await db.exec('drop function whole_one(); drop table whole_note')
        await db.close()
    })
    it('roll a file back whole when one of its statements fails', async () => {
        const db = await empty()
        const dir = await mkdtemp(join(tmpdir(), 'migrations-'))
        await writeFile(
            join(dir, '20990101000000_broken.sql'),
            'create table broken_first (x int);\ninsert into broken_missing values (1);\n',
        )
        await assert.rejects(migrate(db, dir))
        assert.deepEqual(await db.query(`select to_regclass('broken_first') as t`), [{ t: null }])
        assert.deepEqual(await db.query(`select to_regclass('supabase_migrations.schema_migrations') as t`), [{ t: null }])
        await db.close()
    })
    it('refuse a file not named <version>_<name>.sql', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'migrations-'))
        await writeFile(join(dir, 'tables.sql'), 'select 1;')
        await assert.rejects(loadMigrations(dir), /<version>_<name>\.sql/)
    })
})

const RULES = catalog.scoreRules!
const songOf = (chart: Chart) => catalog.songs.find((s) => s.charts.includes(chart))!
const keyOf = (chart: Chart) => dataKey(songOf(chart), chart)
/** A resources row for a level's data, as ingest stores it. */
const storeData = (db: Database, chart: Chart) =>
    saveResources(db, [{ kind: 'level_data', key: keyOf(chart), size: 1, sha1: 'a'.repeat(40) }])
/** A play uploaded on the level's notes: its board, as the upload finds or creates it. */
const play = (db: Database, chart: Chart, notesHash = chart.notesHash!, rules = RULES) =>
    db.transaction((tx) => boardForPlay(tx, chart.name, notesHash, rules, chart.notes!))
const count = async (db: Database, table: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ${table}`))[0]!.n

describe('songs and levels', () => {
    it('records every song and level, a data key only once its data is stored, and creates no board', async () => {
        const db = await fresh()
        await recordLevels(db, catalog)
        assert.equal(await count(db, 'songs'), catalog.songs.length)
        assert.equal(await count(db, 'levels'), catalog.songs.flatMap((s) => s.charts).length, 'every level named, built or not')
        assert.equal(await count(db, 'leaderboards'), 0, 'boards come from plays')
        const level = async () =>
            (await db.query<{ data_key: string | null }>('select data_key from levels where name = $1', [built[0]!.name]))[0]!
        assert.equal((await level()).data_key, null)
        await storeData(db, built[0]!)
        await recordLevels(db, catalog)
        assert.equal((await level()).data_key, keyOf(built[0]!))
        const song = (
            await db.query<{ bgm_key: string; background_key: string }>('select bgm_key, background_key from songs where song_key = $1', [
                songOf(built[0]!).songKey,
            ])
        )[0]!
        assert.match(song.bgm_key, /^[0-9a-f]{40}$/)
        assert.equal(song.background_key, backgroundKey(songOf(built[0]!)))
        await db.close()
    })
    it('never writes an override or hidden', async () => {
        const db = await fresh()
        await storeData(db, built[0]!)
        await recordLevels(db, catalog)
        await db.query('update levels set data_key_override = $1 where name = $2', [keyOf(built[0]!), built[0]!.name])
        await db.query('update songs set hidden = true')
        await recordLevels(db, catalog)
        assert.equal(
            (await db.query<{ o: string }>('select data_key_override as o from levels where name = $1', [built[0]!.name]))[0]!.o,
            keyOf(built[0]!),
        )
        assert.equal((await db.query('select 1 from songs where not hidden')).length, 0)
        await db.close()
    })
    it("records each song's identity, updates its title, and keeps its first added date", async () => {
        const db = await fresh()
        await recordLevels(db, catalog)
        const song = catalog.songs[0]!
        const identity = async () =>
            (
                await db.query<{ zetaraku_id: string; title: string; added_at: Date }>(
                    'select zetaraku_id, title, added_at from songs where song_key = $1',
                    [song.songKey],
                )
            )[0]!
        assert.deepEqual(await identity(), { zetaraku_id: song.zetarakuId, title: song.title, added_at: new Date(song.addedAt) })
        const next = structuredClone(catalog)
        Object.assign(next.songs[0]!, { title: 'Renamed', addedAt: '2030-01-01T00:00:00.000Z' })
        await recordLevels(db, next)
        assert.deepEqual(await identity(), { zetaraku_id: song.zetarakuId, title: 'Renamed', added_at: new Date(song.addedAt) })
        await db.close()
    })
    it('knows only songs with an identity', async () => {
        const db = await fresh()
        await recordLevels(db, catalog)
        await db.query('update songs set zetaraku_id = null where song_key = $1', [catalog.songs[0]!.songKey])
        const known = await knownSongs(db)
        assert.ok(!known.some((k) => k.songKey === catalog.songs[0]!.songKey))
        assert.equal(known.length, catalog.songs.length - 1)
        const second = catalog.songs[1]!
        assert.deepEqual(
            known.find((k) => k.songKey === second.songKey),
            {
                songKey: second.songKey,
                folderId: second.folderId,
                zetarakuId: second.zetarakuId,
                title: second.title,
                addedAt: second.addedAt,
            },
        )
        await db.close()
    })
    it('rolls back the whole record when a write fails', async () => {
        const db = await fresh()
        await assert.rejects(
            recordLevels(
                db,
                changed(catalog, built[0]!.name, (c) => (c.slot = Number.NaN)),
            ),
        )
        assert.equal(await count(db, 'songs'), 0)
        await db.close()
    })
})

describe('boards', () => {
    let db: Database
    before(async () => {
        db = await fresh()
        await recordLevels(db, catalog)
    })
    after(() => db.close())
    const [first, second, third] = built

    it('are created by the first play, and used by the next', async () => {
        const board = await play(db, first!)
        assert.equal(await play(db, first!), board)
        assert.deepEqual(
            (await boardsOf(db, first!.name)).map((b) => [b.id, b.archived]),
            [[board, false]],
        )
    })
    it('stay put when the same catalog is recorded again, or only the served data changed', async () => {
        assert.deepEqual(await recordLevels(db, catalog), { archived: [], reopened: [] })
        assert.deepEqual(
            await recordLevels(
                db,
                changed(catalog, first!.name, (c) => (c.contentHash = 'f'.repeat(40))),
            ),
            { archived: [], reopened: [] },
        )
    })
    it('are archived when the notes change, and no new one is made until a play', async () => {
        const next = changed(catalog, first!.name, (c) => (c.notesHash = 'a'.repeat(40)))
        assert.deepEqual(await recordLevels(db, next), { archived: [first!.name], reopened: [] })
        assert.equal(await openBoard(db, first!.name), undefined)
        const board = await play(db, first!, 'a'.repeat(40))
        assert.deepEqual(
            (await boardsOf(db, first!.name)).map((b) => b.archived),
            [true, false],
        )
        assert.equal((await openBoard(db, first!.name))?.id, board)
        // The archived board has the time it was archived; the open one has none.
        const [archived, open] = await boardsOf(db, first!.name)
        assert.ok(archived!.archivedAt instanceof Date && Date.now() - archived!.archivedAt.getTime() < 60_000)
        assert.equal(open!.archivedAt, undefined)
    })
    it('reopen the earlier board when the notes change back, its scores with it', async () => {
        const [earlier] = await boardsOf(db, first!.name)
        assert.deepEqual(await recordLevels(db, catalog), { archived: [first!.name], reopened: [first!.name] })
        assert.equal((await openBoard(db, first!.name))?.id, earlier!.id)
        // Reopened, it loses its archive time; the board it replaced gets one.
        assert.deepEqual(
            (await boardsOf(db, first!.name)).map((b) => [b.archived, b.archivedAt !== undefined]),
            [
                [false, false],
                [true, true],
            ],
        )
    })
    it('are archived by new scoring rules; the next play makes a board under them', async () => {
        await play(db, second!)
        const boardChanges = await recordLevels(db, { ...catalog, scoreRules: 'next-rules' })
        assert.deepEqual(boardChanges.archived.sort(), [first!.name, second!.name].sort())
        const board = await play(db, second!, second!.notesHash, 'next-rules')
        assert.deepEqual([(await openBoard(db, second!.name))?.id, (await openBoard(db, second!.name))?.scoreRules], [board, 'next-rules'])
        // Back on the old rules, the old boards reopen.
        assert.deepEqual((await recordLevels(db, catalog)).reopened.sort(), [first!.name, second!.name].sort())
    })
    it('are archived by a play on notes the level serves now, when ingest has not settled them yet', async () => {
        const open = (await openBoard(db, second!.name))!
        const board = await play(db, second!, 'b'.repeat(40))
        assert.notEqual(board, open.id)
        const archived = (await boardsOf(db, second!.name)).find((b) => b.id === open.id)
        assert.deepEqual([archived?.archived, archived?.archivedAt instanceof Date], [true, true])
        await recordLevels(db, catalog)
    })
    it('are archived when the level stops building', async () => {
        assert.deepEqual(
            (
                await recordLevels(
                    db,
                    changed(catalog, first!.name, (c) => (c.unbuildable = 'broken')),
                )
            ).archived,
            [first!.name],
        )
        await recordLevels(db, catalog)
    })
    it('of a level with overridden data are left alone', async () => {
        await storeData(db, first!)
        await db.query('update levels set data_key_override = $1 where name = $2', [keyOf(first!), first!.name])
        const open = await openBoard(db, first!.name)
        assert.deepEqual(
            await recordLevels(
                db,
                changed(catalog, first!.name, (c) => (c.notesHash = 'c'.repeat(40))),
            ),
            { archived: [], reopened: [] },
        )
        assert.equal((await openBoard(db, first!.name))?.id, open?.id)
        await db.query('update levels set data_key_override = null where name = $1', [first!.name])
    })
    it('end up one per notes and rules when two first plays race', async () => {
        const [a, b] = await Promise.all([play(db, third!), play(db, third!)])
        assert.equal(a, b)
        assert.equal((await boardsOf(db, third!.name)).length, 1)
    })
})

describe('resources', () => {
    it("bring every file's hash back after a restart, and are written only when new or changed", async () => {
        const db = await fresh()
        const saved: string[] = []
        const writes: Promise<unknown>[] = []
        const index = new ResourceIndex((entry) => (saved.push(entry.key), void writes.push(saveResource(db, entry))))
        index.record('level_cover', 'k1', Buffer.from('cover'))
        index.record('level_cover', 'k1', Buffer.from('cover'))
        index.record('level_data', 'k2', Buffer.from('data'))
        assert.deepEqual(saved, ['k1', 'k2'])
        await Promise.all(writes)

        const restarted = new ResourceIndex()
        restarted.load(await loadResources(db))
        assert.equal(restarted.sha1('level_cover', 'k1'), index.sha1('level_cover', 'k1'))
        assert.match(restarted.sha1('level_cover', 'k1') ?? '', /^[0-9a-f]{40}$/)
        assert.equal(restarted.sha1('level_data', 'k2'), index.sha1('level_data', 'k2'))
        // Level data is found by its hash, and two keys may share one.
        await saveResources(db, [{ kind: 'level_data', key: 'k3', size: 4, sha1: index.sha1('level_data', 'k2')! }])
        assert.deepEqual((await dataKeysBySha1(db, index.sha1('level_data', 'k2')!)).sort(), ['k2', 'k3'])
        assert.deepEqual(await dataKeysBySha1(db, index.sha1('level_cover', 'k1')!), [], 'only level data')
        await db.close()
    })
    it('bring back which files are in the bucket, recorded only for a file with a row', async () => {
        const db = await fresh()
        await saveResources(db, [{ kind: 'level_cover', key: 'k1', size: 5, sha1: 's'.repeat(40) }])
        assert.equal(await setBucketObject(db, 'k1', 'level/cover/k1'), true)
        assert.equal(await setBucketObject(db, 'k2', 'level/cover/k2'), false, 'not recorded yet')
        const restarted = new ResourceIndex()
        restarted.load(await loadResources(db))
        assert.equal(restarted.bucketObject('level_cover', 'k1'), 'level/cover/k1')
        // A file whose bytes change (rebuilt under the same key) is served here again until it is copied anew.
        restarted.record('level_cover', 'k1', Buffer.from('other'))
        assert.equal(restarted.bucketObject('level_cover', 'k1'), undefined)
        await db.close()
    })
})

describe('deleting files nothing refers to', () => {
    it("keeps a song's background in use, and stamps one the song no longer uses", async () => {
        const db = await fresh()
        const song = songOf(built[0]!)
        const old = 'b'.repeat(40)
        await saveResources(db, [
            { kind: 'background_image', key: backgroundKey(song)!, size: 1, sha1: 's' },
            { kind: 'background_image', key: old, size: 1, sha1: 's' },
        ])
        await recordLevels(db, catalog)
        assert.deepEqual(await sweepFiles({ db, store: new MemoryStore() }), { stamped: 1, deleted: 0 })
        const stamped = await db.query<{ key: string }>('select key from resources where unreferenced_since is not null')
        assert.deepEqual(
            stamped.map((r) => r.key),
            [old],
        )
        await db.close()
    })
    it('stamps them, deletes them with their objects after 7 days, and unstamps one referred to again', async () => {
        const db = await fresh()
        const store = new MemoryStore()
        const [kept, dropped, back] = built
        for (const chart of [kept!, dropped!, back!]) {
            await storeData(db, chart)
            await store.put(`level/data/${keyOf(chart)}`, Buffer.from('level'))
        }
        await recordLevels(db, catalog)
        // Two levels' data keys move on (as when Drive's maidata changes), so nothing refers to the old ones.
        await db.query('update levels set data_key = null where name = any($1::text[])', [[dropped!.name, back!.name]])
        assert.deepEqual(await sweepFiles({ db, store }), { stamped: 2, deleted: 0 })
        assert.deepEqual(await sweepFiles({ db, store }), { stamped: 0, deleted: 0 }, 'stamped once')
        // A week on, one of them is referred to again just before the scan.
        await db.query(`update resources set unreferenced_since = now() - interval '8 days' where unreferenced_since is not null`)
        await db.query('update levels set data_key = $1 where name = $2', [keyOf(back!), back!.name])
        assert.deepEqual(await sweepFiles({ db, store }), { stamped: 0, deleted: 1 })
        assert.equal(await store.head(`level/data/${keyOf(dropped!)}`), null)
        assert.ok(await store.head(`level/data/${keyOf(back!)}`))
        assert.ok(await store.head(`level/data/${keyOf(kept!)}`))
        const left = await db.query<{ key: string; unreferenced_since: Date | null }>(
            'select key, unreferenced_since from resources order by key',
        )
        assert.deepEqual(
            left.map((r) => [r.key, r.unreferenced_since]),
            [keyOf(kept!), keyOf(back!)].sort().map((k) => [k, null]),
        )
        await db.close()
    })
    it('deletes the copy in the bucket too, and keeps a copied file when no bucket is set up', async () => {
        const db = await fresh()
        const [chart] = built
        const object = `level/data/${keyOf(chart!)}`
        await storeData(db, chart!)
        await setBucketObject(db, keyOf(chart!), object)
        const bucket = new MemoryStore()
        await bucket.put(object, Buffer.from('level'))
        await db.query(`update resources set unreferenced_since = now() - interval '8 days'`)
        await assert.rejects(sweepFiles({ db, store: new MemoryStore() }), /no public bucket is set up/)
        assert.equal((await db.query('select 1 from resources')).length, 1, 'kept for a run with the bucket')
        assert.deepEqual(await sweepFiles({ db, store: new MemoryStore(), bucket }), { stamped: 0, deleted: 1 })
        assert.equal(await bucket.head(object), null)
        await db.close()
    })
})

describe('local copies of files in the bucket', () => {
    it('are deleted once the bucket has the file at the same size; level data and unconfirmed copies stay', async () => {
        const db = await fresh()
        const store = new MemoryStore()
        const bucket = new MemoryStore()
        const file = async (kind: string, key: string, local: string, copy?: string) => {
            const object = `${kind.replace('_', '/')}/${key}`
            await saveResources(db, [{ kind: kind as never, key, size: local.length, sha1: 's'.repeat(40) }])
            await setBucketObject(db, key, object)
            await store.put(object, Buffer.from(local))
            if (copy !== undefined) await bucket.put(object, Buffer.from(copy))
            return object
        }
        const bgm = await file('level_bgm', '1'.repeat(40), 'music', 'music')
        const cover = await file('level_cover', '2'.repeat(40), 'cover', 'cover')
        const missing = await file('level_preview', '3'.repeat(40), 'preview')
        const differs = await file('background_image', '4'.repeat(40), 'image', 'imag')
        const data = await file('level_data', '5'.repeat(40), 'level', 'level')
        const notCopied = 'level/bgm/' + '6'.repeat(40)
        await store.put(notCopied, Buffer.from('music'))

        assert.deepEqual(await dropLocalCopies({ db, store, bucket }), { deleted: 2, unconfirmed: 2 })
        assert.deepEqual([await store.head(bgm), await store.head(cover)], [null, null])
        for (const kept of [missing, differs, data, notCopied]) assert.ok(await store.head(kept), kept)
        assert.deepEqual(await dropLocalCopies({ db, store, bucket }), { deleted: 0, unconfirmed: 2 }, 'nothing left to delete')
        await db.close()
    })
})

describe('Drive downloads', () => {
    it("go once everything built from them is in the bucket; charts, and a song's other downloads, stay", async () => {
        const db = await fresh()
        const store = new MemoryStore()
        const copied = catalog.songs.find((song) => song.files.cover && previewKey(song))!
        const other = catalog.songs.find((song) => song !== copied)!
        const refs = (song: typeof copied) => [song.files.maidata, song.files.track, ...(song.files.cover ? [song.files.cover] : [])]
        for (const song of [copied, other]) for (const ref of refs(song)) await store.put(sourceObject(ref), Buffer.from('x'))
        await store.put('source/gone-0123456789', Buffer.from('x'))
        const files: [string, string | undefined][] = [
            ['level_bgm', bgmKey(copied)],
            ['level_preview', previewKey(copied)],
            ['level_cover', coverKey(copied)],
            ['background_image', backgroundKey(copied)],
        ]
        for (const [kind, key] of files) {
            await saveResources(db, [{ kind: kind as never, key: key!, size: 1, sha1: 's'.repeat(40) }])
            if (kind !== 'background_image') await setBucketObject(db, key!, `${kind}/${key}`)
        }
        // The background isn't in the bucket yet: the cover stays for it.
        assert.deepEqual(await dropSources({ db, store, catalog }), { tracks: 1, covers: 0, unused: 1 })
        await setBucketObject(db, backgroundKey(copied)!, 'background')
        assert.deepEqual(await dropSources({ db, store, catalog }), { tracks: 0, covers: 1, unused: 0 })
        assert.equal(await store.head(sourceObject(copied.files.track)), null)
        assert.equal(await store.head(sourceObject(copied.files.cover!)), null)
        assert.ok(await store.head(sourceObject(copied.files.maidata)), 'the chart stays')
        for (const ref of refs(other)) assert.ok(await store.head(sourceObject(ref)), 'not in the bucket: kept')
        await db.close()
    })
})

describe('best scores', () => {
    const PLAYER = 'p'.repeat(64)
    const chart = built[0]!
    /** A database with a player and a board on `chart`, and files for replays. */
    /** `direct`: the board inserted by hand, for a database migrated only part of the way (today's code needs every column). */
    const setup = async (db: Database, o: { direct?: boolean } = {}) => {
        if (!o.direct) await recordLevels(db, catalog)
        else {
            const song = catalog.songs.find((x) => x.charts.includes(chart))!
            await db.query(`insert into songs (song_key, folder_id) values ($1, $2)`, [song.songKey, song.folderId])
            await db.query(`insert into levels (name, song_key, slot, inote) values ($1, $2, $3, $4)`, [
                chart.name,
                song.songKey,
                chart.slot,
                chart.inote,
            ])
        }
        await db.query(`insert into players (id, handle, name) values ($1, '1', 'player')`, [PLAYER])
        await saveResources(db, [
            { kind: 'level_data', key: 'ld', size: 1, sha1: 'a'.repeat(40) },
            { kind: 'replay_data', key: 'rd', size: 1, sha1: 'b'.repeat(40) },
            { kind: 'replay_configuration', key: 'rc', size: 1, sha1: 'c'.repeat(40) },
        ])
        if (!o.direct) return play(db, chart)
        const [row] = await db.query<{ id: string }>(
            'insert into leaderboards (level_name, notes_hash, score_rules, notes) values ($1, $2, $3, $4) returning id',
            [chart.name, chart.notesHash, RULES, JSON.stringify(chart.notes)],
        )
        return Number(row!.id)
    }
    type Play = { achievementUnits: number; dxScore: number; grade: string }
    const best = (board: number, p: Play, replayId?: number) => ({
        playerId: PLAYER,
        leaderboardId: board,
        maxCombo: 1,
        ...p,
        ...(replayId ? { replayId } : {}),
    })
    const replay = (db: Database, board: number, p: Play) =>
        insertReplay(db, {
            playerId: PLAYER,
            leaderboardId: board,
            levelDataKey: 'ld',
            dataKey: 'rd',
            configurationKey: 'rc',
            accepted: true,
            score: { ...p, maxCombo: 1, judgments: {}, endedByChallenge: false },
        })
    const tops = async (db: Database, board: number) => {
        const b = await bestScore(db, PLAYER, board)
        return b && { achievementUnits: b.achievementUnits, grade: b.grade, topGrade: b.topGrade, topDxScore: b.topDxScore }
    }

    it('keeps the best grade and the best DX score apart from the best achievement', async () => {
        const db = await fresh()
        const board = await setup(db)
        assert.equal(await raiseBest(db, best(board, { achievementUnits: 998_000, dxScore: 1000, grade: 'FC' })), true)
        assert.equal(await raiseBest(db, best(board, { achievementUnits: 1_002_000, dxScore: 900, grade: 'NONE' })), true)
        assert.deepEqual(
            await tops(db, board),
            { achievementUnits: 1_002_000, grade: 'NONE', topGrade: 'FC', topDxScore: 1000 },
            'the FC and its DX score stay',
        )
        assert.equal(await raiseBest(db, best(board, { achievementUnits: 990_000, dxScore: 1100, grade: 'AP' })), false, 'not a new best')
        assert.deepEqual(
            await tops(db, board),
            { achievementUnits: 1_002_000, grade: 'NONE', topGrade: 'AP', topDxScore: 1100 },
            'but a better grade and DX score',
        )
        await raiseBest(db, best(board, { achievementUnits: 999_000, dxScore: 1050, grade: 'FC_PLUS' }))
        assert.deepEqual(
            await tops(db, board),
            { achievementUnits: 1_002_000, grade: 'NONE', topGrade: 'AP', topDxScore: 1100 },
            'never lowered',
        )
        await db.close()
    })
    it("recomputes them when the best's replay is rejected, keeping what another play set", async () => {
        const db = await fresh()
        const board = await setup(db)
        const fc = { achievementUnits: 998_000, dxScore: 1000, grade: 'FC' }
        const ap = { achievementUnits: 1_003_000, dxScore: 1200, grade: 'AP' }
        const plain = { achievementUnits: 990_000, dxScore: 800, grade: 'NONE' }
        const fcId = await replay(db, board, fc)
        await raiseBest(db, best(board, fc, fcId))
        // An FC+ whose replay has since expired: only the best row remembers it.
        await raiseBest(db, best(board, { achievementUnits: 997_000, dxScore: 1150, grade: 'FC_PLUS' }))
        const apId = await replay(db, board, ap)
        await raiseBest(db, best(board, ap, apId))
        await replay(db, board, plain)
        await db.query('update replays set accepted = false where id = $1', [apId])
        assert.equal(await dropBestFrom(db, apId, PLAYER, board), true)
        assert.deepEqual(
            await tops(db, board),
            { achievementUnits: 998_000, grade: 'FC', topGrade: 'FC', topDxScore: 1000 },
            "the AP's grade and DX score go with it",
        )
        // An AP from a play that was never the best, its replay expired: rejecting the FC best leaves it.
        await raiseBest(db, best(board, { achievementUnits: 900_000, dxScore: 1250, grade: 'AP' }))
        await db.query('update replays set accepted = false where id = $1', [fcId])
        assert.equal(await dropBestFrom(db, fcId, PLAYER, board), true)
        assert.deepEqual(
            await tops(db, board),
            { achievementUnits: 990_000, grade: 'NONE', topGrade: 'AP', topDxScore: 1250 },
            'set by another play: kept',
        )
        await db.close()
    })
    it("are what a profile counts, on open boards only, with each board's note counts", async () => {
        const db = await fresh()
        const board = await setup(db)
        await raiseBest(db, best(board, { achievementUnits: 1_000_000, dxScore: 900, grade: 'FC' }))
        const other = built[1]!
        const archived = await play(db, other)
        await raiseBest(db, best(archived, { achievementUnits: 990_000, dxScore: 10, grade: 'NONE' }))
        await db.query('update leaderboards set archived = true where id = $1', [archived])
        assert.deepEqual(await profileBests(db, PLAYER), [
            { levelName: chart.name, achievementUnits: 1_000_000, topGrade: 'FC', topDxScore: 900, notes: chart.notes },
        ])
        assert.deepEqual(await profileBests(db, 'q'.repeat(64)), [])
        await db.close()
    })
    it('are backfilled by the migration from the best and the accepted replays', async () => {
        const db = await empty()
        const all = await loadMigrations()
        const at = all.findIndex((m) => m.name === 'best_score_tops')
        const backfill = all[at]!
        const earlier = await mkdtemp(join(tmpdir(), 'migrations-'))
        for (const m of all.slice(0, at))
            await copyFile(join(MIGRATIONS_DIR, `${m.version}_${m.name}.sql`), join(earlier, `${m.version}_${m.name}.sql`))
        await migrate(db, earlier)
        const board = await setup(db, { direct: true })
        await replay(db, board, { achievementUnits: 990_000, dxScore: 1300, grade: 'NONE' })
        await replay(db, board, { achievementUnits: 995_000, dxScore: 900, grade: 'FC_PLUS' })
        await db.query(
            `insert into best_scores (player_id, leaderboard_id, achievement_units, dx_score, max_combo, grade) values ($1, $2, 1001000, 1000, 1, 'FC')`,
            [PLAYER, board],
        )
        assert.equal((await migrate(db))[0], backfill.version)
        assert.deepEqual(await tops(db, board), { achievementUnits: 1_001_000, grade: 'FC', topGrade: 'FC_PLUS', topDxScore: 1300 })
        await assert.rejects(db.query('update best_scores set top_grade = null'), /null/)
        await rm(earlier, { recursive: true })
        await db.close()
    })
})

describe('sessions in the database', () => {
    const profile = (id: string, handle: string) =>
        ({
            id,
            handle,
            name: `name-${handle}`,
            avatarType: '',
            avatarForegroundType: '',
            avatarForegroundColor: '',
            avatarBackgroundType: '',
            avatarBackgroundColor: '',
            bannerType: '',
            aboutMe: '',
            favorites: [],
        }) as never

    it('reads roles given by hand with each session lookup, kept across sign-ins; only known roles', async () => {
        const db = await fresh()
        const sessions = new DbSessions(db)
        const { session } = await sessions.create(profile('a'.repeat(64), 'admin'))
        await sessions.create(profile('b'.repeat(64), 'player'))
        assert.deepEqual((await sessions.user(session))?.roles, [], 'nobody by default')
        await db.query(`update players set roles = array['admin'] where id = $1`, ['a'.repeat(64)])
        assert.deepEqual((await sessions.user(session))?.roles, ['admin'], 'the next lookup sees it, without signing in again')
        const again = (await sessions.create(profile('a'.repeat(64), 'renamed'))).session
        assert.deepEqual((await sessions.user(again))?.roles, ['admin'], 'a sign-in keeps the role')
        await db.query(`update players set roles = array['moderator'] where id = $1`, ['b'.repeat(64)])
        await assert.rejects(db.query(`update players set roles = array['owner'] where id = $1`, ['b'.repeat(64)]), /players_roles_known/)
        await db.close()
    })
    it('bans a player: their sessions end, sign-ins find no player while it lasts, and an unban or its end clears it', async () => {
        const db = await fresh()
        let clock = Date.parse('2026-12-14T00:00:00Z')
        const sessions = new DbSessions(db, () => clock)
        const [mod, cheat] = ['a'.repeat(64), 'b'.repeat(64)]
        await sessions.create(profile(mod, 'mod'))
        const { session } = await sessions.create(profile(cheat, 'cheat'))
        const until = new Date(clock + 7 * 24 * 3600 * 1000)
        await banPlayer(db, { playerId: cheat, by: mod, reason: 'cheating', until, at: new Date(clock) })
        assert.equal(await sessions.user(session), undefined, 'their session is gone')
        assert.deepEqual(await activeBan(db, cheat, new Date(clock)), { at: new Date(clock), until, reason: 'cheating', by: mod })
        const later = (await sessions.create(profile(cheat, 'cheat'))).session
        assert.equal(await sessions.user(later), undefined, 'a lookup ignores a banned player')
        clock = until.getTime() + 1
        assert.equal(await activeBan(db, cheat, new Date(clock)), undefined, 'ended')
        const again = (await sessions.create(profile(cheat, 'cheat'))).session
        assert.equal((await sessions.user(again))?.id, cheat, 'a lookup finds them once it ends')
        clock = Date.parse('2026-12-14T00:00:00Z')
        await banPlayer(db, { playerId: cheat, by: mod, at: new Date(clock) })
        assert.deepEqual(await activeBan(db, cheat, new Date(clock)), { at: new Date(clock), by: mod }, 'permanent, no reason')
        await unbanPlayer(db, cheat)
        assert.equal(await activeBan(db, cheat, new Date(clock)), undefined)
        await db.close()
    })
    it('signs a player in across a restart, refreshes the name, and expires', async () => {
        const db = await fresh()
        let clock = Date.parse('2026-11-20T00:00:00Z')
        const sessions = new DbSessions(db, () => clock)
        const { session, expiration } = await sessions.create(profile('a'.repeat(64), 'one'))
        assert.equal(expiration - clock, 24 * 3600 * 1000, 'a day')
        const found = await new DbSessions(db, () => clock).user(session)
        assert.deepEqual(
            { ...found, firstSeen: undefined },
            { id: 'a'.repeat(64), handle: 'one', name: 'name-one', roles: [], firstSeen: undefined },
        )
        assert.ok(found?.firstSeen instanceof Date)
        assert.equal(await sessions.user('nope'), undefined)
        assert.equal(await sessions.user(undefined), undefined)

        await sessions.create(profile('a'.repeat(64), 'renamed'))
        assert.equal((await sessions.user(session))?.handle, 'renamed', 'one player row, refreshed')
        const stored = await db.query<{ token_hash: string }>('select token_hash from sessions')
        assert.ok(
            stored.every((r) => r.token_hash !== session),
            'only the hash is stored',
        )

        clock = expiration
        assert.equal(await sessions.user(session), undefined)
        await sessions.create(profile('b'.repeat(64), 'two'))
        assert.equal((await db.query('select * from sessions')).length, 1, 'expired sessions are deleted')
        await db.close()
    })
})

describe('what changed against the previous catalog', () => {
    const name = built[0]!.name

    it('counts every built level as new without a previous catalog', () =>
        assert.equal(diffVersions(versionsOfCatalog(undefined), catalog).changes.length, built.length))
    it('finds a notes change and a data-only change', () => {
        let next = changed(catalog, name, (c) => (c.notesHash = 'd'.repeat(40)))
        next = changed(next, built[2]!.name, (c) => (c.contentHash = 'e'.repeat(40)))
        const diff = diffVersions(versionsOfCatalog(catalog), next)
        assert.deepEqual(
            diff.changes.map((c) => [c.name, c.reason]),
            [[name, 'notes']],
        )
        assert.deepEqual(diff.contentOnly, [built[2]!.name])
        assert.equal(diff.unchanged, built.length - 2)
    })
    it('finds a scoring-rule change on every level, but not against a catalog without rules', () => {
        const diff = diffVersions(versionsOfCatalog(catalog), { ...catalog, scoreRules: 'next-rules' })
        assert.deepEqual([diff.changes.length, new Set(diff.changes.map((c) => c.reason))], [built.length, new Set(['rules'])])
        assert.equal(
            diffVersions(versionsOfCatalog({ ...catalog, scoreRules: undefined }), { ...catalog, scoreRules: 'next-rules' }).changes.length,
            0,
        )
    })
    it('does not compare with a catalog from before notes hashes', () => {
        const old = structuredClone(catalog)
        for (const c of old.songs.flatMap((s) => s.charts)) delete c.notesHash
        const diff = diffVersions(versionsOfCatalog(old), catalog)
        assert.deepEqual([diff.changes.length, diff.noEarlierHash], [0, built.length])
    })
})

describe('runIngest', () => {
    const ingestTwice = async (db?: Database) => {
        const dir = await mkdtemp(join(tmpdir(), 'ingest-'))
        const config = loadConfig({
            data: {
                songs: join(FIXTURES, 'songs.sample.json'),
                zetaraku: join(FIXTURES, 'zetaraku.sample.json'),
                catalog: join(dir, 'catalog.json'),
            },
        })
        const store = new MemoryStore()
        const runs: Awaited<ReturnType<typeof runIngest>>[] = []
        const lines: string[][] = []
        for (let i = 0; i < 2; i++) {
            const log: string[] = []
            runs.push(await runIngest(config, { drive: fixtureDrive(), store, db }, { all: true, log: (l) => log.push(l) }))
            lines.push(log)
        }
        return { runs, lines, store }
    }

    it('stores each level data once, and records it with the songs and levels', async () => {
        const db = await fresh()
        const { runs, lines, store } = await ingestTwice(db)
        assert.equal(runs[0]!.storedData, built.length)
        assert.equal(runs[1]!.storedData, 0, 'nothing changed, nothing stored')
        assert.equal((await store.list('level/data/')).length, built.length)
        assert.equal((await db.query(`select 1 from resources where kind = 'level_data'`)).length, built.length)
        assert.equal((await db.query('select 1 from levels where data_key is not null')).length, built.length)
        assert.match(
            lines[0]!.find((l) => l.startsWith('levels against'))!,
            /^levels against the previous catalog: [1-9]\d* new, 0 notes changed/,
        )
        assert.match(
            lines[1]!.find((l) => l.startsWith('levels against'))!,
            /: 0 new, 0 notes changed, 0 data changed with the same notes, [1-9]\d* unchanged$/,
        )
        assert.ok(lines[1]!.includes('boards: 0 archived, 0 reopened'))
        await db.close()
    })
    it('names songs from the database, with or without the previous catalog', async () => {
        const db = await fresh()
        const dir = await mkdtemp(join(tmpdir(), 'ingest-'))
        const catalogPath = join(dir, 'catalog.json')
        const config = loadConfig({
            data: { songs: join(FIXTURES, 'songs.sample.json'), zetaraku: join(FIXTURES, 'zetaraku.sample.json'), catalog: catalogPath },
        })
        const ingest = async () => {
            const log: string[] = []
            const run = await runIngest(
                config,
                { drive: fixtureDrive(), store: new MemoryStore(), db },
                { all: true, log: (l) => log.push(l) },
            )
            return { ...run, log }
        }
        const first = await ingest()
        // A song recorded under another key, as an older ingest might have.
        const plain = first.catalog.songs.find((s) => s.title === 'Plain Song')!
        await db.query(
            `insert into songs (song_key, folder_id, zetaraku_id, title, added_at, bgm_key)
             select 'plain-older', folder_id, zetaraku_id, title, added_at, bgm_key from songs where song_key = $1`,
            [plain.songKey],
        )
        await db.query(`update levels set song_key = 'plain-older' where song_key = $1`, [plain.songKey])
        await db.query('delete from songs where song_key = $1', [plain.songKey])
        const previous = structuredClone(first.catalog)
        previous.songs.find((s) => s.songKey === plain.songKey)!.songKey = 'plain-older'
        await writeFile(catalogPath, JSON.stringify(previous))
        const second = await ingest()
        assert.equal(second.catalog.songs.find((s) => s.title === 'Plain Song')!.songKey, 'plain-older')

        // A board on one of its levels, played before the catalog is lost.
        const chart = second.catalog.songs.find((s) => s.title === 'Plain Song')!.charts.find((c) => c.notesHash)!
        await db.query('insert into leaderboards (level_name, notes_hash, score_rules, notes) values ($1, $2, $3, $4)', [
            chart.name,
            chart.notesHash,
            second.catalog.scoreRules,
            JSON.stringify(chart.notes),
        ])

        await rm(catalogPath)
        const third = await ingest()
        assert.deepEqual(
            third.catalog.songs.map((s) => [s.songKey, s.addedAt]),
            second.catalog.songs.map((s) => [s.songKey, s.addedAt]),
        )
        assert.deepEqual(
            third.catalog.songs.flatMap((s) => s.charts.map((c) => c.name)),
            second.catalog.songs.flatMap((s) => s.charts.map((c) => c.name)),
        )
        assert.equal((await openBoard(db, chart.name))?.notesHash, chart.notesHash, 'the board stays open under the same level')
        assert.ok(third.log.includes('boards: 0 archived, 0 reopened'))
        await db.close()
    })
    it('refuses to run while a recorded song has no identity', async () => {
        const db = await fresh()
        const dir = await mkdtemp(join(tmpdir(), 'ingest-'))
        const config = loadConfig({
            data: {
                songs: join(FIXTURES, 'songs.sample.json'),
                zetaraku: join(FIXTURES, 'zetaraku.sample.json'),
                catalog: join(dir, 'catalog.json'),
            },
        })
        await recordLevels(db, catalog)
        await db.query('update songs set zetaraku_id = null, title = null, added_at = null where song_key = $1', [
            catalog.songs[0]!.songKey,
        ])
        const run = () => runIngest(config, { drive: fixtureDrive(), store: new MemoryStore(), db }, { all: true, log: () => undefined })
        await assert.rejects(run(), /1 recorded song has no identity/)
        await writeFile(config.catalogPath, JSON.stringify(catalog))
        await assert.rejects(run(), /1 recorded song has no identity/, 'with a catalog too')
        assert.equal((await db.query('select 1 from songs where zetaraku_id is null')).length, 1, 'nothing renamed')
        await db.close()
    })
    it('stops when the database fails, and keeps the catalog', async () => {
        const db = await fresh()
        const dir = await mkdtemp(join(tmpdir(), 'ingest-'))
        const catalogPath = join(dir, 'catalog.json')
        const config = loadConfig({
            data: { songs: join(FIXTURES, 'songs.sample.json'), zetaraku: join(FIXTURES, 'zetaraku.sample.json'), catalog: catalogPath },
        })
        await runIngest(config, { drive: fixtureDrive(), store: new MemoryStore(), db }, { all: true, log: () => undefined })
        const written = await readFile(catalogPath, 'utf8')
        await db.exec('alter table songs rename to songs_gone')
        let driveCalls = 0
        const inner = fixtureDrive()
        const counting: DriveSource = {
            listFolder: (id) => (driveCalls++, inner.listFolder(id)),
            download: (id) => (driveCalls++, inner.download(id)),
        }
        await assert.rejects(runIngest(config, { drive: counting, store: new MemoryStore(), db }, { all: true, log: () => undefined }))
        assert.equal(driveCalls, 0, 'stopped before ingesting')
        assert.equal(await readFile(catalogPath, 'utf8'), written)
        await db.close()
    })
    it('stores level data without a database too', async () => {
        const { runs } = await ingestTwice()
        assert.equal(runs[0]!.storedData, built.length)
        assert.equal(runs[0]!.boardChanges, undefined)
    })
})
