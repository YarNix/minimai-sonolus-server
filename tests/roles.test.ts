import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'

import type { ServiceUserProfile } from '@sonolus/core'

import { Maintenance } from '../src/admin/maintenance.js'
import { simaiConverter } from '../src/converter/index.js'
import { openDatabase } from '../src/db/database.js'
import { recordLevels } from '../src/db/levels.js'
import { migrate } from '../src/db/migrations.js'
import { DbSessions } from '../src/db/sessions.js'
import { createBuilders } from '../src/files/builders.js'
import { createApp } from '../src/sonolus/server.js'
import { copyPack, ingestSample } from './support.js'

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

describe('roles given in the database', () => {
    let db: Awaited<ReturnType<typeof openDatabase>>
    let base: () => string
    let close: () => void
    let player: string
    const id = 'c'.repeat(64)

    before(async () => {
        db = await openDatabase('pglite:memory')
        await migrate(db)
        await recordLevels(db, sample.catalog)
        const sessions = new DbSessions(db)
        player = (await sessions.create(profile(id, 'player'))).session
        const { app } = createApp({
            config: { address: 'http://localhost', packDir: await copyPack() },
            catalog: sample.catalog,
            store: sample.store,
            builders: createBuilders(sample.sources, simaiConverter),
            sessions,
            results: { db, mode: 'log', log: () => undefined },
            // Nobody in `admin.userIds`: every role here comes from the database.
            admin: {
                sessions,
                adminIds: new Set(),
                maintenance: new Maintenance(() => []),
                reloadCatalog: async () => 0,
                log: () => undefined,
            },
            hiddenSongs: new Set(),
        })
        const server = app.listen(0)
        base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        close = () => server.close()
    })
    after(async () => (close(), await db.close()))

    const request = (path: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) =>
        fetch(`${base()}${path}`, { ...init, headers: { 'sonolus-session': player, ...init.headers } })
    const hasHidden = async () =>
        ((await (await request('/sonolus/levels/info')).json()) as { searches: { type: string }[] }).searches.some(
            (s) => s.type === 'problems',
        )
    const hasAdminButton = async () =>
        ((await (await request('/sonolus/info')).json()) as { buttons: { type: string; itemName?: string }[] }).buttons.some(
            (b) => b.itemName === 'maintenance',
        )
    const level = sample.catalog.songs[0]!.charts[0]!.name
    const hide = async () =>
        (
            await request(`/sonolus/levels/${level}/submit`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ values: 'type=hide' }),
            })
        ).status
    const levelActions = async () =>
        ((await (await request(`/sonolus/levels/${level}`)).json()) as { actions: { type: string }[] }).actions.map((a) => a.type)
    const setRoles = (roles: string[]) => db.query('update players set roles = $1 where id = $2', [roles, id])

    it('takes effect at the next request, without a restart or a new sign-in', async () => {
        assert.equal(await hasHidden(), false)
        assert.equal(await hasAdminButton(), false)
        await setRoles(['admin'])
        assert.equal(await hasHidden(), true, 'admin: the #MISCELLANEOUS search')
        assert.equal(await hasAdminButton(), true, 'admin: the admin button')
        assert.deepEqual(await levelActions(), ['hide', 'edit', 'reingest'], 'admin: the level actions')
        await setRoles([])
        assert.equal(await hasHidden(), false, 'taken away just as fast')
    })
    it('gives a moderator none of the admin screens, only the #MISCELLANEOUS search', async () => {
        await setRoles(['moderator'])
        assert.equal(await hasHidden(), true, 'the #MISCELLANEOUS search, to look only')
        assert.equal(await hasAdminButton(), false)
        assert.equal(await hide(), 404)
        assert.deepEqual(await levelActions(), [])
        assert.equal((await request('/sonolus/posts/maintenance')).status, 404)
        await setRoles([])
    })
})
