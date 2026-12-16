import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'

import type { LevelItem, ServiceUserProfile } from '@sonolus/core'

import { Maintenance } from '../src/admin/maintenance.js'
import type { Catalog } from '../src/catalog/schema.js'
import { simaiConverter } from '../src/converter/index.js'
import { openDatabase } from '../src/db/database.js'
import { hiddenSongs, recordLevels } from '../src/db/levels.js'
import { DbSessions } from '../src/db/sessions.js'
import { createBuilders } from '../src/files/builders.js'
import { createApp } from '../src/sonolus/server.js'
import { copyPack, ingestSample, migratedDatabase } from './support.js'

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

const sample = await ingestSample()
/** The sample catalog with one level that doesn't build. */
const catalog: Catalog = structuredClone(sample.catalog)
const plain = catalog.songs.find((s) => s.songKey.startsWith('plain-song'))!
const other = catalog.songs.find((s) => s.songKey.startsWith('ogu'))!
const broken = other.charts.at(-1)!
broken.unbuildable = 'unknown archetype'
/** A served level whose note counts differ from the official ones. */
const differing = plain.charts[1]!
differing.notesDiff = { tap: -1, break: 2 }

type Tagged = { name: string; tags: { title: string }[] }
type Form = { type: string; title: string; options: { query: string; type: string; values?: { name: string }[] }[] }
type List = { pageCount: number; items: Tagged[]; searches: Form[] }
type Details = { item: Tagged; description: string; actions: { type: string }[] }

