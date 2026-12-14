import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'

import type { LevelItem, ServiceUserProfile } from '@sonolus/core'

import { Maintenance } from '../src/admin/maintenance.js'
import type { Catalog } from '../src/catalog/schema.js'
import { simaiConverter } from '../src/converter/index.js'
import { openDatabase } from '../src/db/database.js'
import { hiddenSongs, recordLevels } from '../src/db/levels.js'
import { migrate } from '../src/db/migrations.js'
import { DbSessions } from '../src/db/sessions.js'
import { createBuilders } from '../src/files/builders.js'
import { createApp } from '../src/sonolus/server.js'
import { copyPack, ingestSample } from './support.js'

const profile = (id: string, handle: string) =>
    ({ id, handle, name: handle, avatarType: '', avatarForegroundType: '', avatarForegroundColor: '', avatarBackgroundType: '', avatarBackgroundColor: '', bannerType: '', aboutMe: '', favorites: [] }) as unknown as ServiceUserProfile

const sample = await ingestSample()
/** The sample catalog with one level that doesn't build. */
const catalog: Catalog = structuredClone(sample.catalog)
const plain = catalog.songs.find((s) => s.songKey.startsWith('plain-song'))!
const other = catalog.songs.find((s) => s.songKey.startsWith('ogu'))!
const broken = other.charts.at(-1)!
broken.unbuildable = 'unknown archetype'

type Tagged = { name: string; tags: { title: string }[] }
type List = { pageCount: number; items: Tagged[]; searches: { type: string }[] }

