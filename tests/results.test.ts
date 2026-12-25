import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { gunzipSync, gzipSync } from 'node:zlib'

import type { LevelItem, ReplayItem, ServiceUserProfile } from '@sonolus/core'

import type { Catalog } from '../src/catalog/schema.js'
import type { ShareConfig } from '../src/config.js'
import { levelText, normalizeText, ratingOf, toEntries } from '../src/catalog/search.js'
import type express from 'express'

import { simaiConverter } from '../src/converter/index.js'
import { createActivity } from '../src/admin/activity.js'
import { levelLabel } from '../src/catalog/schema.js'
import { listActivity } from '../src/db/activity.js'
import { type Database } from '../src/db/database.js'
import { boardRecords } from '../src/db/leaderboards.js'
import { openBoard, recordLevels } from '../src/db/levels.js'
import { bestScore } from '../src/db/results.js'
import { saveResources, setBucketObject } from '../src/db/resources.js'
import { DbSessions } from '../src/db/sessions.js'
import { createPublisher } from '../src/files/publish.js'
import { MemoryStore } from '../src/storage/memoryStore.js'
import { createBuilders } from '../src/files/builders.js'
import type { ResultMode } from '../src/results/results.js'
import { dataKey, objectName } from '../src/files/keys.js'
import { REPLAY_LAYOUT } from 'sonolus-minimai-engine'
import { REPLAY_FILES_LOCK, type Retention } from '../src/db/retention.js'
import { achievementText, rankOf, ratingText } from '../src/scoring/display.js'
import { levelRating } from '../src/scoring/rating.js'
import { judgmentTable, replayIdOf, replayItemName } from '../src/sonolus/replayItem.js'
import { createApp } from '../src/sonolus/server.js'
import { J, engineReplay, replayOptions } from './replays.js'
import { copyPack, ingestSample, migratedDatabase, recording } from './support.js'

const profile = (id: string, handle: string) => ({ id, handle, name: handle }) as unknown as ServiceUserProfile
const sha1 = (b: Buffer) => createHash('sha1').update(b).digest('hex')
const listen = (app: express.Express) => {
    const server = app.listen(0)
    return { server, base: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

const { catalog, store, sources } = await ingestSample()
const packDir = await copyPack()
// A chart with a few notes of several kinds.
/** The levels the sample catalog serves. */
const LEVELS = toEntries(catalog.songs).length
const target = catalog.songs
    .flatMap((s) => s.charts)
    .find((c) => c.notes && c.notes.tap + c.notes.hold + c.notes.slide + c.notes.touch + c.notes.break >= 3)!
/** All critical perfect: 101% with breaks, 100% without (no bonus term). */
const MAX = target.notes!.break > 0 ? 1_010_000 : 1_000_000
const counts = target.notes!
const DX_MAX = 3 * (counts.tap + counts.hold + counts.slide + counts.touch + counts.break)
/** The tags of an all critical perfect play: AP+ (with or without breaks), and every DX point. */
const BEST_TAGS = [`${(MAX / 10_000).toFixed(4)}% ${MAX > 1_000_000 ? 'SSS+' : 'SSS'}`, `${DX_MAX}/${DX_MAX} ✧✧✧✧✧`, 'AP+']

/** The sample catalog with the target level on other notes, as after an ingest that changed them. */
const onOtherNotes = (): Catalog => {
    const next = structuredClone(catalog)
    next.songs.flatMap((song) => song.charts).find((c) => c.name === target.name)!.notesHash = 'e'.repeat(40)
    return next
}

/** A server on a fresh database with the sample catalog's songs and levels, and a signed-in player. */
const serve = async (
    mode: ResultMode,
    retention?: Retention,
    options: { bucket?: MemoryStore; queries?: string[]; share?: ShareConfig } = {},
) => {
    const db = await migratedDatabase()
    const queries = options.queries
    await recordLevels(db, catalog)
    const sessions = new DbSessions(db)
    const lines: string[] = []
    const bucket = options.bucket
    const publisher =
        bucket &&
        createPublisher({
            store,
            bucket: { store: bucket, publicUrl: 'https://files.example' },
            record: (_kind, key, object) => setBucketObject(db, key, object),
        })
    const { app, sonolus, reload, ratingsIdle } = createApp({
        publisher,
        config: { address: 'http://localhost', packDir },
        catalog,
        store,
        builders: createBuilders(sources, simaiConverter),
        sessions,
        results: { db: queries ? recording(db, queries) : db, mode, retention, log: (line) => lines.push(line) },
        share: options.share,
        activity: createActivity(db),
    })
    const { server, base } = listen(app)
    const player = profile('a'.repeat(64), 'player')
    const { session } = await sessions.create(player)
    const headers = { 'sonolus-session': session }
    const levelItem = async () => ((await (await fetch(`${base()}/sonolus/levels/${target.name}`)).json()) as { item: LevelItem }).item
    const level = await levelItem()
    const entities = (
        JSON.parse(gunzipSync(Buffer.from(await (await fetch(new URL(level.data.url!, base()))).arrayBuffer())).toString('utf8')) as {
            entities: { archetype: string }[]
        }
    ).entities
    /** Catalog changes the server sees, as a reload after ingest gives them: the database settled, then the catalog served. */
    const serveCatalog = async (next: Catalog) => {
        await recordLevels(db, next)
        reload(next)
    }

    /** Submits and uploads a play; returns the two responses' statuses. */
    /** `forge` changes the files before they are hashed (a consistent submit), `tamper` after (files that are not the ones submitted). */
    /** `between` runs after the submit, before the upload. */
    const play = async (
        judge: (n: number) => number,
        o: {
            level?: LevelItem
            options?: Parameters<typeof replayOptions>[0]
            forge?: (files: Buffer[]) => void
            tamper?: (files: Buffer[]) => void
            session?: string
            between?: () => Promise<void>
        } = {},
    ) => {
        const files = [gzipSync(JSON.stringify(engineReplay(entities, judge))), gzipSync(JSON.stringify(replayOptions(o.options)))]
        o.forge?.(files)
        const [dataHash, configurationHash] = files.map(sha1)
        o.tamper?.(files)
        // The app submits the level item without its URLs, keeping only hashes; by default as level data served
        // without one (cached by the phone before), so the level's current data is assumed.
        const asSubmitted = (item: LevelItem) =>
            o.level ? item : ({ ...item, data: {}, bgm: {}, cover: {}, preview: undefined } as unknown as LevelItem)
        const replay = {
            name: 'local-1',
            version: 1,
            title: '',
            subtitle: '',
            author: '',
            tags: [],
            level: asSubmitted(o.level ?? level),
            data: { hash: dataHash, url: '' },
            configuration: { hash: configurationHash, url: '' },
        } as unknown as ReplayItem
        const auth = o.session === undefined ? headers : o.session ? { 'sonolus-session': o.session } : {}
        const submit = await fetch(`${base()}/sonolus/levels/result/submit`, {
            method: 'POST',
            headers: { ...auth, 'content-type': 'application/json' },
            body: JSON.stringify({ replay, values: 'type=replay' }),
        })
        if (submit.status !== 200) return [submit.status]
        const { key, hashes } = (await submit.json()) as { key: string; hashes: string[] }
        await o.between?.()
        const form = new FormData()
        hashes.forEach((hash, i) => form.append('files', new Blob([new Uint8Array(files[i]!)]), hash))
        const upload = await fetch(`${base()}/sonolus/levels/result/upload`, {
            method: 'POST',
            headers: { ...auth, 'sonolus-upload-key': key },
            body: form,
        })
        return [submit.status, upload.status]
    }
    const best = async () => {
        const board = await openBoard(db, target.name)
        return board && bestScore(db, player.id, board.id)
    }
    const replays = () =>
        db.query<{ accepted: boolean; reason: string | null; achievement_units: number | null }>(
            'select accepted, reason, achievement_units from replays order by id',
        )
    /** A replay whose score stream was raised without its judgments. */
    const playTampered = () => play(() => J.MISS!, { forge: stream(REPLAY_LAYOUT.scoreStreams.baseEarned) })
    return {
        db,
        server,
        sonolus,
        ratingsIdle,
        base,
        session,
        sessions,
        lines,
        play,
        playTampered,
        best,
        replays,
        level,
        levelItem,
        entities,
        serveCatalog,
    }
}

const stream = (id: number) => (files: Buffer[]) => {
    const data = JSON.parse(gunzipSync(files[0]!).toString('utf8')) as { streams: { id: number; values: number[] }[] }
    data.streams.find((s) => s.id === id)!.values.push(500)
    files[0] = gzipSync(JSON.stringify(data))
}

describe('submitting results, validation logged', () => {
    let s: Awaited<ReturnType<typeof serve>>
    before(async () => (s = await serve('log')))
    after(() => (s?.server.close(), s?.db.close()))

    it('stores a play and makes it the best', async () => {
        assert.deepEqual(await s.play(() => J.GOOD!), [200, 200])
        const best = await s.best()
        assert.ok(best && best.achievementUnits < 800_000 && best.replayId !== undefined)
        assert.match(s.lines.at(-1)!, /player#player .* board #\d+: \d+\.\d{4}% DX \d+ FC, new best$/)
    })
    it('raises the best only for a better play', async () => {
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!), [200, 200])
        assert.deepEqual([(await s.best())?.achievementUnits, (await s.best())?.grade], [MAX, 'AP_PLUS'])
        assert.deepEqual(await s.play(() => J.CRITICAL_GREAT!), [200, 200])
        assert.equal((await s.best())?.achievementUnits, MAX)
        assert.doesNotMatch(s.lines.at(-1)!, /new best/)
    })
    it('counts the same replay sent again as one', async () => {
        const stored = (await s.replays()).length
        const options = { speed: 1.5 }
        assert.deepEqual(await s.play(() => J.CRITICAL_GREAT!, { options }), [200, 200])
        assert.deepEqual(await s.play(() => J.CRITICAL_GREAT!, { options }), [200, 200])
        assert.equal((await s.replays()).length, stored + 1)
        assert.match(s.lines.at(-1)!, /: the same replay as #\d+, counted once$/)
        // The same notes with other options: a replay of its own.
        assert.deepEqual(await s.play(() => J.CRITICAL_GREAT!, { options: { speed: 2 } }), [200, 200])
        assert.equal((await s.replays()).length, stored + 2)
    })
    it('keeps a replay a moderator deleted from coming back when sent again', async () => {
        const options = { speed: 3 }
        assert.deepEqual(await s.play(() => J.CRITICAL_GREAT!, { options }), [200, 200])
        const [last] = await s.db.query<{ id: string | number }>('select id from replays order by id desc limit 1')
        await s.db.query('update replays set deleted_at = now() where id = $1', [last!.id])
        const stored = (await s.replays()).length
        assert.deepEqual(await s.play(() => J.CRITICAL_GREAT!, { options }), [200, 200])
        assert.equal((await s.replays()).length, stored)
        const [still] = await s.db.query<{ deleted: boolean }>('select deleted_at is not null as deleted from replays where id = $1', [
            last!.id,
        ])
        assert.equal(still!.deleted, true)
    })
    it('refuses files that are not the ones submitted, even while logging', async () => {
        const stored = (await s.replays()).length
        assert.deepEqual(await s.play(() => J.MISS!, { tamper: stream(REPLAY_LAYOUT.scoreStreams.baseEarned) }), [200, 400])
        assert.equal((await s.replays()).length, stored)
    })
    it('logs a mismatching score stream and keeps the replay', async () => {
        const tampered = await s.playTampered()
        assert.deepEqual(tampered, [200, 200])
        const last = (await s.replays()).at(-1)!
        assert.deepEqual([last.accepted, last.reason, last.achievement_units], [false, 'stream-mismatch', null])
        assert.equal((await s.best())?.achievementUnits, MAX)
        assert.match(s.lines.at(-1)!, /would be rejected, stream-mismatch .* kept because resultValidation is "log"$/)
    })
    it('finds the level data by the hash the app submits', async () => {
        // Fetched after its data was served: the item carries the data's hash.
        const item = await s.levelItem()
        assert.match(item.data.hash ?? '', /^[0-9a-f]{40}$/)
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!, { level: { ...item, data: { hash: item.data.hash } } }), [200, 200])
    })
    it('needs a session, and level data that is ours', async () => {
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!, { session: '' }), [401])
        const foreign = { ...s.level, data: { hash: 'f'.repeat(40) } } as LevelItem
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!, { level: foreign }), [400])
        const unknown = { ...s.level, name: 'not-a-level', data: {} } as unknown as LevelItem
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!, { level: unknown }), [400])
    })
    it('puts a play on older level data with the same notes on the open board', async () => {
        const song = catalog.songs.find((x) => x.charts.includes(target))!
        const older = dataKey(song, target)
        const olderBody = Buffer.from(await (await fetch(new URL((await s.levelItem()).data.url!, s.base()))).arrayBuffer())
        await saveResources(s.db, [{ kind: 'level_data', key: older, size: olderBody.length, sha1: sha1(olderBody) }])
        assert.deepEqual(await s.play(() => J.GOOD!), [200, 200])
        const board = (await openBoard(s.db, target.name))!
        // A Drive edit that leaves the notes alone: a new key, its data moved by a bgm offset.
        const next = structuredClone(catalog)
        const edited = next.songs.find((x) => x.songKey === song.songKey)!
        edited.files.maidata.modified = `${edited.files.maidata.modified}-edited`
        const current = dataKey(
            edited,
            edited.charts.find((c) => c.name === target.name)!,
        )
        assert.notEqual(current, older)
        const level = JSON.parse(gunzipSync(olderBody).toString('utf8')) as { bgmOffset: number }
        await store.put(objectName('level_data', current), gzipSync(JSON.stringify({ ...level, bgmOffset: level.bgmOffset + 0.5 })), {
            contentType: 'application/gzip',
        })
        await s.serveCatalog(next)
        try {
            assert.notEqual((await s.levelItem()).data.url, new URL(`/files/level/data/${older}`, s.base()).href)
            assert.deepEqual(
                await s.play(() => J.CRITICAL_PERFECT!, { level: { ...s.level, data: { hash: sha1(olderBody) } } }),
                [200, 200],
            )
            const last = (
                await s.db.query<{ leaderboard_id: string; level_data_key: string }>(
                    'select leaderboard_id, level_data_key from replays order by id desc limit 1',
                )
            )[0]!
            assert.deepEqual([Number(last.leaderboard_id), last.level_data_key], [board.id, older])
            assert.equal((await openBoard(s.db, target.name))?.id, board.id)
        } finally {
            await s.serveCatalog(catalog)
        }
    })
    it("refuses another level's data submitted under this level's name", async () => {
        const song = catalog.songs.find((x) => x.charts.some((c) => c.notesHash && !c.unbuildable && c.notesHash !== target.notesHash))!
        const other = song.charts.find((c) => c.notesHash && !c.unbuildable && c.notesHash !== target.notesHash)!
        const item = ((await (await fetch(`${s.base()}/sonolus/levels/${other.name}`)).json()) as { item: LevelItem }).item
        const body = Buffer.from(await (await fetch(new URL(item.data.url!, s.base()))).arrayBuffer())
        await saveResources(s.db, [{ kind: 'level_data', key: dataKey(song, other), size: body.length, sha1: sha1(body) }])
        const stored = (await s.replays()).length
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!, { level: { ...s.level, data: { hash: sha1(body) } } }), [400])
        assert.match(s.lines.at(-1)!, /submit refused, .*played on notes the level no longer serves/)
        assert.equal((await s.replays()).length, stored)
    })
    it('refuses a play on notes the level no longer serves, even while logging, at submit or at upload', async () => {
        const stored = (await s.replays()).length
        await s.serveCatalog(onOtherNotes())
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!), [400])
        await s.serveCatalog(catalog)
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!, { between: () => s.serveCatalog(onOtherNotes()) }), [200, 400])
        await s.serveCatalog(catalog)
        assert.equal((await s.replays()).length, stored)
        assert.match(s.lines.at(-1)!, /upload refused, the level serves other notes now/)
    })
})

