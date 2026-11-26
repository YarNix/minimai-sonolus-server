import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { gunzipSync, gzipSync } from 'node:zlib'

import type { LevelItem, ReplayItem, ServiceUserProfile } from '@sonolus/core'

import type { Catalog } from '../src/catalog/schema.js'
import type express from 'express'

import { simaiConverter } from '../src/converter/index.js'
import { type Database, openDatabase } from '../src/db/database.js'
import { openBoard, recordLevels } from '../src/db/levels.js'
import { migrate } from '../src/db/migrations.js'
import { bestScore, dropBestFrom } from '../src/db/results.js'
import { setRescObject } from '../src/db/resources.js'
import { DbSessions } from '../src/db/sessions.js'
import { dropLocalCopies } from '../src/files/localCopies.js'
import { createPublisher } from '../src/files/publish.js'
import { MemoryStore } from '../src/storage/memoryStore.js'
import { createBuilders } from '../src/files/builders.js'
import { type ResultMode, createResults } from '../src/results/results.js'
import { levelDataFrom, servedLevelIn } from '../src/results/levelData.js'
import { buildKeyIndex } from '../src/files/keys.js'
import { REPLAY_LAYOUT } from '../src/converter/scoring.generated.js'
import type { Retention } from '../src/db/retention.js'
import { judgmentTable, replayIdOf, replayItemName } from '../src/sonolus/replayItem.js'
import { createApp } from '../src/sonolus/server.js'
import { J, engineReplay, replayOptions } from './replays.js'
import { copyPack, ingestSample } from './support.js'

