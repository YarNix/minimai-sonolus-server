import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'

import type { ServiceUserProfile } from '@sonolus/core'

import { MODERATION_KINDS, createActivity, kindsVisibleTo } from '../src/admin/activity.js'
import { createCounters, writeDailyReport } from '../src/admin/report.js'
import { runCleanup } from '../src/results/retention.js'
import { MemoryStore } from '../src/storage/memoryStore.js'
import { Maintenance } from '../src/admin/maintenance.js'
import { openDatabase } from '../src/db/database.js'
import { activityById, countActivity, insertActivity, listActivity, trimActivity } from '../src/db/activity.js'
import { recordLevels } from '../src/db/levels.js'
import { DbSessions } from '../src/db/sessions.js'
import { simaiConverter } from '../src/converter/index.js'
import { createBuilders } from '../src/files/builders.js'
import { createApp } from '../src/sonolus/server.js'
import type { Status } from '../src/admin/status.js'
import { localized } from '../src/sonolus/text.js'
import { copyPack, ingestSample, migratedDatabase } from './support.js'

const setUp = async () => {
    const db = await migratedDatabase()
    await db.query(`insert into players (id, handle, name) values ('a', '1234', 'Admin'), ('m', '5678', 'Mod')`)
    return { db, activity: createActivity(db) }
}
const ADMIN = { id: 'a', name: 'Admin', handle: '1234' }
const MOD = { id: 'm', name: 'Mod', handle: '5678' }

describe('the activity log', () => {
    it('keeps a row per action, newest first, with who did it', async () => {
        const { db, activity } = await setUp()
        const hid = await activity.write({ actor: ADMIN, kind: 'song.hide', target: 'song-1', title: 'Admin#1234 hid song-1' })
        await activity.write({ actor: MOD, kind: 'player.ban', target: 'p', title: 'Mod#5678 banned p', detail: { reason: 'cheating' } })
        await activity.write({ actor: 'server', kind: 'server.start', title: 'Server started' })
        const rows = await listActivity(db, { limit: 10 })
        assert.deepEqual(
            rows.map((r) => [r.kind, r.actorKind, r.actorName ?? null]),
            [
                ['server.start', 'server', null],
                ['player.ban', 'admin', 'Mod'],
                ['song.hide', 'admin', 'Admin'],
            ],
        )
        const one = await activityById(db, hid!)
        assert.deepEqual(
            [one?.target, one?.title, one?.ok, one?.finishedAt instanceof Date],
            ['song-1', 'Admin#1234 hid song-1', undefined, true],
        )
        assert.deepEqual((await listActivity(db, { limit: 10 }))[1]!.detail, { reason: 'cheating' })
        await db.close()
    })
    it('filters by kind, by who (name or handle), and to failures only', async () => {
        const { db, activity } = await setUp()
        await activity.write({ actor: ADMIN, kind: 'song.edit', title: 'edit', ok: false })
        await activity.write({ actor: MOD, kind: 'replay.delete', title: 'delete' })
        await activity.write({ actor: 'schedule', kind: 'maintenance', title: 'run', ok: true })
        const titles = async (o: Parameters<typeof listActivity>[1]) => (await listActivity(db, o)).map((r) => r.title)
        assert.deepEqual(await titles({ limit: 10, kinds: MODERATION_KINDS }), ['delete'])
        assert.deepEqual(await titles({ limit: 10, actor: 'mod' }), ['delete'])
        assert.deepEqual(await titles({ limit: 10, actor: '1234' }), ['edit'])
        assert.deepEqual(await titles({ limit: 10, failedOnly: true }), ['edit'])
        assert.equal(await countActivity(db, { kinds: ['song.edit', 'maintenance'] }), 2)
        await db.close()
    })
    it('lets moderators see moderation only, and admins everything', () => {
        assert.deepEqual(kindsVisibleTo({ all: false, moderation: true }), MODERATION_KINDS)
        assert.equal(kindsVisibleTo({ all: true, moderation: true }), undefined)
        assert.deepEqual(kindsVisibleTo({ all: false, moderation: false }), [])
    })
    it('updates a running row as it goes, and finishes it', async () => {
        const { db, activity } = await setUp()
        const id = await activity.write({ actor: 'schedule', kind: 'maintenance', title: 'Maintenance' }, { running: true })
        assert.equal((await activityById(db, id!))?.finishedAt, undefined)
        await activity.update(id!, { summary: 'song data: 3 songs', detail: { log: ['one'] } })
        await activity.update(id!, { ok: true, finished: true })
        const row = await activityById(db, id!)
        assert.deepEqual(
            [row?.summary, row?.detail, row?.ok, row?.finishedAt instanceof Date],
            ['song data: 3 songs', { log: ['one'] }, true, true],
        )
        await db.close()
    })
    it('keeps a year, and maintenance log lines 90 days', async () => {
        const { db, activity } = await setUp()
        const old = await activity.write({ actor: 'server', kind: 'server.start', title: 'old' })
        const run = await activity.write({ actor: 'schedule', kind: 'maintenance', title: 'run', detail: { log: ['a'], summary: ['s'] } })
        await db.query(`update activity set at = now() - interval '400 days' where id = $1`, [old])
        await db.query(`update activity set at = now() - interval '100 days' where id = $1`, [run])
        assert.deepEqual(await trimActivity(db), { deleted: 1, trimmed: 1 })
        assert.equal(await activityById(db, old!), undefined)
        assert.deepEqual((await activityById(db, run!))?.detail, { summary: ['s'] })
        await db.close()
    })
    it('writes nothing, and fails nothing, without a database', async () => {
        const activity = createActivity(undefined)
        assert.equal(await activity.write({ actor: 'server', kind: 'server.start', title: 'x' }), undefined)
        await activity.update(1, { ok: true })
    })
})