describe('the replay file lock', () => {
    it('is not taken alone after an upload that evicts nothing (the nightly cleanup sweeps the rest)', async () => {
        const queries: string[] = []
        const s = await serve('log', { cap: 100, maxAgeDays: 365, protectTop: 10 }, { queries })
        try {
            assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!), [200, 200])
            // The upload answers once its eviction is done: every lock it took is in by now.
            const locks = queries.filter((q) => q.includes(`(${REPLAY_FILES_LOCK})`))
            assert.deepEqual(locks, [`select pg_advisory_xact_lock_shared(${REPLAY_FILES_LOCK})`])
        } finally {
            s.server.close()
            await s.ratingsIdle()
            await s.db.close()
        }
    })
    it('is shared by uploads, which never conflict with each other; only cleanup takes it alone', async () => {
        const queries: string[] = []
        const s = await serve('log', undefined, { queries })
        try {
            assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!), [200, 200])
            const locks = queries.filter((q) => q.includes(`(${REPLAY_FILES_LOCK})`))
            assert.deepEqual(locks, [`select pg_advisory_xact_lock_shared(${REPLAY_FILES_LOCK})`])
        } finally {
            // Closed even when an assertion fails, or the open server keeps the test process from exiting.
            s.server.close()
            await s.ratingsIdle()
            await s.db.close()
        }
    })
})