const profile = (id: string, handle: string) => ({ id, handle, name: handle }) as unknown as ServiceUserProfile
const sha1 = (b: Buffer) => createHash('sha1').update(b).digest('hex')
const listen = (app: express.Express) => {
    const server = app.listen(0)
    return { server, base: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

const { catalog, store, sources } = await ingestSample()
const packDir = await copyPack()
// A chart with a few notes of several kinds.
const target = catalog.songs.flatMap((s) => s.charts).find((c) => c.notes && c.notes.tap + c.notes.hold + c.notes.slide + c.notes.touch + c.notes.break >= 3)!
/** All critical perfect: 101% with breaks, 100% without (no bonus term). */
const MAX = target.notes!.break > 0 ? 1_010_000 : 1_000_000
const counts = target.notes!
const DX_MAX = 3 * (counts.tap + counts.hold + counts.slide + counts.touch + counts.break)
/** The tags of an all critical perfect play: AP+ (with or without breaks), and every DX point. */
const BEST_TAGS = [
    `${(MAX / 10_000).toFixed(4)}% ${MAX > 1_000_000 ? 'SSS+' : 'SSS'}`,
    `${DX_MAX}/${DX_MAX} ✧✧✧✧✧`,
    'AP+',
]

/** The sample catalog with the target level on other notes, as after an ingest that changed them. */
const onOtherNotes = (): Catalog => {
    const next = structuredClone(catalog)
    next.songs.flatMap((song) => song.charts).find((c) => c.name === target.name)!.notesHash = 'e'.repeat(40)
    return next
}

/** A server on a fresh database with the sample catalog's songs and levels, and a signed-in player. */
const serve = async (mode: ResultMode, retention?: Retention, options: { bucket?: MemoryStore } = {}) => {
    const db = await openDatabase('pglite:memory')
    await migrate(db)
    await recordLevels(db, catalog)
    const sessions = new DbSessions(db)
    const lines: string[] = []
    const bucket = options.bucket
    const publisher = bucket && createPublisher({ store, bucket: { store: bucket, publicUrl: 'https://files.example' }, record: (_kind, key, object) => setRescObject(db, key, object) })
    const { app, reload } = createApp({
        publisher,
        config: { address: 'http://localhost', packDir, engineName: 'minimai' },
        catalog,
        store,
        builders: createBuilders(sources, simaiConverter),
        sessions,
        results: { db, mode, retention, log: (line) => lines.push(line) },
    })
    const { server, base } = listen(app)
    const player = profile('a'.repeat(64), 'player')
    const { session } = await sessions.create(player)
    const headers = { 'sonolus-session': session }
    const levelItem = async () => ((await (await fetch(`${base()}/sonolus/levels/${target.name}`)).json()) as { item: LevelItem }).item
    const level = await levelItem()
    const entities = (JSON.parse(gunzipSync(Buffer.from(await (await fetch(new URL(level.data.url!, base()))).arrayBuffer())).toString('utf8')) as {
        entities: { archetype: string }[]
    }).entities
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
        o: { level?: LevelItem; options?: Parameters<typeof replayOptions>[0]; forge?: (files: Buffer[]) => void; tamper?: (files: Buffer[]) => void; session?: string; between?: () => Promise<void> } = {},
    ) => {
        const files = [gzipSync(JSON.stringify(engineReplay(entities, judge))), gzipSync(JSON.stringify(replayOptions(o.options)))]
        o.forge?.(files)
        const [dataHash, configurationHash] = files.map(sha1)
        o.tamper?.(files)
        // The app submits the level item without its URLs, keeping only hashes; by default as level data served
        // without one (cached by the phone before), so the level's current data is assumed.
        const asSubmitted = (item: LevelItem) => o.level ? item : ({ ...item, data: {}, bgm: {}, cover: {}, preview: undefined } as unknown as LevelItem)
        const replay = { name: 'local-1', version: 1, title: '', subtitle: '', author: '', tags: [], level: asSubmitted(o.level ?? level), data: { hash: dataHash, url: '' }, configuration: { hash: configurationHash, url: '' } } as unknown as ReplayItem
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
        const upload = await fetch(`${base()}/sonolus/levels/result/upload`, { method: 'POST', headers: { ...auth, 'sonolus-upload-key': key }, body: form })
        return [submit.status, upload.status]
    }
    const best = async () => {
        const board = await openBoard(db, target.name)
        return board && bestScore(db, player.id, board.id)
    }
    const replays = () => db.query<{ accepted: boolean; reason: string | null; achievement_units: number | null }>('select accepted, reason, achievement_units from replays order by id')
    /** A replay whose score stream was raised without its judgments. */
    const playTampered = () => play(() => J.MISS!, { forge: stream(REPLAY_LAYOUT.scoreStreams.baseEarned) })
    /** The re-check, as `npm run results:recheck` runs it. */
    const recheck = (all = false) =>
        createResults({
            db,
            store,
            bucket,
            sessions,
            mode,
            levelData: levelDataFrom(store, () => buildKeyIndex(catalog), createBuilders(sources, simaiConverter)),
            servedLevel: servedLevelIn(() => catalog),
            log: () => undefined,
        }).recheck(all)
    return { db, server, base, session, lines, play, playTampered, best, replays, level, levelItem, entities, recheck, serveCatalog }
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
        assert.match(s.lines.at(-1)!, /would be rejected, stream-mismatch .* kept because RESULT_VALIDATION=log$/)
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
    it('re-checks stored replays: a wrongly rejected one is accepted, a tampered one stays rejected', async () => {
        const board = (await openBoard(s.db, target.name))!
        await s.db.query(`update replays set accepted = false, reason = 'bug' where achievement_units = $1`, [MAX])
        await s.db.query('delete from best_scores')
        const lines = await s.recheck()
        assert.ok(lines.some((l) => new RegExp(`board #${board.id}: \\d+\\.\\d{4}% .* new best$`).test(l)), lines.join('\n'))
        assert.ok(lines.some((l) => /rejected, stream-mismatch/.test(l)), 'a tampered one stays rejected')
        assert.equal((await s.best())?.achievementUnits, MAX)
    })
    it('re-checks a best that is now rejected: the best goes to the next accepted replay, or goes with none left', async () => {
        const board = (await openBoard(s.db, target.name))!
        // A 200% play, stored as accepted and made the best, as before level speed was checked.
        await s.play(() => J.CRITICAL_PERFECT!, { options: { speed: 2 } })
        const { id } = (await s.db.query<{ id: string }>('select max(id) as id from replays'))[0]!
        await s.db.query(
            `update replays set accepted = true, reason = null, detail = null, achievement_units = $2, dx_score = 1000000, max_combo = 1, grade = 'AP+' where id = $1`,
            [id, MAX],
        )
        await s.db.query('update best_scores set dx_score = 1000000, replay_id = $1 where leaderboard_id = $2', [id, board.id])
        const lines = await s.recheck(true)
        assert.ok(lines.some((l) => l.startsWith(`#${id} `) && /rejected, level-speed .*best set again/.test(l)), lines.join('\n'))
        const best = (await s.best())!
        assert.notEqual(best.replayId, Number(id))
        assert.equal(best.achievementUnits, MAX, 'from the 100% perfect play')

        await s.db.query('update replays set accepted = false where id <> $1', [best.replayId])
        assert.equal(await dropBestFrom(s.db, best.replayId!, 'a'.repeat(64), board.id), true)
        assert.equal(await s.best(), undefined)
        await s.recheck(true)
        assert.equal((await s.best())?.achievementUnits, MAX, 'back after a full re-check')
    })
    it('re-checks a replay on an archived board as not current, and keeps the board its records', async () => {
        const bests = () => s.db.query('select * from best_scores order by player_id, leaderboard_id')
        const kept = await bests()
        assert.ok(kept.length > 0)
        await s.serveCatalog(onOtherNotes())
        const lines = await s.recheck(true)
        assert.ok(lines.every((l) => /rejected, board-not-current/.test(l)), lines.join('\n'))
        assert.deepEqual(await bests(), kept)
        await s.serveCatalog(catalog)
    })
})

