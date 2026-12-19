import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { type Activity, type ActivityEvent, createActivity } from '../src/admin/activity.js'
import { Cleanup, Jobs } from '../src/admin/jobs.js'
import { Maintenance, catchUp } from '../src/admin/maintenance.js'
import { parseSchedule } from '../src/admin/schedule.js'
import { listActivity, markInterrupted } from '../src/db/activity.js'
import { migratedDatabase } from './support.js'

const quiet = () => undefined
const tick = () => new Promise((r) => setImmediate(r))

/** A job that runs until its `release` is called. */
const held = () => {
    let release!: () => void
    const done = new Promise<void>((r) => (release = r))
    return { release: () => release(), run: () => done }
}

describe('jobs', () => {
    it('runs a job due while another runs after it, one at a time', async () => {
        const jobs = new Jobs()
        const order: string[] = []
        const first = held()
        const a = jobs.add('maintenance', async () => {
            order.push('maintenance start')
            await first.run()
            order.push('maintenance end')
        })
        const b = jobs.add('cleanup', async () => void order.push('cleanup'))
        await tick()
        assert.deepEqual(jobs.status(), { drained: false, running: 'maintenance', waiting: ['cleanup'] })
        first.release()
        await Promise.all([a, b])
        assert.deepEqual(order, ['maintenance start', 'maintenance end', 'cleanup'])
        assert.deepEqual(jobs.status(), { drained: false, waiting: [] })
    })
    it('refuses a job that already runs or waits', async () => {
        const jobs = new Jobs()
        const first = held()
        const running = jobs.add('cleanup', first.run)
        await tick()
        assert.ok(jobs.add('maintenance', async () => undefined))
        assert.equal(
            jobs.add('cleanup', async () => undefined),
            undefined,
        )
        assert.equal(
            jobs.add('maintenance', async () => undefined),
            undefined,
        )
        first.release()
        await running
    })
    it('keeps going after a job throws', async () => {
        const jobs = new Jobs()
        const failed = jobs.add('cleanup', () => Promise.reject(new Error('disk gone')))
        let ran = false
        const next = jobs.add('maintenance', async () => void (ran = true))
        await assert.rejects(failed!, /disk gone/)
        await next
        assert.equal(ran, true)
    })
    it('drained, starts nothing new, drops what waits and reports what runs; undrained, starts again', async () => {
        const jobs = new Jobs()
        const first = held()
        const running = jobs.add('maintenance', first.run)
        let waited = false
        const waiting = jobs.add('cleanup', async () => void (waited = true))
        await tick()
        assert.deepEqual(jobs.drain(), { drained: true, running: 'maintenance', waiting: [] })
        assert.equal(
            jobs.add('cleanup', async () => undefined),
            undefined,
        )
        first.release()
        await Promise.all([running, waiting])
        assert.equal(waited, false)
        assert.deepEqual(jobs.status(), { drained: true, waiting: [] })
        assert.deepEqual(jobs.undrain(), { drained: false, waiting: [] })
        let ran = false
        await jobs.add('cleanup', async () => void (ran = true))
        assert.equal(ran, true)
    })
    it('holds maintenance behind a cleanup, and refuses it while drained', async () => {
        const jobs = new Jobs()
        const first = held()
        const cleaning = jobs.add('cleanup', first.run)
        let ran = false
        const m = new Maintenance(() => [{ name: 'step', run: async () => ((ran = true), 'ok') }], { jobs, onLog: quiet })
        assert.equal(m.start('test'), true)
        assert.equal(m.start('again'), false)
        await tick()
        assert.equal(ran, false)
        first.release()
        await cleaning
        await m.running
        assert.equal(ran, true)
        jobs.drain()
        assert.equal(m.start('drained'), false)
    })
})