describe('bests on level items, replays, upload limit', () => {
    let s: Awaited<ReturnType<typeof serve>>
    before(async () => (s = await serve('log')))
    after(() => (s?.server.close(), s?.db.close()))
    const get = async <T>(path: string, session?: string) => {
        const response = await fetch(new URL(path, s.base()), { headers: session ? { 'sonolus-session': session } : {} })
        assert.equal(response.status, 200, path)
        return (await response.json()) as T
    }
    type Section = { title: string; items: ReplayItem[] }

    it('puts the authentication button first, and has a replay button', async () => {
        const types = (await get<{ buttons: { type: string }[] }>('/sonolus/info')).buttons.map((b) => b.type)
        assert.equal(types[0], 'authentication')
        assert.ok(types.includes('replay'))
    })
    it('hides your section while you have no replays, and always shows everyone’s', async () => {
        const sections = (await get<{ sections: Section[] }>('/sonolus/replays/info', s.session)).sections
        assert.deepEqual(
            sections.map((section) => [section.title, section.items.length]),
            [['#NEWEST', 0]],
        )
    })
    it('tags a level the player has a best on with the achievement, for that player only', async () => {
        const tags = async (session?: string) =>
            (await get<{ item: LevelItem }>(`/sonolus/levels/${target.name}`, session)).item.tags.map((t) => t.title)
        assert.doesNotMatch(String((await tags(s.session))[0]), /%/)
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!), [200, 200])
        assert.deepEqual((await tags(s.session)).slice(0, 3), BEST_TAGS)
        assert.doesNotMatch(String((await tags())[0]), /%/)
        // The song's playlist carries it on that level too.
        const song = catalog.songs.find((x) => x.charts.includes(target))!
        const levels = (await get<{ item: { levels: LevelItem[] } }>(`/sonolus/playlists/${encodeURIComponent(song.songKey)}`, s.session))
            .item.levels
        assert.deepEqual(
            levels
                .find((l) => l.name === target.name)!
                .tags.slice(0, 3)
                .map((t) => t.title),
            BEST_TAGS,
        )
    })
    it('tags the level with the best grade and DX score from any play, not only the best achievement', async () => {
        const tags = async () => (await get<{ item: LevelItem }>(`/sonolus/levels/${target.name}`, s.session)).item.tags.map((t) => t.title)
        // As if the best achievement came from a later play without the AP+ or every DX point.
        await s.db.query(`update best_scores set grade = 'NONE', dx_score = 0`)
        assert.deepEqual((await tags()).slice(0, 3), BEST_TAGS)
        await s.db.query('update best_scores set grade = top_grade, dx_score = top_dx_score')
    })
    it('lists your recent replays (a rejected one too) and everyone’s accepted ones', async () => {
        assert.deepEqual(await s.playTampered(), [200, 200])
        const signedIn = (await get<{ sections: Section[] }>('/sonolus/replays/info', s.session)).sections
        assert.deepEqual(
            signedIn.map((section) => [section.title, section.items.length]),
            [
                ['#NEWEST:#SEPARATOR_SPACE:#SURROUND_PARENTHESES:#USER', 2],
                ['#NEWEST', 1],
            ],
        )
        assert.deepEqual(
            signedIn[0]!.items[0]!.tags.map((t) => t.title),
            ['#DISQUALIFIED'],
        )
        assert.deepEqual(
            signedIn[1]!.items[0]!.tags.map((t) => t.title),
            BEST_TAGS,
        )
        const signedOut = (await get<{ sections: Section[] }>('/sonolus/replays/info')).sections
        assert.equal(signedOut.length, 1)
        const replay = signedOut[0]!.items[0]!
        assert.equal(replay.level.name, target.name)
        // Named by its id; its files are served by their hash.
        assert.match(replay.name, /^replay-\d+$/)
        assert.ok(replayIdOf(replay.name))
        assert.ok(replay.data.url!.endsWith(`/files/replay/data/${replay.data.hash}`))
        assert.ok(replay.configuration.url!.endsWith(`/files/replay/configuration/${replay.configuration.hash}`))
        // The replay's level shows the viewer's best, as any level item: yours signed in, none signed out.
        assert.deepEqual(
            signedIn[1]!.items[0]!.level.tags.slice(0, 3).map((t) => t.title),
            BEST_TAGS,
        )
        assert.doesNotMatch(String(replay.level.tags[0]?.title), /%/)
        // Its files are served, as uploaded.
        const data = Buffer.from(await (await fetch(new URL(replay.data.url!, s.base()))).arrayBuffer())
        assert.equal(sha1(data), replay.data.hash)
        const details = await get<{ item: ReplayItem; description: string }>(`/sonolus/replays/${replay.name}`)
        const signedInDetails = await get<{ item: ReplayItem }>(`/sonolus/replays/${replay.name}`, s.session)
        assert.deepEqual(
            signedInDetails.item.level.tags.slice(0, 3).map((t) => t.title),
            BEST_TAGS,
        )
        assert.equal(details.item.name, replay.name)
        // Its author links to the player's profile, named and titled as that profile.
        const { source: _, ...authorUser } = details.item.authorUser ?? {}
        assert.deepEqual(authorUser, { name: 'a'.repeat(64), title: 'player#player', handle: 'player', tags: [] })
        const author = await get<{ item: { name: string; title: string } }>(`/sonolus/users/${details.item.authorUser!.name}`)
        assert.equal(author.item.title, details.item.authorUser!.title)
        // The judgment table: a row for each kind of note the chart has, all critical perfect here.
        const lines = details.description.split('\n')
        assert.match(lines[0]!, /^#CREATED:#SEPARATOR_COLON:##TIME_FULL:\d{13}$/)
        assert.ok(lines.includes(`#COMBO:#SEPARATOR_COLON:${DX_MAX / 3}`), lines.join('\n'))
        // A rejected one: kept, shown with why it does not rank.
        const rejected = await get<{ description: string }>(`/sonolus/replays/${signedIn[0]!.items[0]!.name}`, s.session)
        assert.match(
            rejected.description.split('\n')[1]!,
            /^#RANKING:#SEPARATOR_COLON:#DISQUALIFIED:#SEPARATOR_SPACE:#SURROUND_PARENTHESES:\S/,
        )
        if (counts.tap)
            assert.ok(
                lines.includes(`##LOCALIZE:{"en":"Tap: ${counts.tap} | 0 | 0 | 0 | 0","ja":"タップ: ${counts.tap} | 0 | 0 | 0 | 0"}`),
                lines.join('\n'),
            )
        if (counts.break)
            assert.deepEqual(lines.slice(-3), [
                `##LOCALIZE:{"en":"Break: ${counts.break} | 0 | 0 |","ja":"ブレイク: ${counts.break} | 0 | 0 |"}`,
                '##LOCALIZE:{"en":"   | 0 | 0 | 0 |","ja":"    | 0 | 0 | 0 |"}',
                '##LOCALIZE:{"en":"   | 0 | 0","ja":"    | 0 | 0"}',
            ])
        assert.equal((await fetch(new URL('/sonolus/replays/replay-999999', s.base()))).status, 404)
        assert.equal((await fetch(new URL(`/files/replay/data/${'f'.repeat(40)}`, s.base()))).status, 404)
        assert.equal((await fetch(new URL(`/files/replay/configuration/${'f'.repeat(40)}`, s.base()))).status, 404)
    })
    it('keeps a replay on an archived board watchable, on the level data it was played on', async () => {
        const listedReplay = async () => (await get<{ sections: Section[] }>('/sonolus/replays/info')).sections[0]!.items[0]!
        const listed = await listedReplay()
        const played = (await get<{ item: LevelItem }>(`/sonolus/levels/${target.name}`)).item.data
        assert.deepEqual(listed.level.data, played)
        // The board is archived (the catalog's notes changed); the replay stays listed, on the data it was played on.
        await s.serveCatalog(onOtherNotes())
        try {
            const archived = await listedReplay()
            assert.equal(archived.name, listed.name)
            assert.equal(archived.level.name, target.name)
            assert.deepEqual(archived.level.data, played)
            // Its files and the old level data are still served.
            const data = Buffer.from(await (await fetch(new URL(archived.level.data.url!, s.base()))).arrayBuffer())
            assert.equal(sha1(data), archived.level.data.hash)
            assert.equal((await fetch(new URL(archived.data.url!, s.base()))).status, 200)
            assert.equal((await get<{ item: ReplayItem }>(`/sonolus/replays/${archived.name}`)).item.level.data.hash, played.hash)
        } finally {
            await s.serveCatalog(catalog)
        }
    })
    it('refuses a replay file over 5 MB, though the server takes larger files for admins', async () => {
        const big = (files: Buffer[]) => void (files[0] = randomBytes(5 * 1024 * 1024 + 1))
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!, { forge: big }), [200, 400])
    })
})

describe('a replay link’s preview', () => {
    let s: Awaited<ReturnType<typeof serve>>
    before(async () => {
        const publicPath = await mkdtemp(join(tmpdir(), 'og-replay-'))
        const head = '<meta property="og:site_name" content="Test" /><meta property="og:title" content="Test" />'
        await writeFile(join(publicPath, 'index.html'), `<html><head>${head}<title>Test</title></head></html>`)
        s = await serve('log', undefined, { share: { mode: 'spa', publicPath } })
    })
    after(() => (s?.server.close(), s?.db.close()))
    it('shows the level and title, and the player, combo, score and judgments', async () => {
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!), [200, 200])
        const [{ id }] = (await s.db.query<{ id: number }>('select id from replays')) as [{ id: number }]
        const html = await (await fetch(`${s.base()}/replays/${replayItemName(id)}`)).text()
        const content = (key: string) => new RegExp(`<meta property="${key}" content="([^"]*)"`).exec(html)?.[1]
        assert.equal(content('og:title'), `[${target.level}] ${catalog.songs.find((song) => song.charts.includes(target))!.title}`)
        const lines = content('og:description')!.split('&#10;')
        assert.deepEqual(lines, [
            "player#player's replay",
            `Combo: ${DX_MAX / 3}`,
            `AP+ ${achievementText(MAX)} ${rankOf(MAX)} ${DX_MAX} ✧✧✧✧✧ |`,
            `${DX_MAX / 3} / 0 / 0 / 0 / 0`,
        ])
    })
})

