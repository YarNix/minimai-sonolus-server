import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, describe, it } from 'node:test'

import type { ServiceUserId, ServiceUserProfile } from '@sonolus/core'
import express from 'express'

import { createAdminRouter } from '../src/admin/http.js'
import { Maintenance, type MaintenanceStep } from '../src/admin/maintenance.js'
import { nextRun, parseWeekly, startWeekly } from '../src/admin/schedule.js'
import { MemorySessions } from '../src/admin/sessions.js'
import { ADMIN_POST } from '../src/admin/sonolus.js'
import { createBuilders } from '../src/files/builders.js'
import { createApp } from '../src/sonolus/server.js'
import { copyPack, ingestSample } from './support.js'

const profile = (id: string, handle = 'tester'): ServiceUserProfile => ({
    id: id as ServiceUserId,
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
})
const step = (name: string, run: MaintenanceStep['run']): MaintenanceStep => ({ name, run })
const quiet = () => undefined
const listen = (app: express.Express) => {
    const server = app.listen(0)
    return { server, base: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

describe('weekly schedule', () => {
    it('reads a day and a UTC time, and refuses anything else', () => {
        assert.deepEqual(parseWeekly('sun 04:00'), { day: 0, hour: 4, minute: 0 })
        assert.deepEqual(parseWeekly('Monday 23:30'), { day: 1, hour: 23, minute: 30 })
        assert.throws(() => parseWeekly('sunday'), /sun 04:00/)
        assert.throws(() => parseWeekly('sun 25:00'), /sun 04:00/)
    })
    it('finds the next time strictly after now', () => {
        const sunday4 = parseWeekly('sun 04:00')
        assert.equal(nextRun(sunday4, new Date('2026-11-19T12:00:00Z')).toISOString(), '2026-11-22T04:00:00.000Z')
        assert.equal(nextRun(sunday4, new Date('2026-11-22T03:59:00Z')).toISOString(), '2026-11-22T04:00:00.000Z')
        assert.equal(nextRun(sunday4, new Date('2026-11-22T04:00:00Z')).toISOString(), '2026-11-29T04:00:00.000Z')
    })
    it('runs the job at each time and arms the next', () => {
        let now = new Date('2026-11-19T12:00:00Z')
        const timers: { fn: () => void; ms: number }[] = []
        const seen: string[] = []
        let runs = 0
        startWeekly(parseWeekly('sun 04:00'), () => runs++, {
            now: () => now,
            onNext: (at) => seen.push(at.toISOString()),
            setTimer: (fn, ms) => (timers.push({ fn, ms }), () => undefined),
        })
        assert.equal(timers[0]!.ms, Date.parse('2026-11-22T04:00:00Z') - now.getTime())
        now = new Date('2026-11-22T04:00:00Z')
        timers[0]!.fn()
        assert.equal(runs, 1)
        assert.deepEqual(seen, ['2026-11-22T04:00:00.000Z', '2026-11-29T04:00:00.000Z'])
    })
})

describe('maintenance', () => {
    it('runs the steps in order and keeps a summary and the log', async () => {
        const order: string[] = []
        const m = new Maintenance(
            () => [
                step('one', async (log) => (order.push('one'), log('working'), 'done one')),
                step('two', async () => (order.push('two'), 'done two')),
            ],
            { now: () => new Date('2026-11-19T00:00:00Z'), onLog: quiet },
        )
        assert.equal(m.start('test'), true)
        await m.running
        const status = m.status()
        assert.deepEqual(order, ['one', 'two'])
        assert.equal(status.ok, true)
        assert.equal(status.running, false)
        assert.deepEqual(status.summary, ['one: done one', 'two: done two'])
        assert.ok(status.log.includes('working'))
    })
    it('records where and why a run failed, and stops there', async () => {
        let reached = false
        const m = new Maintenance(
            () => [
                step('fetch', async () => {
                    throw new Error('Drive said no')
                }),
                step('later', async () => ((reached = true), '')),
            ],
            { onLog: quiet },
        )
        m.start('test')
        await m.running
        assert.equal(m.status().ok, false)
        assert.equal(m.status().step, 'fetch')
        assert.equal(m.status().error, 'Drive said no')
        assert.equal(reached, false)
    })
    it('runs one at a time', async () => {
        let release!: () => void
        const m = new Maintenance(() => [step('slow', () => new Promise((r) => (release = () => r('ok'))))], { onLog: quiet })
        assert.equal(m.start('first'), true)
        assert.equal(m.start('second'), false)
        await new Promise((r) => setImmediate(r))
        release()
        await m.running
        assert.equal(m.status().trigger, 'first')
        assert.equal(m.start('third'), true)
        await new Promise((r) => setImmediate(r))
        release()
        await m.running
    })
})

describe('admin HTTP routes', () => {
    let reloads = 0
    let failReload = false
    let release: (() => void) | undefined
    const maintenance = new Maintenance(() => [step('wait', () => new Promise((r) => (release = () => r('ok'))))], { onLog: quiet })
    const app = express()
    app.use(
        createAdminRouter('secret', {
            maintenance,
            reloadCatalog: async () => {
                if (failReload) throw new Error('bad catalog')
                return ++reloads
            },
        }),
    )
    const { server, base } = listen(app)
    after(() => server.close())
    const call = (path: string, method = 'GET', token = 'secret') =>
        fetch(`${base()}${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {} })

    it('needs the token, and names its setting', async () => {
        const refused = await call('/admin/status', 'GET', '')
        assert.equal(refused.status, 401)
        assert.deepEqual(await refused.json(), { error: 'needs Authorization: Bearer <admin.token>' })
        assert.equal((await call('/admin/status', 'GET', 'wrong')).status, 401)
        assert.equal((await call('/admin/status')).status, 200)
    })
    it('starts maintenance once and reports it running', async () => {
        assert.equal((await call('/admin/maintenance', 'POST')).status, 202)
        assert.equal((await call('/admin/maintenance', 'POST')).status, 409)
        assert.equal(((await (await call('/admin/status')).json()) as { running: boolean }).running, true)
        await new Promise((r) => setImmediate(r))
        release?.()
        await maintenance.running
    })
    it('reloads the catalog and reports a failure', async () => {
        assert.deepEqual(await (await call('/admin/reload', 'POST')).json(), { songs: 1 })
        failReload = true
        const failed = await call('/admin/reload', 'POST')
        assert.equal(failed.status, 500)
        assert.deepEqual(await failed.json(), { error: 'bad catalog' })
    })
    it('does not exist without a token', async () => {
        const bare = express()
        bare.use(createAdminRouter(undefined, { maintenance, reloadCatalog: async () => 0 }))
        const other = listen(bare)
        assert.equal((await fetch(`${other.base()}/admin/status`)).status, 404)
        other.server.close()
    })
})

describe('server reload and the admin post', async () => {
    const { catalog, store, sources } = await ingestSample()
    const sessions = new MemorySessions()
    const admin = (await sessions.create(profile('a'.repeat(64), 'admin'))).session
    const player = (await sessions.create(profile('b'.repeat(64), 'player'))).session
    let ran = 0
    const maintenance = new Maintenance(() => [step('noop', async () => (ran++, 'ok'))], { onLog: quiet })
    let reloaded = 0
    const { app, reload } = createApp({
        config: { address: 'http://localhost', packDir: await copyPack() },
        catalog,
        store,
        builders: createBuilders(sources, async () => Buffer.from('level')),
        admin: { sessions, adminIds: new Set(['a'.repeat(64)]), maintenance, reloadCatalog: async () => ++reloaded },
    })
    const { server, base } = listen(app)
    after(() => server.close())
    const get = (path: string, session?: string) => fetch(`${base()}${path}`, { headers: session ? { 'sonolus-session': session } : {} })
    type Info = { buttons: { type: string; itemName?: string }[] }

    it('serves a new catalog after reload, and refuses an invalid one', async () => {
        const count = async () => ((await (await get('/sonolus/levels/list')).json()) as { items: unknown[] }).items.length
        const playlists = async () => ((await (await get('/sonolus/playlists/list')).json()) as { items: unknown[] }).items.length
        assert.equal(await count(), 10)
        reload({ ...catalog, songs: catalog.songs.slice(0, 1) })
        assert.equal(await count(), catalog.songs[0]!.charts.length)
        assert.equal(await playlists(), 1, 'every screen reads the catalog state live, the playlists too')
        assert.throws(() => reload({ ...catalog, schemaVersion: 0 as never }), /catalog refused/)
        assert.equal(await count(), catalog.songs[0]!.charts.length)
        reload(catalog)
    })
    it('offers sign-in to everyone and the admin button to admins only', async () => {
        const buttons = async (session?: string) => ((await (await get('/sonolus/info', session)).json()) as Info).buttons
        assert.ok((await buttons()).some((b) => b.type === 'authentication'))
        assert.equal(
            (await buttons(player)).some((b) => b.type === 'post'),
            false,
        )
        assert.deepEqual((await buttons(admin)).find((b) => b.type === 'post')?.itemName, 'maintenance')
        const serverButton = (await buttons(admin)).find((b) => b.type === 'post') as { title?: string; icon?: string }
        assert.deepEqual([serverButton.title, serverButton.icon], ['#SERVER', 'customServer'])
    })
    it('asks a signed-out user to sign in, hides the post from others, shows it to admins', async () => {
        assert.equal((await get('/sonolus/posts/maintenance')).status, 401)
        assert.equal((await get('/sonolus/posts/maintenance', player)).status, 404)
        const details = (await (await get('/sonolus/posts/maintenance', admin)).json()) as {
            item: { name: string; title: string }
            actions: { type: string }[]
        }
        assert.equal(details.item.name, ADMIN_POST)
        assert.ok(details.item.title)
        assert.deepEqual(
            details.actions.map((a) => a.type),
            ['run', 'reload'],
        )
        assert.equal(((await (await get('/sonolus/posts/list', player)).json()) as { items: unknown[] }).items.length, 0)
    })
    it('runs maintenance and reloads from the post', async () => {
        const submit = (type: string, session: string) =>
            fetch(`${base()}/sonolus/posts/maintenance/submit`, {
                method: 'POST',
                headers: { 'sonolus-session': session, 'content-type': 'application/json' },
                body: JSON.stringify({ values: `type=${type}` }),
            })
        assert.equal((await submit('run', player)).status, 404)
        assert.equal((await submit('run', admin)).status, 200)
        await maintenance.running
        assert.equal(ran, 1)
        assert.equal((await submit('reload', admin)).status, 200)
        assert.equal(reloaded, 1)
    })
})