describe('maintenance in the activity log', () => {
    it('is one row, written when it starts, updated with each step and its log, and finished with the outcome', async () => {
        const { db, activity } = await setUp()
        const m = new Maintenance(
            () => [
                { name: 'one', run: async (log) => (log('working'), 'done one') },
                { name: 'two', run: async () => 'done two' },
            ],
            { onLog: () => undefined, activity },
        )
        assert.equal(m.start('admin 1234', ADMIN), true)
        await m.running
        const [row] = await listActivity(db, { limit: 10 })
        assert.deepEqual([row?.kind, row?.actorName, row?.ok, row?.summary], ['maintenance', 'Admin', true, 'one: done one\ntwo: done two'])
        assert.ok((row!.detail.log as string[]).includes('working'))
        assert.ok(row?.finishedAt)
        const failing = new Maintenance(() => [{ name: 'bad', run: async () => Promise.reject(new Error('Drive down')) }], {
            onLog: () => undefined,
            activity,
        })
        failing.start('schedule')
        await failing.running
        const [failed] = await listActivity(db, { limit: 1 })
        assert.deepEqual([failed?.actorKind, failed?.ok, failed?.title], ['schedule', false, 'Maintenance failed at bad: Drive down'])
        await db.close()
    })
})

const profile = (id: string, handle: string) =>
    ({
        id,
        handle,
        name: handle,
        avatarType: '',
        avatarForegroundType: '',
        avatarForegroundColor: '',
        avatarBackgroundType: '',
        avatarBackgroundColor: '',
        bannerType: '',
        aboutMe: '',
        favorites: [],
    }) as unknown as ServiceUserProfile