describe('the Players screen and profiles', () => {
    let s: Awaited<ReturnType<typeof serve>>
    let other: string
    const PLAYER = 'a'.repeat(64)
    const OTHER = 'b'.repeat(64)
    before(async () => {
        s = await serve('log')
        other = (await s.sessions.create(profile(OTHER, 'other'))).session
        await s.sessions.create(profile('c'.repeat(64), 'dev'))
        await s.sessions.create(profile('d'.repeat(64), 'mod'))
    })
    after(() => (s?.server.close(), s?.db.close()))
    const get = async <T>(path: string, session?: string) => {
        const response = await fetch(new URL(path, s.base()), { headers: session ? { 'sonolus-session': session } : {} })
        assert.equal(response.status, 200, path)
        return (await response.json()) as T
    }
    type User = { name: string; title: string; handle: string; tags: { title: string; icon?: string }[] }
    type Section = { title: string; icon?: string; items: { name: string }[]; searchValues?: string }
    type Info = { searches: { type: string }[]; sections: Section[] }
    const outline = (info: Info) => info.sections.map((x) => [x.title, x.items.map((i) => i.name)])

    it('puts the Players button after the engine, for everyone', async () => {
        const types = (await get<{ buttons: { type: string; title?: string; icon?: string }[] }>('/sonolus/info')).buttons
        const users = types.findIndex((b) => b.type === 'user')
        assert.equal(types[users - 1]?.type, 'engine')
        assert.deepEqual([types[users]!.title, types[users]!.icon], ['#USER', 'player'])
    })
    it('lists you, the developers, the moderators and the newest players, and searches by newest and by rating', async () => {
        await s.db.query(`update players set roles = array['admin'] where handle = 'dev'`)
        await s.db.query(`update players set roles = array['moderator'] where handle = 'mod'`)
        const newest = ['d'.repeat(64), 'c'.repeat(64), OTHER, PLAYER]
        assert.deepEqual(outline(await get<Info>('/sonolus/users/info')), [
            ['#DEVELOPER', ['c'.repeat(64)]],
            ['#MODERATOR', ['d'.repeat(64)]],
            ['#NEWEST', newest],
        ])
        const signedIn = await get<Info>('/sonolus/users/info', s.session)
        assert.deepEqual(outline(signedIn)[0], ['#USER', [PLAYER]])
        assert.deepEqual(
            signedIn.searches.map((x) => x.type),
            ['joined', 'rating'],
        )
        assert.deepEqual(
            signedIn.sections.map((x) => x.searchValues),
            [undefined, undefined, undefined, 'type=joined'],
        )
        const dev = signedIn.sections[1]!.items[0] as unknown as User
        assert.deepEqual([dev.title, dev.handle, dev.tags], ['dev#dev', 'dev', [{ title: '#DEVELOPER', icon: 'settings' }]])
        await s.db.query(`update players set roles = '{}'`)
        assert.deepEqual(
            outline(await get<Info>('/sonolus/users/info')).map(([title]) => title),
            ['#NEWEST'],
            'no role sections without roles',
        )
    })
    it('lists players newest first, and the keyword search finds a name or a handle', async () => {
        const list = (query: string) => get<{ pageCount: number; items: User[] }>(`/sonolus/users/list?${query}`)
        assert.deepEqual(
            (await list('type=joined')).items.map((u) => u.handle),
            ['mod', 'dev', 'other', 'player'],
        )
        assert.deepEqual(
            (await list('type=quick&keywords=OTH')).items.map((u) => u.handle),
            ['other'],
        )
        assert.equal((await list('type=joined')).pageCount, 1)
    })
    /** The profile's first two lines, in English and Japanese only. */
    const ratingLine = (rating: number) => `##LOCALIZE:${JSON.stringify({ en: `Rating: ${rating}`, ja: `レーティング: ${rating}` })}`
    const levelsLine = (count: string) => `##LOCALIZE:${JSON.stringify({ en: `Levels Cleared: ${count}`, ja: `クリアした譜面: ${count}` })}`
    it("shows a player's stats and their newest replays, yours with rejected ones too", async () => {
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!), [200, 200])
        assert.deepEqual(await s.playTampered(), [200, 200])
        type Details = { description: string; sections: Section[] }
        const mine = await get<Details>(`/sonolus/users/${PLAYER}`, s.session)
        const [best] = await s.db.query<{ achievement_units: number; top_grade: string }>(
            'select achievement_units, top_grade from best_scores where player_id = $1',
            [PLAYER],
        )
        const rating = levelRating(target.internalLevelValue!, best!.achievement_units, best!.top_grade)
        assert.deepEqual(mine.description.split('\n'), [
            ratingLine(rating),
            levelsLine(`1 / ${LEVELS}`),
            `SSS+ ${MAX > 1_000_000 ? 1 : 0} | SSS 1 | SS+ 1 | SS 1 | S+ 1 | S 1`,
            'AP+ 1 | AP 1 | FC+ 1 | FC 1',
            '5✧ 1 | 4✧ 1 | 3✧ 1 | 2✧ 1 | 1✧ 1',
        ])
        // The replays, then the level counted, under the old versions (the sample's current version is Two+), with the player's score and its rating.
        assert.deepEqual(
            mine.sections.map((x) => [x.title, x.icon, x.items.length]),
            [
                ['#REPLAY', 'replay', 2],
                ['#RATING:#SEPARATOR_SPACE:#SURROUND_PARENTHESES:#OLDEST', 'ranking', 1],
            ],
        )
        const counted = mine.sections.find((x) => x.title.startsWith('#RATING'))!.items[0] as unknown as {
            name: string
            tags: { title: string }[]
        }
        assert.equal(counted.name, target.name)
        assert.match(counted.tags[0]!.title, /^\d+\.\d{4}% SSS/, "the profile player's achievement first")
        assert.equal(counted.tags[1]!.title, ratingLine(rating))
        const replays = (d: Details) => d.sections.find((x) => x.title === '#REPLAY')!
        assert.equal(replays(mine).searchValues, `type=player&player=${PLAYER}`)
        const seen = await get<Details>(`/sonolus/users/${PLAYER}`, other)
        assert.equal(replays(seen).items.length, 1, 'only the accepted one for anyone else')
        const fresh = await get<Details>(`/sonolus/users/${OTHER}`)
        assert.deepEqual(fresh.description.split('\n').slice(0, 2), [ratingLine(0), levelsLine(`0 / ${LEVELS}`)])
        assert.deepEqual(
            fresh.sections.map((x) => x.title),
            ['#REPLAY'],
            'no rating sections without best scores',
        )
        // The played song no longer served: neither its level nor its best counts.
        const next = structuredClone(catalog)
        const gone = next.songs.find((x) => x.charts.some((c) => c.name === target.name))!
        gone.status = 'missing'
        await s.serveCatalog(next)
        try {
            const afterwards = await get<Details>(`/sonolus/users/${PLAYER}`, s.session)
            assert.deepEqual(afterwards.description.split('\n').slice(0, 3), [
                ratingLine(0),
                levelsLine(`0 / ${toEntries(next.songs).length}`),
                'SSS+ 0 | SSS 0 | SS+ 0 | SS 0 | S+ 0 | S 0',
            ])
        } finally {
            await s.serveCatalog(catalog)
        }
        assert.equal((await fetch(new URL(`/sonolus/users/${'e'.repeat(64)}`, s.base()))).status, 404)
    })
    it("lists a player's replays from their profile, without offering that search in the replay list", async () => {
        const list = (session?: string) => get<{ items: { name: string }[] }>(`/sonolus/replays/list?type=player&player=${PLAYER}`, session)
        assert.equal((await list(s.session)).items.length, 2)
        assert.equal((await list()).items.length, 1)
        assert.equal((await get<{ items: unknown[] }>(`/sonolus/replays/list?type=player&player=${OTHER}`)).items.length, 0)
    })
    it('offers the Advanced replay search: keywords, level, author and sort', async () => {
        type Form = { type: string; title: string; icon?: string; options: { query: string; name: string; values?: { name: string }[] }[] }
        const forms = (await get<{ searches: Form[] }>('/sonolus/replays/info')).searches
        assert.deepEqual(
            forms.map((f) => [f.type, f.title, f.icon]),
            [['advanced', '#ADVANCED', 'advanced']],
        )
        assert.deepEqual(
            forms[0]!.options.map((o) => [o.query, o.name]),
            [
                ['keywords', '#KEYWORDS'],
                ['level', '#LEVEL'],
                ['author', '#AUTHOR'],
                ['sort', '#SORT'],
            ],
        )
        assert.deepEqual(
            forms[0]!.options[3]!.values!.map((v) => v.name),
            ['newest', 'oldest', 'ratingHigh', 'ratingLow', 'rankHigh', 'rankLow', 'dxHigh', 'dxLow', 'gradeHigh', 'gradeLow'],
        )
    })
    it('finds accepted replays by keywords, level and author, and sorts them', async () => {
        assert.deepEqual(await s.play(() => J.GOOD!, { session: other }), [200, 200])
        await s.db.query(`update players set name = 'Rival' where id = $1`, [OTHER])
        const accepted = await s.db.query<{ id: string; player_id: string }>('select id, player_id from replays where accepted order by id')
        const mine = replayItemName(Number(accepted.find((r) => r.player_id === PLAYER)!.id))
        const theirs = replayItemName(Number(accepted.find((r) => r.player_id === OTHER)!.id))
        // Theirs on another level, of another rating, whose texts don't hold the target song's title.
        const song = catalog.songs.find((x) => x.charts.includes(target))!
        const elsewhere = toEntries(catalog.songs).find(
            (e) => e.song !== song && ratingOf(e.chart) !== ratingOf(target) && !levelText(e).includes(normalizeText(song.title)),
        )!
        const [moved] = await s.db.query<{ id: string }>(
            'insert into leaderboards (level_name, notes_hash, score_rules, notes) select $1, notes_hash, score_rules, notes from leaderboards where level_name = $2 returning id',
            [elsewhere.chart.name, target.name],
        )
        await s.db.query('update replays set leaderboard_id = $1 where player_id = $2', [moved!.id, OTHER])
        const find = async (query: Record<string, string>) =>
            (await get<{ items: { name: string }[] }>(`/sonolus/replays/list?${new URLSearchParams(query).toString()}`)).items.map(
                (i) => i.name,
            )
        const advanced = (o: Record<string, string>) => find({ type: 'advanced', ...o })
        assert.deepEqual(await advanced({}), [theirs, mine], 'newest first, accepted only')
        // Level: its song's title (case ignored), or its name.
        assert.deepEqual(await advanced({ level: song.title.toUpperCase() }), [mine])
        assert.deepEqual(await advanced({ level: target.name }), [mine])
        assert.deepEqual(await advanced({ level: 'no such level' }), [])
        // Author: the name, the handle, or both.
        for (const author of ['rival', 'OTHER', 'Rival#other']) assert.deepEqual(await advanced({ author }), [theirs], author)
        assert.deepEqual(await advanced({ author: 'Rival#nope' }), [])
        // Keywords: each word in the level's texts or the player's name or handle.
        assert.deepEqual(await find({ type: 'quick', keywords: 'rival' }), [theirs])
        assert.deepEqual(await advanced({ keywords: target.name }), [mine])
        assert.deepEqual(await advanced({ keywords: `rival ${target.name}` }), [])
        // Sorts. Mine is the critical perfect play, played first.
        const higher = ratingOf(elsewhere.chart) > ratingOf(target) ? [theirs, mine] : [mine, theirs]
        const sorts: [string, string[]][] = [
            ['newest', [theirs, mine]],
            ['oldest', [mine, theirs]],
            ['ratingHigh', higher],
            ['ratingLow', higher.toReversed()],
            ['rankHigh', [mine, theirs]],
            ['rankLow', [theirs, mine]],
            ['dxHigh', [mine, theirs]],
            ['dxLow', [theirs, mine]],
            ['gradeHigh', [mine, theirs]],
            ['gradeLow', [theirs, mine]],
        ]
        for (const [sort, order] of sorts) assert.deepEqual(await advanced({ sort }), order, sort)
    })
    describe('bans', () => {
        let mod: string
        const MOD = 'd'.repeat(64)
        const DEV = 'c'.repeat(64)
        type Form = { type: string }
        type Details = { description: string; actions: Form[]; sections: Section[] }
        const at = (path: string, session?: string, init: RequestInit = {}) =>
            fetch(new URL(path, s.base()), {
                ...init,
                headers: { ...(session ? { 'sonolus-session': session } : {}), ...(init.headers as Record<string, string>) },
            })
        const act = (player: string, values: string, session?: string) =>
            at(`/sonolus/users/${player}/submit`, session, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ values }),
            })
        const signIn = (id: string, handle: string) =>
            s.sonolus.authenticateHandler!({ userProfile: profile(id, handle) } as never) as Promise<unknown>
        before(async () => {
            mod = (await s.sessions.create(profile(MOD, 'mod'))).session
            await s.db.query(`update players set roles = array['moderator'] where id = $1`, [MOD])
            await s.db.query(`update players set roles = array['admin'] where id = $1`, [DEV])
        })
        after(() => s.db.query(`update players set roles = '{}'`))

        it('offers Ban to moderators only, never on a player with a role or on yourself', async () => {
            const actions = async (player: string, session?: string) =>
                (await get<Details>(`/sonolus/users/${player}`, session)).actions.map((a) => a.type)
            assert.deepEqual(await actions(OTHER, mod), ['ban'])
            assert.deepEqual(await actions(OTHER, s.session), [])
            assert.deepEqual(await actions(OTHER), [])
            assert.deepEqual(await actions(DEV, mod), [], 'a role')
            assert.deepEqual(await actions(MOD, mod), [], 'yourself')
            assert.equal((await act(OTHER, 'type=ban&duration=week')).status, 401, 'signed out')
            assert.equal((await act(OTHER, 'type=ban&duration=week', s.session)).status, 404, 'no permission')
            assert.equal((await act(DEV, 'type=ban&duration=week', mod)).status, 400)
            assert.equal((await act(MOD, 'type=ban&duration=week', mod)).status, 400)
            assert.deepEqual(
                (await get<Info>('/sonolus/users/info', mod)).searches.map((x) => x.type),
                ['joined', 'rating', 'banned'],
            )
        })
        it("bans a player: no sign-in, no submits, gone from records, lists and others' screens; shown to moderators", async () => {
            const board = await openBoard(s.db, target.name)
            const records = async () => (await boardRecords(s.db, board!.id, { limit: 10 })).map((r) => r.playerId)
            const top = async () =>
                (await get<{ topRecords: { player: string }[] }>(`/sonolus/levels/${target.name}/leaderboards/ranking`)).topRecords.length
            assert.ok((await records()).includes(OTHER))
            const shown = await top()
            assert.equal((await act(OTHER, 'type=ban&reason=cheating&duration=week', mod)).status, 200)
            assert.ok(!(await records()).includes(OTHER))
            assert.equal(await top(), shown - 1, 'the cached top records are cleared')
            assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!, { session: other }), [401], 'their session is gone')
            const refused = await signIn(OTHER, 'other')
            assert.ok(Array.isArray(refused) && refused[0] === 401)
            const lines = String(refused[1]).split('\n')
            assert.equal(lines.length, 3)
            assert.match(lines[0]!, /^##LOCALIZE:\{"en":"You are banned from submitting replays until \d{4}-\d\d-\d\d \d\d:\d\d UTC\."/)
            assert.equal(lines[1], '#REASON:#SEPARATOR_COLON:cheating')
            assert.match(lines[2]!, /You can still play while signed out/)
            // Others don't see them; moderators do, in #BANNED and with the tag.
            const names = (info: Info) => info.sections.flatMap((x) => x.items.map((i) => i.name))
            assert.ok(!names(await get<Info>('/sonolus/users/info')).includes(OTHER))
            const modInfo = await get<Info>('/sonolus/users/info', mod)
            assert.deepEqual(
                outline(modInfo).find(([title]) => title === '#BANNED'),
                ['#BANNED', [OTHER]],
            )
            assert.equal(modInfo.sections.find((x) => x.title === '#BANNED')!.searchValues, 'type=banned')
            const banned = (await get<{ items: User[] }>('/sonolus/users/list?type=banned', mod)).items
            assert.deepEqual(
                banned.map((u) => [u.name, u.tags]),
                [[OTHER, [{ title: '#BANNED', icon: 'lock' }]]],
            )
            assert.deepEqual((await get<{ items: User[] }>('/sonolus/users/list?type=banned')).items, [])
            assert.ok(!(await get<{ items: User[] }>('/sonolus/users/list?type=quick&keywords=other')).items.length)
            assert.equal((await at(`/sonolus/users/${OTHER}`)).status, 404)
            const profileSeen = await get<Details>(`/sonolus/users/${OTHER}`, mod)
            assert.deepEqual(
                profileSeen.actions.map((a) => a.type),
                ['unban'],
            )
            assert.match(
                profileSeen.description,
                /\n##LOCALIZE:\{"en":"Banned until \d{4}-[^"]* UTC"[^\n]*\n#REASON:#SEPARATOR_COLON:cheating$/,
            )
            assert.equal(profileSeen.sections[0]!.items.length, 1, 'their replays, for moderators')
            // Their replays leave the lists.
            const replays = async (query: string, session?: string) =>
                (await get<{ items: unknown[] }>(`/sonolus/replays/list?${query}`, session)).items.length
            assert.equal(await replays('type=advanced&author=other'), 0)
            assert.equal(await replays(`type=player&player=${OTHER}`, mod), 1)
        })
        it('unbans: everything shows again, and they can sign in', async () => {
            assert.equal((await act(OTHER, 'type=unban', mod)).status, 200)
            const board = await openBoard(s.db, target.name)
            assert.ok((await boardRecords(s.db, board!.id, { limit: 10 })).some((r) => r.playerId === OTHER))
            const signedIn = (await signIn(OTHER, 'other')) as { session: string }
            assert.equal(typeof signedIn.session, 'string')
            other = signedIn.session
            assert.equal((await get<{ items: unknown[] }>('/sonolus/replays/list?type=advanced&author=other')).items.length, 1)
            assert.ok(!(await get<Info>('/sonolus/users/info', mod)).sections.some((x) => x.title === '#BANNED'))
        })
        it('bans for good without a reason: the message says so, and leaves the reason line out', async () => {
            assert.equal((await act(OTHER, 'type=ban&duration=permanent', mod)).status, 200)
            const refused = (await signIn(OTHER, 'other')) as [number, string]
            assert.deepEqual(
                refused[1].split('\n').map((l) => /"en":"([^"]*)"/.exec(l)?.[1]),
                ['You are banned from submitting replays.', 'You can still play while signed out.'],
            )
            assert.equal((await act(OTHER, 'type=unban', mod)).status, 200)
            other = ((await signIn(OTHER, 'other')) as { session: string }).session
        })
    })
    describe('replay moderation', () => {
        let mod: string
        const MOD = 'd'.repeat(64)
        type Form = { type: string; options: { query: string; values?: { name: string; title: string }[] }[] }
        type ReplayDetails = { item: { tags: { title: string; icon?: string }[] }; description: string; actions: Form[] }
        const at = (path: string, session?: string, init: RequestInit = {}) =>
            fetch(new URL(path, s.base()), {
                ...init,
                headers: { ...(session ? { 'sonolus-session': session } : {}), ...(init.headers as Record<string, string>) },
            })
        const post = (path: string, values: string, session?: string) =>
            at(`${path}/submit`, session, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ values }),
            })
        const accepted = async (player: string) =>
            replayItemName(
                Number(
                    (
                        await s.db.query<{ id: string }>('select id from replays where player_id = $1 and accepted order by id limit 1', [
                            player,
                        ])
                    )[0]!.id,
                ),
            )
        const recordHolders = async () => {
            const board = await openBoard(s.db, target.name)
            return (await boardRecords(s.db, board!.id, { limit: 10 })).map((r) => r.playerId)
        }
        const deleted = async (session?: string) =>
            (await get<{ items: { name: string }[] }>('/sonolus/replays/list?type=deleted', session)).items.map((i) => i.name)
        before(async () => {
            mod = (await s.sessions.create(profile(MOD, 'mod'))).session
            await s.db.query(`update players set roles = array['moderator'] where id = $1`, [MOD])
        })
        after(() => s.db.query(`update players set roles = '{}'`))

        it('offers Delete on a replay and the Deleted search to moderators only', async () => {
            const mine = await accepted(PLAYER)
            const actions = async (session?: string) =>
                (await get<ReplayDetails>(`/sonolus/replays/${mine}`, session)).actions.map((a) => a.type)
            assert.deepEqual(await actions(mod), ['delete'])
            assert.deepEqual(await actions(s.session), [])
            assert.deepEqual(await actions(), [])
            assert.deepEqual(
                (await get<Info>('/sonolus/replays/info', mod)).searches.map((x) => x.type),
                ['advanced', 'deleted'],
            )
            assert.deepEqual(
                (await get<Info>('/sonolus/replays/info')).searches.map((x) => x.type),
                ['advanced'],
            )
            assert.equal((await post(`/sonolus/replays/${mine}`, 'type=delete')).status, 401)
            assert.equal((await post(`/sonolus/replays/${mine}`, 'type=delete', s.session)).status, 404)
        })
        it('deletes a replay: gone from every list and from the board; moderators find it in Deleted and restore it', async () => {
            const mine = await accepted(PLAYER)
            assert.ok((await recordHolders()).includes(PLAYER))
            assert.equal((await post(`/sonolus/replays/${mine}`, 'type=delete&reason=cheating', mod)).status, 200)
            assert.ok(!(await recordHolders()).includes(PLAYER), 'its record, its only accepted replay')
            const names = async (query: string, session?: string) =>
                (await get<{ items: { name: string }[] }>(`/sonolus/replays/list?${query}`, session)).items.map((i) => i.name)
            assert.ok(!(await names('type=advanced')).includes(mine))
            assert.ok(!(await names(`type=player&player=${PLAYER}`, s.session)).includes(mine), 'not even for its player')
            assert.equal((await at(`/sonolus/replays/${mine}`)).status, 404)
            assert.deepEqual(await deleted(mod), [mine])
            assert.deepEqual(await deleted(), [])
            const byAuthor = async (author: string) =>
                (await get<{ items: { name: string }[] }>(`/sonolus/replays/list?type=deleted&author=${author}`, mod)).items.map(
                    (i) => i.name,
                )
            assert.deepEqual(await byAuthor('player'), [mine])
            assert.deepEqual(await byAuthor('other'), [])
            // Its log entry opens the deleted replay and its player, for a moderator; and keeps who and which level.
            const [entry] = await listActivity(s.db, { kinds: ['replay.delete'], limit: 1 })
            const song = catalog.songs.find((x) => x.charts.includes(target))!
            assert.deepEqual([entry!.detail.playerName, entry!.detail.levelLabel], ['player#player', levelLabel(song, target)])
            const log = await get<{ sections: { title: string; itemType: string; items: { name: string }[] }[] }>(
                `/sonolus/posts/log-${entry!.id}`,
                mod,
            )
            assert.deepEqual(
                log.sections.map((x) => [x.title, x.itemType, x.items.map((i) => i.name)]),
                [
                    ['#REPLAY', 'replay', [mine]],
                    ['#PLAYER', 'user', [PLAYER]],
                ],
            )
            const form = (await get<{ searches: Form[] }>('/sonolus/replays/info', mod)).searches.find((x) => x.type === 'deleted')!
            assert.deepEqual(
                form.options.map((o) => o.query),
                ['author'],
            )
            const seen = await get<ReplayDetails>(`/sonolus/replays/${mine}`, mod)
            assert.deepEqual(
                seen.actions.map((a) => a.type),
                ['restore'],
            )
            assert.deepEqual(seen.item.tags[0], { title: '#DELETED', icon: 'delete' })
            assert.match(seen.description, /^#DELETED:#SEPARATOR_COLON:##TIME_FULL:\d+\n#REASON:#SEPARATOR_COLON:cheating\n/)
            assert.equal((await post(`/sonolus/replays/${mine}`, 'type=restore', mod)).status, 200)
            assert.ok((await recordHolders()).includes(PLAYER))
            assert.ok((await names('type=advanced')).includes(mine))
            assert.deepEqual(await deleted(mod), [])
            assert.equal((await post(`/sonolus/replays/${mine}`, 'type=restore', mod)).status, 400, 'not deleted')
        })
        it('bans with Delete Replay: their replays are deleted, and stay so after the unban until restored', async () => {
            const theirs = await accepted(OTHER)
            assert.equal((await post(`/sonolus/users/${OTHER}`, 'type=ban&duration=day&deleteReplays=1', mod)).status, 200)
            assert.deepEqual(await deleted(mod), [theirs])
            assert.equal((await post(`/sonolus/users/${OTHER}`, 'type=unban', mod)).status, 200)
            assert.deepEqual(await deleted(mod), [theirs])
            assert.equal((await post(`/sonolus/replays/${theirs}`, 'type=restore', mod)).status, 200)
            // Again, unbanning with Restore Replay: the ban's deletions come back with it.
            assert.equal((await post(`/sonolus/users/${OTHER}`, 'type=ban&duration=day&deleteReplays=1', mod)).status, 200)
            assert.deepEqual(await deleted(mod), [theirs])
            const unban = (await get<{ actions: Form[] }>(`/sonolus/users/${OTHER}`, mod)).actions.find((a) => a.type === 'unban')!
            assert.deepEqual(
                unban.options.map((o) => o.query),
                ['restoreReplays'],
            )
            assert.equal((await post(`/sonolus/users/${OTHER}`, 'type=unban&restoreReplays=1', mod)).status, 200)
            assert.deepEqual(await deleted(mod), [])
            assert.ok(
                (await get<{ items: { name: string }[] }>('/sonolus/replays/list?type=advanced')).items.some((i) => i.name === theirs),
            )
            other = ((await s.sonolus.authenticateHandler!({ userProfile: profile(OTHER, 'other') } as never)) as { session: string })
                .session
        })
        it('removes a record whose replay is gone, from the profile, for moderators only', async () => {
            const board = (await openBoard(s.db, target.name))!
            await s.db.query('update best_scores set replay_id = null where player_id = $1 and leaderboard_id = $2', [PLAYER, board.id])
            const form = (await get<{ actions: Form[] }>(`/sonolus/users/${PLAYER}`, mod)).actions.find((a) => a.type === 'removeRecord')!
            const song = catalog.songs.find((x) => x.charts.includes(target))!
            const option = form.options.find((o) => o.query === 'record')! as Form['options'][number] & { required: boolean; def: string }
            const values = option.values!
            // None first and chosen: the app sends the form only once a record is picked, and None removes nothing.
            assert.deepEqual([option.required, option.def], [false, 'none'])
            assert.deepEqual(values.map((v) => [v.name, v.title]).slice(0, 1), [['none', '#NONE']])
            assert.deepEqual(values.map((v) => v.name).slice(1), [`b${board.id}`])
            assert.ok(values[1]!.title.includes(song.title))
            assert.equal((await post(`/sonolus/users/${PLAYER}`, 'type=removeRecord&record=none', mod)).status, 400)
            assert.ok(
                !(await get<{ actions: Form[] }>(`/sonolus/users/${PLAYER}`, s.session)).actions.some((a) => a.type === 'removeRecord'),
            )
            assert.equal((await post(`/sonolus/users/${PLAYER}`, `type=removeRecord&record=b${board.id}`, s.session)).status, 404)
            assert.equal((await post(`/sonolus/users/${PLAYER}`, `type=removeRecord&record=b${board.id}`, mod)).status, 200)
            assert.ok(!(await recordHolders()).includes(PLAYER))
            // The log keeps what the record was: its level, its score, its place, and the player's rating either side.
            const [removed] = await listActivity(s.db, { kinds: ['record.remove'], limit: 1 })
            const kept = removed!.detail as {
                level: string
                levelLabel: string
                playerName: string
                record: { achievementUnits: number; scoredNotes: number }
                place: { rank: number; of: number }
                rating: { before: number; after: number }
            }
            assert.deepEqual([kept.level, kept.levelLabel, kept.playerName], [target.name, levelLabel(song, target), 'player#player'])
            assert.ok(kept.record.achievementUnits > 0 && kept.record.scoredNotes > 0)
            assert.ok(kept.place.rank >= 1 && kept.place.of >= kept.place.rank)
            assert.ok(kept.rating.before > kept.rating.after, JSON.stringify(kept.rating))
            assert.ok(!(await get<{ actions: Form[] }>(`/sonolus/users/${PLAYER}`, mod)).actions.some((a) => a.type === 'removeRecord'))
            assert.equal((await post(`/sonolus/users/${PLAYER}`, `type=removeRecord&record=b${board.id}`, mod)).status, 400)
        })
    })
})