describe('hiding songs, the #MISCELLANEOUS and Hidden searches', () => {
    let db: Awaited<ReturnType<typeof openDatabase>>
    let base: () => string
    let close: () => void
    let admin: string
    let player: string
    let moderator: string
    const logged: string[] = []
    /** Session lookups, counted: each request should resolve its session once. */
    let lookups = 0

    before(async () => {
        db = await migratedDatabase()
        await recordLevels(db, catalog)
        const stored = new DbSessions(db)
        const sessions = { create: stored.create.bind(stored), user: (session: string | undefined) => (lookups++, stored.user(session)) }
        admin = (await sessions.create(profile('a'.repeat(64), 'admin'))).session
        player = (await sessions.create(profile('b'.repeat(64), 'player'))).session
        moderator = (await sessions.create(profile('c'.repeat(64), 'moderator'))).session
        await db.query('update players set roles = $1 where id = $2', [['moderator'], 'c'.repeat(64)])
        const { app } = createApp({
            config: { address: 'http://localhost', packDir: await copyPack() },
            catalog,
            store: sample.store,
            builders: createBuilders(sample.sources, simaiConverter),
            sessions,
            results: { db, mode: 'log', log: () => undefined },
            admin: {
                sessions,
                adminIds: new Set(['a'.repeat(64)]),
                maintenance: new Maintenance(() => []),
                reloadCatalog: async () => 0,
                log: (l) => logged.push(l),
            },
            hiddenSongs: await hiddenSongs(db),
        })
        const server = app.listen(0)
        base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        close = () => server.close()
    })
    after(async () => (close(), await db.close()))

    const request = (path: string, session?: string) =>
        fetch(`${base()}${path}`, { headers: session ? { 'sonolus-session': session } : {} })
    const status = async (path: string, session?: string) => (await request(path, session)).status
    const json = async <T>(path: string, session?: string) => (await (await request(path, session)).json()) as T
    const act = (level: string, type: string, session?: string) =>
        fetch(`${base()}/sonolus/levels/${level}/submit`, {
            method: 'POST',
            headers: { ...(session ? { 'sonolus-session': session } : {}), 'content-type': 'application/json' },
            body: JSON.stringify({ values: `type=${type}` }),
        }).then((r) => r.status)
    const names = (list: { items: Tagged[] }) => list.items.map((i) => i.name)
    const tagsOf = (item: Tagged) => item.tags.map((t) => t.title).filter((t) => /Hidden|Unbuildable|Notes Diff/.test(t))
    /** The levels the #MISCELLANEOUS search lists for these kinds (none: every kind). */
    const problems = (kinds: string[], session?: string) =>
        json<List>(`/sonolus/levels/list?type=problems${kinds.length ? `&kind=${kinds.join(',')}` : ''}`, session)
    const allLevels = async (session?: string) => {
        const first = await json<List>('/sonolus/levels/list?type=search&sort=title', session)
        const rest = await Promise.all(
            Array.from({ length: first.pageCount - 1 }, (_, i) =>
                json<List>(`/sonolus/levels/list?type=search&sort=title&page=${i + 1}`, session),
            ),
        )
        return [first, ...rest].flatMap(names)
    }
    /** A play submitted for a level (the app sends the level item without URLs); only the status matters here. */
    const submitPlay = async (level: LevelItem, session: string) =>
        (
            await fetch(`${base()}/sonolus/levels/result/submit`, {
                method: 'POST',
                headers: { 'sonolus-session': session, 'content-type': 'application/json' },
                body: JSON.stringify({
                    replay: {
                        name: 'local-1',
                        version: 1,
                        title: '',
                        subtitle: '',
                        author: '',
                        tags: [],
                        level,
                        data: { hash: 'a'.repeat(40), url: '' },
                        configuration: { hash: 'b'.repeat(40), url: '' },
                    },
                    values: 'type=replay',
                }),
            })
        ).status

    it("shows the levels' #MISCELLANEOUS search and the playlists' Hidden search to admins and moderators only", async () => {
        for (const session of [admin, moderator]) {
            const levelForms = (await json<List>('/sonolus/levels/info', session)).searches
            const misc = levelForms.find((s) => s.type === 'problems')!
            assert.equal(misc.title, '#MISCELLANEOUS')
            assert.deepEqual(
                misc.options.map((o) => [o.query, o.type, o.values?.map((v) => v.name)]),
                [['kind', 'multi', ['hidden', 'unbuildable', 'notesDiff']]],
            )
            assert.equal(
                levelForms.some((s) => s.type === 'hidden'),
                false,
                'levels: no separate Hidden search',
            )
            assert.ok((await json<List>('/sonolus/playlists/info', session)).searches.some((s) => s.type === 'hidden'))
        }
        for (const session of [player, undefined]) {
            assert.equal(
                (await json<List>('/sonolus/levels/info', session)).searches.some((s) => s.type === 'problems'),
                false,
            )
            assert.equal(
                (await json<List>('/sonolus/playlists/info', session)).searches.some((s) => s.type === 'hidden'),
                false,
            )
        }
    })
    it('lists the levels with each problem, tagged, and nothing for anyone else asking by hand', async () => {
        assert.deepEqual(names(await problems([], admin)).sort(), [broken.name, differing.name].sort(), 'no kind chosen: every kind')
        const unbuildable = await problems(['unbuildable'], admin)
        assert.deepEqual(names(unbuildable), [broken.name])
        assert.deepEqual(tagsOf(unbuildable.items[0]!), ['Unbuildable'])
        const differs = await problems(['notesDiff'], moderator)
        assert.deepEqual(names(differs), [differing.name])
        assert.deepEqual(tagsOf(differs.items[0]!), ['Notes Diff'])
        assert.deepEqual(names(await problems(['hidden'], admin)), [])
        assert.deepEqual(names(await problems(['unbuildable', 'notesDiff'], admin)).sort(), [broken.name, differing.name].sort())
        assert.deepEqual((await problems([], player)).items, [])
        assert.deepEqual((await problems([])).items, [])
        assert.deepEqual(names(await json<List>('/sonolus/playlists/list?type=hidden', moderator)), [other.songKey])
        assert.deepEqual((await json<List>('/sonolus/playlists/list?type=hidden', player)).items, [])
        assert.equal(await status(`/sonolus/levels/${broken.name}`, player), 404, 'not served')
        assert.equal(await status(`/sonolus/levels/${broken.name}`, admin), 200, 'opens for an admin')
        assert.equal(await status(`/sonolus/levels/${broken.name}`, moderator), 200, 'and a moderator')
        assert.equal(await status(`/sonolus/playlists/${other.songKey}`, moderator), 200)
    })
    it('tells admins and moderators why a level is listed, and only them; a moderator gets no actions for it', async () => {
        const unbuildable = await json<Details>(`/sonolus/levels/${broken.name}`, moderator)
        assert.ok(unbuildable.description.split('\n').includes('Unbuildable: unknown archetype'), unbuildable.description)
        assert.deepEqual(unbuildable.actions, [])
        for (const session of [admin, moderator]) {
            const differs = await json<Details>(`/sonolus/levels/${differing.name}`, session)
            assert.ok(differs.description.split('\n').includes('Notes diff: tap -1, break +2'), differs.description)
            assert.deepEqual(tagsOf(differs.item), ['Notes Diff'])
        }
        const played = await json<Details>(`/sonolus/levels/${differing.name}`, player)
        assert.equal(played.description.includes('Notes diff'), false)
        assert.deepEqual(tagsOf(played.item), [])
    })
    it("looks each request's session up once", async () => {
        for (const path of [
            `/sonolus/levels/${broken.name}`,
            `/sonolus/levels/${differing.name}`,
            '/sonolus/levels/list?type=problems',
            `/sonolus/playlists/${other.songKey}`,
            '/sonolus/info',
        ]) {
            lookups = 0
            assert.equal(await status(path, admin), 200, path)
            assert.equal(lookups, 1, path)
        }
    })
    it('refuses hide and show to anyone but an admin', async () => {
        const level = plain.charts[0]!.name
        assert.equal(await act(level, 'hide'), 401, 'signed out: sign in')
        assert.equal(await act(level, 'hide', player), 404)
        assert.equal(await act(level, 'delete', admin), 400)
        const details = await json<{ actions: { type: string }[] }>(`/sonolus/levels/${level}`, player)
        assert.deepEqual(details.actions, [], 'no actions for a player')
        assert.deepEqual(
            (await json<{ actions: { type: string }[] }>(`/sonolus/levels/${level}`, admin)).actions.map((a) => a.type),
            ['hide', 'edit', 'reingest'],
        )
    })
    it('hides every level of a song: gone from lists, search and details, plays refused; admins find it tagged', async () => {
        const level = plain.charts[0]!.name
        const item = (await json<{ item: LevelItem }>(`/sonolus/levels/${level}`, admin)).item
        const listed = await allLevels(player)
        assert.ok(listed.includes(level))
        assert.equal(await act(level, 'hide', admin), 200)
        assert.deepEqual(logged, [`admin#admin hid ${plain.songKey}`])

        const left = await allLevels(player)
        assert.equal(left.length, listed.length - plain.charts.length)
        assert.equal(
            plain.charts.some((c) => left.includes(c.name)),
            false,
        )
        assert.equal((await json<List>(`/sonolus/levels/list?type=search&keywords=Plain`, player)).items.length, 0, 'not searchable')
        assert.equal(await status(`/sonolus/levels/${level}`, player), 404)
        assert.equal(await status(`/sonolus/playlists/${plain.songKey}`, player), 404)
        // The levels screen hid it; the playlists screen must see the same state.
        const playlists = await json<List>(`/sonolus/playlists/list?type=search&keywords=Plain`, player)
        assert.deepEqual(names(playlists), [], 'gone from the playlists list too')
        assert.equal(await submitPlay(item, player), 400, 'a play is refused')

        const hiddenLevels = await problems(['hidden'], admin)
        assert.deepEqual(names(hiddenLevels).sort(), plain.charts.map((c) => c.name).sort())
        const tagged = hiddenLevels.items.find((i) => i.name === level)!
        assert.deepEqual(tagsOf(tagged), ['Hidden'])
        const details = await json<{ actions: { type: string }[] }>(`/sonolus/levels/${level}`, admin)
        assert.deepEqual(
            details.actions.map((a) => a.type),
            ['show', 'edit'],
        )
        assert.equal(await status(`/sonolus/playlists/${plain.songKey}`, admin), 200)
        assert.deepEqual([...(await hiddenSongs(db))], [plain.songKey], 'kept in the database')
    })
    it('shows it again', async () => {
        const level = plain.charts[0]!.name
        const item = (await json<{ item: LevelItem }>(`/sonolus/levels/${level}`, admin)).item
        assert.equal(await act(level, 'show', admin), 200)
        assert.ok((await allLevels(player)).includes(level))
        assert.equal(await status(`/sonolus/levels/${level}`, player), 200)
        assert.equal(await submitPlay(item, player), 200, 'plays are taken again')
        assert.deepEqual(names(await problems(['hidden'], admin)), [])
        assert.equal((await hiddenSongs(db)).size, 0)
    })
})