describe('hiding songs, and the Hidden search', () => {
    let db: Awaited<ReturnType<typeof openDatabase>>
    let base: () => string
    let close: () => void
    let admin: string
    let player: string
    const logged: string[] = []

    before(async () => {
        db = await openDatabase('pglite:memory')
        await migrate(db)
        await recordLevels(db, catalog)
        const sessions = new DbSessions(db)
        admin = (await sessions.create(profile('a'.repeat(64), 'admin'))).session
        player = (await sessions.create(profile('b'.repeat(64), 'player'))).session
        const { app } = createApp({
            config: { address: 'http://localhost', packDir: await copyPack() },
            catalog,
            store: sample.store,
            builders: createBuilders(sample.sources, simaiConverter),
            sessions,
            results: { db, mode: 'log', log: () => undefined },
            admin: { sessions, adminIds: new Set(['a'.repeat(64)]), maintenance: new Maintenance(() => []), reloadCatalog: async () => 0, log: (l) => logged.push(l) },
            hiddenSongs: await hiddenSongs(db),
        })
        const server = app.listen(0)
        base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        close = () => server.close()
    })
    after(async () => (close(), await db.close()))

    const request = (path: string, session?: string) => fetch(`${base()}${path}`, { headers: session ? { 'sonolus-session': session } : {} })
    const status = async (path: string, session?: string) => (await request(path, session)).status
    const json = async <T,>(path: string, session?: string) => (await (await request(path, session)).json()) as T
    const act = (level: string, type: string, session?: string) =>
        fetch(`${base()}/sonolus/levels/${level}/submit`, {
            method: 'POST',
            headers: { ...(session ? { 'sonolus-session': session } : {}), 'content-type': 'application/json' },
            body: JSON.stringify({ values: `type=${type}` }),
        }).then((r) => r.status)
    const names = (list: { items: Tagged[] }) => list.items.map((i) => i.name)
    const tagsOf = (item: Tagged) => item.tags.map((t) => t.title).filter((t) => /Hidden|Unbuildable/.test(t))
    const allLevels = async (session?: string) => {
        const first = (await json<List>('/sonolus/levels/list?type=search&sort=title', session))
        const rest = await Promise.all(
            Array.from({ length: first.pageCount - 1 }, (_, i) => json<List>(`/sonolus/levels/list?type=search&sort=title&page=${i + 1}`, session)),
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
                    replay: { name: 'local-1', version: 1, title: '', subtitle: '', author: '', tags: [], level, data: { hash: 'a'.repeat(40), url: '' }, configuration: { hash: 'b'.repeat(40), url: '' } },
                    values: 'type=replay',
                }),
            })
        ).status

    it('shows the Hidden search to admins only, for levels and playlists', async () => {
        for (const type of ['levels', 'playlists']) {
            assert.ok((await json<List>(`/sonolus/${type}/info`, admin)).searches.some((s) => s.type === 'hidden'), type)
            assert.equal((await json<List>(`/sonolus/${type}/info`, player)).searches.some((s) => s.type === 'hidden'), false, type)
            assert.equal((await json<List>(`/sonolus/${type}/info`)).searches.some((s) => s.type === 'hidden'), false, type)
        }
    })
    it('lists unbuildable levels in it, tagged, and nothing for anyone else asking by hand', async () => {
        const levels = (await json<List>('/sonolus/levels/list?type=hidden', admin))
        assert.deepEqual(names(levels), [broken.name])
        assert.deepEqual(tagsOf(levels.items[0]!), ['Unbuildable'])
        const playlists = (await json<List>('/sonolus/playlists/list?type=hidden', admin))
        assert.deepEqual(names(playlists), [other.songKey])
        assert.deepEqual((await json<List>('/sonolus/levels/list?type=hidden', player)).items, [])
        assert.deepEqual((await json<List>('/sonolus/playlists/list?type=hidden')).items, [])
        assert.equal((await status(`/sonolus/levels/${broken.name}`, player)), 404, 'not served')
        assert.equal((await status(`/sonolus/levels/${broken.name}`, admin)), 200, 'opens for an admin')
    })
    it('refuses hide and show to anyone but an admin', async () => {
        const level = plain.charts[0]!.name
        assert.equal(await act(level, 'hide'), 401, 'signed out: sign in')
        assert.equal(await act(level, 'hide', player), 404)
        assert.equal(await act(level, 'delete', admin), 400)
        const details = (await json<{ actions: { type: string }[] }>(`/sonolus/levels/${level}`, player))
        assert.deepEqual(details.actions, [], 'no actions for a player')
        assert.deepEqual((await json<{ actions: { type: string }[] }>(`/sonolus/levels/${level}`, admin)).actions.map((a) => a.type), ['hide', 'edit', 'reingest'])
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
        assert.equal(plain.charts.some((c) => left.includes(c.name)), false)
        assert.equal((await json<List>(`/sonolus/levels/list?type=search&keywords=Plain`, player)).items.length, 0, 'not searchable')
        assert.equal((await status(`/sonolus/levels/${level}`, player)), 404)
        assert.equal((await status(`/sonolus/playlists/${plain.songKey}`, player)), 404)
        assert.equal(await submitPlay(item, player), 400, 'a play is refused')

        const hiddenLevels = (await json<List>('/sonolus/levels/list?type=hidden', admin))
        assert.deepEqual(names(hiddenLevels).sort(), [...plain.charts.map((c) => c.name), broken.name].sort())
        const tagged = hiddenLevels.items.find((i) => i.name === level)!
        assert.deepEqual(tagsOf(tagged), ['Hidden'])
        const details = (await json<{ actions: { type: string }[] }>(`/sonolus/levels/${level}`, admin))
        assert.deepEqual(details.actions.map((a) => a.type), ['show', 'edit'])
        assert.equal((await status(`/sonolus/playlists/${plain.songKey}`, admin)), 200)
        assert.deepEqual([...(await hiddenSongs(db))], [plain.songKey], 'kept in the database')
    })
    it('shows it again', async () => {
        const level = plain.charts[0]!.name
        const item = (await json<{ item: LevelItem }>(`/sonolus/levels/${level}`, admin)).item
        assert.equal(await act(level, 'show', admin), 200)
        assert.ok((await allLevels(player)).includes(level))
        assert.equal((await status(`/sonolus/levels/${level}`, player)), 200)
        assert.equal(await submitPlay(item, player), 200, 'plays are taken again')
        assert.deepEqual(names((await json<List>('/sonolus/levels/list?type=hidden', admin))), [broken.name])
        assert.equal((await hiddenSongs(db)).size, 0)
    })
})