describe('player rating, stored', () => {
    let s: Awaited<ReturnType<typeof serve>>
    const PLAYER = 'a'.repeat(64)
    const OTHER = 'b'.repeat(64)
    let mod: string
    before(async () => {
        s = await serve('log')
        await s.sessions.create(profile(OTHER, 'other'))
        mod = (await s.sessions.create(profile('d'.repeat(64), 'mod'))).session
        await s.db.query(`update players set roles = array['moderator'] where handle = 'mod'`)
    })
    after(() => (s?.server.close(), s?.db.close()))
    const stored = async (id = PLAYER) => {
        await s.ratingsIdle()
        return (await s.db.query<{ rating: number }>('select rating from players where id = $1', [id]))[0]!.rating
    }
    const expected = async () => {
        const [best] = await s.db.query<{ achievement_units: number; top_grade: string }>(
            'select achievement_units, top_grade from best_scores where player_id = $1',
            [PLAYER],
        )
        return best ? levelRating(target.internalLevelValue!, best.achievement_units, best.top_grade) : 0
    }
    type Item = { name: string; tags: { title: string }[] }
    type Info = { searches: { type: string }[]; sections: { title: string; items: Item[]; searchValues?: string }[] }
    const get = async <T>(path: string, session?: string) =>
        (await (await fetch(new URL(path, s.base()), { headers: session ? { 'sonolus-session': session } : {} })).json()) as T
    const RANKING = '#RANKING:#SEPARATOR_SPACE:#SURROUND_PARENTHESES:#RATING'

    it("stores a player's rating when a submit raises a best", async () => {
        assert.equal(await stored(), 0)
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!), [200, 200])
        assert.ok((await expected()) > 0)
        assert.equal(await stored(), await expected())
        assert.equal(await stored(OTHER), 0)
    })
    it('ranks rated players after #NEWEST, with their rating as a tag, and lists them all in its search', async () => {
        const rating = await stored()
        const info = await get<Info>('/sonolus/users/info')
        const titles = info.sections.map((x) => x.title)
        assert.equal(titles[titles.indexOf('#NEWEST') + 1], RANKING)
        const ranking = info.sections.find((x) => x.title === RANKING)!
        assert.deepEqual(
            ranking.items.map((i) => i.name),
            [PLAYER],
            'nobody at 0',
        )
        assert.ok(ranking.items[0]!.tags.some((t) => t.title === ratingText(rating)))
        assert.equal(ranking.searchValues, 'type=rating')
        assert.ok(info.searches.some((x) => x.type === 'rating'))
        const listed = await get<{ items: Item[] }>('/sonolus/users/list?type=rating')
        assert.deepEqual(
            listed.items.map((i) => i.name),
            [PLAYER],
        )
        const plain = await get<{ items: Item[] }>('/sonolus/users/list?type=joined')
        assert.ok(!plain.items.some((i) => i.tags.some((t) => t.title.startsWith('#RATING'))), 'the rating tag in the ranking only')
    })
    it('recomputes a player after a replay is deleted and restored, and everyone after the catalog changes', async () => {
        const rating = await stored()
        const replay = replayItemName(
            Number((await s.db.query<{ id: string }>('select id from replays where player_id = $1 and accepted', [PLAYER]))[0]!.id),
        )
        const post = (values: string) =>
            fetch(new URL(`/sonolus/replays/${replay}/submit`, s.base()), {
                method: 'POST',
                headers: { 'sonolus-session': mod, 'content-type': 'application/json' },
                body: JSON.stringify({ values }),
            })
        assert.equal((await post('type=delete')).status, 200)
        assert.equal(await stored(), 0, 'its only best gone')
        assert.equal((await post('type=restore')).status, 200)
        assert.equal(await stored(), rating)
        const next = structuredClone(catalog)
        next.songs.find((x) => x.charts.some((c) => c.name === target.name))!.status = 'missing'
        await s.serveCatalog(next)
        assert.equal(await stored(), 0, 'its level no longer served')
        await s.serveCatalog(catalog)
        assert.equal(await stored(), rating)
    })
    it("tags the profile's player with their rating", async () => {
        const rating = await stored()
        const page = await get<{ item: Item }>(`/sonolus/users/${PLAYER}`)
        assert.ok(page.item.tags.some((t) => t.title === ratingText(rating)))
    })
    it('corrects a stored rating that went wrong when the profile is opened', async () => {
        const rating = await stored()
        await s.db.query('update players set rating = 1 where id = $1', [PLAYER])
        await get(`/sonolus/users/${PLAYER}`)
        assert.equal(await stored(), rating)
    })
})