describe('the activity log in the app', () => {
    let db: Awaited<ReturnType<typeof openDatabase>>
    let base: () => string
    let close: () => void
    const [ADMIN_ID, MOD_ID, PLAYER_ID] = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)]
    let admin: string
    let mod: string
    let player: string
    let sessions: DbSessions
    const sample = { catalog: undefined as unknown as Awaited<ReturnType<typeof ingestSample>>['catalog'] }
    /** What the catalog admin reports as staged: set by a test to show the #SERVER badge. */
    let staged: { runId: string; builtAt: string; diff: never; guards: [] } | undefined

    before(async () => {
        const ingested = await ingestSample()
        sample.catalog = ingested.catalog
        db = await migratedDatabase()
        await recordLevels(db, ingested.catalog)
        sessions = new DbSessions(db)
        admin = (await sessions.create(profile(ADMIN_ID, 'admin'))).session
        mod = (await sessions.create(profile(MOD_ID, 'mod'))).session
        player = (await sessions.create(profile(PLAYER_ID, 'player'))).session
        await db.query(`update players set roles = array['admin'] where id = $1`, [ADMIN_ID])
        await db.query(`update players set roles = array['moderator'] where id = $1`, [MOD_ID])
        const activity = createActivity(db)
        const { app } = createApp({
            config: { address: 'http://localhost', packDir: await copyPack() },
            catalog: ingested.catalog,
            store: ingested.store,
            builders: createBuilders(ingested.sources, simaiConverter),
            sessions,
            results: { db, mode: 'log', log: () => undefined },
            admin: {
                sessions,
                adminIds: new Set(),
                maintenance: new Maintenance(() => []),
                reloadCatalog: async () => 0,
                log: () => undefined,
                catalog: { staged: async () => staged, applied: async () => [], discard: async () => void (staged = undefined) },
            },
            hiddenSongs: new Set(),
            posts: [],
            activity,
            // The status post only needs an item here: no test opens it.
            status: { current: () => undefined, report: async () => undefined } as unknown as Status,
        })
        const server = app.listen(0)
        base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        close = () => server.close()
    })
    after(async () => (close(), await db.close()))

    type User = { name: string; title: string; handle?: string; tags: unknown[]; source?: string }
    type Item = { name: string; title: string; author: string; authorUser?: User; tags: { title: string }[] }
    type Section = { title: string; itemType?: string; items: Item[]; searchValues?: string }
    const request = (path: string, session?: string, body?: string) =>
        fetch(`${base()}${path}`, {
            ...(body ? { method: 'POST', body } : {}),
            headers: { ...(session ? { 'sonolus-session': session } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
        })
    const get = async <T>(path: string, session?: string) => {
        const response = await request(path, session)
        assert.equal(response.status, 200, path)
        return (await response.json()) as T
    }
    const submit = (path: string, values: string, session: string) => request(`${path}/submit`, session, JSON.stringify({ values }))
    const kinds = async () => (await listActivity(db, { limit: 50 })).map((r) => r.kind)
    type Button = { type: string; title?: string; icon?: string; itemName?: string; infoType?: string; badgeCount?: number }
    const buttons = async (session?: string) => (await get<{ buttons: Button[] }>('/sonolus/info', session)).buttons
    const logButton = async (session?: string) => (await buttons(session)).find((b) => b.infoType === 'log')
    /** The admin screens' buttons: those that open one post or a page of their own. */
    const adminButtons = async (session?: string) => (await buttons(session)).filter((b) => b.itemName || b.infoType)
    type Info = { searches: { type: string }[]; sections: Section[] }
    const logPage = (session?: string) => get<Info>('/sonolus/posts/info?type=log', session)
    const logged = async (session: string) => (await logPage(session)).sections

    it("writes a row for each admin's and moderator's action, with who did it", async () => {
        const level = sample.catalog.songs[0]!.charts[0]!.name
        assert.equal((await submit(`/sonolus/levels/${level}`, 'type=hide', admin)).status, 200)
        assert.equal((await request('/sonolus/posts/create', admin, JSON.stringify({ values: 'type=post&title=Hello' }))).status, 200)
        assert.equal((await submit(`/sonolus/users/${PLAYER_ID}`, 'type=ban&duration=day&reason=cheating', mod)).status, 200)
        assert.equal((await submit(`/sonolus/users/${PLAYER_ID}`, 'type=unban', mod)).status, 200)
        assert.deepEqual(await kinds(), ['player.unban', 'player.ban', 'post.create', 'song.hide'])
        player = (await sessions.create(profile(PLAYER_ID, 'player'))).session
        const [, ban] = await listActivity(db, { limit: 50 })
        assert.deepEqual([ban?.actorName, ban?.target, ban?.detail.reason], ['mod', PLAYER_ID, 'cheating'])
    })
    it('gives moderators and admins the #LOG button, opening the log page, and nobody else', async () => {
        const button = await logButton(mod)
        assert.deepEqual([button?.title, button?.icon, button?.infoType, button?.itemName], ['#LOG', 'book', 'log', undefined])
        assert.ok(await logButton(admin))
        assert.equal(await logButton(player), undefined)
        assert.equal(await logButton(), undefined)
    })
    it('puts #SERVER, #STATUS and #LOG on the home screen, in that order, for an admin', async () => {
        assert.deepEqual(
            (await adminButtons(admin)).map((b) => [b.title, b.icon, b.itemName ?? b.infoType]),
            [
                ['#SERVER', 'customServer', 'maintenance'],
                ['#STATUS', 'heart', 'status'],
                ['#LOG', 'book', 'log'],
            ],
        )
    })
    it('gives a moderator #STATUS and #LOG, and a player none', async () => {
        assert.deepEqual(
            (await adminButtons(mod)).map((b) => b.title),
            ['#STATUS', '#LOG'],
        )
        assert.deepEqual(await adminButtons(player), [])
        assert.deepEqual(await adminButtons(), [])
    })
    it('badges #SERVER while a catalog is staged', async () => {
        const server = async () => (await adminButtons(admin)).find((b) => b.title === '#SERVER')
        assert.equal((await server())?.badgeCount, undefined)
        staged = { runId: 'r1', builtAt: '2026-12-19T00:00:00Z', diff: undefined as never, guards: [] }
        assert.equal((await server())?.badgeCount, 1)
        staged = undefined
        assert.equal((await server())?.badgeCount, undefined)
    })
    it('opens the log page with the Activity search, and nothing for a player or a signed-out one', async () => {
        const page = await logPage(admin)
        assert.deepEqual(
            page.searches.map((x) => x.type),
            ['activity'],
        )
        assert.deepEqual(
            page.sections.map((x) => [x.title, x.searchValues]),
            [['#NEWEST', 'type=activity']],
        )
        for (const session of [player, undefined]) assert.deepEqual(await logPage(session), { searches: [], sections: [] })
    })
    it('lists no Admin section and no Activity search on Posts, and the old log post is gone', async () => {
        for (const session of [admin, mod]) {
            const posts = await get<Info>('/sonolus/posts/info', session)
            assert.deepEqual(
                posts.sections.filter((x) => (x.title as unknown) === 'Admin' || JSON.stringify(x.title).includes('Admin')),
                [],
            )
            assert.ok(!posts.searches.some((x) => x.type === 'activity'))
        }
        assert.equal((await request('/sonolus/posts/log', admin)).status, 404)
    })
    it('lists in the log what each may read: moderation for moderators, everything for admins', async () => {
        const titles = (sections: Section[]) => sections[0]!.items.map((i) => i.title)
        assert.equal((await logged(admin))[0]!.items.length, 4)
        const modView = await logged(mod)
        assert.equal(modView[0]!.items.length, 2)
        assert.ok(
            titles(modView).every((t) => /#BANNED|Unbanned/.test(t)),
            JSON.stringify(titles(modView)),
        )
        assert.equal(modView[0]!.searchValues, 'type=activity')
    })
    it('opens an activity post for those who may read its kind, with its details; others get a 404', async () => {
        const [unban, ban, , hide] = await listActivity(db, { limit: 50 })
        const post = await get<{ item: Item; description: string }>(`/sonolus/posts/log-${ban!.id}`, mod)
        assert.equal(post.item.author, 'mod#mod')
        // Its author links to the moderator's profile; a row no player did links to none.
        const { source: _, ...authorUser } = post.item.authorUser ?? ({} as User)
        assert.deepEqual(authorUser, { name: MOD_ID, title: 'mod#mod', handle: 'mod', tags: [] })
        const scheduled = await insertActivity(db, { actorKind: 'schedule', kind: 'maintenance', title: 'Scheduled run' })
        assert.equal((await get<{ item: Item }>(`/sonolus/posts/log-${scheduled}`, admin)).item.authorUser, undefined)
        assert.match(post.description, /cheating/)
        assert.ok(unban)
        assert.equal((await request(`/sonolus/posts/log-${hide!.id}`, mod)).status, 404, 'not moderation')
        assert.equal((await request(`/sonolus/posts/log-${hide!.id}`, admin)).status, 200)
        assert.equal((await request(`/sonolus/posts/log-${ban!.id}`, player)).status, 404)
    })
    it('finds rows with the Activity search: by group, by who, failures only', async () => {
        const find = async (query: string, session = admin) =>
            (await get<{ items: Item[] }>(`/sonolus/posts/list?type=activity&${query}`, session)).items.map((i) => i.title)
        assert.equal((await find('group=posts')).length, 1)
        assert.equal((await find('group=songs,posts')).length, 2)
        assert.equal((await find('who=mod')).length, 2)
        assert.deepEqual(await find('failed=1'), [])
        assert.equal((await find('group=songs', mod)).length, 0, 'moderators: moderation only')
        assert.deepEqual(await find('', player), [])
        assert.deepEqual(
            (await logPage(mod)).searches.map((x) => x.type),
            ['activity'],
        )
        assert.deepEqual((await logPage(player)).searches, [])
    })
    it('keeps what a post edit changed: the old body beside the new, and Marked as new; the description shows a line diff', async () => {
        const created = await request('/sonolus/posts/create', admin, JSON.stringify({ values: 'type=post&title=Diffed&body=one%0Atwo' }))
        const name = ((await created.json()) as { shouldNavigateToItem: string }).shouldNavigateToItem
        assert.equal((await submit(`/sonolus/posts/${name}`, 'type=edit&body=one%0Athree&markAsNew=1', admin)).status, 200)
        const [edited] = await listActivity(db, { kinds: ['post.update'], limit: 1 })
        assert.deepEqual([edited?.detail.bodyBefore, edited?.detail.body, edited?.detail.markAsNew], ['one\ntwo', 'one\nthree', true])
        const post = await get<{ item: Item; description: string }>(`/sonolus/posts/log-${edited!.id}`, admin)
        assert.ok(post.description.includes('- two\n+ three'), post.description)
    })
    it("keeps the song's title for a hide, and the player's name for a ban", async () => {
        const [hide] = await listActivity(db, { kinds: ['song.hide'], limit: 1 })
        assert.equal(hide?.detail.songTitle, sample.catalog.songs[0]!.title)
        const [ban] = await listActivity(db, { kinds: ['player.ban'], limit: 1 })
        assert.equal(ban?.detail.playerName, 'player#player')
    })

    /** A log row's sections, as an admin (or `session`) opens it. */
    const sectionsOf = async (id: number, session = admin) =>
        (await get<{ sections: Section[] }>(`/sonolus/posts/log-${id}`, session)).sections
    const shape = (sections: Section[]) => sections.map((x) => [x.title, x.itemType, x.items.map((i) => i.name)])
    const row = (kind: string, target: string | undefined, detail: Record<string, unknown> = {}) =>
        insertActivity(db, { actorKind: 'admin', actorId: ADMIN_ID, kind, ...(target ? { target } : {}), title: kind, detail })
    const en = (text: string) => localized({ en: text })

    it('opens the post a post entry changed, and nothing once the post is gone', async () => {
        const created = await request('/sonolus/posts/create', admin, JSON.stringify({ values: 'type=post&title=Linked' }))
        const name = ((await created.json()) as { shouldNavigateToItem: string }).shouldNavigateToItem
        const [create] = await listActivity(db, { kinds: ['post.create'], limit: 1 })
        assert.deepEqual(shape(await sectionsOf(create!.id)), [['#POST', 'post', [name]]])
        assert.equal((await submit(`/sonolus/posts/${name}`, 'type=delete', admin)).status, 200)
        assert.deepEqual(await sectionsOf(create!.id), [])
        const [deleted] = await listActivity(db, { kinds: ['post.delete'], limit: 1 })
        assert.deepEqual(await sectionsOf(deleted!.id), [])
    })
    it("opens a song entry's song, a hidden one tagged for staff", async () => {
        const song = sample.catalog.songs[0]!
        const [hide] = await listActivity(db, { kinds: ['song.hide'], limit: 1 })
        const sections = await sectionsOf(hide!.id)
        assert.deepEqual(shape(sections), [[en('Song'), 'playlist', [song.songKey]]])
        assert.ok(sections[0]!.items[0]!.tags.length > 0)
    })
    it("opens a board entry's level, and a refused edit's level", async () => {
        const level = sample.catalog.songs[1]!.charts[0]!.name
        assert.deepEqual(shape(await sectionsOf(await row('board.archive', level, { board: 1 }))), [['#LEVEL', 'level', [level]]])
        assert.deepEqual(shape(await sectionsOf(await row('level.data', level))), [['#LEVEL', 'level', [level]]])
    })
    it("opens a ban's player, for a moderator too", async () => {
        const [ban] = await listActivity(db, { kinds: ['player.ban'], limit: 1 })
        assert.deepEqual(shape(await sectionsOf(ban!.id, mod)), [['#PLAYER', 'user', [PLAYER_ID]]])
    })
    it("opens a removed record's player and level, and an old row's player only", async () => {
        const level = sample.catalog.songs[1]!.charts[0]!.name
        assert.deepEqual(shape(await sectionsOf(await row('record.remove', PLAYER_ID, { board: 1, level }))), [
            ['#PLAYER', 'user', [PLAYER_ID]],
            ['#LEVEL', 'level', [level]],
        ])
        assert.deepEqual(shape(await sectionsOf(await row('record.remove', PLAYER_ID, { board: 1 }))), [['#PLAYER', 'user', [PLAYER_ID]]])
    })
    it('leaves out a section whose thing is gone: a replay that no longer exists, a level no longer served', async () => {
        assert.deepEqual(shape(await sectionsOf(await row('replay.delete', '999999', { player: PLAYER_ID }), mod)), [
            ['#PLAYER', 'user', [PLAYER_ID]],
        ])
        assert.deepEqual(await sectionsOf(await row('board.reopen', 'not-a-level', { board: 2 })), [])
    })
    it("shows a catalog run's levels in sections, five each, in order, linked to the whole list", async () => {
        const served = sample.catalog.songs.flatMap((song) => song.charts.map((chart) => ({ song, chart })))
        const ref = ({ song, chart }: (typeof served)[number]) => ({
            name: chart.name,
            title: song.title,
            artist: song.artist,
            difficulty: 'Master',
            level: chart.level,
        })
        const gone = (n: number) => ({ name: `gone-${n}`, title: `Gone ${n}`, artist: 'A', difficulty: 'Expert', level: '9' })
        const id = await row('catalog.apply', undefined, {
            runId: 'r',
            levels: { added: [...served.slice(0, 5).map(ref), gone(1), gone(2)], removed: [gone(3)], archived: [ref(served[0]!)] },
        })
        const sections = await sectionsOf(id)
        assert.deepEqual(
            sections.map((x) => [x.title, x.itemType, x.items.length]),
            [
                [en('New levels'), 'level', 5],
                [en('Removed levels'), 'level', 1],
                [en('Archived boards'), 'level', 1],
            ],
        )
        assert.deepEqual(
            sections.map((x) => new URLSearchParams(x.searchValues).get('list')),
            ['added', 'removed', 'archived'],
        )
        assert.ok(sections.every((x) => new URLSearchParams(x.searchValues).get('type') === 'catalogRun'))
        assert.ok(sections.every((x) => new URLSearchParams(x.searchValues).get('log') === String(id)))
        const removed = sections[1]!.items[0]!
        assert.deepEqual([removed.name, removed.title], ['gone-3', 'Gone 3'])
        assert.ok(removed.tags.some((t) => t.title === en('Removed')))
        assert.deepEqual(await sectionsOf(await row('catalog.apply', undefined, { runId: 'old', archived: ['x'], reopened: [] })), [])
    })
})

describe('the nightly cleanup and the daily report in the activity log', () => {
    it('writes a replay.purge row when deleted replays are purged, and trims the log', async () => {
        const { db, activity } = await setUp()
        await db.query(`insert into songs (song_key, folder_id) values ('s', 'f')`)
        await db.query(
            `insert into resources (key, kind, source, size, sha1) values ('level', 'level_data', 'drive', 1, 'l'), ('d', 'replay_data', 'upload', 1, 'd'), ('c', 'replay_configuration', 'upload', 1, 'c')`,
        )
        await db.query(`insert into levels (name, song_key, slot, inote, data_key) values ('a', 's', 4, 5, 'level')`)
        const [board] = await db.query<{ id: string }>(
            `insert into leaderboards (level_name, notes_hash, score_rules, notes) values ('a', 'n', 'r', '{}') returning id`,
        )
        await db.query(
            `insert into replays (player_id, leaderboard_id, level_data_key, data_key, configuration_key, accepted, deleted_at, deleted_by)
             values ('a', $1, 'level', 'd', 'c', true, now() - interval '31 days', 'm')`,
            [board!.id],
        )
        const old = await activity.write({ actor: 'server', kind: 'server.start', title: 'old' })
        await db.query(`update activity set at = now() - interval '400 days' where id = $1`, [old])
        await runCleanup({ db, store: new MemoryStore(), retention: { cap: 25, maxAgeDays: 30, protectTop: 50 }, activity })
        const rows = await listActivity(db, { limit: 10 })
        assert.deepEqual(
            rows.map((r) => [r.kind, r.actorKind, r.title]),
            [['replay.purge', 'server', '1 deleted replays purged']],
        )
        await db.close()
    })
    it('writes one report a day: plays, new players, errors and build failures, a quiet day too', async () => {
        const { db, activity } = await setUp()
        const counters = createCounters()
        counters.response(500)
        counters.response(404)
        counters.response(404)
        counters.buildFailed()
        await writeDailyReport({ db, activity, counters, since: new Date(Date.now() - 86_400_000) })
        const [report] = await listActivity(db, { limit: 1 })
        assert.equal(report?.kind, 'report.daily')
        assert.equal(report?.title, 'Daily report: 0 plays, 2 new players, 1 server errors')
        assert.deepEqual(report?.detail, { accepted: 0, rejected: 0, newPlayers: 2, responses5xx: 1, responses4xx: 2, buildFailures: 1 })
        await writeDailyReport({ db, activity, counters, since: new Date() })
        const [quiet] = await listActivity(db, { limit: 1 })
        assert.equal(quiet?.title, 'Daily report: 0 plays, 0 new players, 0 server errors', 'counters start again each day')
        await db.close()
    })
})
