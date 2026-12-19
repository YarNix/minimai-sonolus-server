import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'

import type { ServiceUserProfile } from '@sonolus/core'

import { createActivity } from '../src/admin/activity.js'
import { Maintenance } from '../src/admin/maintenance.js'
import { simaiConverter } from '../src/converter/index.js'
import { insertActivity } from '../src/db/activity.js'
import type { Database } from '../src/db/database.js'
import { recordLevels } from '../src/db/levels.js'
import { DbSessions } from '../src/db/sessions.js'
import { createBuilders } from '../src/files/builders.js'
import { createApp } from '../src/sonolus/server.js'
import { copyPack, ingestSample, migratedDatabase } from './support.js'

const profile = (id: string, handle: string) => ({ id, handle, name: handle }) as unknown as ServiceUserProfile

describe("a catalog run's whole level list, from its log post's More", () => {
    let db: Database
    let base: () => string
    let close: () => void
    const sessions = { admin: '', mod: '', player: '' }
    const rows = { many: 0, none: 0, hide: 0 }
    const sample = { names: [] as string[] }

    before(async () => {
        const ingested = await ingestSample()
        db = await migratedDatabase()
        await recordLevels(db, ingested.catalog)
        const store = new DbSessions(db)
        for (const [who, id] of [
            ['admin', 'a'],
            ['mod', 'b'],
            ['player', 'c'],
        ] as const)
            sessions[who] = (await store.create(profile(id.repeat(64), who))).session
        await db.query(`update players set roles = array['admin'] where handle = 'admin'`)
        await db.query(`update players set roles = array['moderator'] where handle = 'mod'`)
        const served = ingested.catalog.songs.flatMap((song) => song.charts.map((chart) => ({ song, chart })))
        sample.names = served.map((x) => x.chart.name)
        // 45 levels: the served ones over and over, as a list of hundreds would be.
        const added = Array.from({ length: 45 }, (_, i) => {
            const { song, chart } = served[i % served.length]!
            return { name: chart.name, title: song.title, artist: song.artist, difficulty: 'Master', level: chart.level }
        })
        const row = (kind: string, detail: Record<string, unknown>) =>
            insertActivity(db, { actorKind: 'schedule', kind, title: kind, detail })
        rows.many = await row('catalog.apply', { runId: 'r', levels: { added } })
        rows.none = await row('catalog.apply', { runId: 'old', archived: [], reopened: [] })
        rows.hide = await row('song.hide', { levels: { added } })
        const { app } = createApp({
            config: { address: 'http://localhost', packDir: await copyPack() },
            catalog: ingested.catalog,
            store: ingested.store,
            builders: createBuilders(ingested.sources, simaiConverter),
            sessions: store,
            results: { db, mode: 'log', log: () => undefined },
            admin: {
                sessions: store,
                adminIds: new Set(),
                maintenance: new Maintenance(() => []),
                reloadCatalog: async () => 0,
                log: () => undefined,
            },
            hiddenSongs: new Set(),
            posts: [],
            activity: createActivity(db),
        })
        const server = app.listen(0)
        base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        close = () => server.close()
    })
    after(async () => (close(), await db.close()))

    type List = { pageCount: number; items: { name: string }[] }
    const list = async (query: string, session?: string) => {
        const response = await fetch(`${base()}/sonolus/levels/list?type=catalogRun&${query}`, {
            headers: session ? { 'sonolus-session': session } : {},
        })
        assert.equal(response.status, 200, query)
        const { pageCount, items } = (await response.json()) as List
        return { pageCount, items }
    }

    it('pages through the whole list, 20 a page', async () => {
        const pages = await Promise.all([0, 1, 2].map((page) => list(`log=${rows.many}&list=added&page=${page}`, sessions.admin)))
        assert.deepEqual(
            pages.map((p) => [p.pageCount, p.items.length]),
            [
                [3, 20],
                [3, 20],
                [3, 5],
            ],
        )
        assert.deepEqual(pages[0]!.items.map((i) => i.name).slice(0, sample.names.length), sample.names)
    })
    it('lists nothing for a moderator or a player, signed out, an unknown row or list, or a row without lists', async () => {
        const empty = { pageCount: 1, items: [] }
        for (const session of [sessions.mod, sessions.player, undefined])
            assert.deepEqual(await list(`log=${rows.many}&list=added`, session), empty)
        assert.deepEqual(await list(`log=999999&list=added`, sessions.admin), empty)
        assert.deepEqual(await list(`log=${rows.many}&list=nonsense`, sessions.admin), empty)
        assert.deepEqual(await list(`log=${rows.many}&list=removed`, sessions.admin), empty)
        assert.deepEqual(await list(`log=${rows.none}&list=archived`, sessions.admin), empty)
        assert.deepEqual(await list(`log=${rows.hide}&list=added`, sessions.admin), empty, 'only a catalog run has lists')
        assert.deepEqual(await list(`log=abc&list=added`, sessions.admin), empty)
    })
    it('is never offered in the level list', async () => {
        for (const session of [sessions.admin, undefined]) {
            const response = await fetch(`${base()}/sonolus/levels/info`, { headers: session ? { 'sonolus-session': session } : {} })
            const info = (await response.json()) as { searches: { type: string }[] }
            assert.ok(!info.searches.some((x) => x.type === 'catalogRun'))
        }
    })
})