describe('leaderboards', () => {
    let s: Awaited<ReturnType<typeof serve>>
    let other: string
    before(async () => {
        s = await serve('log')
        other = (await new DbSessions(s.db).create(profile('b'.repeat(64), 'rival'))).session
    })
    after(() => (s?.server.close(), s?.db.close()))
    type Board = { name: string; title: string }
    type Rec = { name: string; rank: string; player: string; value: string }
    const at = (path: string, session?: string) =>
        fetch(new URL(path, s.base()), { headers: session ? { 'sonolus-session': session } : {} })
    const get = async <T>(path: string, session?: string) => {
        const response = await at(path, session)
        assert.equal(response.status, 200, path)
        return (await response.json()) as T
    }
    const level = `/sonolus/levels/${target.name}`
    const boards = async (session?: string) => (await get<{ leaderboards: Board[] }>(level, session)).leaderboards
    const top = async (board: string, session?: string) =>
        (await get<{ topRecords: Rec[] }>(`${level}/leaderboards/${board}`, session)).topRecords
    const list = (board: string, session?: string, page = 0) =>
        get<{ pageCount: number; records: Rec[] }>(`${level}/leaderboards/${board}/records/list?page=${page}`, session)
    const rows = (records: Rec[]) => records.map((r) => `${r.rank} ${r.player}`)
    const PERFECT_SCORE = `AP+ ${BEST_TAGS[0]} ${BEST_TAGS[1]}`
    const oneMiss = (n: number) => (n === 0 ? J.MISS! : J.CRITICAL_PERFECT!)

    it('lists the open board before anyone has played, with no records', async () => {
        assert.deepEqual(
            (await boards(s.session)).map((b) => b.name),
            ['ranking'],
        )
        assert.match((await boards())[0]!.title, /Achievement \+ DX Score/)
        assert.deepEqual(await top('ranking'), [])
        assert.deepEqual(await list('ranking'), { pageCount: 1, records: [] })
    })
    it('ranks records by achievement, and shows the grade, the achievement and the DX score', async () => {
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!), [200, 200])
        assert.deepEqual(await s.play(oneMiss, { session: other }), [200, 200])
        const records = await top('ranking')
        assert.deepEqual(rows(records), ['1 player#player', '2 rival#rival'])
        assert.equal(records[0]!.value, PERFECT_SCORE)
        assert.doesNotMatch(records[1]!.value, /^A[P]/)
        assert.match(records[0]!.name, /^\d+-a{64}$/)
    })
    it('shows a better play at once, and a tie shares its rank, the earlier record first', async () => {
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!, { session: other }), [200, 200])
        assert.deepEqual(rows(await top('ranking')), ['1 player#player', '1 rival#rival'])
        assert.deepEqual(rows((await list('ranking')).records), ['1 player#player', '1 rival#rival'])
    })
    it("lists the player's own board only when they have a record, and answers it signed in only", async () => {
        assert.deepEqual(
            (await boards(s.session)).map((b) => b.name),
            ['ranking', 'ranking-user'],
        )
        assert.deepEqual(
            (await boards()).map((b) => b.name),
            ['ranking'],
        )
        assert.deepEqual(rows(await top('ranking-user', other)), ['1 player#player', '1 rival#rival'])
        assert.deepEqual(await list('ranking-user', other), { pageCount: 1, records: await top('ranking-user', other) })
        assert.equal((await at(`${level}/leaderboards/ranking-user`)).status, 401)
    })
    it("gives a record's replay, on the level data it was played on", async () => {
        const [record] = await top('ranking')
        const { replays } = await get<{ replays: ReplayItem[] }>(`${level}/leaderboards/ranking/records/${record!.name}`)
        assert.equal(replays.length, 1)
        assert.equal(replays[0]!.level.name, target.name)
        assert.equal(replays[0]!.level.data.hash, (await s.levelItem()).data.hash)
    })
    it('keeps an archived board with its records and replays, titled by the day it was archived', async () => {
        const [record] = await top('ranking')
        await s.serveCatalog(onOtherNotes())
        try {
            const listed = await boards(s.session)
            assert.deepEqual(
                listed.map((b) => b.name.replace(/\d+$/, 'N')),
                ['ranking', 'archived-N'],
            )
            assert.ok(listed[1]!.title.includes(`Archived ${new Date().toISOString().slice(0, 10)}`), listed[1]!.title)
            assert.deepEqual(await top('ranking'), [])
            const archived = listed[1]!.name
            assert.deepEqual(rows(await top(archived)), ['1 player#player', '1 rival#rival'])
            const { replays } = await get<{ replays: ReplayItem[] }>(`${level}/leaderboards/${archived}/records/${record!.name}`)
            assert.equal(replays[0]!.level.data.hash, (await s.levelItem()).data.hash)
        } finally {
            await s.serveCatalog(catalog)
        }
        // The notes changed back: the board is open again, its records with it.
        assert.deepEqual(
            (await boards()).map((b) => b.name),
            ['ranking'],
        )
        assert.deepEqual(rows(await top('ranking')), ['1 player#player', '1 rival#rival'])
    })
    it('answers 404 for names that are not ours, another board, or a level not served', async () => {
        const [record] = await top('ranking')
        const elsewhere = catalog.songs.flatMap((x) => x.charts).find((c) => c.name !== target.name)!
        for (const path of [
            `${level}/leaderboards/ranking-x`,
            `${level}/leaderboards/archived-999`,
            `${level}/leaderboards/archived-01`,
            `/sonolus/levels/no-such-level/leaderboards/ranking`,
            `${level}/leaderboards/ranking/records/999-${'a'.repeat(64)}`,
            `${level}/leaderboards/ranking/records/${record!.name}x`,
            `${level}/leaderboards/ranking/records/${record!.name.replace(/-.*/, '-nobody')}`,
            `/sonolus/levels/${elsewhere.name}/leaderboards/ranking/records/${record!.name}`,
        ])
            assert.equal((await at(path)).status, 404, path)
    })
})