describe('bests on level items, replays, upload limit', () => {
    let s: Awaited<ReturnType<typeof serve>>
    before(async () => (s = await serve('log')))
    after(() => (s?.server.close(), s?.db.close()))
    const get = async <T,>(path: string, session?: string) => {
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
        assert.deepEqual(sections.map((section) => [section.title, section.items.length]), [['#NEWEST', 0]])
    })
    it('tags a level the player has a best on with the achievement, for that player only', async () => {
        const tags = async (session?: string) => (await get<{ item: LevelItem }>(`/sonolus/levels/${target.name}`, session)).item.tags.map((t) => t.title)
        assert.doesNotMatch(String((await tags(s.session))[0]), /%/)
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!), [200, 200])
        assert.deepEqual((await tags(s.session)).slice(0, 3), BEST_TAGS)
        assert.doesNotMatch(String((await tags())[0]), /%/)
        // The song's playlist carries it on that level too.
        const song = catalog.songs.find((x) => x.charts.includes(target))!
        const levels = (await get<{ item: { levels: LevelItem[] } }>(`/sonolus/playlists/${encodeURIComponent(song.songKey)}`, s.session)).item.levels
        assert.deepEqual(levels.find((l) => l.name === target.name)!.tags.slice(0, 3).map((t) => t.title), BEST_TAGS)
    })
    it('lists your recent replays (a rejected one too) and everyone’s accepted ones', async () => {
        assert.deepEqual(await s.playTampered(), [200, 200])
        const signedIn = (await get<{ sections: Section[] }>('/sonolus/replays/info', s.session)).sections
        assert.deepEqual(signedIn.map((section) => [section.title, section.items.length]), [['#NEWEST:#SEPARATOR_SPACE:#SURROUND_PARENTHESES:#USER', 2], ['#NEWEST', 1]])
        assert.deepEqual(signedIn[0]!.items[0]!.tags.map((t) => t.title), ['#DISQUALIFIED'])
        assert.deepEqual(signedIn[1]!.items[0]!.tags.map((t) => t.title), BEST_TAGS)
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
        assert.deepEqual(signedIn[1]!.items[0]!.level.tags.slice(0, 3).map((t) => t.title), BEST_TAGS)
        assert.doesNotMatch(String(replay.level.tags[0]?.title), /%/)
        // Its files are served, as uploaded.
        const data = Buffer.from(await (await fetch(new URL(replay.data.url!, s.base()))).arrayBuffer())
        assert.equal(sha1(data), replay.data.hash)
        const details = await get<{ item: ReplayItem; description: string }>(`/sonolus/replays/${replay.name}`)
        const signedInDetails = await get<{ item: ReplayItem }>(`/sonolus/replays/${replay.name}`, s.session)
        assert.deepEqual(signedInDetails.item.level.tags.slice(0, 3).map((t) => t.title), BEST_TAGS)
        assert.equal(details.item.name, replay.name)
        // The judgment table: a row for each kind of note the chart has, all critical perfect here.
        const lines = details.description.split('\n')
        assert.match(lines[0]!, /^#CREATED:#SEPARATOR_COLON:##TIME_FULL:\d{13}$/)
        assert.ok(lines.includes(`#COMBO:#SEPARATOR_COLON:${DX_MAX / 3}`), lines.join('\n'))
        // A rejected one: kept, shown with why it does not rank.
        const rejected = await get<{ description: string }>(`/sonolus/replays/${signedIn[0]!.items[0]!.name}`, s.session)
        assert.match(rejected.description.split('\n')[1]!,/^#RANKING:#SEPARATOR_COLON:#DISQUALIFIED:#SEPARATOR_SPACE:#SURROUND_PARENTHESES:\S/)
        if (counts.tap) assert.ok(lines.includes(`##LOCALIZE:{"en":"Tap: ${counts.tap} | 0 | 0 | 0 | 0","ja":"タップ: ${counts.tap} | 0 | 0 | 0 | 0"}`), lines.join('\n'))
        if (counts.break)
            assert.deepEqual(lines.slice(-3), [`##LOCALIZE:{"en":"Break: ${counts.break} | 0 | 0 |","ja":"ブレイク: ${counts.break} | 0 | 0 |"}`, '##LOCALIZE:{"en":"   | 0 | 0 | 0 |","ja":"    | 0 | 0 | 0 |"}', '##LOCALIZE:{"en":"   | 0 | 0","ja":"    | 0 | 0"}'])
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
    it('refuses an upload file over 5 MB', async () => {
        const big = (files: Buffer[]) => void (files[0] = randomBytes(5 * 1024 * 1024 + 1))
        assert.deepEqual(await s.play(() => J.CRITICAL_PERFECT!, { forge: big }), [200, 413])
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
    const at = (path: string, session?: string) => fetch(new URL(path, s.base()), { headers: session ? { 'sonolus-session': session } : {} })
    const get = async <T,>(path: string, session?: string) => {
        const response = await at(path, session)
        assert.equal(response.status, 200, path)
        return (await response.json()) as T
    }
    const level = `/sonolus/levels/${target.name}`
    const boards = async (session?: string) => (await get<{ leaderboards: Board[] }>(level, session)).leaderboards
    const top = async (board: string, session?: string) => (await get<{ topRecords: Rec[] }>(`${level}/leaderboards/${board}`, session)).topRecords
    const list = (board: string, session?: string, page = 0) => get<{ pageCount: number; records: Rec[] }>(`${level}/leaderboards/${board}/records/list?page=${page}`, session)
    const rows = (records: Rec[]) => records.map((r) => `${r.rank} ${r.player}`)
    const PERFECT_SCORE = `AP+ ${BEST_TAGS[0]} ${BEST_TAGS[1]}`
    const oneMiss = (n: number) => (n === 0 ? J.MISS! : J.CRITICAL_PERFECT!)

    it('lists the open board before anyone has played, with no records', async () => {
        assert.deepEqual((await boards(s.session)).map((b) => b.name), ['ranking'])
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
        assert.deepEqual((await boards(s.session)).map((b) => b.name), ['ranking', 'ranking-user'])
        assert.deepEqual((await boards()).map((b) => b.name), ['ranking'])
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
            assert.deepEqual(listed.map((b) => b.name.replace(/\d+$/, 'N')), ['ranking', 'archived-N'])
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
        assert.deepEqual((await boards()).map((b) => b.name), ['ranking'])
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
        assert.deepEqual((await s.replays()).map((r) => r.achievement_units), [MAX, 0])
        assert.ok(s.lines.some((line) => /1 older replays deleted \(cap 1\)/.test(line)), s.lines.join('\n'))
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
        const configuration = (await s.db.query<{ configuration_key: string }>('select configuration_key from replays'))[0]!.configuration_key
        await until(async () => (await file(key!)).status === 302)
        assert.equal((await file(key!)).headers.get('location'), `https://files.example/replay/data/${key}`)
        assert.ok(await bucket.head(`replay/configuration/${configuration}`), 'never fetched, copied all the same')
        const { id } = (await s.db.query<{ id: string }>('select id from replays order by id'))[0]!
        const { item } = (await (await fetch(new URL(`/sonolus/replays/${replayItemName(Number(id))}`, s.base()))).json()) as { item: ReplayItem }
        assert.equal(item.data.url, `https://files.example/replay/data/${key}`)
        await until(async () => (await s.db.query('select 1 from resources where kind = $1 and resc_object is not null', ['replay_configuration'])).length === 1)
    })
    it('checks a play again from the bucket once its local copies are gone', async () => {
        const [key] = await dataKeys()
        const { deleted } = await dropLocalCopies({ db: s.db, store, bucket })
        assert.ok(deleted >= 2, `${deleted} local copies deleted`)
        assert.equal(await store.head(`replay/data/${key}`), null)
        const lines = await s.recheck(true)
        assert.ok(lines.some((l) => /\d+\.\d{4}% DX/.test(l)) && !lines.some((l) => /skipped/.test(l)), lines.join('\n'))
        assert.equal((await file(key!)).status, 302, 'still watchable')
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
        assert.deepEqual(texts.map((t) => t.en), [
            'Tap: 3 | 0 | 0 | 1 | 0',
            'Break: 2 | 0 | 0 |',
            '   | 0 | 0 | 1 |',
            '   | 0 | 1',
        ])
        assert.ok(texts[2]!.ja.startsWith(' '.repeat(4) + '|'))
    })
})
