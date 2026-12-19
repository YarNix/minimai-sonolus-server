import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { describe, it } from 'node:test'

import type { ServiceUserId, ServiceUserProfile } from '@sonolus/core'
import express from 'express'

import { createAdminRouter } from '../src/admin/http.js'
import { Cleanup, Jobs } from '../src/admin/jobs.js'
import { Maintenance, type MaintenanceStep } from '../src/admin/maintenance.js'
import { nextRun, parseSchedule, previousRun, startSchedule } from '../src/admin/schedule.js'
import { MemorySessions } from '../src/admin/sessions.js'
import { ADMIN_POST } from '../src/admin/sonolus.js'
import { createBuilders } from '../src/files/builders.js'
import { createApp } from '../src/sonolus/server.js'
import { copyPack, ingestSample, listenDuringSuite } from './support.js'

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

describe('schedules', () => {
    it('reads a day and a UTC time, or a time alone for every day, and refuses anything else', () => {
        assert.deepEqual(parseSchedule('sun 04:00', 'key'), { day: 0, hour: 4, minute: 0 })
        assert.deepEqual(parseSchedule('Monday 23:30', 'key'), { day: 1, hour: 23, minute: 30 })
        assert.deepEqual(parseSchedule('03:00', 'key'), { hour: 3, minute: 0 })
        assert.throws(
            () => parseSchedule('sunday', 'admin.cleanupSchedule'),
            /admin\.cleanupSchedule must look like "03:00" or "sun 04:00"/,
        )
        assert.throws(() => parseSchedule('sun 25:00', 'key'), /key must look like/)
        assert.throws(() => parseSchedule('24:00', 'key'), /key must look like/)
    })
    it('finds the next time strictly after now, across week ends and midnight', () => {
        const sunday4 = parseSchedule('sun 04:00', 'key')
        assert.equal(nextRun(sunday4, new Date('2026-11-19T12:00:00Z')).toISOString(), '2026-11-22T04:00:00.000Z')
        assert.equal(nextRun(sunday4, new Date('2026-11-22T03:59:00Z')).toISOString(), '2026-11-22T04:00:00.000Z')
        assert.equal(nextRun(sunday4, new Date('2026-11-22T04:00:00Z')).toISOString(), '2026-11-29T04:00:00.000Z')
        const daily3 = parseSchedule('03:00', 'key')
        assert.equal(nextRun(daily3, new Date('2026-12-31T02:59:00Z')).toISOString(), '2026-12-31T03:00:00.000Z')
        assert.equal(nextRun(daily3, new Date('2026-12-31T03:00:00Z')).toISOString(), '2027-01-01T03:00:00.000Z')
    })
    it('finds the last time at or before now', () => {
        const sunday4 = parseSchedule('sun 04:00', 'key')
        assert.equal(previousRun(sunday4, new Date('2026-11-22T04:00:00Z')).toISOString(), '2026-11-22T04:00:00.000Z')
        assert.equal(previousRun(sunday4, new Date('2026-11-22T03:59:00Z')).toISOString(), '2026-11-15T04:00:00.000Z')
        const daily3 = parseSchedule('03:00', 'key')
        assert.equal(previousRun(daily3, new Date('2027-01-01T02:00:00Z')).toISOString(), '2026-12-31T03:00:00.000Z')
    })
    it('runs the job at each time and arms the next', () => {
        let now = new Date('2026-11-19T12:00:00Z')
        const timers: { fn: () => void; ms: number }[] = []
        const seen: string[] = []
        let runs = 0
        startSchedule(parseSchedule('sun 04:00', 'key'), () => runs++, {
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
    let releaseCleanup: (() => void) | undefined
    const jobs = new Jobs()
    const maintenance = new Maintenance(() => [step('wait', () => new Promise((r) => (release = () => r('ok'))))], { jobs, onLog: quiet })
    const cleanup = new Cleanup(() => new Promise((r) => (releaseCleanup = () => r('nothing to delete'))), { jobs, onLog: quiet })
    const app = express()
    app.use(
        createAdminRouter('secret', {
            maintenance,
            jobs,
            cleanup,
            commit: 'c0ffee',
            reloadCatalog: async () => {
                if (failReload) throw new Error('bad catalog')
                return ++reloads
            },
        }),
    )
    const base = listenDuringSuite(app)
    const call = (path: string, method = 'GET', token = 'secret') =>
        fetch(`${base()}${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {} })
    const json = async (path: string, method = 'GET') => (await call(path, method)).json() as Promise<Record<string, unknown>>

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
    it('starts a cleanup once, and gives the jobs and the commit in the status', async () => {
        assert.equal((await call('/admin/cleanup', 'POST')).status, 202)
        assert.equal((await call('/admin/cleanup', 'POST')).status, 409)
        await new Promise((r) => setImmediate(r))
        const status = await json('/admin/status')
        assert.deepEqual(status.jobs, { drained: false, running: 'cleanup', waiting: [] })
        assert.equal((status.cleanup as { running: boolean }).running, true)
        assert.equal(status.commit, 'c0ffee')
        releaseCleanup?.()
        await cleanup.running
        assert.equal(((await json('/admin/status')).cleanup as { summary: string }).summary, 'nothing to delete')
    })
    it('drains: answers the job running, starts nothing new until undrained', async () => {
        maintenance.start('test')
        await new Promise((r) => setImmediate(r))
        assert.deepEqual(await json('/admin/drain', 'POST'), { drained: true, running: 'maintenance', waiting: [] })
        assert.equal((await call('/admin/cleanup', 'POST')).status, 409)
        release?.()
        await maintenance.running
        assert.deepEqual(await json('/admin/drain', 'POST'), { drained: true, waiting: [] })
        assert.equal((await call('/admin/maintenance', 'POST')).status, 409)
        assert.deepEqual(await json('/admin/undrain', 'POST'), { drained: false, waiting: [] })
        assert.equal((await call('/admin/cleanup', 'POST')).status, 202)
        await new Promise((r) => setImmediate(r))
        releaseCleanup?.()
        await cleanup.running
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
        bare.use(createAdminRouter(undefined, { maintenance, jobs, reloadCatalog: async () => 0 }))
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
    let cleaned = 0
    const jobs = new Jobs()
    const maintenance = new Maintenance(() => [step('noop', async () => (ran++, 'ok'))], { jobs, onLog: quiet })
    const cleanup = new Cleanup(async () => (cleaned++, '2 replays deleted'), { jobs, onLog: quiet })
    let reloaded = 0
    const { app, reload } = createApp({
        config: { address: 'http://localhost', packDir: await copyPack() },
        catalog,
        store,
        builders: createBuilders(sources, async () => Buffer.from('level')),
        admin: { sessions, adminIds: new Set(['a'.repeat(64)]), maintenance, jobs, cleanup, reloadCatalog: async () => ++reloaded },
    })
    const base = listenDuringSuite(app)
    const get = (path: string, session?: string) => fetch(`${base()}${path}`, { headers: session ? { 'sonolus-session': session } : {} })
    type Info = { buttons: { type: string; itemName?: string }[] }

    it('serves a new catalog after reload, and refuses an invalid one', async () => {
        const count = async () => ((await (await get('/sonolus/levels/list')).json()) as { items: unknown[] }).items.length
        const playlists = async () => ((await (await get('/sonolus/playlists/list')).json()) as { items: unknown[] }).items.length
        assert.equal(await count(), 11)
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
            ['run', 'cleanup', 'reload'],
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
    it('runs a cleanup from the post, shows both jobs, and says when drained', async () => {
        const submit = (type: string) =>
            fetch(`${base()}/sonolus/posts/maintenance/submit`, {
                method: 'POST',
                headers: { 'sonolus-session': admin, 'content-type': 'application/json' },
                body: JSON.stringify({ values: `type=${type}` }),
            })
        const description = async () =>
            ((await (await get('/sonolus/posts/maintenance', admin)).json()) as { description: string }).description
        // The cleanup block: its heading, then how it went, then the next run.
        const cleanupBlock = async () => (await description()).split('\n\n').find((block) => block.includes('{"en":"Cleanup"}'))!
        assert.match(await cleanupBlock(), /Not run since the server started/)
        assert.match(await cleanupBlock(), /No schedule \(admin\.cleanupSchedule\)/)
        assert.equal((await submit('cleanup')).status, 200)
        await cleanup.running
        assert.equal(cleaned, 1)
        assert.match(await cleanupBlock(), /Idle · last run finished/)
        assert.match(await cleanupBlock(), /Started by: admin admin/)
        assert.match(await cleanupBlock(), /\n2 replays deleted\n/)
        jobs.drain()
        assert.match(await description(), /Paused for a deploy/)
        assert.equal((await submit('cleanup')).status, 400)
        jobs.undrain()
    })
})