describe('replay item names', () => {
    it('carry the replay id, and give it back exactly', () => {
        assert.equal(replayItemName(42), 'replay-42')
        assert.equal(replayIdOf('replay-42'), 42)
    })
    it('refuse names that are not exactly one id', () => {
        for (const name of ['replay-042', 'replay-0', 'replay-', 'replay-1x', 'replay-99999999999999999', 'minimai-replay-1', 'replay-1.5'])
            assert.equal(replayIdOf(name), undefined, name)
    })
})

describe('replay cap on upload', () => {
    let s: Awaited<ReturnType<typeof serve>>
    before(async () => (s = await serve('log', { cap: 1, maxAgeDays: 30, protectTop: 1 })))
    after(() => (s?.server.close(), s?.db.close()))

    it('evicts the player’s older replays past the cap, keeping a top record’s', async () => {
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!), [200, 200])
        assert.deepEqual(await s.play(() => J.GOOD!), [200, 200])
        assert.deepEqual(await s.play(() => J.MISS!), [200, 200])
        // The best (all critical perfect) is first on its board and kept; of the rest, only the newest.
        assert.deepEqual(
            (await s.replays()).map((r) => r.achievement_units),
            [MAX, 0],
        )
        assert.ok(
            s.lines.some((line) => /1 older replays deleted \(cap 1\)/.test(line)),
            s.lines.join('\n'),
        )
    })
})