describe('cleanup runs', () => {
    const recorder = () => {
        const rows: (ActivityEvent & { id: number; running?: boolean; finished?: boolean })[] = []
        const activity: Activity = {
            write: async (e, o) => (rows.push({ ...e, id: rows.length + 1, ...(o?.running ? { running: true } : {}) }), rows.length),
            update: async (id, patch) => {
                const row = rows[id - 1]!
                Object.assign(row, patch)
            },
        }
        return { rows, activity }
    }

    it('keeps its last result and writes an activity row', async () => {
        const { rows, activity } = recorder()
        const cleanup = new Cleanup(async () => '3 replays deleted', {
            activity,
            now: () => new Date('2026-12-17T03:00:00Z'),
            onLog: quiet,
        })
        assert.equal(cleanup.start('schedule'), true)
        await cleanup.running
        assert.deepEqual(cleanup.status(), {
            running: false,
            trigger: 'schedule',
            startedAt: '2026-12-17T03:00:00.000Z',
            finishedAt: '2026-12-17T03:00:00.000Z',
            ok: true,
            summary: '3 replays deleted',
        })
        assert.equal(rows.length, 1)
        assert.equal(rows[0]!.kind, 'cleanup')
        assert.equal(rows[0]!.actor, 'schedule')
        assert.equal(rows[0]!.running, true)
        assert.equal(rows[0]!.title, 'Cleanup finished')
        assert.equal(rows[0]!.summary, '3 replays deleted')
        assert.equal(rows[0]!.ok, true)
        assert.equal(rows[0]!.finished, true)
    })
    it('reports a failure without throwing', async () => {
        const { rows, activity } = recorder()
        const cleanup = new Cleanup(() => Promise.reject(new Error('database down')), { activity, onLog: quiet })
        cleanup.start('start')
        await cleanup.running
        assert.equal(cleanup.status().ok, false)
        assert.equal(cleanup.status().error, 'database down')
        assert.equal(rows[0]!.actor, 'server')
        assert.equal(rows[0]!.title, 'Cleanup failed: database down')
        assert.deepEqual(rows[0]!.detail, { trigger: 'start', error: 'database down' }, 'the error kept for the log')
        assert.equal(rows[0]!.ok, false)
    })
    it('waits for maintenance on the shared queue', async () => {
        const jobs = new Jobs()
        const first = held()
        const maintaining = jobs.add('maintenance', first.run)
        let ran = false
        const cleanup = new Cleanup(async () => ((ran = true), 'done'), { jobs, onLog: quiet })
        assert.equal(cleanup.start('admin endpoint'), true)
        assert.equal(cleanup.start('admin endpoint'), false)
        await tick()
        assert.equal(ran, false)
        assert.equal(cleanup.status().running, false)
        first.release()
        await maintaining
        await cleanup.running
        assert.equal(ran, true)
    })
})

describe('after a restart', () => {
    it('marks the runs a stop cut off as interrupted, and leaves finished ones', async () => {
        const db = await migratedDatabase()
        const activity = createActivity(db)
        const m = await activity.write(
            { actor: 'schedule', kind: 'maintenance', title: 'Maintenance running', detail: { job: 'update' } },
            { running: true },
        )
        await activity.write({ actor: 'server', kind: 'cleanup', title: 'Cleanup running' }, { running: true })
        await activity.write({ actor: 'server', kind: 'server.start', title: 'Server started' })
        assert.equal(await markInterrupted(db), 2)
        const rows = await listActivity(db, { limit: 10 })
        assert.deepEqual(
            rows.map((r) => [r.title, r.ok ?? null, r.finishedAt !== undefined]),
            [
                ['Server started', null, true],
                ['Cleanup interrupted', false, true],
                ['Maintenance interrupted', false, true],
            ],
        )
        assert.deepEqual(rows.find((r) => r.id === m)!.detail, { job: 'update', interrupted: true })
        assert.equal(await markInterrupted(db), 0)
    })

    describe('a missed maintenance', () => {
        const sunday4 = parseSchedule('sun 04:00', 'admin.maintenanceSchedule')
        const monday = new Date('2026-12-14T12:00:00Z')
        const setUp = async (rows: { at: string; job: string; interrupted?: boolean }[]) => {
            const db = await migratedDatabase()
            for (const r of rows)
                await db.query(
                    `insert into activity (actor_kind, kind, title, detail, at, finished_at, ok) values ('schedule', 'maintenance', 'Maintenance finished', $1, $2, $2, true)`,
                    [JSON.stringify({ job: r.job, ...(r.interrupted ? { interrupted: true } : {}) }), r.at],
                )
            const triggers: string[] = []
            const maintenance = new Maintenance(() => [], { onLog: quiet })
            const start = maintenance.start.bind(maintenance)
            maintenance.start = (trigger, ...rest) => (triggers.push(trigger), start(trigger, ...rest))
            return { db, maintenance, triggers }
        }

        it('runs once when the last scheduled time passed without an update', async () => {
            const { db, maintenance, triggers } = await setUp([{ at: '2026-11-29T04:00:00Z', job: 'update' }])
            assert.equal(await catchUp(db, sunday4, maintenance, monday), true)
            assert.deepEqual(triggers, ['catch-up'])
            await maintenance.running
        })
        it('does nothing when an update ran since', async () => {
            const { db, maintenance, triggers } = await setUp([{ at: '2026-12-13T04:00:00Z', job: 'update' }])
            assert.equal(await catchUp(db, sunday4, maintenance, monday), false)
            assert.deepEqual(triggers, [])
        })
        it('counts neither a build nor an interrupted update', async () => {
            const { db, maintenance } = await setUp([
                { at: '2026-12-13T09:00:00Z', job: 'build' },
                { at: '2026-12-13T04:00:00Z', job: 'update', interrupted: true },
            ])
            assert.equal(await catchUp(db, sunday4, maintenance, monday), true)
            await maintenance.running
        })
    })
})