describe('replay files in the bucket', () => {
    let s: Awaited<ReturnType<typeof serve>>
    const bucket = new MemoryStore()
    before(async () => (s = await serve('log', { cap: 1, maxAgeDays: 30, protectTop: 0 }, { bucket })))
    after(() => (s?.server.close(), s?.db.close()))
    const until = async (check: () => Promise<boolean>) => {
        for (let i = 0; i < 100 && !(await check()); i++) await new Promise((r) => setTimeout(r, 10))
        assert.ok(await check())
    }
    const dataKeys = async () => (await s.db.query<{ data_key: string }>('select data_key from replays order by id')).map((r) => r.data_key)
    const file = (key: string) => fetch(new URL(`/files/replay/data/${key}`, s.base()), { redirect: 'manual' })

    it("copies a replay's files to the bucket at upload; its item and old address then point there", async () => {
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!), [200, 200])
        const [key] = await dataKeys()
        const configuration = (await s.db.query<{ configuration_key: string }>('select configuration_key from replays'))[0]!
            .configuration_key
        await until(async () => (await file(key!)).status === 302)
        assert.equal((await file(key!)).headers.get('location'), `https://files.example/replay/data/${key}`)
        assert.ok(await bucket.head(`replay/configuration/${configuration}`), 'never fetched, copied all the same')
        const { id } = (await s.db.query<{ id: string }>('select id from replays order by id'))[0]!
        const { item } = (await (await fetch(new URL(`/sonolus/replays/${replayItemName(Number(id))}`, s.base()))).json()) as {
            item: ReplayItem
        }
        assert.equal(item.data.url, `https://files.example/replay/data/${key}`)
        await until(
            async () =>
                (await s.db.query('select 1 from resources where kind = $1 and resc_object is not null', ['replay_configuration']))
                    .length === 1,
        )
    })
    it('answers 404 for a deleted replay, and deletes its copy with it', async () => {
        const [key] = await dataKeys()
        assert.deepEqual(await s.play(() => J.MISS!), [200, 200], 'past the cap: the first replay goes')
        assert.equal((await dataKeys()).includes(key!), false)
        assert.equal(await bucket.head(`replay/data/${key}`), null)
        assert.equal((await file(key!)).status, 404)
    })
})

describe('submitting results, validation enforced', () => {
    let s: Awaited<ReturnType<typeof serve>>
    before(async () => (s = await serve('enforce')))
    after(() => (s?.server.close(), s?.db.close()))

    it('accepts a valid play', async () => {
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!), [200, 200])
        assert.equal((await s.best())?.achievementUnits, MAX)
    })
    it('refuses a failing one and stores nothing', async () => {
        const stored = (await s.replays()).length
        assert.deepEqual(await s.playTampered(), [200, 400])
        assert.equal((await s.replays()).length, stored)
    })
    it('refuses a submit on notes the level no longer serves', async () => {
        await s.serveCatalog(onOtherNotes())
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!), [400])
    })
})

export type { Database }

describe('judgment table', () => {
    it('gives each kind of note a row and Break three, its later lines indented with em spaces', () => {
        const lines = judgmentTable({ tap: { CRITICAL_PERFECT: 3, GOOD: 1 }, break: { CRITICAL_PERFECT: 2, LOW_GREAT: 1, MISS: 1 } })
        const texts = lines.map((line) => JSON.parse(line.slice('##LOCALIZE:'.length)) as { en: string; ja: string })
        assert.deepEqual(
            texts.map((t) => t.en),
            ['Tap: 3 | 0 | 0 | 1 | 0', 'Break: 2 | 0 | 0 |', '   | 0 | 0 | 1 |', '   | 0 | 1'],
        )
        assert.ok(texts[2]!.ja.startsWith(' '.repeat(4) + '|'))
    })
})
